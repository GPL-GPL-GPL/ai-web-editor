// Generic dev-server lifecycle. Caller hands in a SpawnSpec; this module
// spawns it, watches stdout for the configured ready signal (regex and/or
// TCP probe), surfaces HMR updates, and tree-kills the process on shutdown.
// Nothing stack-specific lives here.

import { spawn, exec, ChildProcess } from 'child_process';
import { Readable } from 'stream';
import * as net from 'net';
import * as os from 'os';
import type { DevServer, SpawnSpec } from '../types';

// Line-buffer a child-process stream and forward each complete line. Strips
// trailing \r so Windows CRLF lines come through clean.
function streamLines(stream: Readable, onLine: (line: string) => void): void {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.length > 0) onLine(line);
    }
  });
}

const READY_TIMEOUT_MS = 30_000;
const SIGTERM_GRACE_MS = 3_000;
const HMR_COALESCE_MS = 200;
const TCP_PROBE_INTERVAL_MS = 250;
const TCP_CONNECT_TIMEOUT_MS = 500;
// In 'either' mode, give the configured regex a brief window to fire after
// the TCP probe succeeds. Some frameworks (uvicorn with a lifespan, etc.)
// bind the listening socket before app startup completes, so the regex
// signal is the more accurate "ready to serve" indicator. fireReady is
// idempotent, so an earlier regex match still wins.
const EITHER_TCP_GRACE_MS = 300;

export async function spawnAndAwaitReady(
  spec: SpawnSpec,
  onLog: (line: string) => void,
): Promise<DevServer> {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(spec.env ?? {}) };

  // shell:true keeps our quoting consistent across platforms and lets PATHEXT
  // resolve .cmd/.bat wrappers on Windows; windowsHide suppresses a stray
  // console flash for child windows.
  const child: ChildProcess = spawn(spec.cmd, spec.args, {
    cwd: spec.cwd,
    shell: true,
    env,
    windowsHide: true,
  });

  const pid = child.pid;
  if (typeof pid !== 'number') {
    throw new Error(`dev server (dev) failed to spawn: no pid assigned`);
  }

  // ---- HMR signal ----
  const hmrCallbacks: Array<() => void> = [];
  let hmrCoalesceTimer: NodeJS.Timeout | null = null;
  const fireHmr = (): void => {
    if (hmrCoalesceTimer) return;
    hmrCoalesceTimer = setTimeout(() => {
      hmrCoalesceTimer = null;
      for (const cb of hmrCallbacks) {
        try { cb(); } catch (err) { console.error('[dev-server] hmr cb threw:', err); }
      }
    }, HMR_COALESCE_MS);
  };

  // ---- Ready detection ----
  let readyResolved = false;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });

  // Used to abort the TCP probe loop the moment ready fires (or we time out).
  const readyAbort = new AbortController();

  const fireReady = (): void => {
    if (readyResolved) return;
    readyResolved = true;
    readyAbort.abort();
    clearTimeout(readyTimer);
    resolveReady();
  };

  const handleLine = (line: string): void => {
    onLog(line);
    if (!readyResolved && spec.ready.kind !== 'tcp') {
      const pattern = (spec.ready as { pattern: RegExp }).pattern;
      if (pattern.test(line)) fireReady();
    }
    if (readyResolved && spec.hmrPattern && spec.hmrPattern.test(line)) {
      fireHmr();
    }
  };

  if (child.stdout) streamLines(child.stdout, handleLine);
  if (child.stderr) streamLines(child.stderr, handleLine);

  // TCP probing: always for 'tcp', concurrent for 'either'.
  if (spec.ready.kind === 'tcp' || spec.ready.kind === 'either') {
    const onTcpReady = (): void => {
      if (spec.ready.kind === 'tcp') {
        fireReady();
      } else {
        // 'either': wait briefly for the regex to fire (some frameworks
        // bind their socket before app startup completes). If regex fires
        // during the grace window, fireReady's idempotency handles it.
        setTimeout(fireReady, EITHER_TCP_GRACE_MS);
      }
    };
    void probePortBoth(spec.port, readyAbort.signal).then(
      onTcpReady,
      () => { /* aborted (ready fired some other way) — expected; swallow */ },
    );
  }

  const timeoutMs = spec.ready.timeoutMs ?? READY_TIMEOUT_MS;
  const readyTimer = setTimeout(() => {
    if (!readyResolved) {
      readyResolved = true;
      readyAbort.abort();
      onLog(`[dev-server] ready timeout — assuming up`);
      resolveReady();
    }
  }, timeoutMs);

  child.on('exit', (code) => {
    if (!readyResolved) {
      readyResolved = true;
      readyAbort.abort();
      clearTimeout(readyTimer);
      rejectReady(new Error(`dev server (dev) exited with code ${code} before ready`));
    }
  });
  child.on('error', (err) => {
    if (!readyResolved) {
      readyResolved = true;
      readyAbort.abort();
      clearTimeout(readyTimer);
      rejectReady(err);
    }
  });

  await readyPromise;

  const url = `http://localhost:${spec.port}/`;

  const kill = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (os.platform() === 'win32') {
      // Wrappers (npm.cmd, .venv\Scripts\uvicorn.exe) spawn grandchildren that
      // SIGTERM doesn't reach. taskkill /T walks the tree from our pid and
      // /F ensures it actually stops.
      await new Promise<void>((res) => {
        exec(`taskkill /F /T /PID ${pid}`, () => res());
      });
    } else {
      child.kill('SIGTERM');
      await new Promise<void>((res) => {
        const t = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
          res();
        }, SIGTERM_GRACE_MS);
        child.once('exit', () => {
          clearTimeout(t);
          res();
        });
      });
    }
  };

  return {
    url,
    pid,
    kill,
    onHmrUpdate(cb: () => void): void {
      hmrCallbacks.push(cb);
    },
  };
}

// ---------------------------------------------------------------------------
// TCP readiness probe. Hits 127.0.0.1 and ::1 in parallel; first connect wins.
// Loops with a small interval until aborted (ready fired by another path).
// ---------------------------------------------------------------------------

function probePortBoth(port: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    void probePortLoop(port, '127.0.0.1', signal).then(
      () => settle(() => resolve()),
      () => { /* ignore — other host may still succeed */ },
    );
    void probePortLoop(port, '::1', signal).then(
      () => settle(() => resolve()),
      () => { /* ignore */ },
    );
    signal.addEventListener('abort', () => {
      settle(() => reject(new Error('aborted')));
    });
  });
}

async function probePortLoop(port: number, host: string, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      await tryConnect(port, host, TCP_CONNECT_TIMEOUT_MS);
      return;
    } catch {
      try {
        await sleepCancellable(TCP_PROBE_INTERVAL_MS, signal);
      } catch {
        return;
      }
    }
  }
}

function tryConnect(port: number, host: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timeout'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve();
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sleepCancellable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    }, { once: true });
  });
}
