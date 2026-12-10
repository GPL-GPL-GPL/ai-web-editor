// Copies non-TS assets (.html, .css) from src/ into dist/ after tsc.
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'src');
const DST = path.join(__dirname, '..', 'dist');
// .js files are pre-built (the picker scripts are plain JS, with no build step;
// not run through tsc). .html/.css go to renderer.
const EXTS = new Set(['.html', '.css', '.js']);

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (EXTS.has(path.extname(entry.name))) {
      const rel = path.relative(SRC, full);
      const dst = path.join(DST, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(full, dst);
      console.log('copied', rel);
    }
  }
}

walk(SRC);
