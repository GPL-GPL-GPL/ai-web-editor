// Spawns the user's installed `claude` CLI as a long-lived subprocess for
// the per-edit flow. The picker hands off a CSS selector + a "change"
// description; we wrap that as an [edit-request] message and let the CLI
// edit files in the project source directory.
//
// Auth comes from the CLI's logged-in session (Claude.ai subscription via
// OAuth, or ANTHROPIC_API_KEY if set in the editor's .env).
//
// Concurrency model: turn-based, one edit in flight at a time, queued
// submits drain on `result`. cancel() SIGTERMs and respawns.

import { spawn, ChildProcess } from 'child_process';
import type {
  AgentAssistantEvent,
  AgentEvent,
  AgentMessageContentBlock,
  AgentStatus,
  AgentToolUseBlock,
} from '../types';

export interface EditPayload {
  selector: string;
  change: string;
  tag: string;
  text: string;
  rect: { x: number; y: number; width: number; height: number };
  paneSide: 'main' | 'mirror';
  screenshotDataUrl?: string;
  editId: string;
}

export interface AgentSession {
  submit(payload: EditPayload): void;
  cancel(editId: string): void;
  end(): void;
}

interface InflightMeta {
  change: string;
  filesTouched: Set<string>;
  sawAssistant: boolean;
  sawEdit: boolean;
}

const SYSTEM_PROMPT =
  'You edit files in the user\'s webapp source directory. Each user message is one [edit-request]: a CSS selector, a change description, optional screenshot. Find the source via Grep on classes/IDs/text, make the minimal edit, write without confirmation. Class names that look hashed (e.g. Hero_title__abc123) are CSS-Modules outputs — prefer the unhashed prefix or the truncated text content over the full hashed class. One edit = one minimal change. No commentary in code.';

const ALLOWED_TOOLS = 'Read,Edit,Write,Grep,Glob';

function truncate(s: string, n: number): string {
  if (!s) return '';
  return s.length <= n ? s : s.slice(0, n);
}

function stripDataUrl(dataUrl: string): { mediaType: string; data: string } {
  const m = /^data:([^;]+);base64,(.+)$/i.exec(dataUrl);
  if (m) return { mediaType: m[1], data: m[2] };
  return { mediaType: 'image/png', data: dataUrl };
}

function buildHeaderText(p: EditPayload): string {
  const r = p.rect;
  return [
    '[edit-request]',
    `selector: ${p.selector}`,
    `change: ${p.change}`,
    `tag: ${p.tag}`,
    `text: "${truncate(p.text || '', 120)}"`,
    `rect: ${Math.round(r.width)}x${Math.round(r.height)} at (${Math.round(r.x)},${Math.round(r.y)})`,
    `pane: ${p.paneSide}`,
    `editId: ${p.editId}`,
  ].join('\n');
}

function buildMessageContent(p: EditPayload): string | unknown[] {
  const header = buildHeaderText(p);
  if (!p.screenshotDataUrl) return header;
  const { mediaType, data } = stripDataUrl(p.screenshotDataUrl);
  return [
    { type: 'text', text: header },
    { type: 'image', source: { type: 'base64', media_type: mediaType, data } },
  ];
}

// Node 18.20.2+ refuses to spawn .bat/.cmd without shell:true (CVE-2024-27980).
function quoteForCmd(s: string): string {
  if (s === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return '"' + s.replace(/"/g, '\\"') + '"';
}

const CLAUDE_ARGS = [
  '-p',
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--verbose',
  '--system-prompt', SYSTEM_PROMPT,
  '--allowedTools', ALLOWED_TOOLS,
  '--permission-mode', 'acceptEdits',
  '--setting-sources', 'project',
];

export function checkClaudeCli(): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const isWin = process.platform === 'win32';
    let proc;
    try {
      if (isWin) {
        proc = spawn('claude.cmd --version', [], { shell: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } else {
        proc = spawn('claude', ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
      }
    } catch (err) {
      resolve(`claude CLI not runnable: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const timer = setTimeout(() => {
      try { proc.kill('SIGTERM'); } catch { /* noop */ }
      resolve('claude CLI probe timed out (5s).');
    }, 5000);
    timer.unref();
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve(`claude CLI not found on PATH: ${err.message}. Install: npm i -g @anthropic-ai/claude-code`);
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(null);
      else resolve(`claude CLI exited with code ${code} during --version probe.`);
    });
  });
}

export function startSession(opts: {
  cwd: string;
  onEvent: (event: AgentEvent) => void;
  onStatus: (status: AgentStatus) => void;
}): AgentSession {
  const { cwd, onEvent, onStatus } = opts;

  const inflight = new Map<string, InflightMeta>();
  const queue: EditPayload[] = [];
  let currentEditId: string | null = null;
  let child: ChildProcess | null = null;
  let respawning = false;
  let ended = false;

  function emitStatus(status: AgentStatus): void {
    try { onStatus(status); }
    catch (err) { console.error('[claude-agent] onStatus threw:', err); }
  }

  function describeToolInput(name: string | undefined, input: AgentToolUseBlock['input']): string {
    if (!input) return name ?? '?';
    if (typeof input.pattern === 'string') return `${name}(${truncate(input.pattern, 60)})`;
    if (typeof input.file_path === 'string') return `${name}(${truncate(input.file_path, 60)})`;
    if (typeof input.path === 'string') return `${name}(${truncate(input.path, 60)})`;
    return name ?? '?';
  }

  function handleEvent(event: AgentEvent): void {
    try { onEvent(event); }
    catch (err) { console.error('[claude-agent] onEvent threw:', err); }

    const type = event.type;

    if (type === 'system') {
      if (!currentEditId && inflight.size === 0) emitStatus({ state: 'idle' });
      return;
    }

    if (type === 'assistant') {
      const editId = currentEditId ?? undefined;
      if (!editId) return;
      const meta = inflight.get(editId);
      const change = meta?.change;
      if (meta && !meta.sawAssistant) {
        meta.sawAssistant = true;
        emitStatus({ state: 'thinking', editId, change });
      }
      const ae = event as AgentAssistantEvent;
      const content: AgentMessageContentBlock[] | undefined = ae.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type !== 'tool_use') continue;
          const tu = block as AgentToolUseBlock;
          const name = tu.name;
          const input = tu.input;
          if (name === 'Edit' || name === 'Write') {
            const filePath = typeof input?.file_path === 'string' ? input.file_path : undefined;
            if (filePath && meta) meta.filesTouched.add(filePath);
            if (meta) meta.sawEdit = true;
            emitStatus({
              state: 'editing',
              detail: filePath,
              filesTouched: meta ? Array.from(meta.filesTouched) : undefined,
              editId,
              change,
            });
          } else if (name === 'Read' || name === 'Grep' || name === 'Glob') {
            emitStatus({ state: 'searching', detail: describeToolInput(name, input), editId, change });
          }
        }
      }
      return;
    }

    if (type === 'result') {
      const editId = currentEditId ?? undefined;
      if (!editId) return;
      const meta = inflight.get(editId);
      const filesTouched = meta ? Array.from(meta.filesTouched) : [];
      const change = meta?.change;
      emitStatus({ state: 'done', filesTouched, editId, change });
      inflight.delete(editId);
      currentEditId = null;
      emitStatus({ state: 'idle' });
      drainQueue();
      return;
    }
  }

  function spawnChild(): ChildProcess {
    let proc: ChildProcess;
    if (process.platform === 'win32') {
      const cmdLine = ['claude.cmd', ...CLAUDE_ARGS.map(quoteForCmd)].join(' ');
      proc = spawn(cmdLine, [], { cwd, stdio: ['pipe', 'pipe', 'pipe'], shell: true });
    } else {
      proc = spawn('claude', CLAUDE_ARGS, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    }

    proc.on('error', (err: NodeJS.ErrnoException) => {
      const msg = String(err?.message ?? err);
      console.error('[claude-agent] claude process error:', msg);
      emitStatus({ state: 'error', detail: msg, editId: currentEditId ?? undefined });
    });

    proc.on('exit', (code, signal) => {
      if (ended) return;
      if (respawning) return;
      if (code !== 0 && code !== null) {
        const msg = `claude exited unexpectedly (code ${code}${signal ? `, signal ${signal}` : ''})`;
        console.error('[claude-agent]', msg);
        emitStatus({ state: 'error', detail: msg, editId: currentEditId ?? undefined });
      }
    });

    let stdoutBuf = '';
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      let nl: number;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); }
        catch { console.error('[claude-agent] invalid JSON from claude:', line.slice(0, 200)); continue; }
        if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
          console.error('[claude-agent] event missing string `type`:', line.slice(0, 200));
          continue;
        }
        handleEvent(parsed as AgentEvent);
      }
    });

    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      console.error('[claude]', chunk.replace(/\s+$/, ''));
    });

    return proc;
  }

  function writeToChild(payload: EditPayload): void {
    if (!child || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      const msg = 'claude stdin not writable; dropping edit ' + payload.editId;
      console.error('[claude-agent]', msg);
      emitStatus({ state: 'error', detail: msg, editId: payload.editId, change: payload.change });
      inflight.delete(payload.editId);
      currentEditId = null;
      drainQueue();
      return;
    }
    const wire = {
      type: 'user',
      message: { role: 'user', content: buildMessageContent(payload) },
      parent_tool_use_id: null,
      session_id: 'ai-web-editor',
    };
    child.stdin.write(JSON.stringify(wire) + '\n');
  }

  function drainQueue(): void {
    if (ended) return;
    if (respawning) return;
    if (currentEditId) return;
    const next = queue.shift();
    if (!next) return;
    inflight.set(next.editId, {
      change: next.change,
      filesTouched: new Set<string>(),
      sawAssistant: false,
      sawEdit: false,
    });
    currentEditId = next.editId;
    writeToChild(next);
  }

  try {
    child = spawnChild();
  } catch (err: unknown) {
    const msg = String(err instanceof Error ? err.message : err);
    console.error('[claude-agent] failed to spawn claude:', msg);
    emitStatus({ state: 'error', detail: msg });
    return { submit() {}, cancel() {}, end() {} };
  }

  return {
    submit(payload: EditPayload): void {
      if (ended) return;
      queue.push(payload);
      drainQueue();
    },

    cancel(editId: string): void {
      if (ended) return;
      if (currentEditId !== editId) return;
      const meta = inflight.get(editId);
      const change = meta?.change;
      emitStatus({ state: 'cancelled', editId, change });
      inflight.delete(editId);
      currentEditId = null;

      respawning = true;
      const dying = child;
      child = null;
      try { dying?.stdin?.end(); } catch { /* noop */ }
      try { dying?.kill('SIGTERM'); } catch { /* noop */ }

      const onExit = (): void => {
        respawning = false;
        try { child = spawnChild(); }
        catch (err: unknown) {
          const msg = String(err instanceof Error ? err.message : err);
          console.error('[claude-agent] respawn failed:', msg);
          emitStatus({ state: 'error', detail: msg });
          return;
        }
        emitStatus({ state: 'idle' });
        drainQueue();
      };

      if (dying && dying.exitCode === null && dying.signalCode === null) {
        dying.once('exit', onExit);
        setTimeout(() => {
          if (dying.exitCode === null && dying.signalCode === null) {
            try { dying.kill('SIGKILL'); } catch { /* noop */ }
          }
        }, 1500).unref();
      } else {
        onExit();
      }
    },

    end(): void {
      ended = true;
      queue.length = 0;
      inflight.clear();
      currentEditId = null;
      const dying = child;
      child = null;
      try { dying?.stdin?.end(); } catch { /* noop */ }
      setTimeout(() => {
        if (dying && !dying.killed && dying.exitCode === null) {
          try { dying.kill('SIGTERM'); } catch { /* noop */ }
        }
      }, 500).unref();
    },
  };
}
