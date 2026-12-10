import type {
  AgentEvent,
  AgentStatus,
  AppState,
  AppWarning,
  DevServerLog,
  EditRecord,
  ProjectInfo,
  SetupProgress,
} from '../types';

declare const app: {
  listProjects(): Promise<ProjectInfo[]>;
  launchProject(p: string): Promise<{ ok: boolean; error?: string }>;
  stopProject(): Promise<{ ok: boolean }>;
  getState(): Promise<AppState>;
  cancelEdit(): Promise<{ ok: boolean; error?: string }>;
  setPickMode(on: boolean): void;
  listHistory(): Promise<EditRecord[]>;
  reopenHistory(id: string): Promise<{ ok: boolean; error?: string }>;
  onSetupProgress(cb: (p: SetupProgress) => void): void;
  onDevServerLog(cb: (l: DevServerLog) => void): void;
  onAgentEvent(cb: (e: AgentEvent) => void): void;
  onAgentStatus(cb: (s: AgentStatus) => void): void;
  onHistoryUpdated(cb: (list: EditRecord[]) => void): void;
  onPickModeChanged(cb: (on: boolean) => void): void;
  onAppWarning(cb: (w: AppWarning) => void): void;
};

const $ = <T extends HTMLElement = HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

const projectLabel    = $('project-label');
const urlDisplay      = $('url-display');
const stopBtn         = $<HTMLButtonElement>('stop-project');
const pickIndicator   = $('pick-indicator');
const historyToggle   = $<HTMLButtonElement>('history-toggle');
const historyPanel    = $('history-panel');
const historyList     = $<HTMLOListElement>('history-list');
const telemetryBar    = $('telemetry-bar');
const telemetryToggle = $<HTMLButtonElement>('telemetry-toggle');
const agentStatusEl   = $('agent-status');
const telemetryLog    = $<HTMLPreElement>('telemetry-log');
const cancelEditBtn   = $<HTMLButtonElement>('cancel-edit');
const appWarningBanner = $('app-warning-banner');
const appWarningText   = $('app-warning-text');
const appWarningDismiss = $<HTMLButtonElement>('app-warning-dismiss');

const projectListEl  = $<HTMLOListElement>('project-list');
const sidebarStatus  = $('sidebar-status');
const sidebarRefresh = $<HTMLButtonElement>('sidebar-refresh');

const MAX_LOG_LINES = 500;
let logLineCount = 0;
let activeProjectPath: string | null = null;

// ── Utilities ───────────────────────────────────────────────────────
function escapeHtml(s: string): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!
  ));
}

function truncate(s: string, n: number): string {
  if (s == null) return '';
  s = String(s);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function logLine(line: string): void {
  if (logLineCount >= MAX_LOG_LINES) {
    const text = telemetryLog.textContent ?? '';
    const idx = text.indexOf('\n', text.length - Math.floor(text.length * 0.8));
    telemetryLog.textContent = idx >= 0 ? text.slice(idx + 1) : '';
    logLineCount = telemetryLog.textContent.split('\n').length - 1;
  }
  telemetryLog.textContent = (telemetryLog.textContent ?? '') + line + '\n';
  logLineCount++;
  if (!telemetryLog.classList.contains('hidden')) {
    telemetryLog.scrollTop = telemetryLog.scrollHeight;
  }
}

function applyState(state: AppState): void {
  activeProjectPath = state.projectPath;
  if (state.projectPath) {
    const base = state.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? state.projectPath;
    projectLabel.textContent = base;
    projectLabel.title = state.projectPath;
  } else {
    projectLabel.textContent = 'No project running';
    projectLabel.title = '';
  }
  urlDisplay.textContent = state.url ?? '—';
  urlDisplay.title = state.url ?? '';
  stopBtn.disabled = !state.ready;
  // Re-render the project list so the active highlight tracks state.
  renderProjectListHighlight();
}

// ── Sidebar (project list) ─────────────────────────────────────────
let cachedProjects: ProjectInfo[] = [];

function renderProjects(list: ProjectInfo[]): void {
  cachedProjects = list;
  projectListEl.innerHTML = '';
  if (list.length === 0) {
    sidebarStatus.textContent = 'No projects detected.';
    return;
  }
  for (const p of list) {
    const li = document.createElement('li');
    li.dataset.path = p.path;
    if (!p.launchable) li.classList.add('unlaunchable');
    if (p.path === activeProjectPath) li.classList.add('active');
    li.innerHTML = `
      <span class="proj-name">${escapeHtml(p.name)}</span>
      <span class="proj-stack">${escapeHtml(p.launchable ? p.stack : 'no stack detected')}</span>
    `;
    if (p.launchable) {
      li.addEventListener('click', () => { void launch(p); });
    }
    projectListEl.appendChild(li);
  }
  sidebarStatus.textContent = `${list.filter((p) => p.launchable).length} launchable / ${list.length} total`;
}

function renderProjectListHighlight(): void {
  for (const li of Array.from(projectListEl.querySelectorAll('li'))) {
    li.classList.toggle('active', (li as HTMLElement).dataset.path === activeProjectPath);
  }
}

async function refreshProjects(): Promise<void> {
  sidebarStatus.textContent = 'Scanning…';
  try {
    const list = await app.listProjects();
    renderProjects(list);
  } catch (err: unknown) {
    sidebarStatus.textContent = `Scan failed: ${err instanceof Error ? err.message : err}`;
  }
}

async function launch(p: ProjectInfo): Promise<void> {
  sidebarStatus.textContent = `Launching ${p.name}…`;
  try {
    const res = await app.launchProject(p.path);
    if (!res?.ok) {
      sidebarStatus.textContent = `Launch failed: ${res?.error ?? 'unknown'}`;
      logLine(`[launch] failed: ${res?.error ?? 'unknown'}`);
    }
  } catch (err: unknown) {
    sidebarStatus.textContent = `Launch error: ${err instanceof Error ? err.message : err}`;
    logLine(`[launch] error: ${err instanceof Error ? err.message : err}`);
  }
}

sidebarRefresh.addEventListener('click', () => { void refreshProjects(); });

// ── Stop button ────────────────────────────────────────────────────
stopBtn.addEventListener('click', async () => {
  stopBtn.disabled = true;
  try { await app.stopProject(); }
  catch (err: unknown) { logLine(`[stop] ${err instanceof Error ? err.message : err}`); }
  finally { stopBtn.disabled = false; }
});

// ── History panel ───────────────────────────────────────────────────
function renderHistory(list: EditRecord[]): void {
  historyList.innerHTML = '';
  const sorted = [...list].sort((a, b) => b.ts - a.ts);
  for (const rec of sorted) {
    const li = document.createElement('li');
    li.className = 'hist-item';
    li.dataset.id = rec.id;
    li.innerHTML = `
      <span class="hist-sel">${escapeHtml(truncate(rec.selector, 60))}</span>
      <span class="hist-badge ${escapeHtml(rec.status)}">${escapeHtml(rec.status)}</span>
      <span class="hist-change">${escapeHtml(truncate(rec.change, 160))}</span>
    `;
    li.addEventListener('click', () => {
      app.reopenHistory(rec.id).then((res) => {
        if (!res?.ok) logLine(`[history] reopen: ${res?.error ?? 'failed'}`);
      }).catch((err: unknown) => {
        logLine(`[history] reopen failed: ${err instanceof Error ? err.message : err}`);
      });
    });
    historyList.appendChild(li);
  }
}

historyToggle.addEventListener('click', async () => {
  const isCollapsed = historyPanel.classList.toggle('collapsed');
  if (!isCollapsed) {
    try { renderHistory(await app.listHistory()); }
    catch (err: unknown) {
      logLine(`[history] list failed: ${err instanceof Error ? err.message : err}`);
    }
  }
});

app.onHistoryUpdated((list) => { renderHistory(list); });

// ── Telemetry bar ───────────────────────────────────────────────────
telemetryToggle.addEventListener('click', () => {
  const expanded = telemetryBar.classList.toggle('expanded');
  telemetryLog.classList.toggle('hidden', !expanded);
  if (expanded) telemetryLog.scrollTop = telemetryLog.scrollHeight;
});

// ── Setup progress ──────────────────────────────────────────────────
app.onSetupProgress((p) => {
  const line = `[setup ${p.stage}] ${p.message}${typeof p.percent === 'number' ? ` (${p.percent}%)` : ''}`;
  logLine(line);
  sidebarStatus.textContent = p.stage === 'ready' ? `Running: ${p.message}` : `${p.stage}: ${p.message}`;
  if (p.stage === 'ready' || p.stage === 'stopped' || p.stage === 'error') {
    app.getState().then(applyState).catch((err: unknown) => {
      logLine(`[setup] getState failed: ${err instanceof Error ? err.message : err}`);
    });
  }
});

// ── Agent status ────────────────────────────────────────────────────
const STATUS_CLASSES = ['thinking', 'searching', 'editing', 'done', 'error', 'cancelled', 'dim'] as const;
const INFLIGHT_STATES = new Set<AgentStatus['state']>(['thinking', 'searching', 'editing']);

app.onAgentStatus((s) => {
  const label = s.detail ? `${s.state} — ${s.detail}` : s.state;
  agentStatusEl.textContent = label;
  agentStatusEl.classList.remove(...STATUS_CLASSES);
  if (s.state === 'idle') agentStatusEl.classList.add('dim');
  else agentStatusEl.classList.add(s.state);
  cancelEditBtn.classList.toggle('hidden', !INFLIGHT_STATES.has(s.state));
  logLine(`[agent ${s.state}]${s.detail ? ` ${s.detail}` : ''}`);
});

cancelEditBtn.addEventListener('click', () => {
  cancelEditBtn.disabled = true;
  app.cancelEdit().then((res) => {
    if (!res?.ok) logLine(`[cancel] ${res?.error ?? 'failed'}`);
  }).catch((err: unknown) => {
    logLine(`[cancel] error: ${err instanceof Error ? err.message : err}`);
  }).finally(() => { cancelEditBtn.disabled = false; });
});

app.onAgentEvent(() => { /* full event stream available; no UI use today */ });

app.onDevServerLog((l) => { logLine(`[${l.side}] ${l.line}`); });

app.onAppWarning((w) => {
  appWarningText.textContent = w.message;
  appWarningBanner.classList.remove('hidden');
});
appWarningDismiss.addEventListener('click', () => {
  appWarningBanner.classList.add('hidden');
});

// ── Pick-mode indicator ─────────────────────────────────────────────
let pickModeOn = false;
app.onPickModeChanged((on) => {
  pickModeOn = on;
  pickIndicator.textContent = `pick: ${on ? 'on' : 'off'}`;
  pickIndicator.classList.toggle('on', on);
  pickIndicator.classList.toggle('dim', !on);
});
function togglePickMode(): void { app.setPickMode(!pickModeOn); }
pickIndicator.addEventListener('click', togglePickMode);
pickIndicator.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePickMode(); }
});

// ── Init ────────────────────────────────────────────────────────────
(async function init(): Promise<void> {
  try {
    const state = await app.getState();
    applyState(state);
  } catch (err: unknown) {
    logLine(`[init] getState failed: ${err instanceof Error ? err.message : err}`);
  }
  await refreshProjects();
})();
