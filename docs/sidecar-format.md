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

Table strokes optionally carry `table`: `{column, fit, frame: {x, y, width, height}}`. `anchor` identifies the source row, `column` is zero-based, and `frame` records the authored text bounds in canonical CSS pixels (x from the text column, y from the anchor line). An optional signed `row` offset identifies another source row relative to `anchor.line`, allowing old whole-table anchors to be upgraded without changing their points or ordinary anchors. The stored points retain their ordinary v2 coordinates.

`from` and `to` optionally identify a range in the cell's rendered text. `quote`, `before` and `after` preserve the selected text and nearby context so it remains identifiable after edits and across formatting changes. `fit: "box"` fits a circle to that range (or the whole cell for older anchors). `"rigid"` preserves handwriting proportions and follows the same target. Its optional normalized `pin: {x, y}` keeps a connected arrow/note attached to a point on the target when the text bounds change. `"underline"` draws separate paths when its range wraps. These fields work in editing and reading views; other renderers can continue using the ordinary line anchor. The explicit upgrade command can refine both legacy anchors and older cell-only anchors on the layout where the ink still aligns.

Two review fields are optional. `round` on a stroke records the draft round it was drawn for. Sending advances the local draft round; the note's `review_round` frontmatter tracks applied replies. `review` records the last *Send* and additional session state. Keys the plugin does not know are kept on save, so a sidecar written by another tool survives a round trip.

## Agent conversation files

The plugin also stores conversation files under `Attachments/Ink/_inkback/<sessionId>/`. See the [bridge documentation](../bridge/README.md#how-the-two-halves-talk) for the file names and which program writes each one. These records are separate from the version 2 ink file.
