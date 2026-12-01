/**
 * Editing view: an SVG ink layer inside CodeMirror's scroller, and drawing spaces as block widgets.
 *
 * Coordinates. The layer's origin is the left edge of the text column (`.cm-content` left plus its
 * left padding) at `view.documentTop`, so layer coordinates are CodeMirror document coordinates
 * (the space of `BlockInfo.top`) and the layer scrolls with the text without any redraw. A stroke
 * anchored to line L is drawn at its stored points translated by the top of L's line block; a
 * stroke in a drawing space is translated by the top of the space's widget block.
 *
 * Positions. Each line-anchored stroke keeps the document offset of its line, mapped through every
 * edit, so typing above ink moves the ink with its words. Anchors are rewritten from those offsets
 * just before a save (`refreshAnchors`).
 */
import { EditorView, Decoration, DecorationSet, PluginValue, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { Annotation, EditorState, Extension, RangeSetBuilder, StateEffect, StateField, Text, Transaction } from "@codemirror/state";
import { editorInfoField, setIcon, setTooltip } from "obsidian";
import { blockEnds, spaceSlots } from "./blocks";
import { clearanceHeight, inkClearanceField, setInkClearances, strokeBottom, type InkClearance } from "./clearance";
import { bbox, hitsStroke, strokePath, strokesTouch } from "./geometry";
import type { InkHost } from "./host";
import { Anchor, CharAnchor, LineSource, Metrics, Point, SPACE_MAX_HEIGHT, SPACE_MIN_HEIGHT, Space, Stroke, TextRange, charAnchorAt, charOrigin, hashLine, inkScale, newId, quantizePoints, resolveAnchor } from "./model";
import { blocksTouch } from "./input";
import type { TextChangeOp } from "./protocol";
import { drawRound, isEarlierRound } from "./review";
import type { InkTool } from "./settings";
import type { AnchorOwner, ChangeReason, InkDoc } from "./store";

/** Marks a CodeMirror transaction applying a staged Inkback reply so draft strokes map via exact offsets. */
export const inkbackReplyAnnotation = Annotation.define<boolean>();

const SVG_NS = "http://www.w3.org/2000/svg";
const ERASER_RADIUS = 10;
const GROW_ZONE = 40;
const GROW_ROOM = 80;
/** A new space starts small and grows as ink nears its bottom edge. */
const SPACE_START_HEIGHT = 160;
/** Horizontal tolerance (px at 1x) for treating a stroke point as sitting over rendered text. */
const MARGIN_TOL = 12;
/** Tight vertical tolerance (px) so tall margin ascenders do not bleed into adjacent longer lines. */
const TEXT_TOL_Y = 2;
const HL_SAMPLE_STEP = 8;
const HL_MAX_SAMPLES = 80;
const SMALL_MARK_PX = 18;
const SMALL_JOIN_PX = 14;
const TOUCH_JOIN_PX = 6;
const MARGIN_JOIN_X = 48;
const MARGIN_LINE_Y = 30;
const CHAR_WIDTH_SAMPLE = "etaoin shrdlu cmfwyp vbgkqj xz 0123456789";

const charWidthCache = new Map<string, number>();

/**
 * Measure average body character width using a temporary hidden DOM span attached outside
 * `.cm-content` (so CodeMirror's DOMObserver never sees it), cached per font style.
 * Avoids WKWebView/Electron Canvas 2D `-apple-system` and Obsidian `"??"` font-stack mismatches.
 */
function measureBodyCharWidth(host: HTMLElement, cs: CSSStyleDeclaration, fontSize: number, scaleX = 1): number {
	const family = cs.fontFamily || "sans-serif";
	const weight = cs.fontWeight || "400";
	const spacing = cs.letterSpacing || "normal";
	const key = `${family}|${fontSize}|${weight}|${spacing}`;
	const hit = charWidthCache.get(key);
	if (hit !== undefined) return hit;
	let measured = 0;
	if (typeof createSpan === "function") {
		const probe = createSpan({ cls: "inkback-measure", text: CHAR_WIDTH_SAMPLE });
		probe.setCssProps({
			"--inkback-m-ff": family,
			"--inkback-m-fs": `${fontSize}px`,
			"--inkback-m-fw": weight,
			"--inkback-m-ls": spacing,
		});
		try {
			host.appendChild(probe);
			const w = probe.getBoundingClientRect().width / (scaleX || 1);
			if (Number.isFinite(w) && w > 0) measured = w / CHAR_WIDTH_SAMPLE.length;
		} finally {
			probe.remove();
		}
	}
	const result = measured > 0 ? measured : fontSize * 0.55;
	if (charWidthCache.size >= 32) charWidthCache.clear();
	charWidthCache.set(key, result);
	return result;
}

const SKIP_LINE_CLASSES = [
	"HyperMD-list-line",
	"HyperMD-quote",
	"HyperMD-codeblock",
	"HyperMD-callout",
	"HyperMD-table-row",
	"HyperMD-frontmatter",
] as const;

function isPlainLine(el: HTMLElement): boolean {
	for (const cls of SKIP_LINE_CLASSES) if (el.classList.contains(cls)) return false;
	return true;
}

function isClosedPoints(points: readonly Point[], box: { w: number; h: number }): boolean {
	if (points.length < 3 || Math.min(box.w, box.h) < 8) return false;
	const p0 = points[0];
	const pN = points[points.length - 1];
	return Math.hypot(pN[0] - p0[0], pN[1] - p0[1]) <= Math.max(box.w, box.h) * 0.5;
}

export function textLines(doc: Text): LineSource {
	return { count: doc.lines, get: (i) => doc.line(i + 1).text };
}

// ---------------------------------------------------------------------------------------------
// Drawing spaces
// ---------------------------------------------------------------------------------------------

interface SpacePos {
	id: string;
	/** Offset of the anchor line, or null for "end". */
	pos: number | null;
	height: number;
}

interface SpacesValue {
	spaces: SpacePos[];
	deco: DecorationSet;
}

export const setSpaces = StateEffect.define<SpacePos[]>();

class SpaceWidget extends WidgetType {
	constructor(readonly id: string, readonly height: number) {
		super();
	}

	eq(other: SpaceWidget): boolean {
		return other.id === this.id && other.height === this.height;
	}

	get estimatedHeight(): number {
		return this.height;
	}

	toDOM(view: EditorView): HTMLElement {
		const el = createDiv({ cls: "inkback-space", attr: { "data-space": this.id } });
		el.setCssProps({ "--inkback-space-h": `${this.height}px` });
		const ui = el.createDiv({ cls: "inkback-space-ui" });
		const rm = ui.createEl("button", { cls: "inkback-space-remove clickable-icon", attr: { "aria-label": "Remove space" } });
		setIcon(rm, "x");
		setTooltip(rm, "Remove space and its ink");
		rm.addEventListener("click", (e) => {
			e.preventDefault();
			(inkOverlay && view.plugin(inkOverlay))?.removeSpace(this.id);
		});
		const grip = el.createDiv({ cls: "inkback-space-grip inkback-space-ui", attr: { "aria-label": "Resize space" } });
		grip.addEventListener("pointerdown", (e) => (inkOverlay && view.plugin(inkOverlay))?.startResize(this.id, e));
		return el;
	}

	ignoreEvent(): boolean {
		return true;
	}
}

function buildSpaceDeco(doc: Text, spaces: readonly SpacePos[]): DecorationSet {
	if (spaces.length === 0) return Decoration.none;
	const src = textLines(doc);
	const asSpaces: Space[] = spaces.map((s) => ({ id: s.id, after: s.pos === null ? "end" : { line: 0, hash: "" }, height: s.height }));
	const byId = new Map(spaces.map((s) => [s.id, s]));
	const slots = spaceSlots(src, asSpaces, (sp) => {
		const p = byId.get(sp.id)?.pos ?? 0;
		return doc.lineAt(Math.min(Math.max(0, p), doc.length)).number - 1;
	});
	const b = new RangeSetBuilder<Decoration>();
	for (const { space, line } of slots) {
		const to = doc.line(line + 1).to;
		b.add(to, to, Decoration.widget({ widget: new SpaceWidget(space.id, space.height), block: true, side: 1 }));
	}
	return b.finish();
}

export const spacesField = StateField.define<SpacesValue>({
	create: () => ({ spaces: [], deco: Decoration.none }),
	update(v, tr) {
		let spaces = v.spaces;
		let changed = false;
		for (const e of tr.effects) {
			if (e.is(setSpaces)) {
				spaces = e.value;
				changed = true;
			}
		}
		if (tr.docChanged && !changed && spaces.length) {
			spaces = spaces.map((s) => (s.pos === null ? s : { ...s, pos: tr.changes.mapPos(s.pos, 1) }));
			changed = true;
		}
		if (!changed) return v;
		return { spaces, deco: buildSpaceDeco(tr.state.doc, spaces) };
	},
	provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

// ---------------------------------------------------------------------------------------------
// Ink layer
// ---------------------------------------------------------------------------------------------

interface Geometry {
	left: number;
	top: number;
	width: number;
	height: number;
}

interface Drawing {
	pointerId: number;
	tool: InkTool;
	points: Point[];
	erased: Set<string>;
	lastX: number;
	lastY: number;
	/** Screen position of the layer when the points were taken. */
	ox: number;
	oy: number;
}

interface Measured {
	geo: Geometry;
	origins: Map<string, [number, number]>;
	spaceTops: Map<string, [number, number]>;
	scale: [number, number];
	clearances: InkClearance[];
}

interface StrokePos {
	linePos: number;
	charPos?: number;
	textRange?: [number, number];
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, cls?: string): SVGElementTagNameMap[K] {
	const el = activeDocument.createElementNS(SVG_NS, tag);
	if (cls) el.setAttribute("class", cls);
	return el;
}

function paint(el: SVGPathElement, s: Pick<Stroke, "tool" | "style" | "shape" | "size" | "points" | "color">, ox: number, oy: number, last = true): void {
	const spec = strokePath(s, ox, oy, last);
	const color = s.color === "ink" ? "currentColor" : s.color;
	el.setAttribute("d", spec.d);
	if (spec.filled) {
		el.setAttribute("fill", color);
		el.setAttribute("stroke", "none");
	} else {
		el.setAttribute("fill", "none");
		el.setAttribute("stroke", color);
		el.setAttribute("stroke-width", String(s.size));
		if (spec.dash) el.setAttribute("stroke-dasharray", spec.dash);
	}
}

export class InkLayer implements PluginValue, AnchorOwner {
	private readonly pending = new Set<number>();
	private readonly svg: SVGSVGElement;
	private readonly hlSvg: SVGSVGElement;
	private readonly gHl: SVGGElement;
	private readonly gPen: SVGGElement;
	private readonly live: SVGPathElement;
	private readonly eraserRing: SVGCircleElement;
	private doc: InkDoc | null = null;
	private path: string | null = null;
	private unsubscribe: (() => void) | null = null;
	private readonly pos = new Map<string, StrokePos>();
	/** Remote anchors that did not resolve "exact" against this note buffer yet (e.g. .json synced before .md). */
	private readonly staleRemote = new Set<string>();
	private readonly staleRemoteSpaces = new Set<string>();
	/** Strokes authored in margins or as margin-reaching arrows, eligible for margin-note continuation joins. */
	private readonly marginStrokes = new Set<string>();
	private readonly els = new Map<string, { el: SVGPathElement; stroke: Stroke; transform: string }>();
	private geo: Geometry = { left: 0, top: 0, width: 0, height: 0 };
	private readonly resized: ResizeObserver;
	private readonly children: MutationObserver;
	/** The note is empty for a moment; anchors wait for its text. */
	private blanked = false;
	private origins = new Map<string, [number, number]>();
	private spaceTops = new Map<string, [number, number]>();
	private scale: [number, number] = [1, 1];
	private drawing: Drawing | null = null;
	private frame = 0;
	private resize: { id: string; pointerId: number; startY: number; startH: number; h: number } | null = null;
	private lastUserEditAt = 0;
	private clearancePending = false;
	private nextClearances: { text: Text; version: number; items: InkClearance[] } | null = null;

	constructor(private readonly view: EditorView, private readonly host: InkHost) {
		this.svg = svgEl("svg", "inkback-layer");
		// Highlights sit under the text, like CodeMirror's selection layer, so the text stays crisp.
		this.hlSvg = svgEl("svg", "inkback-layer inkback-under");
		this.gHl = svgEl("g", "inkback-hl");
		this.gPen = svgEl("g", "inkback-pen");
		this.live = svgEl("path", "inkback-live");
		this.eraserRing = svgEl("circle", "inkback-eraser-ring");
		this.eraserRing.setAttribute("r", String(ERASER_RADIUS));
		this.hlSvg.append(this.gHl);
		this.svg.append(this.gPen, this.live, this.eraserRing);
		view.scrollDOM.append(this.hlSvg, this.svg);

		const sd = view.scrollDOM;
		sd.addEventListener("pointerdown", this.onDown, true);
		sd.addEventListener("pointermove", this.onMove, true);
		sd.addEventListener("pointerup", this.onUp, true);
		sd.addEventListener("pointercancel", this.onUp, true);
		sd.addEventListener("lostpointercapture", this.onUp, true);
		sd.addEventListener("touchstart", this.onTouch, { capture: true, passive: false });
		sd.addEventListener("touchmove", this.onTouch, { capture: true, passive: false });
		// Things above the text (properties, a banner) can resize without CodeMirror reporting it.
		// Obsidian puts them in .cm-sizer, beside the content container, so watch the sizer and its children.
		this.resized = new ResizeObserver(() => this.scheduleRender());
		const sizer = view.contentDOM.closest<HTMLElement>(".cm-sizer") ?? view.contentDOM.parentElement ?? view.contentDOM;
		const watch = (): void => {
			this.resized.disconnect();
			this.resized.observe(view.scrollDOM);
			this.resized.observe(sizer);
			if (view.contentDOM !== sizer) this.resized.observe(view.contentDOM);
			for (const child of Array.from(sizer.children)) this.resized.observe(child);
		};
		watch();
		this.children = new MutationObserver(() => {
			watch();
			this.scheduleRender();
		});
		this.children.observe(sizer, { childList: true });
		this.attach(this.currentPath());
	}

	// -- lifecycle ----------------------------------------------------------------------------

	private currentPath(): string | null {
		const file = this.view.state.field(editorInfoField, false)?.file;
		return file && file.extension === "md" ? file.path : null;
	}

	private attach(path: string | null): void {
		if (path === this.path) return;
		this.detach();
		this.path = path;
		if (!path) return;
		const doc = this.host.store.get(path);
		this.doc = doc;
		doc.attach(this);
		this.unsubscribe = doc.subscribe((r) => this.onDocChange(r));
		if (doc.loaded) this.onDocChange("load");
	}

	private detach(): void {
		this.unsubscribe?.();
		this.unsubscribe = null;
		if (this.doc) {
			if (this.host.store.isPending(this.doc)) void this.host.store.flush(this.doc);
			this.doc.detach(this);
		}
		this.doc = null;
		this.path = null;
		this.pos.clear();
		this.staleRemote.clear();
		this.staleRemoteSpaces.clear();
		this.marginStrokes.clear();
		for (const { el } of this.els.values()) el.remove();
		this.els.clear();
		this.pushSpaces([]);
		this.nextClearances = null;
	}

	/** Re-check the file after Obsidian swaps the note shown in this editor. */
	refreshFile(): void {
		this.attach(this.currentPath());
		this.scheduleRender();
	}

	update(u: ViewUpdate): void {
		const path = this.currentPath();
		if (path !== this.path) {
			this.later(() => this.refreshFile());
			return;
		}
		if (u.docChanged) {
			const user = u.transactions.some((t) => t.isUserEvent("input") || t.isUserEvent("delete") || t.isUserEvent("move") || t.isUserEvent("undo") || t.isUserEvent("redo"));
			const stagedReply = u.transactions.some((t) => t.annotation(inkbackReplyAnnotation) === true);
			if (!user && !stagedReply && this.doc) this.afterExternalEdit(u, this.doc);
			else {
				for (const [id, entry] of this.pos) {
					const next: StrokePos = { linePos: u.changes.mapPos(entry.linePos, 1) };
					if (entry.charPos !== undefined) next.charPos = u.changes.mapPos(entry.charPos, 1);
					if (entry.textRange !== undefined) {
						const from = u.changes.mapPos(entry.textRange[0], 1);
						const to = u.changes.mapPos(entry.textRange[1], -1);
						next.textRange = [from, Math.max(from, to)];
					}
					this.pos.set(id, next);
				}
			}
			if (user && this.doc) {
				this.lastUserEditAt = Date.now();
				this.doc.claim(this);
				this.host.store.scheduleSave(this.doc);
			}
			if (stagedReply && this.doc) {
				this.doc.claim(this);
			}
		}
		if (u.docChanged || u.geometryChanged || u.heightChanged || u.viewportChanged) this.scheduleRender();
	}

	/** Run after the current update cycle; cancelled if the view goes first. */
	private later(fn: () => void): void {
		const id = window.setTimeout(() => {
			this.pending.delete(id);
			fn();
		}, 0);
		this.pending.add(id);
	}

	destroy(): void {
		for (const id of this.pending) window.clearTimeout(id);
		this.pending.clear();
		const sd = this.view.scrollDOM;
		sd.removeEventListener("pointerdown", this.onDown, true);
		sd.removeEventListener("pointermove", this.onMove, true);
		sd.removeEventListener("pointerup", this.onUp, true);
		sd.removeEventListener("pointercancel", this.onUp, true);
		sd.removeEventListener("lostpointercapture", this.onUp, true);
		sd.removeEventListener("touchstart", this.onTouch, true);
		sd.removeEventListener("touchmove", this.onTouch, true);
		if (this.frame) window.cancelAnimationFrame(this.frame);
		this.resized.disconnect();
		this.children.disconnect();
		this.unsubscribe?.();
		if (this.doc) {
			if (this.host.store.isPending(this.doc)) void this.host.store.flush(this.doc);
			this.doc.detach(this);
		}
		this.svg.remove();
		this.hlSvg.remove();
	}

	// -- doc events ---------------------------------------------------------------------------

	private onDocChange(reason: ChangeReason): void {
		const doc = this.doc;
		if (!doc) return;
		if (reason === "view") {
			this.scheduleRender();
			return;
		}
		const text = this.view.state.doc;
		const src = textLines(text);
		const live = new Set(doc.ink.strokes.map((s) => s.id));
		for (const id of [...this.pos.keys()]) {
			if (!live.has(id)) {
				this.pos.delete(id);
				this.staleRemote.delete(id);
				this.marginStrokes.delete(id);
			}
		}
		for (const s of doc.ink.strokes) {
			if (s.space) continue;
			if (reason !== "local" || !this.pos.has(s.id)) {
				const resolved = this.resolveStrokePos(text, src, s);
				this.pos.set(s.id, resolved.pos);
				if (reason !== "local") {
					if (resolved.exact) this.staleRemote.delete(s.id);
					else this.staleRemote.add(s.id);
				} else {
					this.staleRemote.delete(s.id);
				}
			}
		}
		const liveSpaces = new Set(doc.ink.spaces.map((sp) => sp.id));
		for (const id of [...this.staleRemoteSpaces]) if (!liveSpaces.has(id)) this.staleRemoteSpaces.delete(id);
		const known = new Map(this.view.state.field(spacesField, false)?.spaces.map((s) => [s.id, s]) ?? []);
		const ky = this.currentScale(doc)[1];
		this.pushSpaces(
			doc.ink.spaces.map((sp) => {
				const h = Math.round(sp.height * ky);
				if (sp.after === "end") {
					this.staleRemoteSpaces.delete(sp.id);
					return { id: sp.id, pos: null, height: h };
				}
				const k = known.get(sp.id);
				if (reason === "local" && k) return { id: sp.id, pos: k.pos, height: h };
				const [ln, status] = resolveAnchor(src, sp.after.line, sp.after.hash);
				if (reason !== "local") {
					if (status === "exact") this.staleRemoteSpaces.delete(sp.id);
					else this.staleRemoteSpaces.add(sp.id);
				} else {
					this.staleRemoteSpaces.delete(sp.id);
				}
				return { id: sp.id, pos: text.line(Math.min(ln, text.lines - 1) + 1).from, height: h };
			}),
		);
		this.scheduleRender();
	}

	private resolveStrokePos(text: Text, src: LineSource, s: Stroke): { pos: StrokePos; exact: boolean } {
		const [ln, status] = resolveAnchor(src, s.anchor.line, s.anchor.hash);
		const line = text.line(Math.min(ln, text.lines - 1) + 1);
		const delta = ln - s.anchor.line;
		const pos: StrokePos = { linePos: line.from };
		if (s.char) {
			const cln = Math.min(Math.max(0, s.char.line + delta), text.lines - 1);
			const cl = text.line(cln + 1);
			pos.charPos = Math.min(cl.from + s.char.ch, cl.to);
		}
		if (s.text) {
			const from = Math.min(line.from + s.text.ch, line.to);
			const eln = Math.min(Math.max(ln, s.text.endLine + delta), text.lines - 1);
			const el = text.line(eln + 1);
			const to = Math.max(from, Math.min(el.from + s.text.endCh, el.to));
			pos.textRange = [from, to];
		}
		return { pos, exact: status === "exact" };
	}

	private pushSpaces(spaces: SpacePos[]): void {
		const cur = this.view.state.field(spacesField, false);
		if (!cur) return;
		const same =
			cur.spaces.length === spaces.length && cur.spaces.every((s, i) => s.id === spaces[i].id && s.pos === spaces[i].pos && s.height === spaces[i].height);
		if (same) return;
		// Never dispatch inside an update cycle.
		this.later(() => {
			if (this.view.state.field(spacesField, false)) this.view.dispatch({ effects: setSpaces.of(spaces) });
		});
	}

	// -- AnchorOwner --------------------------------------------------------------------------

	refreshAnchors(doc: InkDoc): void {
		if (doc !== this.doc || this.blanked) return;
		this.anchorsFrom(doc, this.view.state);
	}

	/**
	 * The note changed from outside (an agent reply, Sync, another device). Obsidian usually applies
	 * a minimal diff, so a mapped position is kept when its line still reads the same; otherwise the
	 * anchor is found again by line hash. A note that is empty for a moment (a write in flight) keeps
	 * every anchor as it was until text comes back.
	 */
	private afterExternalEdit(u: ViewUpdate, doc: InkDoc): void {
		const old = u.startState.doc;
		const text = u.state.doc;
		if (text.length === 0) {
			if (!this.blanked) this.anchorsFrom(doc, u.startState);
			this.blanked = true;
			return;
		}
		const src = textLines(text);
		const oldSpaces = u.startState.field(spacesField, false)?.spaces ?? [];
		if (this.blanked) {
			this.blanked = false;
			for (const s of doc.ink.strokes) {
				if (s.space) continue;
				const r = this.resolveStrokePos(text, src, s);
				this.pos.set(s.id, r.pos);
				if (r.exact) this.staleRemote.delete(s.id);
				else this.staleRemote.add(s.id);
			}
			const ky = this.currentScale(doc)[1];
			this.pushSpaces(
				doc.ink.spaces.map((sp) => {
					const h = Math.round(sp.height * ky);
					if (sp.after === "end") return { id: sp.id, pos: null, height: h };
					const [ln, status] = resolveAnchor(src, sp.after.line, sp.after.hash);
					if (status === "exact") this.staleRemoteSpaces.delete(sp.id);
					else this.staleRemoteSpaces.add(sp.id);
					return { id: sp.id, pos: text.line(Math.min(ln, text.lines - 1) + 1).from, height: h };
				}),
			);
			return;
		}
		let fullReplace = false;
		u.changes.iterChangedRanges((fromA, toA) => {
			if (fromA === 0 && toA === old.length) fullReplace = true;
		});
		const followLine = (p: number): { from: number; moved: boolean } => {
			const was = old.lineAt(Math.min(p, old.length));
			const now = text.lineAt(Math.min(u.changes.mapPos(p, 1), text.length));
			if (now.text === was.text) return { from: now.from, moved: false };
			const [ln, status] = resolveAnchor(src, fullReplace ? was.number - 1 : now.number - 1, hashLine(was.text));
			if (status !== "clamped") return { from: text.line(Math.min(ln, text.lines - 1) + 1).from, moved: true };
			return { from: fullReplace ? text.line(Math.min(ln, text.lines - 1) + 1).from : now.from, moved: false };
		};
		for (const s of doc.ink.strokes) {
			if (s.space) continue;
			if (this.staleRemote.has(s.id)) {
				const r = this.resolveStrokePos(text, src, s);
				this.pos.set(s.id, r.pos);
				if (r.exact) this.staleRemote.delete(s.id);
				continue;
			}
			const entry = this.pos.get(s.id);
			if (!entry) continue;
			const was = old.lineAt(Math.min(entry.linePos, old.length));
			const followed = followLine(entry.linePos);
			const nextLine = text.lineAt(Math.min(followed.from, text.length));
			const next: StrokePos = { linePos: nextLine.from };
			if (entry.charPos !== undefined) {
				if (nextLine.text === was.text && entry.charPos >= was.from && entry.charPos <= was.to) {
					next.charPos = Math.min(nextLine.from + (entry.charPos - was.from), nextLine.to);
				} else if (followed.moved && entry.charPos >= was.from && entry.charPos <= was.to) {
					next.charPos = Math.min(nextLine.from + (entry.charPos - was.from), nextLine.to);
				} else if (!fullReplace) {
					next.charPos = u.changes.mapPos(entry.charPos, 1);
				} else {
					const oldCharLine = old.lineAt(Math.min(entry.charPos, old.length));
					const off = entry.charPos - oldCharLine.from;
					next.charPos = Math.min(nextLine.from + off, nextLine.to);
				}
			}
			if (entry.textRange !== undefined) {
				const [trFrom, trTo] = entry.textRange;
				if ((nextLine.text === was.text || followed.moved) && trFrom >= was.from && trTo <= was.to) {
					const a = Math.min(nextLine.from + (trFrom - was.from), nextLine.to);
					const b = Math.min(nextLine.from + (trTo - was.from), nextLine.to);
					next.textRange = [a, Math.max(a, b)];
				} else if (!fullReplace) {
					const a = u.changes.mapPos(trFrom, 1);
					const b = u.changes.mapPos(trTo, -1);
					next.textRange = [a, Math.max(a, b)];
				} else {
					const a = Math.min(nextLine.from + Math.max(0, trFrom - was.from), nextLine.to);
					const b = Math.min(nextLine.from + Math.max(0, trTo - was.from), nextLine.to);
					next.textRange = [a, Math.max(a, b)];
				}
			}
			this.pos.set(s.id, next);
		}
		if (oldSpaces.length) {
			const spaceById = new Map(doc.ink.spaces.map((sp) => [sp.id, sp]));
			this.pushSpaces(
				oldSpaces.map((sp) => {
					if (sp.pos === null) return sp;
					const model = spaceById.get(sp.id);
					if (model && model.after !== "end" && this.staleRemoteSpaces.has(sp.id)) {
						const [ln, status] = resolveAnchor(src, model.after.line, model.after.hash);
						if (status === "exact") this.staleRemoteSpaces.delete(sp.id);
						return { ...sp, pos: text.line(Math.min(ln, text.lines - 1) + 1).from };
					}
					return { ...sp, pos: followLine(sp.pos).from };
				}),
			);
		}
	}

	/** Write each stroke's and space's anchor from where it sits in `state`. */
	private anchorsFrom(doc: InkDoc, state: EditorState): void {
		const text = state.doc;
		for (const s of doc.ink.strokes) {
			if (s.space || this.staleRemote.has(s.id)) continue;
			const entry = this.pos.get(s.id);
			if (!entry) continue;
			if (s.text && entry.textRange) {
				const from = Math.min(entry.textRange[0], text.length);
				const to = Math.max(from, Math.min(entry.textRange[1], text.length));
				const sl = text.lineAt(from);
				const el = text.lineAt(to);
				s.anchor = { line: sl.number - 1, hash: hashLine(sl.text) };
				s.text = { ch: from - sl.from, endLine: el.number - 1, endCh: to - el.from };
				continue;
			}
			const line = text.lineAt(Math.min(entry.linePos, text.length));
			const n = line.number - 1;
			const delta = n - s.anchor.line;
			if (s.char) {
				if (entry.charPos !== undefined) {
					const cp = Math.min(entry.charPos, text.length);
					const cl = text.lineAt(cp);
					s.char = { ...s.char, line: cl.number - 1, ch: cp - cl.from };
				} else if (delta !== 0) {
					s.char = { ...s.char, line: s.char.line + delta };
				}
			}
			if (s.text && delta !== 0) s.text = { ...s.text, endLine: s.text.endLine + delta };
			s.anchor = { line: n, hash: hashLine(line.text) };
		}
		const field = state.field(spacesField, false);
		if (!field) return;
		const byId = new Map(field.spaces.map((s) => [s.id, s]));
		for (const sp of doc.ink.spaces) {
			if (this.staleRemoteSpaces.has(sp.id)) continue;
			const f = byId.get(sp.id);
			if (!f || f.pos === null || sp.after === "end") continue;
			const line = text.lineAt(Math.min(f.pos, text.length));
			sp.after = { line: line.number - 1, hash: hashLine(line.text) };
		}
	}

	contentWidth(): number {
		return this.geo.width;
	}

	/** True while the user is actively drawing, resizing a space, or just typed. */
	isBusy(idleWindowMs = 3000): boolean {
		return this.drawing !== null || this.resize !== null || Date.now() - this.lastUserEditAt < idleWindowMs;
	}

	/**
	 * Apply staged reply edits in a single CodeMirror transaction, preserving the user's reading
	 * position (scrollTop adjusted by exact height delta above the anchor line) and mapping every
	 * live post-Send draft stroke through exact `ChangeSet` offsets.
	 */
	applyReplyChanges(changes: readonly TextChangeOp[]): boolean {
		if (this.drawing !== null || this.resize !== null) return false;
		if (changes.length === 0) return true;
		const sd = this.view.scrollDOM;
		const scrollBefore = sd.scrollTop;
		const anchorBlockBefore = this.view.lineBlockAtHeight(Math.max(0, scrollBefore));
		const anchorPosBefore = anchorBlockBefore.from;
		const anchorTopBefore = anchorBlockBefore.top;
		const offsetWithinAnchor = scrollBefore - anchorTopBefore;

		const tr = this.view.state.update({
			changes: changes.map((c) => ({ from: c.from, to: c.to, insert: c.insert })),
			annotations: [inkbackReplyAnnotation.of(true), Transaction.userEvent.of("input.inkback")],
		});
		const mappedAnchorPos = tr.changes.mapPos(anchorPosBefore, 1);
		this.view.dispatch(tr);

		// Restore reading position relative to the exact line the user was viewing before insertion.
		const anchorBlockAfter = this.view.lineBlockAt(Math.min(mappedAnchorPos, this.view.state.doc.length));
		const nextScroll = Math.max(0, anchorBlockAfter.top + offsetWithinAnchor);
		if (Math.abs(sd.scrollTop - nextScroll) > 0.5) sd.scrollTop = nextScroll;
		this.scheduleRender();
		return true;
	}

	private activeDraftRound(notePath: string): number {
		const review = this.host.reviewFor(notePath);
		return this.host.draftRoundFor ? this.host.draftRoundFor(notePath) : drawRound(review);
	}

	// -- measure and render -------------------------------------------------------------------

	scheduleRender(): void {
		this.view.requestMeasure({ key: this, read: (v) => this.measure(v), write: (m) => this.write(m) });
	}

	/**
	 * Measure the actual text column (left edge in screen px, inner width in CSS px).
	 * Under Obsidian's Readable line length, `.cm-content` can span the full pane while `.cm-line`
	 * is horizontally centered inside it; measuring the first visible plain `.cm-line` keeps `x = 0`
	 * locked to column 0 of the text across devices, window widths, and Reading view.
	 */
	private columnBounds(view: EditorView): { left: number; width: number } {
		const cd = view.contentDOM;
		const sx = view.scaleX || 1;
		let fallback: { left: number; width: number } | null = null;
		for (const child of Array.from(cd.children)) {
			if (!child.classList.contains("cm-line")) continue;
			const el = child as HTMLElement;
			const r = el.getBoundingClientRect();
			if (r.width <= 0 || r.height <= 0) continue;
			if (isPlainLine(el)) {
				const lcs = getComputedStyle(el);
				const padL = parseFloat(lcs.paddingLeft) || 0;
				const padR = parseFloat(lcs.paddingRight) || 0;
				const w = el.clientWidth > 0 ? el.clientWidth - padL - padR : r.width / sx - padL - padR;
				return { left: r.left + padL * sx, width: Math.max(0, w) };
			}
			if (!fallback && !el.classList.contains("HyperMD-table-row")) {
				fallback = { left: r.left, width: Math.max(0, el.clientWidth || r.width / sx) };
			}
		}
		if (fallback) return fallback;
		const cRect = cd.getBoundingClientRect();
		const cs = getComputedStyle(cd);
		const padL = parseFloat(cs.paddingLeft) || 0;
		const padR = parseFloat(cs.paddingRight) || 0;
		return { left: cRect.left + padL * sx, width: Math.max(0, cd.clientWidth - padL - padR) };
	}

	private readGeometry(col: { left: number; width: number }): Geometry {
		const view = this.view;
		const sd = view.scrollDOM;
		const cd = view.contentDOM;
		const sx = view.scaleX || 1;
		const sy = view.scaleY || 1;
		const sRect = sd.getBoundingClientRect();
		const cRect = cd.getBoundingClientRect();
		const baseLeft = sRect.left - sd.scrollLeft * sx;
		const baseTop = sRect.top - sd.scrollTop * sy;
		return {
			left: (col.left - baseLeft) / sx,
			top: (view.documentTop - baseTop) / sy,
			width: col.width,
			height: Math.max(0, (cRect.bottom - view.documentTop) / sy),
		};
	}

	private spaceTopsNow(view: EditorView): Map<string, [number, number]> {
		const out = new Map<string, [number, number]>();
		const field = view.state.field(spacesField, false);
		if (!field || field.spaces.length === 0) return out;
		const ids = new Set(field.spaces.map((s) => s.id));
		const seen = new Set<number>();
		const iter = field.deco.iter();
		while (iter.value) {
			const from = iter.from;
			if (!seen.has(from)) {
				seen.add(from);
				const blk = view.lineBlockAt(from);
				const parts = Array.isArray(blk.type) ? (blk.type as readonly typeof blk[]) : [blk];
				for (const b of parts) {
					const w = b.widget;
					if (w instanceof SpaceWidget && ids.has(w.id)) out.set(w.id, [b.top, b.height]);
				}
			}
			iter.next();
		}
		return out;
	}

	/**
	 * Measure body typography from `.cm-content` CSS + a cached hidden DOM span probe.
	 * Avoids both CodeMirror's heading-poisonable `heightOracle` and Canvas 2D `-apple-system` drift.
	 */
	private readMetrics(view: EditorView): Metrics {
		const cs = getComputedStyle(view.contentDOM);
		const fontSize = parseFloat(cs.fontSize) || 16;
		const rawLh = parseFloat(cs.lineHeight);
		const scrollLh = Number.isFinite(rawLh) && rawLh > 0 ? rawLh : parseFloat(getComputedStyle(view.scrollDOM).lineHeight);
		const lineHeight = Number.isFinite(scrollLh) && scrollLh > 0 ? scrollLh : fontSize * 1.5;
		const charWidth = measureBodyCharWidth(view.scrollDOM, cs, fontSize, view.scaleX || 1);
		return {
			fontSize: Math.round(fontSize * 100) / 100,
			lineHeight: Math.round(lineHeight * 100) / 100,
			charWidth: Math.round(charWidth * 100) / 100,
		};
	}

	private currentScale(doc: InkDoc | null): [number, number] {
		return inkScale(doc?.ink.metrics, this.readMetrics(this.view));
	}

	private measure(view: EditorView): Measured {
		const col = this.columnBounds(view);
		const geo = this.readGeometry(col);
		const spaceTops = this.spaceTopsNow(view);
		const origins = new Map<string, [number, number]>();
		const doc = this.doc;
		const scale = inkScale(doc?.ink.metrics, this.readMetrics(view));
		const [kx, ky] = scale;
		if (doc) {
			const text = view.state.doc;
			const sx = view.scaleX || 1;
			const sy = view.scaleY || 1;
			const originX = col.left;
			for (const s of doc.ink.strokes) {
				if (s.space) {
					const t = spaceTops.get(s.space);
					if (t) origins.set(s.id, [0, t[0]]);
					continue;
				}
				const entry = this.pos.get(s.id);
				if (entry === undefined) continue;
				const lineFrom = text.lineAt(Math.min(entry.linePos, text.length)).from;
				const top = view.lineBlockAt(lineFrom).top;
				let ox = 0;
				let oy = top;
				if (s.char) {
					let targetPos: number | null = null;
					if (entry.charPos !== undefined) {
						targetPos = Math.min(entry.charPos, text.length);
					} else {
						const ln = text.lineAt(lineFrom).number - 1 + (s.char.line - s.anchor.line);
						if (ln >= 0 && ln < text.lines) {
							const line = text.line(ln + 1);
							targetPos = Math.min(line.from + s.char.ch, line.to);
						}
					}
					if (targetPos !== null) {
						const c = view.coordsAtPos(targetPos, 1);
						if (c) [ox, oy] = charOrigin(s.char, (c.left - originX) / sx, (c.top - view.documentTop) / sy, kx, ky);
					}
				}
				origins.set(s.id, [ox, oy]);
			}
		}
		const clearances = this.measureClearances(view, origins, scale[1]);
		return { geo, origins, spaceTops, scale, clearances };
	}

	private measureClearances(view: EditorView, origins: Map<string, [number, number]>, ky: number): InkClearance[] {
		const doc = this.doc;
		const current = view.state.field(inkClearanceField, false)?.clearances ?? [];
		if (!doc || this.host.settings.earlierRounds === "hide") return [];
		const review = this.path ? this.host.reviewFor(this.path) : { status: "" as const, round: 0 };
		const draftRound = this.path ? this.activeDraftRound(this.path) : undefined;
		const submitted = doc.ink.strokes.filter((s) => !s.space && isEarlierRound(s.round, review, draftRound));
		if (!submitted.length) return [];
		const text = view.state.doc;
		const ends = blockEnds(textLines(text));
		const oldHeights = new Map(current.map((item) => [item.pos, item.height]));
		const bottoms = new Map<number, number>();
		const visible = new Map<number, boolean>();
		for (const stroke of submitted) {
			const entry = this.pos.get(stroke.id);
			const origin = origins.get(stroke.id);
			if (!entry || !origin) continue;
			const line = text.lineAt(Math.min(entry.linePos, text.length));
			const pos = text.line(ends[line.number - 1] + 1).to;
			if (!bottoms.has(pos)) bottoms.set(pos, -Infinity);
			const charPos = Math.min(entry.charPos ?? entry.linePos, text.length);
			if (!visible.has(charPos)) visible.set(charPos, view.coordsAtPos(charPos, 1) !== null);
			// Keep already measured room for off-screen blocks until their text is rendered again.
			if (visible.get(charPos)) bottoms.set(pos, Math.max(bottoms.get(pos)!, strokeBottom(stroke, origin[1], ky)));
		}
		const gap = this.readMetrics(view).lineHeight / 2;
		return [...bottoms].sort((a, b) => a[0] - b[0]).flatMap(([pos, bottom]) => {
			const previous = oldHeights.get(pos) ?? 0;
			if (bottom === -Infinity) return previous ? [{ pos, height: previous }] : [];
			const line = text.lineAt(pos);
			const nextTop = line.number < text.lines ? view.lineBlockAt(text.line(line.number + 1).from).top : view.lineBlockAt(pos).bottom;
			// Subtract our own widget so repeated measurements converge instead of growing the gap.
			const height = clearanceHeight(bottom, nextTop - previous, gap);
			return height ? [{ pos, height }] : [];
		});
	}

	private pushClearances(items: InkClearance[]): void {
		const same = (): boolean => {
			const current = this.view.state.field(inkClearanceField, false)?.clearances;
			return !current || current.length === items.length && current.every((item, i) => item.pos === items[i].pos && item.height === items[i].height);
		};
		if (same()) { this.nextClearances = null; return; }
		this.nextClearances = { text: this.view.state.doc, version: this.doc?.version ?? 0, items };
		if (this.clearancePending) return;
		this.clearancePending = true;
		this.later(() => {
			this.clearancePending = false;
			const next = this.nextClearances;
			this.nextClearances = null;
			if (!next || this.drawing || this.resize) return;
			if (next.text !== this.view.state.doc || next.version !== (this.doc?.version ?? 0)) {
				this.scheduleRender();
				return;
			}
			const scroller = this.view.scrollDOM;
			const scrollBefore = scroller.scrollTop;
			const anchor = this.view.lineBlockAtHeight(Math.max(0, scrollBefore));
			this.view.dispatch({ effects: setInkClearances.of(next.items) });
			scroller.scrollTop = Math.max(0, this.view.lineBlockAt(anchor.from).top + scrollBefore - anchor.top);
		});
	}

	private write(m: Measured): void {
		this.pushClearances(m.clearances);
		this.geo = m.geo;
		this.origins = m.origins;
		this.spaceTops = m.spaceTops;
		this.scale = m.scale;
		const [kx, ky] = m.scale;
		this.applyGeometry();
		const doc = this.doc;
		const strokes = doc?.ink.strokes ?? [];
		const review = this.path ? this.host.reviewFor(this.path) : { status: "" as const, round: 0 };
		const draftRound = this.path ? this.activeDraftRound(this.path) : undefined;
		const mode = this.host.settings.earlierRounds;
		for (const layer of [this.svg, this.hlSvg]) {
			layer.classList.toggle("inkback-dim", mode === "dim");
			layer.classList.toggle("inkback-hide", mode === "hide");
		}
		const keep = new Set<string>();
		for (const s of strokes) {
			const o = m.origins.get(s.id);
			if (!o) continue;
			keep.add(s.id);
			let rec = this.els.get(s.id);
			if (!rec || rec.stroke !== s) {
				rec?.el.remove();
				const el = svgEl("path", "inkback-stroke");
				paint(el, s, 0, 0);
				(s.tool === "highlighter" ? this.gHl : this.gPen).appendChild(el);
				rec = { el, stroke: s, transform: "" };
				this.els.set(s.id, rec);
			}
			const tf = kx === 1 && ky === 1 ? `translate(${o[0]} ${o[1]})` : `translate(${o[0]} ${o[1]}) scale(${kx} ${ky})`;
			if (rec.transform !== tf) {
				rec.el.setAttribute("transform", tf);
				rec.transform = tf;
			}
			rec.el.classList.toggle("inkback-earlier", isEarlierRound(s.round, review, draftRound));
			rec.el.classList.toggle("inkback-erasing", this.drawing?.erased.has(s.id) ?? false);
		}
		for (const [id, rec] of this.els) {
			if (!keep.has(id)) {
				rec.el.remove();
				this.els.delete(id);
			}
		}
	}

	// -- input --------------------------------------------------------------------------------

	private isUi(t: EventTarget | null): boolean {
		return t instanceof Element && t.closest(".inkback-space-ui, .inkback-toolbar") !== null;
	}

	private readonly onTouch = (e: TouchEvent): void => {
		if (!this.doc || !this.host.inkEnabled() || this.isUi(e.target)) return;
		for (let i = 0; i < e.changedTouches.length; i++) {
			const t = e.changedTouches[i] as Touch & { touchType?: string };
			if (blocksTouch(t.touchType, this.host.settings.fingerDraws)) {
				if (e.cancelable) e.preventDefault();
				return;
			}
		}
	};

	private toLayer(e: PointerEvent): Point {
		const r = this.svg.getBoundingClientRect();
		const sx = this.view.scaleX || 1;
		const sy = this.view.scaleY || 1;
		const p = e.pointerType === "pen" && e.pressure > 0 ? e.pressure : 0.5;
		return [(e.clientX - r.left) / sx, (e.clientY - r.top) / sy, p];
	}

	private readonly onDown = (e: PointerEvent): void => {
		if (this.resize || this.drawing || this.isUi(e.target) || !this.doc?.loaded) return;
		const tool = this.host.toolFor(e);
		if (!tool) return;
		e.preventDefault();
		e.stopPropagation();
		this.doc.claim(this);
		const fresh = this.measure(this.view);
		this.geo = fresh.geo;
		this.origins = fresh.origins;
		this.spaceTops = fresh.spaceTops;
		this.scale = fresh.scale;
		this.applyGeometry();
		const pt = this.toLayer(e);
		if (tool === "space") {
			this.insertSpaceAt(pt[1]);
			return;
		}
		this.view.scrollDOM.setPointerCapture(e.pointerId);
		const at = this.svg.getBoundingClientRect();
		this.drawing = { pointerId: e.pointerId, tool, points: [pt], erased: new Set(), lastX: pt[0], lastY: pt[1], ox: at.left, oy: at.top };
		if (tool === "eraser") this.eraseTo(pt[0], pt[1]);
		this.queueLive();
	};

	private readonly onMove = (e: PointerEvent): void => {
		if (this.resize && e.pointerId === this.resize.pointerId) {
			e.preventDefault();
			this.moveResize(e);
			return;
		}
		const d = this.drawing;
		if (!d || e.pointerId !== d.pointerId) return;
		e.preventDefault();
		e.stopPropagation();
		this.rebase(d);
		const evs = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
		for (const ev of evs.length ? evs : [e]) {
			const pt = this.toLayer(ev);
			if (d.tool === "eraser") this.eraseTo(pt[0], pt[1]);
			else {
				const last = d.points[d.points.length - 1];
				if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 0.4) continue;
				d.points.push(pt);
			}
		}
		this.queueLive();
	};

	private readonly onUp = (e: PointerEvent): void => {
		if (this.resize && e.pointerId === this.resize.pointerId) {
			this.endResize();
			return;
		}
		const d = this.drawing;
		if (!d || e.pointerId !== d.pointerId) return;
		this.rebase(d);
		this.drawing = null;
		if (this.view.scrollDOM.hasPointerCapture(e.pointerId)) this.view.scrollDOM.releasePointerCapture(e.pointerId);
		this.live.setAttribute("d", "");
		this.eraserRing.classList.remove("is-on");
		if (!this.doc) return;
		if (d.tool === "eraser") {
			if (d.erased.size) this.doc.eraseStrokes(d.erased);
			else this.scheduleRender();
			return;
		}
		if (e.type === "pointercancel" && d.points.length < 3) return;
		this.commitStroke(d);
	};

	/**
	 * The layer moved on screen while the pen was down (a reply or a synced edit landed above and the
	 * editor kept the view still). The pen stayed over the same words, so the points taken so far
	 * move with the layer's change.
	 */
	private rebase(d: Drawing): void {
		const at = this.svg.getBoundingClientRect();
		const dx = (d.ox - at.left) / (this.view.scaleX || 1);
		const dy = (d.oy - at.top) / (this.view.scaleY || 1);
		if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return;
		for (const p of d.points) {
			p[0] += dx;
			p[1] += dy;
		}
		d.lastX += dx;
		d.lastY += dy;
		d.ox = at.left;
		d.oy = at.top;
	}

	private applyGeometry(): void {
		const props = {
			"--inkback-left": `${this.geo.left}px`,
			"--inkback-top": `${this.geo.top}px`,
			"--inkback-w": `${this.geo.width}px`,
			"--inkback-h": `${this.geo.height}px`,
		};
		this.svg.setCssProps(props);
		this.hlSvg.setCssProps(props);
	}

	private queueLive(): void {
		if (this.frame) return;
		this.frame = window.requestAnimationFrame(() => {
			this.frame = 0;
			const d = this.drawing;
			if (!d) return;
			if (d.tool === "eraser") {
				this.eraserRing.setAttribute("cx", String(d.lastX));
				this.eraserRing.setAttribute("cy", String(d.lastY));
				this.eraserRing.classList.add("is-on");
				for (const id of d.erased) this.els.get(id)?.el.classList.add("inkback-erasing");
				return;
			}
			const s = this.liveStroke(d);
			const under = d.tool === "highlighter";
			if (under !== (this.live.parentNode === this.hlSvg)) (under ? this.hlSvg : this.svg).appendChild(this.live);
			paint(this.live, s, 0, 0, false);
			this.live.classList.toggle("inkback-live-hl", d.tool === "highlighter");
		});
	}

	private liveStroke(d: Drawing): Pick<Stroke, "tool" | "style" | "size" | "points" | "color"> {
		const st = this.host.settings;
		return d.tool === "highlighter"
			? { tool: "highlighter", size: st.highlighterSize, color: st.highlighterColor, points: d.points }
			: { tool: "pen", style: "notes", size: st.penSize, color: st.penColor, points: d.points };
	}

	private eraseTo(x: number, y: number): void {
		const d = this.drawing;
		if (!d || !this.doc) return;
		const [kx, ky] = this.scale;
		for (const s of this.doc.ink.strokes) {
			if (d.erased.has(s.id)) continue;
			const o = this.origins.get(s.id);
			if (!o) continue;
			if (hitsStroke(s.points, s.size, o[0], o[1], d.lastX, d.lastY, x, y, ERASER_RADIUS, kx, ky)) d.erased.add(s.id);
		}
		d.lastX = x;
		d.lastY = y;
	}

	private spaceAt(y: number): [string, number, number] | null {
		for (const [id, [top, h]] of this.spaceTops) if (y >= top && y <= top + h) return [id, top, h];
		return null;
	}

	private commitStroke(d: Drawing): void {
		const doc = this.doc;
		if (!doc || d.points.length === 0) return;
		const base = this.liveStroke(d);
		const text = this.view.state.doc;
		const round = this.activeDraftRound(doc.notePath);
		const view = this.view;
		const curMetrics = this.readMetrics(view);
		if (!doc.ink.metrics && doc.ink.strokes.length === 0) {
			doc.ink.metrics = curMetrics;
			if (this.geo.width > 0) doc.ink.contentWidth = this.geo.width;
		}
		const scale = inkScale(doc.ink.metrics, curMetrics);
		this.scale = scale;
		const [kx, ky] = scale;
		const kAvg = (kx + ky) / 2;
		const canonSize = Math.round((base.size / kAvg) * 100) / 100;
		const toCanon = (pts: readonly Point[], ox: number, oy: number): Point[] =>
			quantizePoints(pts.map(([x, y, p]) => [(x - ox) / kx, (y - oy) / ky, p]));

		const sp = this.spaceAt(d.points[0][1]);
		if (sp) {
			const [id, top, h] = sp;
			const space = doc.ink.spaces.find((s) => s.id === id);
			const after: Anchor = space && space.after !== "end" ? space.after : { line: text.lines - 1, hash: hashLine(text.line(text.lines).text) };
			const stroke: Stroke = { ...base, size: canonSize, id: newId(), anchor: { ...after }, points: toCanon(d.points, 0, top), space: id, round };
			let maxY = -Infinity;
			for (const p of stroke.points) if (p[1] > maxY) maxY = p[1];
			const bottom = maxY + stroke.size / 2;
			doc.addStrokes([stroke]);
			if (bottom > h / ky - GROW_ZONE) doc.resizeSpace(id, Math.min(SPACE_MAX_HEIGHT, Math.ceil(bottom + GROW_ROOM)));
			return;
		}
		const sx = view.scaleX || 1;
		const sy = view.scaleY || 1;
		const originX = this.columnBounds(view).left;
		const tolX = Math.max(8, curMetrics.charWidth * 1.5);

		if (base.tool === "highlighter") {
			const hl = this.highlighterTextRange(d.points, originX, sx, sy, tolX);
			if (hl) {
				const top = view.lineBlockAt(hl.startLineFrom).top;
				const startLine = text.lineAt(hl.startLineFrom);
				const stroke: Stroke = {
					...base,
					size: canonSize,
					id: newId(),
					anchor: { line: startLine.number - 1, hash: hashLine(startLine.text) },
					points: toCanon(d.points, 0, top),
					text: hl.text,
					round,
				};
				this.pos.set(stroke.id, { linePos: startLine.from, textRange: [hl.from, hl.to] });
				doc.addStrokes([stroke]);
				return;
			}
		}

		const box = bbox(d.points);
		const cx = box.x + box.w / 2;
		const cy = Math.max(0, box.y + box.h / 2);
		const midBlk = view.lineBlockAtHeight(cy);
		const midLine = text.lineAt(Math.min(midBlk.from, text.length));
		const pStart = d.points[0];
		const pEnd = d.points[d.points.length - 1];
		const startHit = this.textHitAt(pStart[0], pStart[1], originX, sx, sy, tolX, TEXT_TOL_Y);
		const endHit = this.textHitAt(pEnd[0], pEnd[1], originX, sx, sy, tolX, TEXT_TOL_Y);
		const centerHit = this.textHitAt(cx, cy, originX, sx, sy, tolX, MARGIN_TOL);
		const centerOnMid = centerHit !== null && centerHit >= midLine.from && centerHit <= midLine.to;
		const overMid = this.overTextSummary(d.points, midLine.from, midLine.to, originX, sx, sy, tolX);
		const isClosedLoop = isClosedPoints(d.points, box);
		const isMargin = !centerOnMid && overMid.onMidLine === 0 && overMid.fraction < 0.5;
		const reachesMargin = !isClosedLoop && (startHit === null) !== (endHit === null);
		const extendsOffText =
			!isClosedLoop &&
			(this.textHitAt(pStart[0], pStart[1], originX, sx, sy, tolX, MARGIN_TOL) === null ||
				this.textHitAt(pEnd[0], pEnd[1], originX, sx, sy, tolX, MARGIN_TOL) === null ||
				overMid.fraction < 0.5);

		if (base.tool === "pen") {
			const related = this.findRelatedStroke(doc, d.points, box, isMargin, round, scale, curMetrics, originX, sx, sy, tolX);
			if (related) {
				const line = text.lineAt(Math.min(related.pos.linePos, text.length));
				const top = view.lineBlockAt(line.from).top;
				// When inheriting a char frame whose rendered origin shifted (wrap or another device),
				// express the new stroke relative to that exact rendered origin so it commits in place.
				const relOrigin = related.stroke.char ? this.origins.get(related.stroke.id) : undefined;
				const ox = relOrigin ? relOrigin[0] : 0;
				const oy = relOrigin ? relOrigin[1] : top;
				const stroke: Stroke = {
					...base,
					size: canonSize,
					id: newId(),
					anchor: { line: line.number - 1, hash: hashLine(line.text) },
					points: toCanon(d.points, ox, oy),
					round,
				};
				const entry: StrokePos = { linePos: line.from };
				// Every stroke in a joined cluster shares the exact same rigid coordinate frame.
				if (related.stroke.char) {
					stroke.char = { ...related.stroke.char };
					entry.charPos = related.pos.charPos;
				}
				if (isMargin || reachesMargin || extendsOffText) this.marginStrokes.add(stroke.id);
				this.pos.set(stroke.id, entry);
				doc.addStrokes([stroke]);
				return;
			}
		}

		// A single cross-line stroke spanning between text and margin anchors to its text-side end.
		let anchorY = cy;
		if (!isMargin && reachesMargin && startHit !== null && endHit === null) anchorY = Math.max(0, pStart[1]);
		else if (!isMargin && reachesMargin && startHit === null && endHit !== null) anchorY = Math.max(0, pEnd[1]);
		const blk = view.lineBlockAtHeight(anchorY);
		const line = text.lineAt(Math.min(blk.from, text.length));
		const top = view.lineBlockAt(line.from).top;
		const stroke: Stroke = {
			...base,
			size: canonSize,
			id: newId(),
			anchor: { line: line.number - 1, hash: hashLine(line.text) },
			points: toCanon(d.points, 0, top),
			round,
		};
		const entry: StrokePos = { linePos: line.from };
		if (isMargin || reachesMargin || extendsOffText) {
			this.marginStrokes.add(stroke.id);
		} else {
			const charHit = this.charUnder(line.from, line.to, box, cy, line.number - 1, top, originX, sx, sy, tolX, kx, ky, centerOnMid ? centerHit : null);
			if (charHit) {
				stroke.char = charHit.char;
				entry.charPos = charHit.charPos;
			}
		}
		this.pos.set(stroke.id, entry);
		doc.addStrokes([stroke]);
	}

	/** Sample stroke points to determine whether the stroke genuinely sits over text vs. merely grazing a longer adjacent line. */
	private overTextSummary(
		points: readonly Point[],
		midFrom: number,
		midTo: number,
		originX: number,
		sx: number,
		sy: number,
		tolX: number,
	): { onMidLine: number; fraction: number } {
		const samples: [number, number][] = [];
		for (let i = 0; i < points.length && samples.length < 32; i++) {
			const [ax, ay] = points[i];
			samples.push([ax, ay]);
			if (i + 1 < points.length) {
				const [bx, by] = points[i + 1];
				const steps = Math.min(8, Math.floor(Math.hypot(bx - ax, by - ay) / 6));
				for (let k = 1; k < steps && samples.length < 32; k++) {
					const t = k / steps;
					samples.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
				}
			}
		}
		let totalHits = 0;
		let onMidLine = 0;
		for (const [x, y] of samples) {
			const pos = this.textHitAt(x, y, originX, sx, sy, tolX, TEXT_TOL_Y);
			if (pos === null) continue;
			totalHits++;
			if (pos >= midFrom && pos <= midTo) onMidLine++;
		}
		return { onMidLine, fraction: samples.length ? totalHits / samples.length : 0 };
	}

	/** Document offset under layer coordinate (x, y), or null when the point sits in a margin or blank line. */
	private textHitAt(
		x: number,
		y: number,
		originX: number,
		sx: number,
		sy: number,
		tolX = MARGIN_TOL,
		tolY = MARGIN_TOL,
	): number | null {
		if (x < -tolX || (this.geo.width > 0 && x > this.geo.width + tolX)) return null;
		const view = this.view;
		const text = view.state.doc;
		const screenX = originX + x * sx;
		const screenY = view.documentTop + y * sy;
		const raw = view.posAtCoords({ x: screenX, y: screenY }, false);
		const pos = Math.min(Math.max(0, raw), text.length);
		const line = text.lineAt(pos);
		if (line.length === 0) return null;
		const rect =
			(pos < line.to ? view.coordsForChar(pos) : null) ??
			(pos > line.from ? view.coordsForChar(pos - 1) : null) ??
			view.coordsAtPos(pos, 1);
		if (!rect) return null;
		const tx = tolX * sx;
		const ty = tolY * sy;
		if (screenX < rect.left - tx || screenX > rect.right + tx) return null;
		if (screenY < rect.top - ty || screenY > rect.bottom + ty) return null;
		return pos;
	}

	/** Text span covered by a highlighter stroke, sorted in document order, or null if off-text. */
	private highlighterTextRange(
		points: readonly Point[],
		originX: number,
		sx: number,
		sy: number,
		tolX: number,
	): { startLineFrom: number; from: number; to: number; text: TextRange } | null {
		const samples: [number, number][] = [];
		for (let i = 0; i < points.length && samples.length < HL_MAX_SAMPLES; i++) {
			const [ax, ay] = points[i];
			samples.push([ax, ay]);
			if (i + 1 < points.length) {
				const [bx, by] = points[i + 1];
				const steps = Math.min(16, Math.floor(Math.hypot(bx - ax, by - ay) / HL_SAMPLE_STEP));
				for (let k = 1; k < steps && samples.length < HL_MAX_SAMPLES; k++) {
					const t = k / steps;
					samples.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
				}
			}
		}
		let minPos = Infinity;
		let maxPos = -Infinity;
		for (const [x, y] of samples) {
			const pos = this.textHitAt(x, y, originX, sx, sy, tolX, MARGIN_TOL);
			if (pos === null) continue;
			if (pos < minPos) minPos = pos;
			if (pos > maxPos) maxPos = pos;
		}
		if (!Number.isFinite(minPos) || maxPos <= minPos) return null;
		const text = this.view.state.doc;
		const sl = text.lineAt(minPos);
		const el = text.lineAt(maxPos);
		return {
			startLineFrom: sl.from,
			from: minPos,
			to: maxPos,
			text: { ch: minPos - sl.from, endLine: el.number - 1, endCh: maxPos - el.from },
		};
	}

	/**
	 * Find an existing same-round pen stroke that this stroke belongs to (diacritic/dot, arrowhead,
	 * crossing crossbar, or margin-note continuation) so an inserted reply or device change cannot tear them apart.
	 */
	private findRelatedStroke(
		doc: InkDoc,
		points: readonly Point[],
		box: { x: number; y: number; w: number; h: number },
		isMargin: boolean,
		round: number,
		scale: [number, number],
		cur: Metrics,
		originX: number,
		sx: number,
		sy: number,
		tolX: number,
	): { stroke: Stroke; pos: StrokePos } | null {
		const [kx, ky] = scale;
		const uX = cur.charWidth / 8;
		const uY = cur.lineHeight / 24;
		const uAvg = (uX + uY) / 2;
		const isSmall = Math.max(box.w, box.h) <= SMALL_MARK_PX * uAvg;
		const smallJoin = SMALL_JOIN_PX * uAvg;
		const touchJoin = TOUCH_JOIN_PX * uAvg;
		const marginJoinX = MARGIN_JOIN_X * uX;
		const marginLineY = MARGIN_LINE_Y * uY;

		for (let i = doc.ink.strokes.length - 1; i >= 0; i--) {
			const s = doc.ink.strokes[i];
			if (s.tool !== "pen" || s.space || s.round !== round) continue;
			const o = this.origins.get(s.id);
			const pos = this.pos.get(s.id);
			if (!o || !pos) continue;
			const raw = bbox(s.points);
			const cx0 = raw.x * kx + o[0];
			const cy0 = raw.y * ky + o[1];
			const cw = raw.w * kx;
			const ch = raw.h * ky;
			const dx = Math.max(0, Math.max(box.x - (cx0 + cw), cx0 - (box.x + box.w)));
			const dy = Math.max(0, Math.max(box.y - (cy0 + ch), cy0 - (box.y + box.h)));
			if (isSmall && dx <= smallJoin && dy <= smallJoin && strokesTouch(points, 0, 0, s.points, o[0], o[1], smallJoin, kx, ky)) {
				return { stroke: s, pos };
			}
			if (dx <= touchJoin && dy <= touchJoin && strokesTouch(points, 0, 0, s.points, o[0], o[1], touchJoin, kx, ky)) {
				return { stroke: s, pos };
			}
			if (isMargin && dx <= marginJoinX && dy <= marginLineY) {
				if (!s.char || this.marginStrokes.has(s.id)) return { stroke: s, pos };
				// Reloaded strokes with `char` inherited from a circle: allow margin continuation if the candidate itself extends off-text.
				const closed = isClosedPoints(s.points, raw);
				const offText = closed
					? this.textHitAt(cx0 + cw / 2, cy0 + ch / 2, originX, sx, sy, tolX, MARGIN_TOL) === null
					: this.textHitAt(s.points[0][0] * kx + o[0], s.points[0][1] * ky + o[1], originX, sx, sy, tolX, MARGIN_TOL) === null ||
						this.textHitAt(
							s.points[s.points.length - 1][0] * kx + o[0],
							s.points[s.points.length - 1][1] * ky + o[1],
							originX,
							sx,
							sy,
							tolX,
							MARGIN_TOL,
						) === null;
				if (offText) {
					this.marginStrokes.add(s.id);
					return { stroke: s, pos };
				}
			}
		}
		return null;
	}

	/**
	 * The char at the stroke's left edge on the row it was drawn over, as a char anchor that leaves
	 * the stroke where it is now. Returns null for margin strokes and blank lines.
	 */
	private charUnder(
		from: number,
		to: number,
		box: { x: number; y: number; w: number; h: number },
		y: number,
		line: number,
		lineTop: number,
		originX: number,
		sx: number,
		sy: number,
		tolX: number,
		kx: number,
		ky: number,
		fallbackPos: number | null,
	): { char: CharAnchor; charPos: number } | null {
		if (from === to) return null;
		if (box.x + box.w <= 0 || (this.geo.width > 0 && box.x >= this.geo.width)) return null;
		if (box.x < -tolX && box.x + box.w / 2 < 0) return null;
		let hit = this.textHitAt(Math.max(0, box.x), y, originX, sx, sy, tolX, MARGIN_TOL) ?? fallbackPos;
		if (hit === null) return null;
		const metrics = this.readMetrics(this.view);
		if (box.w >= metrics.charWidth * 2 && box.h <= metrics.lineHeight * 0.2) {
			// An underline just below a wrapped row can hit the first pixels of the next
			// row's glyph box. Anchor to the text above the mark, not that next row.
			const rect = this.view.coordsForChar(hit) ?? this.view.coordsAtPos(hit, 1);
			const screenY = this.view.documentTop + y * sy;
			if (rect && screenY >= rect.top - TEXT_TOL_Y * sy && screenY - rect.top <= metrics.lineHeight * sy * 0.2) {
				const above = this.textHitAt(Math.max(0, box.x), y - metrics.lineHeight / 2, originX, sx, sy, tolX, TEXT_TOL_Y);
				const aboveRect = above !== null ? this.view.coordsForChar(above) : null;
				if (above !== null && above >= from && above <= to && aboveRect &&
					aboveRect.top < rect.top - metrics.lineHeight * sy / 2 && aboveRect.bottom <= screenY + TEXT_TOL_Y * sy) {
					hit = above;
				}
			}
		}
		const pos = Math.min(Math.max(hit, from), to);
		const c = this.view.coordsAtPos(pos, 1);
		if (!c) return null;
		return {
			char: charAnchorAt(line, pos - from, (c.left - originX) / sx, (c.top - this.view.documentTop) / sy, lineTop, kx, ky),
			charPos: pos,
		};
	}

	// -- spaces -------------------------------------------------------------------------------

	insertSpaceAt(y: number): void {
		const text = this.view.state.doc;
		const blk = this.view.lineBlockAtHeight(Math.max(0, y));
		this.insertSpaceAfterLine(text.lineAt(Math.min(blk.from, text.length)).number - 1);
		this.host.afterSpaceInserted();
	}

	insertSpaceAfterLine(n: number): void {
		const doc = this.doc;
		if (!doc) return;
		const text = this.view.state.doc;
		const line = text.line(Math.min(Math.max(0, n), text.lines - 1) + 1);
		const h = SPACE_START_HEIGHT;
		doc.claim(this);
		doc.addSpace({ id: newId(), after: { line: line.number - 1, hash: hashLine(line.text) }, height: h });
	}

	insertSpaceAtCursor(): void {
		const head = this.view.state.selection.main.head;
		this.insertSpaceAfterLine(this.view.state.doc.lineAt(head).number - 1);
	}

	removeSpace(id: string): void {
		this.doc?.removeSpace(id);
	}

	startResize(id: string, e: PointerEvent): void {
		const sp = this.doc?.ink.spaces.find((s) => s.id === id);
		if (!sp) return;
		e.preventDefault();
		e.stopPropagation();
		const ky = this.scale[1];
		const visualH = Math.round(sp.height * ky);
		this.resize = { id, pointerId: e.pointerId, startY: e.clientY, startH: visualH, h: sp.height };
		this.view.scrollDOM.setPointerCapture(e.pointerId);
	}

	private moveResize(e: PointerEvent): void {
		const r = this.resize;
		const doc = this.doc;
		if (!r || !doc) return;
		const ky = this.scale[1];
		let inkBottom = 0;
		for (const s of doc.ink.strokes) {
			if (s.space !== r.id) continue;
			const half = s.size / 2;
			for (const p of s.points) {
				const b = p[1] + half;
				if (b > inkBottom) inkBottom = b;
			}
		}
		const min = Math.max(SPACE_MIN_HEIGHT, Math.ceil(inkBottom + 8));
		const nextVisual = r.startH + (e.clientY - r.startY) / (this.view.scaleY || 1);
		r.h = Math.round(Math.min(SPACE_MAX_HEIGHT, Math.max(min, nextVisual / ky)));
		const field = this.view.state.field(spacesField, false);
		if (!field) return;
		const displayH = Math.round(r.h * ky);
		this.view.dispatch({ effects: setSpaces.of(field.spaces.map((s) => (s.id === r.id ? { ...s, height: displayH } : s))) });
	}

	private endResize(): void {
		const r = this.resize;
		this.resize = null;
		if (!r) return;
		if (this.view.scrollDOM.hasPointerCapture(r.pointerId)) this.view.scrollDOM.releasePointerCapture(r.pointerId);
		this.doc?.resizeSpace(r.id, r.h);
	}
}

let inkOverlay: ViewPlugin<InkLayer> | null = null;

/** The editor extension: the spaces field and the ink layer plugin. */
export function registerInk(host: InkHost): { extension: Extension; plugin: ViewPlugin<InkLayer> } {
	const plugin = ViewPlugin.define((view) => new InkLayer(view, host));
	inkOverlay = plugin;
	return { extension: [spacesField, inkClearanceField, plugin], plugin };
}
