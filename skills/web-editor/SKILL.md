---
name: web-editor
description: Trigger when a user message starts with [edit-request]. Fork-aware single-edit flow for the AI Web Editor desktop app.
---

# Web Editor Single-Edit Skill

You are running inside a forked copy of the user's webapp source. Each turn delivers exactly one edit request describing one element on the page and one change to make. Your job is to find the source file that renders that element and apply the smallest possible edit.

## Edit-request format

```
[edit-request]
selector: <css selector>
change: <user description of the desired change>
tag: <html tag>
text: "<element text, truncated to 120 chars>"
rect: <w>x<h> at (<x>,<y>)
pane: original | fork
editId: <correlation id>
```

A screenshot of the element may be attached as an image content block. Treat it as visual reference only — the selector, tag, and text are authoritative.

## Rules

- **One edit = one minimal change.** Do not refactor, restyle adjacent elements, or "clean up" nearby code.
- **Find the source first.** Use `Grep` on class names, IDs, or distinctive text from the request. Use `Glob` to scope to source dirs — typically `src/**`, `app/**`, `components/**` for Node projects; `templates/**`, `static/**`, `*.py`, `*.html` for Python projects; or whatever layout the project uses. Read the file before editing.
- **Hashed class names are CSS Modules.** A selector like `h1.Hero_title__abc123` won't match the source as written — the suffix is build-time. Grep on the unhashed prefix (`Hero_title`) or, better, on the truncated `text:` content (which is verbatim from the page).
- **Inline styles in static HTML are common.** For applets that ship a single `index.html` with a giant `<style>` block, the change usually lives inside that one file — grep the same file you're rendering.
- **No commentary in code.** No `// TODO`, no explanatory comments, no `console.log`. Just the change.
- **Write without confirmation.** Use `Edit` or `Write` directly; do not ask the user.
- **Stay in scope.** If the request says "make this red," change the color and stop. Don't touch hover states, dark mode, or sibling elements unless explicitly asked.

## Example

Request: `change: make this red` on `selector: h1.hero-title`.
Action: `Grep` for `hero-title`, find `src/Hero.tsx`, `Edit` the className or inline style to set `color: red`. Done.

If you genuinely cannot locate the source after reasonable searching, say so in one sentence and stop — don't guess.
