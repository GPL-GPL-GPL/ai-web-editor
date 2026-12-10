// Chrome DevTools Protocol wrapper. Attached per-BrowserView's webContents
// so we can pull richer inspect data than getComputedStyle alone: matched
// style rules with origin/!important, accessibility tree, and screenshots
// with precise device-pixel clip rects in DOCUMENT coordinates.

import { WebContents } from 'electron';

const attached = new Set<WebContents>();

export function attach(wc: WebContents): void {
  if (attached.has(wc)) return;
  try {
    wc.debugger.attach('1.3');
  } catch (err: any) {
    // 'Another debugger is already attached' is benign — DevTools may be
    // open. We just lose the rich CDP path; screenshots fall back fine.
    console.error('[cdp] attach failed:', err?.message ?? err);
    return;
  }
  attached.add(wc);

  wc.once('destroyed', () => {
    attached.delete(wc);
  });

  wc.debugger.sendCommand('DOM.enable');
  wc.debugger.sendCommand('CSS.enable');
  wc.debugger.sendCommand('Page.enable');
}

async function send<T = any>(wc: WebContents, method: string, params: any = {}): Promise<T> {
  if (!attached.has(wc)) attach(wc);
  return wc.debugger.sendCommand(method, params) as Promise<T>;
}

export async function inspectBySelector(
  wc: WebContents,
  selector: string,
): Promise<{
  matchedStyles?: any;
  accessibility?: any;
  boxModel?: any;
} | null> {
  try {
    const { root } = await send<{ root: { nodeId: number } }>(wc, 'DOM.getDocument', { depth: -1 });
    const { nodeId } = await send<{ nodeId: number }>(wc, 'DOM.querySelector', {
      nodeId: root.nodeId,
      selector,
    });
    if (!nodeId) return null;

    const [matched, ax, box] = await Promise.allSettled([
      send(wc, 'CSS.getMatchedStylesForNode', { nodeId }),
      send(wc, 'Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false }),
      send(wc, 'DOM.getBoxModel', { nodeId }),
    ]);

    return {
      matchedStyles: matched.status === 'fulfilled' ? matched.value : undefined,
      accessibility: ax.status === 'fulfilled' ? ax.value : undefined,
      boxModel: box.status === 'fulfilled' ? box.value : undefined,
    };
  } catch (err) {
    console.error('[cdp] inspectBySelector failed', err);
    return null;
  }
}

/**
 * Capture a screenshot of a region of the page.
 *
 * @param rect  Rectangle in DOCUMENT coordinates (i.e. already includes any
 *              scroll offset). Callers from picker overlay must add
 *              window.scrollX/scrollY to getBoundingClientRect output before
 *              calling this — `Page.captureScreenshot` with
 *              `captureBeyondViewport: true` interprets `clip` in document
 *              space, not viewport space.
 */
export async function screenshotRect(
  wc: WebContents,
  rect: { x: number; y: number; width: number; height: number },
  pad = 20,
): Promise<string | null> {
  try {
    const clip = {
      x: Math.max(0, rect.x - pad),
      y: Math.max(0, rect.y - pad),
      width: rect.width + pad * 2,
      height: rect.height + pad * 2,
      scale: 1,
    };
    const result = await send<{ data: string }>(wc, 'Page.captureScreenshot', {
      format: 'png',
      clip,
      captureBeyondViewport: true,
    });
    return result.data ? `data:image/png;base64,${result.data}` : null;
  } catch (err) {
    console.error('[cdp] screenshotRect failed', err);
    return null;
  }
}

export async function screenshotFullPage(wc: WebContents): Promise<string | null> {
  try {
    const result = await send<{ data: string }>(wc, 'Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
    });
    return result.data ? `data:image/png;base64,${result.data}` : null;
  } catch (err) {
    console.error('[cdp] screenshotFullPage failed', err);
    return null;
  }
}

export function detachAll(): void {
  for (const wc of attached) {
    try { wc.debugger.detach(); } catch { /* ignore */ }
  }
  attached.clear();
}
