import type { InkRect, LineSource, Point, TableAnchor } from "./model";
import { enclosedWords, resolveTableText, sourceTables, textTarget, unionRects, type TableCell, type TextGlyph } from "./tables";

function box(r: DOMRect): InkRect { return { x: r.left, y: r.top, width: r.width, height: r.height }; }

function textNodes(el: HTMLElement): Text[] {
	const walker = el.ownerDocument.createTreeWalker(el, 4);
	const nodes: Text[] = [];
	let node: Node | null;
	while ((node = walker.nextNode())) if (node.textContent?.trim()) nodes.push(node as Text);
	return nodes;
}

/** Text offsets count whitespace too, including whitespace-only nodes. */
function allTextNodes(el: HTMLElement): Text[] {
	const walker = el.ownerDocument.createTreeWalker(el, 4);
	const nodes: Text[] = [];
	let node: Node | null;
	while ((node = walker.nextNode())) nodes.push(node as Text);
	return nodes;
}

export function cellTextRects(el: HTMLElement, from = 0, to = Infinity, context?: Pick<TableAnchor, "quote" | "before" | "after">): InkRect[] {
	const out: InkRect[] = [];
	if (context?.quote) {
		const resolved = resolveTableText(allTextNodes(el).map(n => n.data).join(""), { from, to, ...context });
		if (!resolved) return [];
		[from, to] = resolved;
	}
	let offset = 0;
	for (const node of allTextNodes(el)) {
		const end = offset + node.length;
		if (end > from && offset < to && node.textContent?.trim()) {
			const range = el.ownerDocument.createRange();
			range.setStart(node, Math.max(0, from - offset));
			range.setEnd(node, Math.min(node.length, to - offset));
			for (const r of Array.from(range.getClientRects())) if (r.width > 0 && r.height > 0) out.push(box(r));
		}
		offset = end;
	}
	// Inline emphasis and code give several rectangles on the same visual row.
	const rows: InkRect[] = [];
	for (const r of out) {
		const row = rows.find(a => Math.abs(a.y - r.y) < Math.min(a.height, r.height) / 2);
		if (row) Object.assign(row, unionRects([row, r]));
		else rows.push({ ...r });
	}
	return rows;
}

function cellGlyphs(el: HTMLElement): { text: string; glyphs: TextGlyph[] } {
	const nodes = allTextNodes(el);
	const text = nodes.map(n => n.data).join("");
	const glyphs: TextGlyph[] = [];
	let offset = 0;
	for (const node of nodes) {
		let ch = 0;
		for (const char of node.data) {
			const end = ch + char.length;
			if (char.trim()) {
				const range = el.ownerDocument.createRange();
				range.setStart(node, ch); range.setEnd(node, end);
				const r = box(range.getBoundingClientRect());
				if (r.width > 0 && r.height > 0) glyphs.push({ from: offset + ch, to: offset + end, rect: r });
			}
			ch = end;
		}
		offset += node.length;
	}
	return { text, glyphs };
}

export function enclosureRange(el: HTMLElement, loop: readonly Point[]) {
	const { text, glyphs } = cellGlyphs(el);
	return enclosedWords(text, glyphs, loop);
}

/** Hit-test glyphs for a hand-drawn underline without asking the outer CodeMirror widget for positions. */
export function underlineRange(el: HTMLElement, stroke: InkRect) {
	let from = Infinity, to = -1;
	const rects: InkRect[] = [];
	const { text, glyphs } = cellGlyphs(el);
	for (const glyph of glyphs) {
		const r = glyph.rect;
		const y = stroke.y + stroke.height / 2;
		if (r.width <= 0 || y < r.y + r.height / 2 || y > r.y + r.height + r.height * 0.6 ||
			r.x + r.width <= stroke.x || r.x >= stroke.x + stroke.width) continue;
		from = Math.min(from, glyph.from); to = Math.max(to, glyph.to); rects.push(r);
	}
	const rect = unionRects(rects);
	return rect && to > from ? textTarget(text, from, to, rect) : null;
}

/** Measured viewport pixels are converted by the caller into its own layer coordinates. */
export function measureTableCells(root: HTMLElement, src: LineSource, lineAt: (table: HTMLElement) => number | null): TableCell[] {
	const sources = sourceTables(src);
	if (!sources.length) return [];
	const cells: TableCell[] = [];
	const rendered = Array.from(root.querySelectorAll<HTMLElement>("table"));
	if (root.matches?.("table")) rendered.unshift(root);
	for (const table of rendered) {
		const line = lineAt(table);
		if (line === null) continue;
		const source = sources.find(t => line >= t.start && line <= t.end);
		if (!source) continue;
		const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>("tr")).filter(r => r.closest("table") === table);
		if (rows.length !== source.rows.length) continue;
		for (let i = 0; i < rows.length; i++) {
			const row = source.rows[i];
			for (let col = 0; col < rows[i].cells.length; col++) {
				const el = rows[i].cells[col], sc = row.cells[col];
				if (!sc) continue;
				const bounds = box(el.getBoundingClientRect());
				if (bounds.width <= 0 || bounds.height <= 0 || !textNodes(el).length) continue;
				const content = unionRects(cellTextRects(el));
				if (content) cells.push({ line: row.line, column: col, from: sc.from, to: sc.to, box: bounds, content, el });
			}
		}
	}
	return cells;
}
