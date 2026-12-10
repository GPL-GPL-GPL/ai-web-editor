// Wipes dist/ before tsc rebuilds it. Without this, deleted source files
// leave orphan .js / .map artifacts in dist/ that ship in the package and
// can be loaded at runtime if anything still references them.
const fs = require('fs');
const path = require('path');
const dist = path.join(__dirname, '..', 'dist');
fs.rmSync(dist, { recursive: true, force: true });
console.log('cleaned dist/');
