# Ink file format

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

Two review fields are optional. `round` on a stroke records the draft round it was drawn for. Sending advances the local draft round; the note's `review_round` frontmatter tracks applied replies. `review` records the last *Send* and additional session state. Keys the plugin does not know are kept on save, so a sidecar written by another tool survives a round trip.

## Agent conversation files

The plugin also stores conversation files under `Attachments/Ink/_inkback/<sessionId>/`. See the [bridge documentation](../bridge/README.md#how-the-two-halves-talk) for the file names and which program writes each one. These records are separate from the version 2 ink file.
