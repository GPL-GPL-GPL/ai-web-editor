# AI Web Editor — project instructions

## Hard rule: smoke test the launch path

After any change touching the launch path, IPC channels, preload scripts, or the renderer, **run the smoke test in [README.md](../README.md#smoke-test) before declaring the change done.** Static type checks (`tsc`), unit tests (`npm test`), and the runner pipeline check (`npm run verify`) collectively miss broken IPC bridges, dead UI buttons, and renderer-load errors. Three audits and a hundred-item build sheet missed two basic show-stoppers (sandboxed-preload bridge failure; CJS renderer crash) on a true cold launch — because nobody actually opened the window with empty `userData` and clicked the only button on screen.

The smoke test catches those in two minutes. Run it.

## Process notes

- `userData` lives at `%APPDATA%\AI Web Editor\` on Windows. Wipe it to simulate a first-time install.
- The shell window's preload (`shell-preload.ts`) and the picker preload (`picker-preload.ts`) both run with `sandbox: false` because they `require` user-relative modules and (in picker's case) `fs`. Keep `contextIsolation: true` and `nodeIntegration: false` — only the preload context needs the looser sandboxing.
- The renderer is loaded as a classic `<script>` and is wrapped in an IIFE post-build by `scripts/wrap-renderer.js` so its CJS preamble doesn't crash. Don't switch the renderer to `type="module"` without also reworking the script tag and removing the IIFE wrap; pick one mechanism and stick to it.