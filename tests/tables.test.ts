import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MarkdownPostProcessorContext } from "obsidian";
import type { InkHost } from "../src/host";
import { arrayLines, hashLine, parseInk, parseStroke, rescaleStroke, serializeInk, type InkRect, type Point, type Stroke } from "../src/model";
import { enclosedWords, resolveTableText, sourceCells, sourceTables, tableCellFor, textTarget, type TableCell, type TextGlyph } from "../src/tables";
import { cellTextRects, enclosureRange, measureTableCells, underlineRange } from "../src/table-dom";
import { createEditorHarness } from "./editor-harness";
import { registerReading } from "../src/reading";

vi.mock("../src/table-dom", async importOriginal => ({
	...await importOriginal<typeof import("../src/table-dom")>(),
	measureTableCells: vi.fn(() => []),
	cellTextRects: vi.fn(() => []),
	underlineRange: vi.fn(() => null),
	enclosureRange: vi.fn(() => null),
}));

beforeEach(() => { vi.mocked(measureTableCells).mockReset().mockReturnValue([]); vi.mocked(cellTextRects).mockReset().mockReturnValue([]); vi.mocked(underlineRange).mockReset().mockReturnValue(null); vi.mocked(enclosureRange).mockReset().mockReturnValue(null); });

const note = ["| Name | Question |", "| --- | :---: |", "| One | Some words |", "| Two | Other words |"].join("\n");
const makeCell = (y: number, content: InkRect): TableCell => ({ line: 2, column: 1, from: 8, to: 18, box: { x: content.x - 8, y, width: content.width + 16, height: content.height + 20 }, content });
const oval = (r: InkRect): Point[] => Array.from({ length: 65 }, (_, i): Point => {
	const angle = i * Math.PI * 2 / 64;
	return [r.x + r.width / 2 + (r.width / 2 + 8) * Math.cos(angle), r.y + r.height / 2 + (r.height / 2 + 8) * Math.sin(angle), 0.5];
});

const paragraph = "Convert each full essay into a point on a meaning map, where essays with similar substance sit close together). Compare how spread out each cloud is internally versus how far apart the two clouds are from each other.";
const compareFrom = paragraph.indexOf("Compare");
const wordNote = ["| Metric | Explanation | Catches |", "| --- | --- | --- |", `| One | ${paragraph} | Generic essays |`].join("\n");

describe("text inside a table enclosure", () => {
	it("selects Compare without including the clipped start of how", () => {
		const text = "together). Compare how spread out";
		const from = text.indexOf("Compare");
		const glyphs: TextGlyph[] = [...text].flatMap((char, i) => char.trim() ? [{ from: i, to: i + 1, rect: { x: i * 8, y: 0, width: 8, height: 20 } }] : []);
		const selected = enclosedWords(text, glyphs, oval({ x: from * 8 - 2, y: 0, width: 70, height: 20 }));
		expect(selected?.quote).toBe("Compare");
		expect(selected?.from).toBe(from);
		expect(enclosedWords(text, glyphs, oval({ x: -100, y: 40, width: 12, height: 12 }))).toBeNull();
	});
	it("uses context to follow the right repeated word after editing, and refuses a different word", () => {
		const original = "Compare the red cloud. Compare the blue cloud.";
		const from = original.lastIndexOf("Compare");
		const target = textTarget(original, from, from + 7, { x: 0, y: 0, width: 60, height: 20 });
		const edited = "Compare again. " + original;
		expect(resolveTableText(edited, target)).toEqual([edited.lastIndexOf("Compare"), edited.lastIndexOf("Compare") + 7]);
		expect(resolveTableText("Compared the blue cloud.", target)).toBeNull();
		expect(resolveTableText("There is no target here.", target)).toBeNull();
	});
});

describe("word-targeted circles, arrows and handwriting", () => {
	it("follows Compare across different wrapping while keeping the arrow attached and its label rigid", async () => {
		const h = await createEditorHarness("Word.md", wordNote, 640);
		try {
			const y = h.lineTop(2);
			let word = { x: 220, y: y + 100, width: 56, height: 20 };
			let cell = { ...makeCell(y, { x: 160, y: y + 10, width: 220, height: 220 }), el: {} as HTMLElement };
			const last = sourceCells(wordNote.split("\n")[2])[2];
			const other: TableCell = { ...cell, column: 2, ...last, box: { x: 400, y, width: 200, height: 240 }, content: { x: 410, y: y + 10, width: 180, height: 100 } };
			vi.mocked(measureTableCells).mockImplementation(() => [cell, other]);
			vi.mocked(enclosureRange).mockReturnValueOnce(textTarget(paragraph, compareFrom, compareFrom + 7, word));
			vi.mocked(cellTextRects).mockImplementation(() => [word]);
			h.drawStroke(oval(word));
			h.drawStroke([[word.x + word.width / 2, word.y + word.height + 8], [420, word.y + 50], [500, word.y + 60]]);
			h.drawStroke([[530, word.y + 50], [540, word.y + 70], [550, word.y + 50]]);
			h.drawStroke(oval({ x: 558, y: word.y + 54, width: 8, height: 10 }));
			const doc = h.store.get(h.notePath), [circle, arrow, label, letter] = doc.ink.strokes;
			expect(circle.table).toMatchObject({ fit: "box", quote: "Compare", from: compareFrom, to: compareFrom + 7 });
			for (const s of [arrow, label, letter]) expect(s.table).toMatchObject({ fit: "rigid", quote: "Compare", column: 1 });
			expect(label.table?.pin).toEqual(arrow.table?.pin);
			expect(letter.table?.pin).toEqual(arrow.table?.pin);
			const saved = doc.ink.strokes.map(s => structuredClone(s.points));
			const labelBox = h.renderedStrokeBox(label.id)!;
			const arrowEnd = h.renderedPoint(arrow.id, arrow.points.length - 1)!;
			const labelStart = h.renderedPoint(label.id, 0)!;
			cell = { ...cell, content: { x: 180, y: y + 12, width: 200, height: 190 } };
			word = { x: 190, y: y + 140, width: 64, height: 24 };
			h.setProfile({ contentWidth: 900, charWidth: 9, lineHeight: 27, fontSize: 18 });
			const moved = h.renderedStrokeBox(circle.id)!;
			expect(moved.x + moved.w / 2).toBeCloseTo(word.x + word.width / 2, 1);
			expect(moved.y + moved.h / 2).toBeCloseTo(word.y + word.height / 2, 1);
			const attached = h.renderedPoint(circle.id, 16)!, arrowStart = h.renderedPoint(arrow.id, 0)!;
			expect(Math.hypot(attached[0] - arrowStart[0], attached[1] - arrowStart[1])).toBeLessThan(0.2);
			expect(h.renderedStrokeBox(label.id)!.w).toBeCloseTo(labelBox.w * 1.125, 1);
			expect(h.renderedStrokeBox(label.id)!.h).toBeCloseTo(labelBox.h * 1.125, 1);
			const movedArrowEnd = h.renderedPoint(arrow.id, arrow.points.length - 1)!, movedLabelStart = h.renderedPoint(label.id, 0)!;
			expect(movedLabelStart[0] - movedArrowEnd[0]).toBeCloseTo((labelStart[0] - arrowEnd[0]) * 1.125, 1);
			expect(doc.ink.strokes.map(s => s.points)).toEqual(saved);
			await h.store.flush(doc);
			const restored = parseInk(doc.lastText).strokes;
			expect(restored.map(s => s.table?.quote)).toEqual(["Compare", "Compare", "Compare", "Compare"]);
			expect(restored[1].table?.pin).toEqual(arrow.table?.pin);
			const reopened = await createEditorHarness(h.notePath, wordNote, 900, h.vault);
			try {
				const r = reopened.renderedStrokeBox(circle.id)!;
				expect(r.y + r.h / 2).toBeCloseTo(word.y + word.height / 2, 1);
				const a = reopened.renderedPoint(circle.id, 16)!, b = reopened.renderedPoint(arrow.id, 0)!;
				expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeLessThan(0.2);
			} finally { reopened.destroy(); }
			const bend = h.renderedPoint(arrow.id, 1)!;
			h.eraseLine([bend[0] - 1, bend[1]], [bend[0] + 1, bend[1]]);
			expect(doc.ink.strokes.some(s => s.id === arrow.id)).toBe(false);
			expect(doc.ink.strokes.some(s => s.id === circle.id)).toBe(true);
			expect(doc.ink.strokes.some(s => s.id === label.id)).toBe(true);
		} finally { h.destroy(); }
	});
	it("upgrades the earlier cell-only circle and neighboring-cell arrow/note without moving their saved points", async () => {
		const h = await createEditorHarness("Word.md", wordNote, 640);
		try {
			const y = h.lineTop(2), word = { x: 220, y: y + 100, width: 56, height: 20 };
			const cell = { ...makeCell(y, { x: 160, y: y + 10, width: 220, height: 220 }), el: {} as HTMLElement };
			const last = sourceCells(wordNote.split("\n")[2])[2];
			const other: TableCell = { ...cell, column: 2, ...last, box: { x: 400, y, width: 200, height: 240 }, content: { x: 410, y: y + 10, width: 180, height: 100 } };
			vi.mocked(measureTableCells).mockReturnValue([cell, other]);
			h.drawStroke(oval(word));
			h.drawStroke([[word.x + word.width / 2, word.y + word.height + 8], [420, word.y + 50], [500, word.y + 60]]);
			h.drawStroke([[530, word.y + 50], [540, word.y + 70], [550, word.y + 50]]);
			const doc = h.store.get(h.notePath);
			expect(doc.ink.strokes.map(s => s.table?.column)).toEqual([1, 2, 2]);
			const old = doc.ink.strokes.map(s => ({ points: structuredClone(s.points), anchor: { ...s.anchor }, box: h.renderedStrokeBox(s.id)! }));
			vi.mocked(enclosureRange).mockReturnValueOnce(textTarget(paragraph, compareFrom, compareFrom + 7, word));
			vi.mocked(cellTextRects).mockReturnValue([word]);
			expect(h.layer.anchorVisibleTableInk()).toBe(3);
			for (let i = 0; i < doc.ink.strokes.length; i++) {
				const s = doc.ink.strokes[i];
				expect(s.table).toMatchObject({ column: 1, quote: "Compare" });
				expect(s.points).toEqual(old[i].points);
				expect(s.anchor).toEqual(old[i].anchor);
				const now = h.renderedStrokeBox(s.id)!;
				expect(now.x).toBeCloseTo(old[i].box.x, 1);
				expect(now.y).toBeCloseTo(old[i].box.y, 1);
			}
			expect(h.layer.anchorVisibleTableInk()).toBe(0);
		} finally { h.destroy(); }
	});
});

describe("Markdown table source mapping", () => {
	it("keeps escaped pipes, empty cells and exact source offsets", () => {
		const row = "| one \\| two |  | `code` |";
		expect(sourceCells(row).map(c => row.slice(c.from, c.to))).toEqual(["one \\| two", "", "`code`"]);
		expect(sourceCells("left | right").map(c => c.from)).toEqual([0, 7]);
	});
	it("skips separators and fenced examples, and distinguishes consecutive tables", () => {
		const src = arrayLines(["```md", ...note.split("\n"), "```", "", ...note.split("\n"), "", ...note.split("\n")]);
		const tables = sourceTables(src);
		expect(tables.map(t => t.start)).toEqual([7, 12]);
		expect(tables[0].rows.map(r => r.line)).toEqual([7, 9, 10]);
	});
});

describe("table annotations through the real editor layer", () => {
	it("fits a circle to the cell text after reflow and erases it at its displayed position", async () => {
		const h = await createEditorHarness("Table.md", note, 640);
		try {
			let cell = makeCell(h.lineTop(2), { x: 160, y: h.lineTop(2) + 10, width: 100, height: 180 });
			vi.mocked(measureTableCells).mockImplementation(() => [cell]);
			h.drawStroke(oval(cell.content));
			const doc = h.store.get(h.notePath), s = doc.ink.strokes[0];
			expect(s.table?.fit).toBe("box");
			expect(s.anchor.line).toBe(2);
			const original = structuredClone(s.points);
			cell = makeCell(h.lineTop(2), { x: 240, y: h.lineTop(2) + 12, width: 170, height: 90 });
			h.setWidth(900);
			const frame = h.renderedStrokeBox(s.id)!;
			expect(frame.x).toBeCloseTo(240 - 8 * 1.7);
			expect(frame.y).toBeCloseTo(cell.content.y - 4);
			expect(frame.w).toBeCloseTo(116 * 1.7);
			expect(frame.h).toBeCloseTo(196 * 0.5);
			expect(s.points).toEqual(original);
			const p = h.renderedPoint(s.id, 16)!;
			h.eraseLine([p[0] - 1, p[1]], [p[0] + 1, p[1]]);
			expect(doc.ink.strokes).toHaveLength(0);
		} finally { h.destroy(); }
	});
	it("keeps margin handwriting rigid while following its row, including changed typography", async () => {
		const h = await createEditorHarness("Table.md", note, 640);
		try {
			let cell = makeCell(h.lineTop(2), { x: 160, y: h.lineTop(2) + 10, width: 100, height: 180 });
			vi.mocked(measureTableCells).mockImplementation(() => [cell]);
			h.drawStroke([[60, cell.content.y + 20], [80, cell.content.y + 40], [100, cell.content.y + 20]]);
			const s = h.store.get(h.notePath).ink.strokes[0];
			expect(s.table?.fit).toBe("rigid");
			cell = makeCell(300, { x: 240, y: 310, width: 200, height: 80 });
			h.setProfile({ charWidth: 10, fontSize: 20, lineHeight: 30 });
			const r = h.renderedStrokeBox(s.id)!;
			expect(r.w).toBeCloseTo(50);
			expect(r.h).toBeCloseTo(25);
			expect(r.x).toBeCloseTo(240 + (60 - 160) * 1.25);
			expect(r.y).toBeCloseTo(310 + 20 * 1.25);
		} finally { h.destroy(); }
	});
	it("splits a wrapped underline into disconnected paths and erases either fragment", async () => {
		const h = await createEditorHarness("Table.md", note, 640);
		try {
			const y = h.lineTop(2) + 10;
			const cell = { ...makeCell(h.lineTop(2), { x: 160, y, width: 120, height: 20 }), el: {} as HTMLElement };
			vi.mocked(measureTableCells).mockReturnValue([cell]);
			vi.mocked(underlineRange).mockReturnValue({ from: 0, to: 10, rect: cell.content, quote: "Some words", before: "", after: "" });
			vi.mocked(cellTextRects).mockReturnValue([cell.content]);
			h.drawStroke([[160, y + 22], [220, y + 23], [280, y + 22]]);
			const s = h.store.get(h.notePath).ink.strokes[0];
			expect(s.table?.fit).toBe("underline");
			vi.mocked(cellTextRects).mockReturnValue([{ x: 200, y: 300, width: 80, height: 20 }, { x: 200, y: 324, width: 40, height: 20 }]);
			h.layer.scheduleRender();
			const layer = h.layer as unknown as { els: Map<string, { el: { getAttribute(k: string): string } }> };
			expect(layer.els.get(s.id)!.el.getAttribute("d").match(/M/g)).toHaveLength(2);
			h.eraseLine([210, 346], [230, 346]);
			expect(h.store.get(h.notePath).ink.strokes).toHaveLength(0);
		} finally { h.destroy(); }
	});
	it("treats closed handwritten letters in the margin as rigid handwriting", async () => {
		const h = await createEditorHarness("Table.md", note, 640);
		try {
			const cell = makeCell(h.lineTop(2), { x: 160, y: h.lineTop(2) + 10, width: 100, height: 180 });
			vi.mocked(measureTableCells).mockReturnValue([cell]);
			h.drawStroke(oval({ x: 40, y: cell.content.y + 20, width: 12, height: 14 }));
			expect(h.store.get(h.notePath).ink.strokes[0].table?.fit).toBe("rigid");
		} finally { h.destroy(); }
	});
	it("persists row/cell identity through edits, sync and reopen", async () => {
		const h = await createEditorHarness("Table.md", note, 640);
		try {
			const cell = makeCell(h.lineTop(2), { x: 160, y: h.lineTop(2) + 10, width: 100, height: 100 });
			vi.mocked(measureTableCells).mockReturnValue([cell]);
			h.drawStroke(oval(cell.content));
			const doc = h.store.get(h.notePath);
			h.dispatchUser({ from: 0, insert: "Introduction\n" });
			await h.store.flush(doc);
			const s = parseInk(doc.lastText).strokes[0];
			expect(s.anchor.line).toBe(3);
			expect(s.table?.column).toBe(1);
			const row = h.view.state.doc.line(4);
			h.dispatchUser({ from: row.from + 2, insert: "New | " });
			await h.store.flush(doc);
			expect(doc.ink.strokes[0].table?.column).toBe(2);
			const reopened = await createEditorHarness(h.notePath, h.view.state.doc.toString(), 800, h.vault);
			try {
				vi.mocked(measureTableCells).mockReturnValue([{ ...cell, line: 3, column: 2, content: { x: 300, y: 200, width: 200, height: 60 } }]);
				expect(reopened.renderedStrokeBox(s.id)?.x).toBeCloseTo(284);
			} finally { reopened.destroy(); }
		} finally { h.destroy(); }
	});
	it("upgrades legacy ink without moving it or rewriting its points", async () => {
		const h = await createEditorHarness("Table.md", note, 640);
		try {
			const cell = makeCell(h.lineTop(2), { x: 160, y: h.lineTop(2) + 10, width: 100, height: 100 });
			vi.mocked(measureTableCells).mockReturnValue([cell]);
			h.drawStroke(oval(cell.content));
			const s = h.store.get(h.notePath).ink.strokes[0];
			delete s.table;
			const points = structuredClone(s.points), before = h.renderedStrokeBox(s.id)!;
			expect(h.layer.anchorVisibleTableInk()).toBe(1);
			expect(h.renderedStrokeBox(s.id)).toEqual(before);
			expect(s.points).toEqual(points);
			expect(h.layer.anchorVisibleTableInk()).toBe(0);
		} finally { h.destroy(); }
	});
	it("upgrades a legacy whole-table anchor and immediately follows rows inserted before its target", async () => {
		const h = await createEditorHarness("Table.md", note, 640);
		try {
			let cell = makeCell(h.lineTop(2), { x: 160, y: h.lineTop(2) + 10, width: 100, height: 100 });
			vi.mocked(measureTableCells).mockImplementation(() => [cell]);
			const doc = h.store.get(h.notePath);
			const old: Stroke = { id: "legacy-table", tool: "pen", color: "ink", size: 2, anchor: { line: 0, hash: hashLine(note.split("\n")[0]) }, points: oval(cell.content) };
			doc.addStrokes([old]);
			const before = h.renderedStrokeBox(old.id), points = structuredClone(old.points), anchor = { ...old.anchor };
			expect(h.layer.anchorVisibleTableInk()).toBe(1);
			expect(old.table?.row).toBe(2);
			expect(old.anchor).toEqual(anchor);
			expect(old.points).toEqual(points);
			expect(h.renderedStrokeBox(old.id)).toEqual(before);
			const row = h.view.state.doc.line(3);
			h.dispatchUser({ from: row.from, insert: "| New | New question |\n" });
			cell = { ...cell, line: 3, content: { ...cell.content, y: cell.content.y + 100 } };
			// Rendering uses the mapped cell position before the debounced save updates metadata.
			expect(h.renderedStrokeBox(old.id)!.y).toBeCloseTo(before!.y + 100);
			await h.store.flush(doc);
			expect(old.table?.row).toBe(3);
			expect(old.anchor).toEqual(anchor);
			expect(old.points).toEqual(points);
		} finally { h.destroy(); }
	});
});

describe("optional table metadata", () => {
	it("round-trips future fields, rescales frames, and preserves invalid future variants", () => {
		const raw = { id: "t", tool: "pen", anchor: { line: 2, hash: "x" }, xy: [0, 0, 10, 10], table: { column: 1, fit: "box", frame: { x: 10, y: 20, width: 80, height: 40, future: true }, future: "kept" } };
		const s = parseStroke(raw)!;
		const ink = { version: 2, contentWidth: 640, strokes: [s], spaces: [] };
		expect(parseInk(serializeInk(ink)).strokes[0].table).toEqual(raw.table);
		expect(rescaleStroke(s, 2, 3).table?.frame).toMatchObject({ x: 20, y: 60, width: 160, height: 120, future: true });
		const unknown = parseStroke({ ...raw, table: { fit: "future" } })!;
		expect(parseInk(serializeInk({ ...ink, strokes: [unknown] })).strokes[0].extra?.table).toEqual({ fit: "future" });
	});
	it("does not pull annotations from surrounding paragraphs into a table", () => {
		const c = makeCell(200, { x: 160, y: 210, width: 100, height: 100 });
		expect(tableCellFor([[10, 100, 0.5], [100, 120, 0.5]], [c], false)).toBeNull();
		const legacy = parseStroke({ id: "plain", xy: [10, 20, 30, 40] }) as Stroke;
		expect(legacy.table).toBeUndefined();
	});
});

describe("reading-view table ink", () => {
	it.each(["cell", "word"])("uses the same %s frame as editing view instead of spreading source lines over the table height", async mode => {
		const h = await createEditorHarness("Table.md", note, 640);
		try {
			const authored = { ...makeCell(h.lineTop(2), { x: 160, y: h.lineTop(2) + 10, width: 100, height: 100 }), ...(mode === "word" ? { el: {} as HTMLElement } : {}) };
			vi.mocked(measureTableCells).mockReturnValue([authored]);
			const word = { x: 180, y: h.lineTop(2) + 50, width: 56, height: 20 };
			if (mode === "word") vi.mocked(enclosureRange).mockReturnValueOnce(textTarget("Some words", 0, 4, word));
			vi.mocked(cellTextRects).mockReturnValue([word]);
			h.drawStroke(oval(mode === "word" ? word : authored.content));
			vi.mocked(measureTableCells).mockReturnValue([{ ...authored, content: { x: 240, y: 200, width: 200, height: 50 } }]);
			vi.mocked(cellTextRects).mockReturnValue([{ x: 240, y: 200, width: 112, height: 20 }]);
			const el = createEl("div");
			Object.defineProperties(el, { isConnected: { value: true }, offsetHeight: { value: 400 } });
			el.addClass = (...classes: string[]) => el.classList.add(...classes);
			const children: { render(): void; unload(): void }[] = [];
			const ctx = {
				sourcePath: h.notePath,
				getSectionInfo: () => ({ text: note, lineStart: 0, lineEnd: 3 }),
				addChild: (child: unknown) => children.push(child as (typeof children)[number]),
			} as unknown as MarkdownPostProcessorContext;
			const host = (h.layer as unknown as { host: InkHost }).host;
			const teardown = registerReading(host, pp => pp(el, ctx));
			try {
				children[0].render();
				expect(el.querySelectorAll("path")).toHaveLength(1);
				expect(el.querySelector("path")?.getAttribute("transform")).toBe(mode === "word" ? "translate(-120 150) scale(2 1)" : "translate(-80 195) scale(2 0.5)");
			} finally { teardown(); }
		} finally { h.destroy(); }
	});
});
