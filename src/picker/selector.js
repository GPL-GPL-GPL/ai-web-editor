// Adapted from content.js in pi-annotate (https://github.com/nicobailon/pi-annotate), MIT License.
// The license text is in THIRD_PARTY_NOTICES.md at the repository root.
// Runs in the page main world via <script> injection from picker-preload.
// Exposes window.__aiwebeditor_generateSelector for overlay.js to consume.

(function () {
  if (window.__aiwebeditor_generateSelector) return;

  function generateSelector(el) {
    if (!el || el === document.body || el === document.documentElement) return '';
    if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id)) return '#' + el.id;

    if (el.classList && el.classList.length) {
      const classes = Array.from(el.classList).filter((c) => /^[a-zA-Z][\w-]*$/.test(c));
      if (classes.length) {
        const sel = el.tagName.toLowerCase() + '.' + classes.join('.');
        try {
          if (document.querySelectorAll(sel).length === 1) return sel;
        } catch (_) { /* ignore invalid selector */ }
      }
    }

    const path = [];
    let cur = el;
    while (cur && cur !== document.body) {
      let part = cur.tagName.toLowerCase();
      if (cur.id && /^[a-zA-Z][\w-]*$/.test(cur.id)) {
        path.unshift('#' + cur.id);
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const sibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sibs.length > 1) part += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
      }
      path.unshift(part);
      cur = parent;
    }
    return path.join(' > ');
  }

  window.__aiwebeditor_generateSelector = generateSelector;
})();
