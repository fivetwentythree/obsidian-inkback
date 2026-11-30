# Inkback for Obsidian

Pen and Apple Pencil ink over ordinary Markdown notes. Each stroke is anchored to the line it was drawn on and moves with that line when the text above it changes. Ink is saved beside the note as a JSON sidecar that a review agent can read.

<p align="center">
  <img src="docs/light.png" alt="A plan in Obsidian with a highlighted phrase, a circled term, an underline with a check mark, a question mark, and an arrow drawn in a blank drawing space between two list items." width="720">
</p>

The plugin is the editor half of [inkback](https://github.com/abhaymettu/inkback), a loop for reviewing agent-written plans by hand: you mark up a note, the agent answers under each mark, and you mark again or approve. The plugin also works on its own as a handwriting layer.

## Install

**BRAT.** Install [BRAT](https://github.com/TfTHacker/obsidian42-brat), run *BRAT: Add a beta plugin for testing*, and enter `abhaymettu/obsidian-inkback`.

**Manually.** Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/abhaymettu/obsidian-inkback/releases/latest) into `<vault>/.obsidian/plugins/inkback/`, then enable *Inkback* under *Settings → Community plugins*.

With Obsidian Sync, turn on *Sync → All other file types* so the sidecars reach your other devices.

## Use

| tool | does |
|---|---|
| Text | normal editing; the pen does not draw |
| Pen | pressure-sensitive stroke |
| Highlighter | translucent stroke drawn under the text, so the text stays crisp |
| Eraser | removes whole strokes it touches |
| Add space | tap a line to open a blank band below it for drawing; drag the handle on its lower edge to resize. The command opens one below the cursor line |
| Undo, Redo | ink only; text undo is unchanged |
| Dim | shows, dims or hides ink from earlier review rounds |
| Send | writes the sidecar now instead of after the save delay |
| Approve | ticks `- [ ] Approve and go forward` under `## Review status`, adding the footer if the note has none |

On a touch screen only the Pencil draws, so a palm or finger scrolls as usual. *Draw with finger* in settings turns finger drawing on. A mouse or trackpad draws on desktop.

Colours are the Okabe-Ito set, chosen to stay distinct with colour vision deficiency, and the toolbar shows each colour's name beside its swatch.

Every action is also a command, so it can be bound to a hotkey or added to the mobile toolbar.

## Storage

One sidecar per note, at `<ink folder>/<note path>.json`. The default ink folder is `Attachments/Ink`, so `Plans/Week 3.md` keeps its ink in `Attachments/Ink/Plans/Week 3.md.json`. The folder must not start with a dot, because Obsidian does not sync or index hidden folders.

The format is version 2 of the Pencil Layer sidecar, so existing Pencil Layer ink opens unchanged:

```json
{
  "version": 2,
  "contentWidth": 700,
  "strokes": [
    {
      "id": "k3f9",
      "tool": "pen",
      "color": "#D55E00",
      "size": 1.6,
      "style": "notes",
      "anchor": { "line": 12, "hash": "1v8q2x" },
      "xy": [1204, 88, 12, -3, 15, -1],
      "p": [52, 3, -1],
      "round": 2
    }
  ],
  "spaces": [{ "id": "sp1", "after": { "line": 9, "hash": "k2m7pa" }, "height": 160 }],
  "review": { "round": 2, "submittedAt": "2026-11-29T10:12:04.000Z" }
}
```

`anchor.line` is the zero-based line at save time and `anchor.hash` an FNV-1a hash of its trimmed text, in base 36. When a note changes outside the editor, a stroke stays on its saved line if the hash still matches there, moves to the nearest line with the same hash otherwise, and is clamped into the note if no line matches. `xy` is in tenths of a pixel, x from the left edge of the text column and y from the top of the anchor line; the first point is absolute and the rest are deltas. `p` is pressure in hundredths, delta-encoded the same way. A space's `after` is the anchor of the line it follows, or `"end"`.

New strokes on a line also carry `char`: `{line, ch, dx, dy}`, the character under the stroke's left edge and the stroke's offset from that character's top-left, so the stroke follows the character when the line rewraps. Pencil Layer and inkback both read it.

Two keys are added and are optional. `round` on a stroke records the review round it was drawn for, read from the note's `review_round` frontmatter. `review` records the last *Send*. Keys the plugin does not know are kept on save, so a sidecar written by another tool survives a round trip.

## With inkback

inkback watches the ink folder, waits until a note's ink has been quiet for a few seconds, renders the note with its strokes, and gives the agent one event per round. The agent's `inkback reply` inserts a callout under a marked line and rewrites the anchors of every stroke below it in the same write.

The plugin's side of that loop:

- When the sidecar or the note changes on disk, for example after a reply arrives through Sync, the plugin reloads both in place. A stroke still being drawn is kept and stays on the line under the pen.
- *Send* removes the wait for the save delay.
- *Dim* separates the current round's ink from earlier rounds once a note has been through several.
- *Approve* ticks the box that inkback reads as approval.

## Behaviour worth knowing

- A stroke keeps the shape it was drawn with. When a line wraps differently, on a narrower screen for example, the stroke follows the character under its left edge, so a long stroke can run past the edge.
- In reading view, ink is shown but not drawn, and it is placed by line rather than by character. Switch to editing view to draw.
- An empty sidecar read in the middle of a sync is ignored rather than treated as "no ink".

## Build

```sh
npm install
npm run build          # main.js
npm run check          # tsc, eslint with eslint-plugin-obsidianmd, unit tests, release guideline checks
INKBACK_SRC=../inkback/src npm test   # also runs inkback's Python parser on a sidecar this plugin wrote
```

`scripts/install-local.sh <vault>` copies the build into a vault and enables it; `scripts/release.sh <version>` pushes a version tag; the release workflow then builds, attests and publishes the three files BRAT and Obsidian read. Verify a download with `gh attestation verify main.js --repo abhaymettu/obsidian-inkback`.

## License

MIT
