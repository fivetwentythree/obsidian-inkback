/** Source rows and geometry shared by editing and reading views. No Obsidian imports. */
import type { InkRect, LineSource, Point, Stroke, TableAnchor } from "./model";

export interface SourceCell { from: number; to: number }
export interface TableRow { line: number; cells: SourceCell[] }
export interface SourceTable { start: number; end: number; rows: TableRow[] }
export interface TableCell {
	line: number;
	column: number;
	from: number;
	to: number;
	box: InkRect;
	content: InkRect;
	el?: HTMLElement;
}
export interface TablePlacement {
	origin: [number, number];
	scale: [number, number];
	/** Separate paths when an underline's text wraps onto several rows. */
	parts?: Point[][];
}

export interface CellTextTarget {
	from: number;
	to: number;
	quote: string;
	before: string;
	after: string;
	rect: InkRect;
}

export function unionRects(rs: readonly InkRect[]): InkRect | null {
	if (!rs.length) return null;
	const x = Math.min(...rs.map(r => r.x)), y = Math.min(...rs.map(r => r.y));
	return { x, y, width: Math.max(...rs.map(r => r.x + r.width)) - x, height: Math.max(...rs.map(r => r.y + r.height)) - y };
}

export function textTarget(text: string, from: number, to: number, rect: InkRect): CellTextTarget {
	return { from, to, quote: text.slice(from, to), before: text.slice(Math.max(0, from - 32), from), after: text.slice(to, to + 32), rect };
}

/** Exact quote plus local context distinguishes repeated words and survives edits earlier in a cell. */
export function resolveTableText(text: string, target: Pick<TableAnchor, "from" | "to" | "quote" | "before" | "after">): [number, number] | null {
	const { from, to, quote } = target;
	if (from === undefined || to === undefined) return null;
	if (!quote) return from >= 0 && to > from && to <= text.length ? [from, to] : null;
	const candidates: { from: number; context: number }[] = [];
	for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
		let context = 0;
		const before = target.before ?? "", after = target.after ?? "";
		const word = (s: string): boolean => /[\p{L}\p{N}]/u.test(s);
		if (word(quote[0]) && !word(before.slice(-1)) && word(text.slice(Math.max(0, at - 1), at))) continue;
		if (word(quote.slice(-1)) && !word(after.slice(0, 1)) && word(text.slice(at + quote.length, at + quote.length + 1))) continue;
		for (let i = 1; i <= before.length && at - i >= 0 && before[before.length - i] === text[at - i]; i++) context++;
		for (let i = 0; i < after.length && text[at + quote.length + i] === after[i]; i++) context++;
		candidates.push({ from: at, context });
	}
	if (!candidates.length) return null;
	candidates.sort((a, b) => b.context - a.context || Math.abs(a.from - from) - Math.abs(b.from - from));
	return [candidates[0].from, candidates[0].from + quote.length];
}

export function pointInLoop(x: number, y: number, points: readonly Point[]): boolean {
	let inside = false;
	for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
		const a = points[i], b = points[j];
		if ((a[1] > y) !== (b[1] > y) && x < (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
	}
	return inside;
}

export interface TextGlyph { from: number; to: number; rect: InkRect }

/** Select whole enclosed words; a clipped fragment of the adjacent word must not change the target. */
export function enclosedWords(text: string, glyphs: readonly TextGlyph[], loop: readonly Point[]): CellTextTarget | null {
	const selected: { from: number; to: number; glyphs: TextGlyph[] }[] = [];
	for (const match of text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)) {
		const from = match.index, to = from + match[0].length;
		const word = glyphs.filter(g => g.from >= from && g.to <= to);
		if (!word.length) continue;
		const enclosed = word.filter(g => pointInLoop(g.rect.x + g.rect.width / 2, g.rect.y + g.rect.height / 2, loop));
		if (enclosed.length / word.length >= 0.75) selected.push({ from, to, glyphs: word });
	}
	const rect = unionRects(selected.flatMap(w => w.glyphs.map(g => g.rect)));
	return rect && selected.length ? textTarget(text, selected[0].from, selected[selected.length - 1].to, rect) : null;
}

/** Closest point on a rendered polyline, including sparse long arrow segments. */
export function closestStrokePoint(points: readonly Point[], origin: [number, number], scale: [number, number], probe: readonly number[]): { point: [number, number]; distance: number } {
	let best: [number, number] = [0, 0], distance = Infinity;
	for (let i = 0; i < points.length; i++) {
		const a = points[Math.max(0, i - 1)], b = points[i];
		const ax = a[0] * scale[0] + origin[0], ay = a[1] * scale[1] + origin[1];
		const dx = (b[0] - a[0]) * scale[0], dy = (b[1] - a[1]) * scale[1];
		const length = dx * dx + dy * dy;
		const t = length ? Math.max(0, Math.min(1, ((probe[0] - ax) * dx + (probe[1] - ay) * dy) / length)) : 0;
		const point: [number, number] = [ax + t * dx, ay + t * dy];
		const d = Math.hypot(point[0] - probe[0], point[1] - probe[1]);
		if (d < distance) { best = point; distance = d; }
	}
	return { point: best, distance };
}

/** Split unescaped pipes, retaining source offsets and ignoring optional outside pipes. */
export function sourceCells(text: string): SourceCell[] {
	const pipes: number[] = [];
	let slashes = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "|" && slashes % 2 === 0) pipes.push(i);
		slashes = text[i] === "\\" ? slashes + 1 : 0;
	}
	if (!pipes.length) return [];
	const start = /^\s*(?:>\s*)*/.exec(text)?.[0].length ?? 0;
	const edges = [start - 1, ...pipes, text.length];
	const cells: SourceCell[] = [];
	for (let i = 1; i < edges.length; i++) {
		let from = edges[i - 1] + 1;
		let to = edges[i];
		if ((i === 1 && text.slice(from, to).trim() === "") || (i === edges.length - 1 && text.slice(from, to).trim() === "")) continue;
		while (from < to && /\s/.test(text[from])) from++;
		while (to > from && /\s/.test(text[to - 1])) to--;
		cells.push({ from, to });
	}
	return cells;
}

export function sourceTables(src: LineSource): SourceTable[] {
	const tables: SourceTable[] = [];
	let fence: string | undefined;
	for (let i = 0; i < src.count - 1; i++) {
		const mark = /^\s*(?:>\s*)*(`{3,}|~{3,})/.exec(src.get(i))?.[1];
		if (mark) {
			if (!fence) fence = mark;
			else if (mark[0] === fence[0] && mark.length >= fence.length) fence = undefined;
			continue;
		}
		if (fence) continue;
		const header = sourceCells(src.get(i));
		const dividerText = src.get(i + 1);
		const divider = sourceCells(dividerText);
		if (!header.length || divider.length !== header.length || !divider.every(c => /^:?-+:?$/.test(dividerText.slice(c.from, c.to)))) continue;
		const rows = [{ line: i, cells: header }];
		let end = i + 1;
		while (end + 1 < src.count) {
			const cells = sourceCells(src.get(end + 1));
			if (!cells.length) break;
			rows.push({ line: ++end, cells });
		}
		tables.push({ start: i, end, rows });
		i = end;
	}
	return tables;
}

function distance(x: number, y: number, r: InkRect): number {
	return Math.hypot(Math.max(r.x - x, 0, x - r.x - r.width), Math.max(r.y - y, 0, y - r.y - r.height));
}

/** Find the cell enclosed by a loop, or touched by an arrow/mark; margins follow an edge cell. */
export function tableCellFor(points: readonly Point[], cells: readonly TableCell[], closed: boolean): TableCell | null {
	if (!points.length) return null;
	const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
	const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
	const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
	const probes = closed ? [[cx, cy]] : [points[points.length - 1], points[0], [cx, cy]];
	for (const p of probes) {
		const hit = cells.find(c => distance(p[0], p[1], c.box) === 0);
		if (hit) return hit;
	}
	// Only use a margin frame when vertically alongside a rendered table row.
	return cells.filter(c => cy >= c.box.y && cy <= c.box.y + c.box.height)
		.sort((a, b) => distance(cx, cy, a.box) - distance(cx, cy, b.box))[0] ?? null;
}

export function tableAnchor(cell: TableCell, top: number, kx: number, ky: number, fit: TableAnchor["fit"], frame = cell.content): TableAnchor {
	return { column: cell.column, fit, frame: { x: frame.x / kx, y: (frame.y - top) / ky, width: frame.width / kx, height: frame.height / ky } };
}

export function placeTableStroke(s: Stroke, cell: TableCell, scale: [number, number], textRects?: InkRect[]): TablePlacement | null {
	const t = s.table;
	if (!t) return null;
	const f = t.frame;
	const hasRange = t.from !== undefined && t.to !== undefined;
	const target = hasRange ? unionRects(textRects ?? []) : cell.content;
	if (!target) return null;
	if (t.fit === "underline" && textRects?.length) {
		const parts = textRects.map(r => s.points.map(([x, y, p]): Point => [
			r.x + (x - f.x) * r.width / f.width,
			r.y + r.height + (y - f.y - f.height) * scale[1], p,
		]));
		return { origin: [0, 0], scale: [1, 1], parts };
	}
	// A temporarily missing text range must use the ordinary line fallback, not another cell's text.
	if (t.fit === "underline") return null;
	const kx = t.fit === "box" ? target.width / f.width : scale[0];
	const ky = t.fit === "box" ? target.height / f.height : scale[1];
	const px = t.fit === "rigid" ? t.pin?.x ?? 0 : 0;
	const py = t.fit === "rigid" ? t.pin?.y ?? 0 : 0;
	return { origin: [target.x + px * target.width - (f.x + px * f.width) * kx, target.y + py * target.height - (f.y + py * f.height) * ky], scale: [kx, ky] };
}
