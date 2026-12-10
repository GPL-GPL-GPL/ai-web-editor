# AI Web Editor

A desktop app where you tell Claude (in chat) which webapp project to open. Claude finds it, proposes how to start it, you approve, and the app brings up two windows: a main window with the chat panel + the running site, and a second window showing a forked copy of the site where edits land. Click any element in the fork window to make a change in plain English; the per-edit Claude session does the file edit; you see the result; you can undo.

## Why

A self-contained desktop tool for "make this small change to this element" that doesn't require pre-configuring projects, dropping config files, or loading browser extensions. The chat does the project discovery, the picker does the element targeting, the fork sandbox keeps your source clean.

## Architecture

```
+---------------------------+        +---------------------------+
| Main window               |        | Fork window (2nd monitor) |
|                           |        |                           |
|  Chat panel  | Original   |        |  Fork BrowserView         |
|  (Claude)    | dev server |        |  (edits land here)        |
|              | BrowserView|        |                           |
+---------------------------+        +---------------------------+
       ^           ^                            ^
       |           |                            |
   orchestrator   spawn                    spawn (fork dir,
   Claude (chat,  (source dir,             port + 1)
   Bash + Read/   port)
   Glob/Grep)
       |
       +-- separate per-edit Claude session against the fork dir,
           triggered by the picker UI in either pane.
```

## Run

```
npm install
npm start
```

`npm run dev` is the same with the dev flag passed to the Electron launcher.

## Auth

The app shells out to your installed `claude` CLI. No API key — calls bill against whatever auth the CLI uses (Claude Max / Pro subscription via OAuth, or `ANTHROPIC_API_KEY` if set).

```
npm i -g @anthropic-ai/claude-code
claude         # first run prompts you to log in via OAuth
```

## Workflow

1. **Launch** — main window opens with a chat panel on the left. The orchestrator Claude session greets you and asks what to open.
2. **Discovery** — describe the project ("the FastAPI demo under my-api", "my widgets vite app"). Claude searches the filesystem with Bash/Read/Glob/Grep until it has a candidate.
3. **PROPOSAL** — Claude prints a `PROPOSAL ... END PROPOSAL` block with `source`, `cmd`, `args`, `port`, `ready`, `hmr`. The renderer parses it and pops up an editable Approve form.
4. **Launch** — confirm or tweak the form, click Launch. The wrapper forks your source into a sandbox dir, spawns the original dev server (against source) and the fork dev server (against fork, port+1), opens the second window pointed at the fork URL.
5. **Edit** — toggle pick mode (Ctrl+Shift+P or click the indicator). Click any element in either pane. A floating input appears; type your change ("make this red"). The per-edit Claude session edits the source in the fork. The fork window reloads to show the result.
6. **Undo** — `↶ Undo` in the toolbar reverts the last edit (`git reset --hard HEAD~1` in the fork dir). Per-edit undo buttons live next to each `done` entry in the history panel.
7. **Reset fork** — wipe and rebuild the fork from current source if the fork drifts too far from where you want.
8. **Quit** — closes the main window; lifecycle handlers tear down both dev servers and both Claude sessions.

The chat stays alive after launch — ask it questions ("what does this component do?"), ask it to launch a different project, ask for guidance. It does not make code edits in Phase 2 — the per-edit session owns that.

## Smoke test

Run after any change touching the launch path, IPC, preload, or renderer. Static type checks and unit tests don't catch broken bridges or dead buttons; this does. Takes about three minutes.

```
1. Wipe userData:   rmdir /s /q "%APPDATA%\AI Web Editor"
2. npm start
3. Confirm: dark window, chat panel on the left greeting you, no errors
4. Type: "open the demo under my-api" (or whichever project you have)
5. Watch chat: Claude searches with Bash, narrows to a candidate, prints PROPOSAL block
6. Approve form pops up — confirm or tweak fields, click Launch
7. Watch chat-status line: forking → starting → ready
8. Confirm: original site renders in the right pane of the main window
9. Confirm: a 2nd OS window opens showing the fork URL
10. Toggle pick mode (Ctrl+Shift+P or click the pick indicator)
11. Click any element in the fork window → floating input appears
12. Type a trivial change ("change text to TEST") → submit
13. Watch agent status: thinking → searching → editing → done
14. Confirm: fork window reflects the change
15. Click ↶ Undo in the toolbar → fork window reloads, change reverts
16. Reset fork via toolbar → confirm modal → confirm → wait for ready
17. Quit main window → confirm both windows close, no orphan electron.exe / node.exe processes
```

## Troubleshooting

- **"claude CLI not found"** — install: `npm i -g @anthropic-ai/claude-code`, then run `claude` once to authenticate. The app shows a red banner at the top when the CLI is missing.
- **Chat says "no project matched"** — describe the project differently, or paste an absolute path.
- **Approve form pre-fills wrong** — edit the form before clicking Launch. The wrapper trusts the form, not Claude's PROPOSAL parse.
- **Port already in use** — change the `port` field in the Approve form. The fork uses `port + 1`.
- **`pip install` / `npm install` hangs** — open the telemetry bar (▴ at bottom-left) for full install logs. There's a 5-minute timeout per prepare in earlier builds; the chat-driven flow doesn't run prepare itself, so a hung install means the dev server itself is wedging — kill the app and try again.
- **Fork window closed by accident** — quit and relaunch (the close-handling for that window is intentionally minimal in this build).
- **Edit succeeded but fork pane didn't update** — fallback reload at 1.5s should catch this; if not, click Reset fork.
