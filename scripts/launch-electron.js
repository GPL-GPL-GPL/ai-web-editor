// VS Code's integrated terminal sets ELECTRON_RUN_AS_NODE=1, which makes
// Electron binaries behave as plain Node — breaking `electron .` launches.
// Strip it before spawning.
const { spawn } = require('child_process');
const path = require('path');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const electronBin = require('electron');
const args = ['.', ...process.argv.slice(2)];

const child = spawn(electronBin, args, {
  stdio: 'inherit',
  env,
  cwd: path.join(__dirname, '..'),
  windowsHide: false,
});

child.on('close', (code) => process.exit(code ?? 0));
['SIGINT', 'SIGTERM'].forEach((sig) =>
  process.on(sig, () => child.kill(sig))
);
