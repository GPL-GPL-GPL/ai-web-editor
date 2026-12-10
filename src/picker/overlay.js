// AI Web Editor — pick-mode overlay (page main world)
// Injected by the picker preload. Idempotent. Plain JS, no build step.
(function () {
  if (window.__aiwebeditor_overlay) return;
  window.__aiwebeditor_overlay = true;

  var OVERLAY_Z = 2147483647;

  var paneSide = window.__aiwebeditor_paneSide || 'original';
  // Original = amber (read-only baseline). Fork = blue (mutable target).
  var PANE_COLOR = paneSide === 'original' ? '#d8a13c' : '#4a8af4';

  var outline = null;
  var paneBorder = null;
  var paneBadge = null;
  var form = null;
  var textarea = null;
  var sendBtn = null;
  var cancelBtn = null;
  var formBadge = null;

  var enabled = false;
  var formOpen = false;
  var pendingPayload = null;

  // rAF-throttled mousemove: latch the latest event, recompute on next frame.
  var rafPending = false;
  var lastMoveX = 0;
  var lastMoveY = 0;

  function isOurNode(node) {
    while (node) {
      if (node.dataset && node.dataset.aiwebeditor === 'overlay') return true;
      node = node.parentNode;
    }
    return false;
  }

  function pickElementAt(x, y, ev) {
    // Prefer event.composedPath()[0] when available — it pierces open shadow
    // roots and gives the actual interactive target instead of the shadow
    // host. Fall back to elementFromPoint for synthetic / non-event calls.
    var el = null;
    if (ev && typeof ev.composedPath === 'function') {
      var path = ev.composedPath();
      for (var i = 0; i < path.length; i++) {
        var n = path[i];
        if (n && n.nodeType === 1 && !isOurNode(n)) {
          el = n;
          break;
        }
      }
    }
    if (!el) {
      el = document.elementFromPoint(x, y);
      if (el && isOurNode(el)) el = null;
    }
    return el;
  }

  function positionOutline(rect) {
    if (!outline) return;
    outline.style.display = 'block';
    outline.style.left = rect.left + 'px';
    outline.style.top = rect.top + 'px';
    outline.style.width = rect.width + 'px';
    outline.style.height = rect.height + 'px';
  }

  function hideOutline() {
    if (outline) outline.style.display = 'none';
  }

  function buildOutline() {
    var d = document.createElement('div');
    d.dataset.aiwebeditor = 'overlay';
    var s = d.style;
    s.position = 'fixed';
    s.pointerEvents = 'none';
    s.border = '2px solid ' + PANE_COLOR;
    s.boxSizing = 'border-box';
    s.boxShadow = '0 0 0 9999px rgba(0,0,0,0.18)';
    s.zIndex = String(OVERLAY_Z);
    s.transition = 'all 80ms ease-out';
    s.display = 'none';
    s.left = '0px';
    s.top = '0px';
    s.width = '0px';
    s.height = '0px';
    s.margin = '0';
    s.padding = '0';
    s.background = 'transparent';
    return d;
  }

  function buildPaneCue() {
    // A thin border on the inside of the viewport + a small badge in the
    // top-right corner identifying which pane this is. Helps the user see
    // at-a-glance whether they're picking on the read-only original or the
    // mutable fork.
    var border = document.createElement('div');
    border.dataset.aiwebeditor = 'overlay';
    var bs = border.style;
    bs.position = 'fixed';
    bs.top = '0';
    bs.left = '0';
    bs.right = '0';
    bs.bottom = '0';
    bs.pointerEvents = 'none';
    bs.border = '3px solid ' + PANE_COLOR;
    bs.boxSizing = 'border-box';
    bs.zIndex = String(OVERLAY_Z - 1);

    var badge = document.createElement('div');
    badge.dataset.aiwebeditor = 'overlay';
    badge.textContent = paneSide === 'original'
      ? 'original (edits apply to fork)'
      : 'fork';
    var ds = badge.style;
    ds.position = 'fixed';
    ds.top = '8px';
    ds.right = '8px';
    ds.pointerEvents = 'none';
    ds.background = PANE_COLOR;
    ds.color = '#ffffff';
    ds.font = '600 11px -apple-system, system-ui, Segoe UI, sans-serif';
    ds.padding = '3px 8px';
    ds.borderRadius = '10px';
    ds.zIndex = String(OVERLAY_Z);

    paneBadge = badge;
    return border;
  }

  function buildForm() {
    var f = document.createElement('div');
    f.dataset.aiwebeditor = 'overlay';
    var s = f.style;
    s.position = 'absolute';
    s.zIndex = String(OVERLAY_Z);
    s.pointerEvents = 'auto';
    s.background = '#1e1e1e';
    s.color = '#ffffff';
    s.borderRadius = '6px';
    s.boxShadow = '0 4px 16px rgba(0,0,0,0.4)';
    s.padding = '8px';
    s.width = '296px';
    s.font = '13px -apple-system, system-ui, Segoe UI, sans-serif';
    s.display = 'none';

    var badge = document.createElement('div');
    badge.textContent = 'edit applies to fork';
    var bs = badge.style;
    bs.font = '600 10px -apple-system, system-ui, Segoe UI, sans-serif';
    bs.textTransform = 'uppercase';
    bs.letterSpacing = '0.04em';
    bs.color = '#82aaff';
    bs.marginBottom = '4px';
    f.appendChild(badge);

    var ta = document.createElement('textarea');
    ta.rows = 3;
    ta.placeholder = 'Describe the change...';
    var tas = ta.style;
    tas.width = '280px';
    tas.boxSizing = 'border-box';
    tas.background = '#2a2a2a';
    tas.color = '#ffffff';
    tas.border = '1px solid #3a3a3a';
    tas.borderRadius = '4px';
    tas.padding = '6px';
    tas.font = 'inherit';
    tas.resize = 'vertical';
    tas.outline = 'none';
    f.appendChild(ta);

    var btnRow = document.createElement('div');
    btnRow.style.display = 'flex';
    btnRow.style.justifyContent = 'flex-end';
    btnRow.style.gap = '6px';
    btnRow.style.marginTop = '6px';

    var cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    var cs = cancel.style;
    cs.background = '#3a3a3a';
    cs.color = '#ffffff';
    cs.border = 'none';
    cs.borderRadius = '4px';
    cs.padding = '4px 10px';
    cs.cursor = 'pointer';
    cs.font = 'inherit';

    var send = document.createElement('button');
    send.type = 'button';
    send.textContent = 'Send';
    var ss = send.style;
    ss.background = '#4a8af4';
    ss.color = '#ffffff';
    ss.border = 'none';
    ss.borderRadius = '4px';
    ss.padding = '4px 10px';
    ss.cursor = 'pointer';
    ss.font = 'inherit';

    btnRow.appendChild(cancel);
    btnRow.appendChild(send);
    f.appendChild(btnRow);

    textarea = ta;
    sendBtn = send;
    cancelBtn = cancel;
    formBadge = badge;
    return f;
  }

  function showFormAt(clientX, clientY) {
    if (!form) return;
    form.style.display = 'block';
    var vh = window.innerHeight;
    var pageX = clientX + window.scrollX;
    var pageY = clientY + window.scrollY;
    var formH = 130; // approximate; layout is small
    var topHalf = clientY < vh / 2;
    var top = topHalf ? (pageY + 12) : (pageY - formH - 12);
    var maxLeft = window.scrollX + window.innerWidth - 304;
    var left = Math.max(window.scrollX + 4, Math.min(pageX, maxLeft));
    form.style.left = left + 'px';
    form.style.top = Math.max(window.scrollY + 4, top) + 'px';
    formOpen = true;
    setTimeout(function () { if (textarea) textarea.focus(); }, 0);
  }

  function hideForm() {
    if (!form) return;
    form.style.display = 'none';
    if (textarea) textarea.value = '';
    formOpen = false;
    pendingPayload = null;
    hideOutline();
  }

  function buildPayload(el) {
    var rect = el.getBoundingClientRect();
    var sel = '';
    try {
      if (typeof window.__aiwebeditor_generateSelector === 'function') {
        sel = window.__aiwebeditor_generateSelector(el);
      }
    } catch (_) {}
    var text = (el.textContent || '').trim().slice(0, 120);
    return {
      selector: sel,
      tag: (el.tagName || '').toLowerCase(),
      text: text,
      // Document coords (viewport rect + scroll). cdp.screenshotRect's clip
      // is interpreted in document space when captureBeyondViewport=true, so
      // anything below the fold needed this offset to capture correctly.
      rect: {
        x: rect.left + window.scrollX,
        y: rect.top + window.scrollY,
        width: rect.width,
        height: rect.height
      }
    };
  }

  function submit() {
    if (!formOpen || !pendingPayload) return;
    var change = (textarea.value || '').trim();
    if (!change) return;
    var bridge = window.__aiwebeditor;
    var payload = Object.assign({}, pendingPayload, {
      change: change,
      paneSide: paneSide
    });
    try { if (bridge && bridge.click) bridge.click(payload); } catch (_) {}
    hideForm();
  }

  function cancel() {
    var bridge = window.__aiwebeditor;
    try { if (bridge && bridge.cancel) bridge.cancel(); } catch (_) {}
    hideForm();
  }

  function processMouseMove() {
    rafPending = false;
    if (!enabled || formOpen) return;
    var el = pickElementAt(lastMoveX, lastMoveY, null);
    if (!el) { hideOutline(); return; }
    positionOutline(el.getBoundingClientRect());
  }

  function onMouseMove(e) {
    if (!enabled || formOpen) return;
    lastMoveX = e.clientX;
    lastMoveY = e.clientY;
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(processMouseMove);
  }

  function onClick(e) {
    if (!enabled) return;
    if (formOpen && form && form.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    var el = pickElementAt(e.clientX, e.clientY, e);
    if (!el) return;
    pendingPayload = buildPayload(el);
    showFormAt(e.clientX, e.clientY);
  }

  function onKeyDown(e) {
    if (!enabled) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (formOpen) { cancel(); } else { try { if (window.__aiwebeditor && window.__aiwebeditor.cancel) window.__aiwebeditor.cancel(); } catch (_) {} }
      return;
    }
    if (formOpen && e.target === textarea && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }

  function onSendClick(e) { e.preventDefault(); e.stopPropagation(); submit(); }
  function onCancelClick(e) { e.preventDefault(); e.stopPropagation(); cancel(); }

  function ensureNodes() {
    if (!outline) outline = buildOutline();
    if (!paneBorder) paneBorder = buildPaneCue();
    if (!form) form = buildForm();
  }

  function enable() {
    if (enabled) return;
    enabled = true;
    ensureNodes();
    if (!outline.parentNode) document.body.appendChild(outline);
    if (!paneBorder.parentNode) document.body.appendChild(paneBorder);
    if (paneBadge && !paneBadge.parentNode) document.body.appendChild(paneBadge);
    if (!form.parentNode) document.body.appendChild(form);
    sendBtn.addEventListener('click', onSendClick, true);
    cancelBtn.addEventListener('click', onCancelClick, true);
    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
  }

  function disable() {
    if (!enabled) return;
    enabled = false;
    document.removeEventListener('mousemove', onMouseMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    if (sendBtn) sendBtn.removeEventListener('click', onSendClick, true);
    if (cancelBtn) cancelBtn.removeEventListener('click', onCancelClick, true);
    if (outline && outline.parentNode) outline.parentNode.removeChild(outline);
    if (paneBorder && paneBorder.parentNode) paneBorder.parentNode.removeChild(paneBorder);
    if (paneBadge && paneBadge.parentNode) paneBadge.parentNode.removeChild(paneBadge);
    if (form && form.parentNode) form.parentNode.removeChild(form);
    outline = null;
    paneBorder = null;
    paneBadge = null;
    form = null;
    textarea = null;
    sendBtn = null;
    cancelBtn = null;
    formBadge = null;
    formOpen = false;
    pendingPayload = null;
  }

  // Reopen-with: position the floating form at the element matching the
  // saved selector, prefilled with the saved change. If the selector doesn't
  // resolve (DOM has moved on), show the form anchored at the top of the
  // viewport and tell the user.
  function reopenWith(payload) {
    if (!payload || typeof payload.selector !== 'string') return;
    if (!enabled) enable();
    var el = null;
    try { el = document.querySelector(payload.selector); } catch (_) { el = null; }
    ensureNodes();
    if (el) {
      var rect = el.getBoundingClientRect();
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      // Re-read after scroll.
      rect = el.getBoundingClientRect();
      pendingPayload = buildPayload(el);
      positionOutline(rect);
      showFormAt(rect.left + 8, rect.top + 8);
      if (textarea) textarea.value = payload.change || '';
      if (formBadge) formBadge.textContent = 'edit applies to fork';
    } else {
      pendingPayload = {
        selector: payload.selector,
        tag: '',
        text: '',
        rect: { x: 0, y: 0, width: 0, height: 0 }
      };
      showFormAt(20, 20);
      if (textarea) textarea.value = payload.change || '';
      if (formBadge) formBadge.textContent = 'selector not found — pick a new element first';
    }
  }

  var bridge = window.__aiwebeditor;
  if (bridge && typeof bridge.onSetPickMode === 'function') {
    bridge.onSetPickMode(function (on) { if (on) enable(); else disable(); });
  }
  if (bridge && typeof bridge.onReopenWith === 'function') {
    bridge.onReopenWith(reopenWith);
  }
})();
