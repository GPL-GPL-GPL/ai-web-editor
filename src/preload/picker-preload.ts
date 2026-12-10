// Runs in EACH BrowserView's isolated world for every page navigation.
// Two responsibilities:
//   1) Expose the `__aiwebeditor` bridge + paneSide to the page main world.
//   2) Inject `selector.js` and `overlay.js` (in that order) into main world.
//
// `paneSide` flow:
//   main process (Lane 2B orchestrator) creates each BrowserView with
//     webPreferences.additionalArguments: ['--ai-pane-side=original' | 'fork']
//   → preload reads it from process.argv
//   → preload exposes it as window.__aiwebeditor_paneSide
//   → overlay.js (running in main world) reads that global to label/route picks.

import { contextBridge, ipcRenderer } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { IPC } from '../types';

// ---- Resolve which pane this view represents ----
const PANE_FLAG = '--ai-pane-side=';
const paneArg = process.argv.find((a) => a.startsWith(PANE_FLAG));
const paneSide: 'original' | 'fork' =
  paneArg && paneArg.slice(PANE_FLAG.length) === 'fork' ? 'fork' : 'original';

// ---- Expose bridges to page main world ----
contextBridge.exposeInMainWorld('__aiwebeditor', {
  click: (payload: any): void => {
    ipcRenderer.send(IPC.picker.click, payload);
  },
  cancel: (): void => {
    ipcRenderer.send(IPC.picker.cancel);
  },
  onSetPickMode: (cb: (on: boolean) => void): void => {
    ipcRenderer.on(IPC.picker.setPickMode, (_e, on: boolean) => cb(on));
  },
  onReopenWith: (cb: (payload: { selector: string; change: string }) => void): void => {
    ipcRenderer.on(IPC.picker.reopenWith, (_e, payload: { selector: string; change: string }) => cb(payload));
  },
});

contextBridge.exposeInMainWorld('__aiwebeditor_paneSide', paneSide);

// ---- Read picker scripts from disk once, inject on every load ----
// From dist/preload/picker-preload.js, the picker bundles live next door at
// dist/picker/{selector,overlay}.js. Source is cached in module scope so
// re-injection on navigation doesn't re-touch disk.
const SELECTOR_PATH = path.join(__dirname, '..', 'picker', 'selector.js');
const OVERLAY_PATH = path.join(__dirname, '..', 'picker', 'overlay.js');

let selectorSrc: string | null = null;
let overlaySrc: string | null = null;

function loadSources(): void {
  if (selectorSrc === null) {
    try {
      selectorSrc = fs.readFileSync(SELECTOR_PATH, 'utf8');
    } catch (err) {
      console.error('[ai-web-editor] failed to read selector.js', err);
      selectorSrc = '';
    }
  }
  if (overlaySrc === null) {
    try {
      overlaySrc = fs.readFileSync(OVERLAY_PATH, 'utf8');
    } catch (err) {
      console.error('[ai-web-editor] failed to read overlay.js', err);
      overlaySrc = '';
    }
  }
}

function inject(): void {
  try {
    loadSources();
    const root = document.documentElement || document.head || document.body;
    if (!root) return;

    if (selectorSrc) {
      const s1 = document.createElement('script');
      s1.textContent = selectorSrc;
      root.appendChild(s1);
      s1.remove();
    }
    if (overlaySrc) {
      const s2 = document.createElement('script');
      s2.textContent = overlaySrc;
      root.appendChild(s2);
      s2.remove();
    }
  } catch (err) {
    console.error('[ai-web-editor] picker injection failed', err);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', inject, { once: true });
} else {
  inject();
}
