// Wrap the compiled renderer in an IIFE so its CJS preamble doesn't crash.
//
// tsc emits `Object.defineProperty(exports, "__esModule", { value: true });`
// at the top of any file with imports, including type-only imports. The
// renderer is loaded as a classic <script> in the browser context, where
// `exports` is undefined and the line throws TypeError immediately.
//
// Wrapping in `(function(exports){ ... })({});` shadows the missing global
// with a function-local throwaway, so the preamble decorates that and the
// rest of the file runs. Keeps the build dep-free (no esbuild needed).
const fs = require('fs');
const path = require('path');

const target = path.join(__dirname, '..', 'dist', 'renderer', 'renderer.js');
if (!fs.existsSync(target)) {
  console.error('wrap-renderer: missing', target);
  process.exit(1);
}
const body = fs.readFileSync(target, 'utf8');
fs.writeFileSync(target, `(function(exports){\n${body}\n})({});\n`, 'utf8');
console.log('wrapped renderer.js in IIFE');
