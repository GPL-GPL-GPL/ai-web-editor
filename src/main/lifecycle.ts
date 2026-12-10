// Single source of truth for "stop everything." Dev server (npm wrapper
// with grandchildren), the long-running claude subprocess, and the CDP
// debugger all need teardown on every exit path. Wiring it once here means
// index.ts and the signal handlers all funnel through the same code.

import * as cdp from './cdp';
import type { DevServer } from '../types';
import type { AgentSession } from './claude-agent';

export interface Resources {
  agent: AgentSession | null;
  devServer: DevServer | null;
}

let registered = false;
let getResources: (() => Resources) | null = null;
let teardownPromise: Promise<void> | null = null;

export function registerHandlers(getter: () => Resources): void {
  getResources = getter;
  if (registered) return;
  registered = true;

  process.on('uncaughtException', (err) => {
    console.error('[lifecycle] uncaughtException:', err);
    teardown().finally(() => process.exit(1));
  });
  process.on('unhandledRejection', (err) => {
    console.error('[lifecycle] unhandledRejection:', err);
  });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      console.log('[lifecycle] received', sig);
      teardown().finally(() => process.exit(0));
    });
  }
}

export async function teardown(): Promise<void> {
  if (teardownPromise) return teardownPromise;
  teardownPromise = (async () => {
    if (!getResources) return;
    const r = getResources();
    try { r.agent?.end(); } catch (err) { console.error('[lifecycle] agent end:', err); }
    try { await r.devServer?.kill(); } catch (err) { console.error('[lifecycle] dev kill:', err); }
    try { cdp.detachAll(); } catch (err) { console.error('[lifecycle] cdp detach:', err); }
  })();
  return teardownPromise;
}
