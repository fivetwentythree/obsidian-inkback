# AGENTS.md

Notes for a coding agent working in this repository.

## Layout

| file | holds |
|---|---|
| `src/model.ts` | sidecar types, parse and serialize (v2, delta-encoded points), line hash, anchor resolution. Pure, no Obsidian imports. |
| `src/blocks.ts` | drawing spaces as CodeMirror block widgets |
| `src/clearance.ts` | invisible layout space for submitted handwriting; shared bounds calculation for editing and reading views |
| `src/merge.ts` | merging a sidecar changed on disk with the one in memory |
| `src/input.ts` | which tool a pointer gets, palm rejection, when a touch must not scroll. Pure. |
| `src/review.ts` | review rounds from frontmatter, the approve checkbox edit. Pure. |
| `src/protocol.ts` | submission and reply records, delivery status, reply placement and legacy box removal. Pure. |
| `src/session.ts` | persistent note conversations, frozen submissions, receipt tracking and reply application |
| `src/geometry.ts` | stroke outlines (perfect-freehand) and SVG paths |
| `src/store.ts` | one `InkDoc` per note: load, debounced save, flush, reload on `vault.on("modify")` |
| `src/editor.ts` | the CodeMirror view plugin: SVG layer, pointer input, measure and render |
| `src/reading.ts` | ink in reading view, one `MarkdownRenderChild` per section |
| `src/tables.ts`, `src/table-dom.ts` | table source rows, rendered cell geometry and cell-aware ink placement |
| `src/toolbar.ts`, `styles.css` | the floating toolbar |
| `src/main.ts` | plugin entry: settings, commands, tool routing, Send and Approve |
| `bridge/` | companion Mac process, agent adapters, image rendering and SQLite recovery ledger. Separate Node package; never bundled into the plugin. |

## Rules that hold the design together

- The sidecar format is shared with Pencil Layer and read by inkback's Python parser. Keep unknown keys on save, never rename a key, and add new keys only as optional ones. `tests/interop.test.ts` runs the real parser when `INKBACK_SRC` points at inkback's `src`.
- Stroke coordinates are relative to the anchor line (x from the text column's left edge, y from the line top), so text edits move ink without rewriting points.
- New line strokes carry a `char` anchor (`charAnchorAt` in `src/model.ts`), so a stroke follows its word when the line rewraps.
- Highlights draw in a layer under the text (`.inkback-under`, z-index -1 inside CodeMirror's scroller or an isolated reading section), never with a blend mode over it.
- No `backdrop-filter` anywhere: Chromium on macOS ghosts it over translucent windows. The toolbar uses solid theme surfaces.
- Build DOM with `createEl`/`createDiv`; no `innerHTML`. Register every listener through `registerEvent`, `registerDomEvent` or a teardown in `onunload`.
- The bundle runs on mobile: no Node built-ins.
- UI text is sentence case; `eslint-plugin-obsidianmd` enforces it.
- Colours come from the Okabe-Ito set and always appear with their name.

## Checks

```sh
npm run check                         # tsc, eslint, vitest, scripts/check-guidelines.mjs
INKBACK_SRC=../inkback/src npm test   # adds the Python interop test
npm --prefix bridge run build       # build the separate Mac bridge
npm --prefix bridge run check       # bridge typecheck and tests
```

A change to drawing or layout also needs a look in a running Obsidian, light and dark theme, desktop and mobile layout (`app.emulateMobile(true)` in the developer console).
