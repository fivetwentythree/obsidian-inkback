import { describe, expect, it } from "vitest";
import { hitsStroke } from "../src/geometry";
import { parseInk, serializeInk } from "../src/model";
import { CHAR_W, ROW_H, createEditorHarness } from "./editor-harness";

describe("highlighter stroke.text population", () => {
	it("populates exact single-line text span for a highlighter stroke (left-to-right and right-to-left)", async () => {
		const lines = ["# Plan", "", "Collect the sample set and fit baseline."];
		const h = await createEditorHarness("Plan.md", lines.join("\n"), 600);
		try {
			const y = h.lineTop(2) + 10;
			// Highlight "sample set" (chars 12..22)
			h.drawStroke(
				[
					[12 * CHAR_W, y],
					[17 * CHAR_W, y],
					[22 * CHAR_W, y],
				],
				"highlighter",
			);
			// Highlight "baseline" right-to-left (chars 31..39)
			h.drawStroke(
				[
					[39 * CHAR_W, y],
					[35 * CHAR_W, y],
					[31 * CHAR_W, y],
				],
				"highlighter",
			);
			const doc = h.store.get("Plan.md");
			expect(doc.ink.strokes).toHaveLength(2);
			const [s1, s2] = doc.ink.strokes;
			expect(s1.text).toEqual({ ch: 12, endLine: 2, endCh: 22 });
			expect(s1.char).toBeUndefined();
			expect(s2.text).toEqual({ ch: 31, endLine: 2, endCh: 39 });
			expect(s2.char).toBeUndefined();
		} finally {
			h.destroy();
		}
	});

	it("populates multi-line text span with anchor on the start line", async () => {
		const lines = ["First line of text here.", "Second line of text here."];
		const h = await createEditorHarness("Plan.md", lines.join("\n"), 600);
		try {
			// Sweep from line 1 char 10 upward to line 0 char 6 (bottom-to-top)
			h.drawStroke(
				[
					[10 * CHAR_W, h.lineTop(1) + 10],
					[10 * CHAR_W, h.lineTop(0) + 10],
					[6 * CHAR_W, h.lineTop(0) + 10],
				],
				"highlighter",
			);
			const s = h.store.get("Plan.md").ink.strokes[0];
			expect(s.anchor.line).toBe(0);
			expect(s.text).toEqual({ ch: 6, endLine: 1, endCh: 10 });
		} finally {
			h.destroy();
		}
	});
});

describe("char anchor mapping through CodeMirror ChangeSet edits", () => {
	it("maps char.ch accurately when text is inserted earlier on the same line", async () => {
		const h = await createEditorHarness("Plan.md", "# Title\nhello world\n", 600);
		try {
			// Draw a stroke over "world" (starts at ch 6 on line 1)
			const y = h.lineTop(1) + 10;
			h.drawStroke([
				[6 * CHAR_W, y],
				[11 * CHAR_W, y],
			]);
			const doc = h.store.get("Plan.md");
			const s = doc.ink.strokes[0];
			expect(s.char).toBeDefined();
			expect(s.char?.line).toBe(1);
			expect(s.char?.ch).toBe(6);

			// Insert "beautiful " at the beginning of line 1 ("hello world" -> "beautiful hello world")
			const line1From = h.view.state.doc.line(2).from;
			h.dispatchUser({ from: line1From, insert: "beautiful " });
			await h.store.flush(doc);

			// char.ch must now point to 'w' of "world" at offset 16, not stay stuck at 6!
			expect(s.char?.line).toBe(1);
			expect(s.char?.ch).toBe(16);
		} finally {
			h.destroy();
		}
	});

	it("maps highlighter text.ch and text.endCh through intra-line edits", async () => {
		const h = await createEditorHarness("Plan.md", "alpha beta gamma", 600);
		try {
			const y = h.lineTop(0) + 10;
			// Highlight "beta" (ch 6..10)
			h.drawStroke(
				[
					[6 * CHAR_W, y],
					[10 * CHAR_W, y],
				],
				"highlighter",
			);
			const doc = h.store.get("Plan.md");
			const s = doc.ink.strokes[0];
			expect(s.text).toEqual({ ch: 6, endLine: 0, endCh: 10 });

			// Prepend "prefix " (7 chars) at start of line 0
			h.dispatchUser({ from: 0, insert: "prefix " });
			await h.store.flush(doc);
			expect(s.text).toEqual({ ch: 13, endLine: 0, endCh: 17 });
		} finally {
			h.destroy();
		}
	});
});

describe("margin strokes across viewport width changes", () => {
	it("does not char-anchor right-margin or left-margin notes so they stay put across rewraps", async () => {
		// Long paragraph wraps at width=320 (40 chars/row) into 2 visual rows, unwraps at width=700
		const para = "One two three four five six seven eight nine ten eleven twelve";
		const h = await createEditorHarness("Plan.md", para, 320);
		try {
			// Right-margin stroke drawn past the text column (x=360..420) beside wrapped row 2
			const row2Y = ROW_H + 10;
			h.drawStroke([
				[360, row2Y],
				[420, row2Y],
			]);
			// Left-margin checkmark at x=-50..-20 beside wrapped row 2
			h.drawStroke([
				[-50, row2Y],
				[-20, row2Y + 6],
			]);
			// Also a note drawn past the end of row 2 inside contentWidth (row 2 has 22 chars = 176px, draw at x=250..300)
			h.drawStroke([
				[250, row2Y],
				[300, row2Y],
			]);

			const doc = h.store.get("Plan.md");
			const [rightMargin, leftMargin, afterLineEnd] = doc.ink.strokes;
			expect(rightMargin.char).toBeUndefined();
			expect(leftMargin.char).toBeUndefined();
			expect(afterLineEnd.char).toBeUndefined();

			// Widen to inkback's 700px width: origin x must stay 0 (never slide horizontally over text)
			h.setWidth(700);
			expect(h.renderedOrigin(rightMargin.id)?.[0]).toBe(0);
			expect(h.renderedOrigin(leftMargin.id)?.[0]).toBe(0);
			expect(h.renderedOrigin(afterLineEnd.id)?.[0]).toBe(0);
		} finally {
			h.destroy();
		}
	});
});

describe("multi-stroke handwriting and cross-line arrows", () => {
	it("keeps arrow + arrowheads + multi-line margin note anchored to the target line without splitting", async () => {
		const lines = [
			"# Plan",
			"1. Collect data.",
			"2. Train model.",
			"3. Evaluate holdout.",
			"4. Ship release.",
		];
		const h = await createEditorHarness("Plan.md", lines.join("\n"), 500);
		try {
			const y1 = h.lineTop(1) + 10;
			const y2 = h.lineTop(2) + 10;
			const y3 = h.lineTop(3) + 10;

			// Arrow starting on line 3 over text ("Evaluate", x=80) sweeping up-right across line 2 into margin at line 1 (x=280)
			h.drawStroke([
				[80, y3],
				[180, y2],
				[280, y1],
			]);
			// Two arrowhead strokes at the tip (x=280, y=y1 — vertically on line 1!)
			h.drawStroke([
				[272, y1 - 4],
				[280, y1],
			]);
			h.drawStroke([
				[276, y1 + 6],
				[280, y1],
			]);
			// Row 1 of margin note next to the arrow tip (vertically on line 1)
			h.drawStroke([
				[295, y1 - 4],
				[295, y1 + 8],
			]);
			// Row 2 of margin note directly underneath row 1 (vertically on line 2!)
			h.drawStroke([
				[295, y2 - 2],
				[310, y2 + 8],
			]);

			const doc = h.store.get("Plan.md");
			expect(doc.ink.strokes).toHaveLength(5);
			// Every stroke of this single annotation must anchor to line 3 so an inserted reply does not split it
			expect(doc.ink.strokes.map((s) => s.anchor.line)).toEqual([3, 3, 3, 3, 3]);
		} finally {
			h.destroy();
		}
	});

	it("keeps an i-dot anchored with its stem even if the dot sits above the line boundary", async () => {
		const lines = ["Line zero text here.", "Line one text here."];
		const h = await createEditorHarness("Plan.md", lines.join("\n"), 500);
		try {
			const y1Top = h.lineTop(1);
			// Vertical stem of 'i' on line 1
			h.drawStroke([
				[40, y1Top + 3],
				[40, y1Top + 16],
			]);
			// Dot of 'i' slightly above line 1's top (physically y = y1Top - 2, inside line 0's band!)
			h.drawStroke([
				[40, y1Top - 2],
				[41, y1Top - 1],
			]);
			const doc = h.store.get("Plan.md");
			expect(doc.ink.strokes.map((s) => s.anchor.line)).toEqual([1, 1]);
		} finally {
			h.destroy();
		}
	});

	it("does not falsely group separate underlines or circles on adjacent lines", async () => {
		const lines = ["1. Collect the sample set.", "2. Fit the baseline."];
		const h = await createEditorHarness("Plan.md", lines.join("\n"), 500);
		try {
			const y0 = h.lineTop(0);
			const y1 = h.lineTop(1);
			// Underline on line 0
			h.drawStroke([
				[20, y0 + 18],
				[180, y0 + 18],
			]);
			// Underline on line 1
			h.drawStroke([
				[20, y1 + 18],
				[160, y1 + 18],
			]);
			const doc = h.store.get("Plan.md");
			expect(doc.ink.strokes.map((s) => s.anchor.line)).toEqual([0, 1]);
		} finally {
			h.destroy();
		}
	});
});

describe("mid-stroke external edits, eraser crossing, and prototype-safe unknown keys", () => {
	it("rebases an in-progress stroke cleanly when an external edit lands mid-stroke", async () => {
		const h = await createEditorHarness("Plan.md", "line zero\nline one\nline two", 500);
		try {
			const y1 = h.lineTop(1) + 10;
			h.startStroke([20, y1], "pen", 7);
			h.moveStroke([[40, y1]], 7);
			// External edit inserts a line above and scrolls layer down by ROW_H (keeping view still on screen)
			h.dispatchExternal({ from: 0, insert: "inserted above\n" });
			h.setScrollOffset(-ROW_H);
			h.moveStroke([[60, y1]], 7);
			h.endStroke([80, y1], 7);

			const doc = h.store.get("Plan.md");
			expect(doc.ink.strokes).toHaveLength(1);
			// "line one" moved from line 1 to line 2
			expect(doc.ink.strokes[0].anchor.line).toBe(2);
		} finally {
			h.destroy();
		}
	});

	it("erases a long straight stroke when the eraser slices perpendicularly across its middle", () => {
		const hit = hitsStroke(
			[
				[0, 0, 0.5],
				[200, 0, 0.5],
			],
			2,
			0,
			0,
			100,
			-50,
			100,
			50,
			10,
		);
		expect(hit).toBe(true);
	});

	it("preserves unknown keys whose names exist on Object.prototype", () => {
		const raw = JSON.stringify({
			version: 2,
			contentWidth: 700,
			toString: "keep-file",
			strokes: [
				{
					id: "s1",
					tool: "pen",
					color: "ink",
					size: 2,
					anchor: { line: 0, hash: "h" },
					xy: [0, 0, 10, 10],
					valueOf: "keep-stroke",
				},
			],
			spaces: [{ id: "sp1", after: "end", height: 100, constructor: "keep-space" }],
			review: { round: 1, toString: "keep-review" },
		});
		const back = JSON.parse(serializeInk(parseInk(raw))) as Record<string, unknown> & {
			strokes: Record<string, unknown>[];
			spaces: Record<string, unknown>[];
			review: Record<string, unknown>;
		};
		expect(Object.getOwnPropertyDescriptor(back, "toString")?.value).toBe("keep-file");
		expect(Object.getOwnPropertyDescriptor(back.strokes[0], "valueOf")?.value).toBe("keep-stroke");
		expect(Object.getOwnPropertyDescriptor(back.spaces[0], "constructor")?.value).toBe("keep-space");
		expect(Object.getOwnPropertyDescriptor(back.review, "toString")?.value).toBe("keep-review");
	});
});
