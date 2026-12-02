/**
 * Sidecar model: the v2 ink file format shared with the inkback CLI.
 *
 * One JSON file per note at `<inkFolder>/<note vault path>.json`. Each stroke is anchored to a
 * source line by `{line, hash}`; its points are relative to (left edge of the text column, top of
 * the anchor line), or to (left edge, top of the drawing space) when `space` is set.
 *
 * Everything this module reads it also writes back: unknown keys on the file, on strokes and on
 * spaces are kept in `extra` and serialized after the known keys, so a sidecar written by another
 * editor survives a round trip through this plugin.
 */

export const INK_VERSION = 2;
/** v2 coordinates are integers in tenths of a px. */
export const XY_SCALE = 10;
/** v2 pressure values are integers in hundredths. */
export const P_SCALE = 100;
export const DEFAULT_PRESSURE = 0.5;
export const ANCHOR_SEARCH_RADIUS = 200;
export const DEFAULT_PEN_SIZE = 1.6;
export const DEFAULT_HIGHLIGHTER_SIZE = 12;
export const SPACE_MIN_HEIGHT = 48;
export const SPACE_MAX_HEIGHT = 50000;
export const SPACE_INK_PAD = 8;

export const PEN_STYLES = ["ball", "dashed", "dotted", "notes"] as const;
export const SHAPE_KINDS = [
	"line", "arrow", "rectangle", "triangle", "polygon", "ellipse",
	"circle", "polyline", "arc", "parabola", "curve",
] as const;

export type Tool = "pen" | "highlighter";
export type PenStyle = (typeof PEN_STYLES)[number];
export type ShapeKind = (typeof SHAPE_KINDS)[number];
/** x, y in px, pressure in [0, 1]. */
export type Point = [number, number, number];

export interface Anchor {
	line: number;
	hash: string;
}

export interface TextRange {
	ch: number;
	endLine: number;
	endCh: number;
}

export interface CharAnchor {
	line: number;
	ch: number;
	dx: number;
	dy: number;
}

export interface InkRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Optional cell frame, in canonical coordinates relative to the stroke's source row. */
export interface TableAnchor {
	column: number;
	/** Target row relative to anchor.line, used when upgrading old whole-table anchors. */
	row?: number;
	frame: InkRect;
	fit: "box" | "rigid" | "underline";
	/** Offsets and context in the cell's rendered text for a word, phrase or underline. */
	from?: number;
	to?: number;
	quote?: string;
	before?: string;
	after?: string;
	/** Normalized point on the target that a rigid arrow/note follows as the target changes size. */
	pin?: { x: number; y: number };
}

/**
 * The char anchor that keeps a new stroke where it was drawn: the stroke's origin is the char's
 * top-left plus (kx * dx, ky * dy), so it equals (0, lineTop) now and follows the char when the
 * line rewraps or renders at a different device typography scale.
 * Coordinates are layer px: x from the text column's left edge, y from the document top.
 */
export function charAnchorAt(
	line: number,
	ch: number,
	charX: number,
	charY: number,
	lineTop: number,
	kx = 1,
	ky = 1,
): CharAnchor {
	const r = (v: number): number => Math.round(v * 10) / 10 + 0;
	return { line, ch, dx: r(-charX / kx), dy: r((lineTop - charY) / ky) };
}

/** Origin of a char-anchored stroke, from where its char is drawn now at scale (kx, ky). */
export function charOrigin(c: CharAnchor, charX: number, charY: number, kx = 1, ky = 1): [number, number] {
	return [charX + kx * c.dx, charY + ky * c.dy];
}

/** Authoring typography metrics (CSS px) for cross-device scaling. Optional v2 metadata. */
export interface Metrics {
	fontSize: number;
	lineHeight: number;
	charWidth: number;
}

/** Compute [kx, ky] to render ink authored under `saved` metrics on a view with `cur` metrics. */
export function inkScale(saved: Metrics | undefined, cur: Metrics): [number, number] {
	if (!saved) return [1, 1];
	const clamp = (v: number): number => (Number.isFinite(v) && v > 0 ? Math.min(4, Math.max(0.25, v)) : 1);
	const kx = cur.charWidth > 0 && saved.charWidth > 0 ? cur.charWidth / saved.charWidth : cur.fontSize / saved.fontSize;
	const ky = cur.lineHeight > 0 && saved.lineHeight > 0 ? cur.lineHeight / saved.lineHeight : cur.fontSize / saved.fontSize;
	return [clamp(kx), clamp(ky)];
}

/** Rescale a stroke's canonical coordinates, width, and char offset by (kx, ky). */
export function rescaleStroke(s: Stroke, kx: number, ky: number): Stroke {
	if (kx === 1 && ky === 1) return s;
	const kAvg = (kx + ky) / 2;
	const out: Stroke = {
		...s,
		size: Math.round(s.size * kAvg * 100) / 100,
		points: quantizePoints(s.points.map(([x, y, p]) => [x * kx, y * ky, p])),
	};
	if (s.char) {
		const r = (v: number): number => Math.round(v * 10) / 10 + 0;
		out.char = { ...s.char, dx: r(s.char.dx * kx), dy: r(s.char.dy * ky) };
	}
	if (s.table) out.table = { ...s.table, frame: { ...s.table.frame, x: s.table.frame.x * kx, y: s.table.frame.y * ky, width: s.table.frame.width * kx, height: s.table.frame.height * ky } };
	return out;
}

export interface Stroke {
	id: string;
	tool: Tool;
	color: string;
	size: number;
	style?: PenStyle;
	anchor: Anchor;
	points: Point[];
	shape?: ShapeKind;
	text?: TextRange;
	char?: CharAnchor;
	table?: TableAnchor;
	space?: string;
	/** Review round the stroke was drawn for (1-based). Written by this plugin; inkback ignores it. */
	round?: number;
	extra?: Record<string, unknown>;
}

export interface Space {
	id: string;
	after: Anchor | "end";
	height: number;
	extra?: Record<string, unknown>;
}

export interface ReviewMeta {
	/** Round the reviewer last sent. */
	round?: number;
	/** ISO time of the last explicit send. */
	submittedAt?: string;
	/** Keys another tool wrote inside `review`, kept as they are. */
	extra?: Record<string, unknown>;
}

export interface InkFile {
	version: number;
	contentWidth: number;
	metrics?: Metrics;
	strokes: Stroke[];
	spaces: Space[];
	review?: ReviewMeta;
	extra?: Record<string, unknown>;
	/** Set by parse when the text was not a valid sidecar. */
	malformed?: boolean;
	/** Strokes parse could not read. */
	dropped?: number;
}

export function emptyInk(): InkFile {
	return { version: INK_VERSION, contentWidth: 0, strokes: [], spaces: [] };
}

// ---------------------------------------------------------------------------------------------
// Line hash and anchors
// ---------------------------------------------------------------------------------------------

/** FNV-1a 32-bit over the UTF-16 code units of the trimmed line, in base 36. */
export function hashLine(text: string): string {
	const s = text.trim();
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(36);
}

export const BLANK_HASH = hashLine("");

/** Anything that can hand out lines by 0-based index. */
export interface LineSource {
	readonly count: number;
	get(i: number): string;
}

export function arrayLines(lines: readonly string[]): LineSource {
	return { count: lines.length, get: (i) => lines[i] ?? "" };
}

/** CodeMirror 6 line split: `\r\n`, `\r` or `\n`; a trailing newline gives a last empty line. */
export function splitLines(text: string): string[] {
	return text.split(/\r\n?|\n/);
}

export type AnchorStatus = "exact" | "moved" | "clamped";

/**
 * Where a saved anchor sits in the current text: the saved line when its hash matches; else the
 * nearest non-blank line with the same hash within `radius` lines (below before above on ties);
 * else the saved line clamped into the document. A blank-line hash never searches.
 */
export function resolveAnchor(src: LineSource, line: number, hash: string, radius = ANCHOR_SEARCH_RADIUS): [number, AnchorStatus] {
	const n = src.count;
	if (n <= 0) return [0, "clamped"];
	const ln = Number.isFinite(line) ? Math.floor(line) : 0;
	const clamped = Math.min(Math.max(ln, 0), n - 1);
	if (ln >= 0 && ln < n && hashLine(src.get(ln)) === hash) return [ln, "exact"];
	if (hash === BLANK_HASH) return [clamped, "clamped"];
	const matches = (i: number): boolean => {
		const t = src.get(i);
		return t.trim() !== "" && hashLine(t) === hash;
	};
	for (let d = 1; d <= radius; d++) {
		const below = ln + d;
		const above = ln - d;
		if (below >= n && above < 0) break;
		if (below >= 0 && below < n && matches(below)) return [below, "moved"];
		if (above >= 0 && above < n && matches(above)) return [above, "moved"];
	}
	return [clamped, "clamped"];
}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isIndex = (v: unknown): v is number => isNum(v) && v >= 0 && Math.floor(v) === v;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const clamp01 = (v: number): number => Math.min(Math.max(v, 0), 1);
const round = (v: number, digits: number): number => {
	const f = 10 ** digits;
	return Math.round(v * f) / f;
};
/** Integer quantization; `+ 0` turns -0 into 0 so equal input always gives equal JSON. */
const quant = (v: number, scale: number): number => Math.round(v * scale) + 0;

const STROKE_KEYS = new Set(["id", "tool", "color", "size", "style", "anchor", "xy", "p", "points", "shape", "text", "char", "table", "space", "round", "page"]);
const SPACE_KEYS = new Set(["id", "after", "height"]);
const REVIEW_KEYS = new Set(["round", "submittedAt"]);
const FILE_KEYS = new Set(["version", "contentWidth", "metrics", "strokes", "spaces", "pages", "review"]);

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function setProp(o: Record<string, unknown>, k: string, v: unknown): void {
	if (k === "__proto__") Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
	else o[k] = v;
}

function extras(raw: Record<string, unknown>, known: Set<string>): Record<string, unknown> | undefined {
	let out: Record<string, unknown> | undefined;
	for (const k of Object.keys(raw)) {
		if (known.has(k)) continue;
		out ??= {};
		setProp(out, k, raw[k]);
	}
	return out;
}

function decodeXY(xy: readonly unknown[], pr: unknown): Point[] {
	const ps = Array.isArray(pr) ? (pr as unknown[]) : null;
	const out: Point[] = [];
	let x = 0;
	let y = 0;
	let p = 0;
	let pOk = ps !== null;
	for (let i = 0; i + 1 < xy.length; i += 2) {
		const dx = xy[i];
		const dy = xy[i + 1];
		if (!isNum(dx) || !isNum(dy)) break;
		x += Math.round(dx);
		y += Math.round(dy);
		const k = i / 2;
		const pk = ps?.[k];
		if (pOk && isNum(pk)) p += Math.round(pk);
		else pOk = false;
		out.push([x / XY_SCALE, y / XY_SCALE, pOk ? clamp01(p / P_SCALE) : DEFAULT_PRESSURE]);
	}
	return out;
}

function parsePoint(raw: unknown): Point | null {
	if (!Array.isArray(raw) || raw.length < 2) return null;
	const [x, y, p] = raw as unknown[];
	if (!isNum(x) || !isNum(y)) return null;
	return [x, y, isNum(p) ? clamp01(p) : DEFAULT_PRESSURE];
}

function parseAnchor(raw: unknown): Anchor | null {
	if (!isObj(raw) || !isIndex(raw.line) || typeof raw.hash !== "string") return null;
	return { line: raw.line, hash: raw.hash };
}

export function parseStroke(raw: unknown): Stroke | null {
	if (!isObj(raw)) return null;
	let points: Point[] = [];
	if (Array.isArray(raw.xy)) points = decodeXY(raw.xy, raw.p);
	else if (Array.isArray(raw.points)) points = raw.points.map(parsePoint).filter((p): p is Point => p !== null);
	if (points.length === 0) return null;
	const tool: Tool = raw.tool === "highlighter" ? "highlighter" : "pen";
	const a = isObj(raw.anchor) ? raw.anchor : {};
	const line = isNum(a.line) && a.line >= 0 ? Math.floor(a.line) : 0;
	const size = isNum(raw.size) && raw.size > 0 ? raw.size : tool === "highlighter" ? DEFAULT_HIGHLIGHTER_SIZE : DEFAULT_PEN_SIZE;
	const s: Stroke = {
		id: typeof raw.id === "string" && raw.id ? raw.id : newId(),
		tool,
		color: typeof raw.color === "string" && raw.color ? raw.color : "ink",
		size,
		anchor: { line, hash: typeof a.hash === "string" ? a.hash : "" },
		points,
	};
	if (tool === "pen") s.style = PEN_STYLES.includes(raw.style as PenStyle) ? (raw.style as PenStyle) : "ball";
	if (SHAPE_KINDS.includes(raw.shape as ShapeKind)) s.shape = raw.shape as ShapeKind;
	const t = raw.text;
	if (tool === "highlighter" && isObj(t) && isIndex(t.ch) && isIndex(t.endLine) && isIndex(t.endCh)) {
		if (!(t.endLine < line || (t.endLine === line && t.endCh < t.ch))) s.text = { ch: t.ch, endLine: t.endLine, endCh: t.endCh };
	}
	const c = raw.char;
	if (!s.text && isObj(c) && isIndex(c.line) && isIndex(c.ch) && isNum(c.dx) && isNum(c.dy)) {
		s.char = { line: c.line, ch: c.ch, dx: round(c.dx, 1), dy: round(c.dy, 1) };
	}
	if (typeof raw.space === "string" && raw.space) s.space = raw.space;
	const tb = raw.table;
	if (isObj(tb) && isIndex(tb.column) && (tb.row === undefined || (isNum(tb.row) && Number.isInteger(tb.row))) && ["box", "rigid", "underline"].includes(String(tb.fit)) && isObj(tb.frame)) {
		const f = tb.frame;
		const hasRange = isIndex(tb.from) && isIndex(tb.to) && tb.to > tb.from;
		const validRange = tb.from === undefined && tb.to === undefined ? tb.fit !== "underline" : hasRange;
		const validText = (tb.quote === undefined || (hasRange && typeof tb.quote === "string" && tb.quote.length > 0)) &&
			(tb.before === undefined || typeof tb.before === "string") && (tb.after === undefined || typeof tb.after === "string");
		const validPin = tb.pin === undefined || (isObj(tb.pin) && isNum(tb.pin.x) && isNum(tb.pin.y));
		if (isNum(f.x) && isNum(f.y) && isNum(f.width) && f.width > 0 && isNum(f.height) && f.height > 0 &&
			validRange && validText && validPin) {
			s.table = { ...tb, column: tb.column, fit: tb.fit as TableAnchor["fit"], frame: { ...f, x: f.x, y: f.y, width: f.width, height: f.height } };
		}
	}
	if (isIndex(raw.round) && raw.round > 0) s.round = raw.round;
	const ex = extras(raw, STROKE_KEYS);
	if (ex) s.extra = ex;
	if (raw.table !== undefined && !s.table) s.extra = { ...s.extra, table: raw.table };
	return s;
}

/** Height of a legacy `pages` entry, which loads as a drawing space. */
export function legacyPageHeight(contentWidth: number): number {
	const col = contentWidth > 50 ? contentWidth : 700;
	const margin = 37.8;
	const scale = (816 - 2 * margin) / (col + 64);
	return Math.round((1056 - 2 * margin) / scale);
}

const clampSpace = (h: number): number => Math.min(SPACE_MAX_HEIGHT, Math.max(SPACE_MIN_HEIGHT, Math.ceil(h)));

/** Parse sidecar text. Never throws: invalid JSON gives an empty file with `malformed` set. */
export function parseInk(text: string | null | undefined): InkFile {
	const ink = emptyInk();
	if (!text) return ink;
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { ...ink, malformed: true };
	}
	if (!isObj(raw) || !Array.isArray(raw.strokes)) return { ...ink, malformed: true };
	if (isNum(raw.version)) ink.version = raw.version;
	if (isNum(raw.contentWidth) && raw.contentWidth > 0) ink.contentWidth = raw.contentWidth;
	if (
		isObj(raw.metrics) &&
		isNum(raw.metrics.fontSize) &&
		raw.metrics.fontSize > 0 &&
		isNum(raw.metrics.lineHeight) &&
		raw.metrics.lineHeight > 0 &&
		isNum(raw.metrics.charWidth) &&
		raw.metrics.charWidth > 0
	) {
		ink.metrics = {
			fontSize: round(raw.metrics.fontSize, 2),
			lineHeight: round(raw.metrics.lineHeight, 2),
			charWidth: round(raw.metrics.charWidth, 2),
		};
	}

	const ids = new Set<string>();
	for (const sp of Array.isArray(raw.spaces) ? (raw.spaces as unknown[]) : []) {
		if (!isObj(sp) || typeof sp.id !== "string" || !sp.id || !isNum(sp.height) || ids.has(sp.id)) continue;
		const after = sp.after === "end" ? "end" : parseAnchor(sp.after);
		if (!after) continue;
		ids.add(sp.id);
		const space: Space = { id: sp.id, after, height: clampSpace(sp.height) };
		const ex = extras(sp, SPACE_KEYS);
		if (ex) space.extra = ex;
		ink.spaces.push(space);
	}
	const pageToSpace = new Map<string, string>();
	if (Array.isArray(raw.pages)) {
		const h = legacyPageHeight(ink.contentWidth);
		for (const pg of raw.pages as unknown[]) {
			if (!isObj(pg) || typeof pg.id !== "string" || !pg.id || pageToSpace.has(pg.id)) continue;
			const after = pg.after === "end" ? "end" : parseAnchor(pg.after);
			if (!after) continue;
			let sid = pg.id;
			while (ids.has(sid)) sid += "_";
			ids.add(sid);
			pageToSpace.set(pg.id, sid);
			ink.spaces.push({ id: sid, after, height: h });
		}
	}

	let dropped = 0;
	const seen = new Set<string>();
	for (const r of raw.strokes as unknown[]) {
		const s = parseStroke(r);
		if (!s) {
			dropped++;
			continue;
		}
		const page = isObj(r) ? r.page : undefined;
		if (!s.space && typeof page === "string" && pageToSpace.has(page)) s.space = pageToSpace.get(page);
		while (seen.has(s.id)) s.id += "_";
		seen.add(s.id);
		ink.strokes.push(s);
	}
	if (dropped) ink.dropped = dropped;
	fitSpacesToInk(ink);

	if (isObj(raw.review)) {
		const rv: ReviewMeta = {};
		if (isIndex(raw.review.round)) rv.round = raw.review.round;
		if (typeof raw.review.submittedAt === "string") rv.submittedAt = raw.review.submittedAt;
		const rex = extras(raw.review, REVIEW_KEYS);
		if (rex) rv.extra = rex;
		ink.review = rv;
	}
	const ex = extras(raw, FILE_KEYS);
	if (ex) ink.extra = ex;
	return ink;
}

/** Grow each drawing space to hold its ink (never shrinks). */
export function fitSpacesToInk(ink: InkFile): void {
	const bottoms = new Map<string, number>();
	for (const s of ink.strokes) {
		if (!s.space) continue;
		let b = -Infinity;
		for (const p of s.points) b = Math.max(b, p[1]);
		b += s.size / 2;
		bottoms.set(s.space, Math.max(bottoms.get(s.space) ?? -Infinity, b));
	}
	for (const sp of ink.spaces) {
		const b = bottoms.get(sp.id);
		if (b !== undefined) sp.height = Math.max(sp.height, clampSpace(b + SPACE_INK_PAD));
	}
}

// ---------------------------------------------------------------------------------------------
// Serialization (always v2)
// ---------------------------------------------------------------------------------------------

function keepsPressure(s: Stroke): boolean {
	if (s.tool !== "pen" || (s.style ?? "ball") !== "notes" || s.shape) return false;
	const def = quant(DEFAULT_PRESSURE, P_SCALE);
	return s.points.some((p) => quant(clamp01(p[2]), P_SCALE) !== def);
}

/** Disk form of one stroke, keys in a fixed order: the order the inkback goldens pin. */
export function serializeStroke(s: Stroke): Record<string, unknown> {
	const out: Record<string, unknown> = { id: s.id, tool: s.tool, color: s.color, size: round(s.size, 2) };
	if (s.tool === "pen") out.style = s.style && PEN_STYLES.includes(s.style) ? s.style : "ball";
	out.anchor = { line: s.anchor.line, hash: s.anchor.hash };
	const xy: number[] = [];
	const ps: number[] = [];
	const withP = keepsPressure(s);
	let px = 0;
	let py = 0;
	let pp = 0;
	for (const [x, y, p] of s.points) {
		const qx = quant(x, XY_SCALE);
		const qy = quant(y, XY_SCALE);
		xy.push(qx - px + 0, qy - py + 0);
		px = qx;
		py = qy;
		if (withP) {
			const qp = quant(clamp01(p), P_SCALE);
			ps.push(qp - pp + 0);
			pp = qp;
		}
	}
	out.xy = xy;
	if (withP) out.p = ps;
	if (s.shape) out.shape = s.shape;
	if (s.text) out.text = { ch: s.text.ch, endLine: s.text.endLine, endCh: s.text.endCh };
	if (s.char && !s.text) out.char = { line: s.char.line, ch: s.char.ch, dx: round(s.char.dx, 1), dy: round(s.char.dy, 1) };
	if (s.table) out.table = s.table;
	if (s.space) out.space = s.space;
	if (s.round) out.round = s.round;
	if (s.extra) for (const [k, v] of Object.entries(s.extra)) if (!hasOwn(out, k)) setProp(out, k, v);
	return out;
}

export function serializeInk(ink: InkFile): string {
	const out: Record<string, unknown> = {
		version: INK_VERSION,
		contentWidth: round(ink.contentWidth || 0, 2),
	};
	if (ink.metrics) {
		out.metrics = {
			fontSize: round(ink.metrics.fontSize, 2),
			lineHeight: round(ink.metrics.lineHeight, 2),
			charWidth: round(ink.metrics.charWidth, 2),
		};
	}
	out.strokes = ink.strokes.map(serializeStroke);
	if (ink.spaces.length > 0) {
		out.spaces = ink.spaces.map((sp) => {
			const o: Record<string, unknown> = {
				id: sp.id,
				after: sp.after === "end" ? "end" : { line: sp.after.line, hash: sp.after.hash },
				height: Math.ceil(sp.height),
			};
			if (sp.extra) for (const [k, v] of Object.entries(sp.extra)) if (!hasOwn(o, k)) setProp(o, k, v);
			return o;
		});
	}
	if (ink.review && (ink.review.round !== undefined || ink.review.submittedAt !== undefined || ink.review.extra)) {
		const rv: Record<string, unknown> = {};
		if (ink.review.round !== undefined) rv.round = ink.review.round;
		if (ink.review.submittedAt !== undefined) rv.submittedAt = ink.review.submittedAt;
		if (ink.review.extra) for (const [k, v] of Object.entries(ink.review.extra)) if (!hasOwn(rv, k)) setProp(rv, k, v);
		out.review = rv;
	}
	if (ink.extra) for (const [k, v] of Object.entries(ink.extra)) if (!hasOwn(out, k)) setProp(out, k, v);
	return JSON.stringify(out);
}

/** Quantize points the way the disk format does, so in-memory ink equals what reloads. */
export function quantizePoints(points: Point[]): Point[] {
	return points.map(([x, y, p]) => [quant(x, XY_SCALE) / XY_SCALE, quant(y, XY_SCALE) / XY_SCALE, quant(clamp01(p), P_SCALE) / P_SCALE]);
}

let idCounter = 0;
export function newId(): string {
	idCounter = (idCounter + 1) % 1296;
	return (
		Date.now().toString(36) +
		Math.floor(Math.random() * 0x7fffffff).toString(36).padStart(6, "0").slice(0, 6) +
		idCounter.toString(36).padStart(2, "0")
	);
}

/** Sidecar path for a note: `<folder>/<note path>.json`, `.md` kept. */
export function sidecarPath(notePath: string, folder: string): string {
	return `${folder}/${notePath}.json`;
}

/** Inverse of `sidecarPath`, or null when the file is not a sidecar under `folder`. */
export function noteForSidecar(path: string, folder: string): string | null {
	const prefix = `${folder}/`;
	if (!path.startsWith(prefix) || !path.endsWith(".json")) return null;
	const note = path.slice(prefix.length, -".json".length);
	return note.length > 0 ? note : null;
}

/** Ink folder setting: `\` to `/`, empty and `.` segments dropped, hidden or `..` segments rejected. */
export function sanitizeFolder(v: unknown, fallback: string): string {
	if (typeof v !== "string") return fallback;
	const parts = v.replace(/\\/g, "/").split("/").map((s) => s.trim()).filter((s) => s !== "" && s !== ".");
	if (parts.length === 0 || parts.some((s) => s.startsWith(".") )) return fallback;
	return parts.join("/");
}
