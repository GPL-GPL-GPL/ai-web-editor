// Electron main orchestrator (lean rewrite).
//
// Flow:
//   1. App opens. Renderer asks for the project list. Main scans
//      c:/Gabes Claude Home/projects/ recursively (depth-2) and returns
//      the dirs whose stack auto-detects.
//   2. User clicks a project in the sidebar. Renderer calls launchProject(path).
//   3. Main detects the stack, spawns ONE dev server, attaches a BrowserView
//      in the main window pointed at its URL, and opens a second BrowserWindow
//      with another BrowserView pointed at the SAME URL. Both windows are
//      independent Chromium instances of the running site.
//   4. Per-edit Claude session starts against the project source dir (no fork).
//      Picker clicks in either window route through the same agent; edits go
//      to source files; HMR (or fallback reload) refreshes both windows.

// BrowserView is deprecated in Electron 30+; replace with WebContentsView /
// contentView.addChildView before the next Electron major bump. Functional on
// 33.x today.
import { app, BrowserWindow, BrowserView, ipcMain, WebContents } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as fsp from 'fs/promises';

import { IPC } from '../types';
import type {
  AgentEvent,
  AgentStatus,
  AppState,
  AppWarning,
  DevServer,
  EditRecord,
  PickerClickPayload,
  ProjectInfo,
  ReadyDetector,
  SetupProgress,
  SpawnSpec,
} from '../types';

import { spawnAndAwaitReady } from './dev-server';
import * as historyStore from './history-store';
import * as cdp from './cdp';
import * as claude from './claude-agent';
import * as lifecycle from './lifecycle';

const HMR_FALLBACK_MS = 1500;
const TOP_BAR_HEIGHT = 32;
const BOTTOM_BAR_HEIGHT = 32;
const SIDEBAR_WIDTH = 240;

// Where the project sidebar scans by default. Fixed for now per workspace
// CLAUDE.md ("`projects/` is the designated scan root").
const PROJECTS_SCAN_ROOT = path.resolve('c:/Gabes Claude Home/projects');
const SCAN_EXCLUDE = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.cache',
  '.vite', '.turbo', '.parcel-cache',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  'release',
]);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let mainWindow: BrowserWindow | null = null;
let mirrorWindow: BrowserWindow | null = null;
let mainPaneView: BrowserView | null = null;
let mirrorPaneView: BrowserView | null = null;

let projectPath: string | null = null;
let devServer: DevServer | null = null;
let agentSession: claude.AgentSession | null = null;

let pickModeOn = false;
let appReady = false;

const editStartTimes = new Map<string, number>();
let currentInflightEditId: string | null = null;
let lastHmrAtMs = 0;

let launchGen = 0;

// ---------------------------------------------------------------------------
// .env loader (unchanged)
// ---------------------------------------------------------------------------
function loadEnv(): void {
  const envPath = path.join(__dirname, '..', '..', '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (key && !process.env[key]) process.env[key] = value;
  }
}

// ---------------------------------------------------------------------------
// Emitters
// ---------------------------------------------------------------------------
function emitToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function emitProgress(p: SetupProgress): void {
  emitToRenderer(IPC.setup.progress, p);
}

function emitToBothPickerViews(channel: string, payload: unknown): void {
  for (const v of [mainPaneView, mirrorPaneView]) {
    if (v && !v.webContents.isDestroyed()) {
      v.webContents.send(channel, payload);
    }
  }
}

function getAppState(): AppState {
  return {
    projectPath,
    url: devServer?.url ?? null,
    ready: appReady,
  };
}

// ---------------------------------------------------------------------------
// Stack detection. Returns a SpawnSpec partial (cmd/args/port/ready/hmr) or
// null if nothing detected. Called both at scan time (to label projects) and
// at launch time (to actually spawn).
// ---------------------------------------------------------------------------

interface DetectedStack {
  stack: string;       // diagnostic name
  cmd: string;
  args: string[];      // may contain `{port}` token
  port: number;
  readyPattern: RegExp | null; // null → TCP-only
  hmrPattern: RegExp | null;
  envExtras?: Record<string, string>; // e.g. PORT for CRA
}

async function pathExists(p: string): Promise<boolean> {
  try { await fsp.stat(p); return true; }
  catch { return false; }
}

async function readJson(p: string): Promise<unknown> {
  try {
    const raw = await fsp.readFile(p, 'utf8');
    return JSON.parse(raw);
  } catch { return null; }
}

async function readFastApiModule(srcRoot: string): Promise<string> {
  // Cheap heuristic: scan top-level .py files for `app = FastAPI` (with or
  // without args). First match wins. Fall back to main:app.
  try {
    const entries = await fsp.readdir(srcRoot, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.py')) continue;
      try {
        const txt = await fsp.readFile(path.join(srcRoot, e.name), 'utf8');
        if (/\bapp\s*=\s*FastAPI/.test(txt)) {
          return `${e.name.slice(0, -3)}:app`;
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return 'main:app';
}

async function detectStack(srcRoot: string): Promise<DetectedStack | null> {
  // Node stacks via package.json
  const pkg = await readJson(path.join(srcRoot, 'package.json')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } | null;
  if (pkg) {
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    if ('vite' in deps) {
      return {
        stack: 'vite',
        cmd: 'npm', args: ['run', 'dev', '--', '--port', '{port}'],
        port: 5173,
        readyPattern: /Local:\s+http/i,
        hmrPattern: /\bvite\] hmr|hot updated/i,
      };
    }
    if ('next' in deps) {
      return {
        stack: 'next',
        cmd: 'npm', args: ['run', 'dev', '--', '--port', '{port}'],
        port: 3000,
        readyPattern: /(?:Ready in |started server on |Local:)/i,
        hmrPattern: /Fast Refresh|hot module replacement/i,
      };
    }
    if ('react-scripts' in deps) {
      return {
        stack: 'react-scripts',
        cmd: 'npm', args: ['start'],
        port: 3000,
        readyPattern: /Compiled successfully|webpack compiled/i,
        hmrPattern: /webpack.*compiled successfully/i,
        envExtras: { PORT: '{port}' },
      };
    }
    return {
      stack: 'node',
      cmd: 'npm', args: ['run', 'dev'],
      port: 3000,
      readyPattern: /(?:Local:|ready|listening|compiled)/i,
      hmrPattern: null,
    };
  }

  // FastAPI via requirements.txt or pyproject.toml
  const reqTxt = (await fsp.readFile(path.join(srcRoot, 'requirements.txt'), 'utf8').catch(() => ''));
  const pyToml = (await fsp.readFile(path.join(srcRoot, 'pyproject.toml'), 'utf8').catch(() => ''));
  if (/fastapi|uvicorn/i.test(reqTxt + ' ' + pyToml)) {
    const moduleSpec = await readFastApiModule(srcRoot);
    return {
      stack: 'fastapi',
      cmd: 'python', args: ['-m', 'uvicorn', moduleSpec, '--port', '{port}', '--reload'],
      port: 8000,
      readyPattern: /Uvicorn running on/i,
      hmrPattern: null,
    };
  }

  // Static (any dir with index.html at root)
  if (await pathExists(path.join(srcRoot, 'index.html'))) {
    return {
      stack: 'static',
      cmd: 'python', args: ['-m', 'http.server', '{port}', '--bind', '127.0.0.1', '--directory', '.'],
      port: 8080,
      readyPattern: null,
      hmrPattern: null,
    };
  }

  return null;
}

function specFromStack(s: DetectedStack, cwd: string): SpawnSpec {
  const args = s.args.map((a) => a.replace(/\{port\}/g, String(s.port)));
  const env = s.envExtras
    ? Object.fromEntries(
        Object.entries(s.envExtras).map(([k, v]) => [k, v.replace(/\{port\}/g, String(s.port))]),
      )
    : undefined;
  const ready: ReadyDetector = s.readyPattern === null
    ? { kind: 'tcp' }
    : { kind: 'either', pattern: s.readyPattern };
  return {
    cmd: s.cmd,
    args,
    env,
    cwd,
    port: s.port,
    ready,
    hmrPattern: s.hmrPattern,
  };
}

// ---------------------------------------------------------------------------
// Project scan: top-level subdirs of PROJECTS_SCAN_ROOT, plus any depth-2
// subdir whose parent doesn't itself detect. Excludes scan exclusions.
// ---------------------------------------------------------------------------

async function scanProjects(): Promise<ProjectInfo[]> {
  let topEntries: import('fs').Dirent[];
  try {
    topEntries = await fsp.readdir(PROJECTS_SCAN_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: ProjectInfo[] = [];
  for (const e of topEntries) {
    if (!e.isDirectory()) continue;
    if (SCAN_EXCLUDE.has(e.name.toLowerCase())) continue;
    if (e.name.startsWith('.')) continue;
    const topPath = path.join(PROJECTS_SCAN_ROOT, e.name);
    const topStack = await detectStack(topPath);
    if (topStack) {
      out.push({ name: e.name, path: topPath, stack: topStack.stack, launchable: true });
      continue;
    }
    // Try one level deeper.
    let subEntries: import('fs').Dirent[] = [];
    try { subEntries = await fsp.readdir(topPath, { withFileTypes: true }); }
    catch { /* skip */ }
    let foundChild = false;
    for (const sub of subEntries) {
      if (!sub.isDirectory()) continue;
      if (SCAN_EXCLUDE.has(sub.name.toLowerCase())) continue;
      if (sub.name.startsWith('.')) continue;
      const subPath = path.join(topPath, sub.name);
      const subStack = await detectStack(subPath);
      if (subStack) {
        out.push({
          name: `${e.name}/${sub.name}`,
          path: subPath,
          stack: subStack.stack,
          launchable: true,
        });
        foundChild = true;
      }
    }
    if (!foundChild) {
      out.push({ name: e.name, path: topPath, stack: 'unknown', launchable: false });
    }
  }
  // Stable sort: launchable first, then alphabetical.
  out.sort((a, b) => {
    if (a.launchable !== b.launchable) return a.launchable ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Per-edit Claude session, scoped to the project source directory. Edits
// land directly in the user's source files (no fork).
// ---------------------------------------------------------------------------
function startEditAgent(srcRoot: string): claude.AgentSession {
  return claude.startSession({
    cwd: srcRoot,
    onEvent: (e: AgentEvent) => emitToRenderer(IPC.agent.event, e),
    onStatus: (s: AgentStatus) => {
      emitToRenderer(IPC.agent.status, s);
      if (
        s.editId &&
        (s.state === 'thinking' || s.state === 'searching' || s.state === 'editing')
      ) {
        currentInflightEditId = s.editId;
      } else if (
        s.state === 'done' ||
        s.state === 'error' ||
        s.state === 'cancelled' ||
        s.state === 'idle'
      ) {
        if (!s.editId || s.editId === currentInflightEditId) {
          currentInflightEditId = null;
        }
      }
      if (s.state !== 'done' && s.state !== 'error' && s.state !== 'cancelled') return;
      const id = s.editId;
      if (!id) return;
      const start = editStartTimes.get(id);
      const durationMs = start === undefined ? undefined : Date.now() - start;
      editStartTimes.delete(id);
      void finalizeEdit(id, s, durationMs);
    },
  });
}

async function finalizeEdit(
  editId: string,
  status: AgentStatus,
  durationMs: number | undefined,
): Promise<void> {
  const userData = app.getPath('userData');
  const recordStatus: 'done' | 'error' | 'cancelled' =
    status.state === 'done' ? 'done' :
    status.state === 'cancelled' ? 'cancelled' :
    'error';
  const errorMsg = status.state === 'error' ? status.detail : undefined;
  try {
    historyStore.update(userData, editId, {
      status: recordStatus,
      filesTouched: status.filesTouched ?? [],
      durationMs,
      errorMsg,
    });
    emitToRenderer(IPC.history.updated, historyStore.load(userData));
  } catch (err) {
    console.error('[main] history update failed', err);
  }

  // Fallback reload on done. HMR (if any) drives the immediate update; if
  // it didn't fire within the grace window, we force-reload both panes.
  if (status.state === 'done') {
    const checkAt = Date.now();
    setTimeout(() => {
      if (lastHmrAtMs >= checkAt) return;
      for (const v of [mainPaneView, mirrorPaneView]) {
        if (v && !v.webContents.isDestroyed()) {
          try { v.webContents.reload(); }
          catch (err) { console.error('[main] reload failed:', err); }
        }
      }
    }, HMR_FALLBACK_MS);
  }
}

// ---------------------------------------------------------------------------
// Window construction
// ---------------------------------------------------------------------------
function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1600,
    height: 1000,
    title: 'AI Web Editor',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'shell-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('resize', scheduleLayout);
  win.on('closed', () => {
    mainWindow = null;
    mainPaneView = null;
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key;
    if (input.control && input.shift && (key === 'P' || key === 'p')) {
      event.preventDefault();
      setPickMode(!pickModeOn);
    } else if (key === 'Escape' && pickModeOn) {
      event.preventDefault();
      setPickMode(false);
    }
  });
  mainWindow = win;
  return win;
}

function makeBrowserView(side: 'main' | 'mirror'): BrowserView {
  const view = new BrowserView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      preload: path.join(__dirname, '..', 'preload', 'picker-preload.js'),
      additionalArguments: [`--ai-pane-side=${side}`],
    },
  });
  view.webContents.on('did-finish-load', () => {
    try { cdp.attach(view.webContents); }
    catch (err) { console.error('[main] cdp.attach failed for', side, err); }
  });
  return view;
}

function layoutMainWindow(): void {
  if (!mainWindow) return;
  const [w, h] = mainWindow.getContentSize();
  const top = TOP_BAR_HEIGHT;
  const usableH = Math.max(0, h - TOP_BAR_HEIGHT - BOTTOM_BAR_HEIGHT);
  if (mainPaneView) {
    mainPaneView.setBounds({
      x: SIDEBAR_WIDTH,
      y: top,
      width: Math.max(0, w - SIDEBAR_WIDTH),
      height: usableH,
    });
    mainPaneView.setAutoResize({ width: false, height: false });
  }
}

function layoutMirrorWindow(): void {
  if (!mirrorWindow || mirrorWindow.isDestroyed() || !mirrorPaneView) return;
  const [w, h] = mirrorWindow.getContentSize();
  mirrorPaneView.setBounds({ x: 0, y: 0, width: w, height: h });
  mirrorPaneView.setAutoResize({ width: false, height: false });
}

let lastLayoutAt = 0;
let trailingLayoutTimer: NodeJS.Timeout | null = null;
function scheduleLayout(): void {
  const now = Date.now();
  const elapsed = now - lastLayoutAt;
  if (elapsed >= 16) {
    lastLayoutAt = now;
    if (trailingLayoutTimer) { clearTimeout(trailingLayoutTimer); trailingLayoutTimer = null; }
    layoutMainWindow();
  } else if (!trailingLayoutTimer) {
    trailingLayoutTimer = setTimeout(() => {
      trailingLayoutTimer = null;
      lastLayoutAt = Date.now();
      layoutMainWindow();
    }, 16 - elapsed);
  }
}

function attachMainPane(): void {
  if (!mainWindow || !mainPaneView) return;
  mainWindow.addBrowserView(mainPaneView);
  layoutMainWindow();
}

function createMirrorWindow(url: string): void {
  const fw = new BrowserWindow({
    width: 1280,
    height: 900,
    title: 'AI Web Editor — Mirror',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mirrorPaneView = makeBrowserView('mirror');
  fw.addBrowserView(mirrorPaneView);
  mirrorPaneView.webContents.loadURL(url);
  fw.on('resize', layoutMirrorWindow);
  fw.on('closed', () => {
    mirrorWindow = null;
    mirrorPaneView = null;
  });
  mirrorWindow = fw;
  fw.loadURL('data:text/html,<!doctype html><meta charset="utf-8"><title>AI Web Editor — Mirror</title><style>html,body{margin:0;background:#1e1e1e;}</style>');
  setTimeout(layoutMirrorWindow, 50);
}

function setPickMode(on: boolean): void {
  pickModeOn = on;
  emitToBothPickerViews(IPC.picker.setPickMode, { on });
  emitToRenderer(IPC.pickMode.changed, { on });
}

// ---------------------------------------------------------------------------
// Tear down whatever's currently running. Called at the start of every
// launchProject so the user can hop between projects without leaks.
// ---------------------------------------------------------------------------
async function teardownActive(): Promise<void> {
  if (devServer) {
    try { await devServer.kill(); }
    catch (err) { console.error('[main] dev kill failed', err); }
    devServer = null;
  }
  if (agentSession) {
    try { agentSession.end(); }
    catch (err) { console.error('[main] agent end failed', err); }
    agentSession = null;
  }
  if (mainWindow && !mainWindow.isDestroyed() && mainPaneView) {
    try { mainWindow.removeBrowserView(mainPaneView); }
    catch (err) { console.error('[main] removeBrowserView failed', err); }
  }
  mainPaneView = null;
  if (mirrorWindow && !mirrorWindow.isDestroyed()) {
    try { mirrorWindow.close(); } catch { /* noop */ }
  }
  mirrorWindow = null;
  mirrorPaneView = null;
  editStartTimes.clear();
  currentInflightEditId = null;
  appReady = false;
  projectPath = null;
}

// ---------------------------------------------------------------------------
// Launch a project: detect, spawn, attach, mirror, agent.
// ---------------------------------------------------------------------------
async function launchProject(srcRoot: string): Promise<{ ok: boolean; error?: string }> {
  const myGen = ++launchGen;
  const isStale = (): boolean => myGen !== launchGen;

  await teardownActive();
  if (isStale()) return { ok: true };

  projectPath = srcRoot;
  emitProgress({ stage: 'detecting', message: `Detecting stack at ${srcRoot}...`, percent: 5 });

  const stack = await detectStack(srcRoot);
  if (!stack) {
    const msg = `No detectable stack at ${srcRoot}. Need package.json, requirements.txt, pyproject.toml with FastAPI, or index.html.`;
    emitProgress({ stage: 'error', message: msg });
    return { ok: false, error: msg };
  }
  if (isStale()) return { ok: true };

  emitProgress({
    stage: 'starting',
    message: `Starting ${stack.cmd} ${stack.args.join(' ').replace(/\{port\}/g, String(stack.port))}...`,
    percent: 35,
  });

  let dev: DevServer;
  try {
    dev = await spawnAndAwaitReady(specFromStack(stack, srcRoot), (line) => {
      if (isStale()) return;
      emitToRenderer(IPC.devServer.log, { side: 'dev', line });
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitProgress({ stage: 'error', message: msg });
    return { ok: false, error: msg };
  }
  if (isStale()) {
    try { await dev.kill(); } catch { /* noop */ }
    return { ok: true };
  }
  devServer = dev;
  devServer.onHmrUpdate(() => { lastHmrAtMs = Date.now(); });

  // Main pane
  if (mainWindow) {
    mainPaneView = makeBrowserView('main');
    attachMainPane();
    mainPaneView.webContents.loadURL(dev.url);
  }

  // Mirror window
  createMirrorWindow(dev.url);

  // Edit agent against the source dir directly
  agentSession = startEditAgent(srcRoot);

  appReady = true;
  emitProgress({ stage: 'ready', message: `Running on ${dev.url}`, percent: 100 });
  return { ok: true };
}

async function stopProject(): Promise<void> {
  await teardownActive();
  emitProgress({ stage: 'stopped', message: 'Stopped' });
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
function registerIpc(): void {
  ipcMain.handle(IPC.app.listProjects, async () => scanProjects());
  ipcMain.handle(IPC.app.launchProject, async (_e, payload: { path: string }) => {
    if (!payload?.path) return { ok: false, error: 'no path' };
    return launchProject(payload.path);
  });
  ipcMain.handle(IPC.app.stopProject, async () => {
    await stopProject();
    return { ok: true };
  });

  ipcMain.handle(IPC.app.getState, () => getAppState());

  ipcMain.on(IPC.pickMode.set, (_e, payload: { on: boolean }) => {
    setPickMode(Boolean(payload?.on));
  });

  ipcMain.handle(IPC.history.list, () => historyStore.load(app.getPath('userData')));
  ipcMain.handle(IPC.history.reopen, (_e, payload: { id: string }) => {
    const records = historyStore.load(app.getPath('userData'));
    const rec = records.find((r) => r.id === payload?.id);
    if (!rec) return { ok: false, error: 'not-found' };
    if (!mirrorPaneView || mirrorPaneView.webContents.isDestroyed()) {
      return { ok: false, error: 'mirror-view-unavailable' };
    }
    if (!pickModeOn) setPickMode(true);
    mirrorPaneView.webContents.send(IPC.picker.reopenWith, {
      selector: rec.selector,
      change: rec.change,
    });
    return { ok: true };
  });

  ipcMain.handle(IPC.app.cancelEdit, () => {
    if (!agentSession) return { ok: false, error: 'no-agent' };
    if (!currentInflightEditId) return { ok: false, error: 'no-inflight' };
    agentSession.cancel(currentInflightEditId);
    return { ok: true };
  });

  ipcMain.on(IPC.picker.click, async (event, payload: PickerClickPayload) => {
    try {
      const senderWc = event.sender;
      const view = pickViewForSender(senderWc);
      const wcForShot = view?.webContents ?? senderWc;

      const userData = app.getPath('userData');
      const rec: EditRecord = historyStore.append(userData, {
        selector: payload.selector,
        change: payload.change,
        filesTouched: [],
        status: 'pending',
      });
      editStartTimes.set(rec.id, Date.now());
      emitToRenderer(IPC.history.updated, historyStore.load(userData));
      if (pickModeOn) setPickMode(false);

      let screenshotDataUrl: string | undefined;
      try {
        const shot = await Promise.race<string | null>([
          cdp.screenshotRect(wcForShot, payload.rect),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
        ]);
        if (shot) screenshotDataUrl = shot;
      } catch (err) {
        console.error('[main] screenshotRect failed', err);
      }

      if (agentSession) {
        agentSession.submit({
          selector: payload.selector,
          change: payload.change,
          tag: payload.tag,
          text: payload.text,
          rect: payload.rect,
          paneSide: payload.paneSide,
          screenshotDataUrl,
          editId: rec.id,
        });
      } else {
        console.error('[main] picker click but no edit agent');
      }
    } catch (err) {
      console.error('[main] picker click handler crashed', err);
    }
  });

  ipcMain.on(IPC.picker.cancel, () => {
    /* noop */
  });
}

function pickViewForSender(wc: WebContents): BrowserView | null {
  if (mainPaneView && mainPaneView.webContents === wc) return mainPaneView;
  if (mirrorPaneView && mirrorPaneView.webContents === wc) return mirrorPaneView;
  return null;
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------
app.whenReady().then(async () => {
  loadEnv();
  lifecycle.registerHandlers(() => ({
    agent: agentSession,
    devServer,
  }));
  registerIpc();
  createMainWindow();

  const win0 = mainWindow;
  if (win0) {
    win0.webContents.once('did-finish-load', () => {
      claude.checkClaudeCli().then((problem) => {
        if (!problem) return;
        const payload: AppWarning = { message: problem };
        emitToRenderer(IPC.app.warning, payload);
      }).catch((err) => {
        console.error('[main] claude CLI probe threw', err);
      });
    });
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('window-all-closed', async () => {
  await lifecycle.teardown();
  if (process.platform !== 'darwin') app.quit();
});
