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
import { EditorState, Extension, RangeSetBuilder, StateEffect, StateField, Text } from "@codemirror/state";
import { editorInfoField, setIcon, setTooltip } from "obsidian";
import { spaceSlots } from "./blocks";
import { bbox, hitsStroke, strokePath } from "./geometry";
import type { InkHost } from "./host";
import { Anchor, CharAnchor, LineSource, Point, SPACE_MAX_HEIGHT, SPACE_MIN_HEIGHT, Space, Stroke, charAnchorAt, charOrigin, hashLine, newId, quantizePoints, resolveAnchor } from "./model";
import { blocksTouch } from "./input";
import { drawRound, isEarlierRound } from "./review";
import type { InkTool } from "./settings";
import type { AnchorOwner, ChangeReason, InkDoc } from "./store";

const SVG_NS = "http://www.w3.org/2000/svg";
const ERASER_RADIUS = 10;
const GROW_ZONE = 40;
const GROW_ROOM = 80;
/** A new space starts small and grows as ink nears its bottom edge. */
const SPACE_START_HEIGHT = 160;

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
	private readonly pos = new Map<string, number>();
	private readonly els = new Map<string, { el: SVGPathElement; stroke: Stroke; transform: string }>();
	private geo: Geometry = { left: 0, top: 0, width: 0, height: 0 };
	private readonly resized: ResizeObserver;
	private readonly children: MutationObserver;
	/** The note is empty for a moment; anchors wait for its text. */
	private blanked = false;
	private origins = new Map<string, [number, number]>();
	private spaceTops = new Map<string, [number, number]>();
	private drawing: Drawing | null = null;
	private frame = 0;
	private resize: { id: string; pointerId: number; startY: number; startH: number; h: number } | null = null;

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
			this.resized.observe(sizer);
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
		for (const { el } of this.els.values()) el.remove();
		this.els.clear();
		this.pushSpaces([]);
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
			if (!user && this.doc) this.afterExternalEdit(u, this.doc);
			else for (const [id, p] of this.pos) this.pos.set(id, u.changes.mapPos(p, 1));
			if (user && this.doc) {
				this.doc.claim(this);
				this.host.store.scheduleSave(this.doc);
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
		for (const id of [...this.pos.keys()]) if (!live.has(id)) this.pos.delete(id);
		for (const s of doc.ink.strokes) {
			if (s.space) continue;
			if (reason !== "local" || !this.pos.has(s.id)) this.pos.set(s.id, this.resolvePos(text, src, s.anchor));
		}
		const known = new Map(this.view.state.field(spacesField, false)?.spaces.map((s) => [s.id, s]) ?? []);
		this.pushSpaces(
			doc.ink.spaces.map((sp) => {
				const k = known.get(sp.id);
				const pos = sp.after === "end" ? null : reason === "local" && k ? k.pos : this.resolvePos(text, src, sp.after);
				return { id: sp.id, pos, height: sp.height };
			}),
		);
		this.scheduleRender();
	}

	private resolvePos(text: Text, src: LineSource, a: Anchor): number {
		const [ln] = resolveAnchor(src, a.line, a.hash);
		return text.line(Math.min(ln, text.lines - 1) + 1).from;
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
			for (const s of doc.ink.strokes) if (!s.space) this.pos.set(s.id, this.resolvePos(text, src, s.anchor));
			this.pushSpaces(doc.ink.spaces.map((sp) => ({ id: sp.id, pos: sp.after === "end" ? null : this.resolvePos(text, src, sp.after), height: sp.height })));
			return;
		}
		const follow = (p: number): number => {
			const was = old.lineAt(Math.min(p, old.length));
			const now = text.lineAt(Math.min(u.changes.mapPos(p, 1), text.length));
			return now.text === was.text ? now.from : this.resolvePos(text, src, { line: was.number - 1, hash: hashLine(was.text) });
		};
		for (const [id, p] of this.pos) this.pos.set(id, follow(p));
		if (oldSpaces.length) this.pushSpaces(oldSpaces.map((sp) => (sp.pos === null ? sp : { ...sp, pos: follow(sp.pos) })));
	}

	/** Write each stroke's and space's anchor from where it sits in `state`. */
	private anchorsFrom(doc: InkDoc, state: EditorState): void {
		const text = state.doc;
		for (const s of doc.ink.strokes) {
			const p = this.pos.get(s.id);
			if (p === undefined || s.space) continue;
			const line = text.lineAt(Math.min(p, text.length));
			const n = line.number - 1;
			const delta = n - s.anchor.line;
			if (delta !== 0) {
				if (s.char) s.char = { ...s.char, line: s.char.line + delta };
				if (s.text) s.text = { ...s.text, endLine: s.text.endLine + delta };
			}
			s.anchor = { line: n, hash: hashLine(line.text) };
		}
		const field = state.field(spacesField, false);
		if (!field) return;
		const byId = new Map(field.spaces.map((s) => [s.id, s]));
		for (const sp of doc.ink.spaces) {
			const f = byId.get(sp.id);
			if (!f || f.pos === null || sp.after === "end") continue;
			const line = text.lineAt(Math.min(f.pos, text.length));
			sp.after = { line: line.number - 1, hash: hashLine(line.text) };
		}
	}

	contentWidth(): number {
		return this.geo.width;
	}

	// -- measure and render -------------------------------------------------------------------

	scheduleRender(): void {
		this.view.requestMeasure({ key: this, read: (v) => this.measure(v), write: (m) => this.write(m) });
	}

	private readGeometry(): Geometry {
		const view = this.view;
		const sd = view.scrollDOM;
		const cd = view.contentDOM;
		const sx = view.scaleX || 1;
		const sy = view.scaleY || 1;
		const sRect = sd.getBoundingClientRect();
		const cRect = cd.getBoundingClientRect();
		const cs = getComputedStyle(cd);
		const padL = parseFloat(cs.paddingLeft) || 0;
		const padR = parseFloat(cs.paddingRight) || 0;
		const baseLeft = sRect.left - sd.scrollLeft * sx;
		const baseTop = sRect.top - sd.scrollTop * sy;
		return {
			left: (cRect.left - baseLeft) / sx + padL,
			top: (view.documentTop - baseTop) / sy,
			width: Math.max(0, cd.clientWidth - padL - padR),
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

	private measure(view: EditorView): Measured {
		const geo = this.readGeometry();
		const spaceTops = this.spaceTopsNow(view);
		const origins = new Map<string, [number, number]>();
		const doc = this.doc;
		if (doc) {
			const text = view.state.doc;
			const sx = view.scaleX || 1;
			const sy = view.scaleY || 1;
			let originX: number | null = null;
			for (const s of doc.ink.strokes) {
				if (s.space) {
					const t = spaceTops.get(s.space);
					if (t) origins.set(s.id, [0, t[0]]);
					continue;
				}
				const p = this.pos.get(s.id);
				if (p === undefined) continue;
				const lineFrom = text.lineAt(Math.min(p, text.length)).from;
				const top = view.lineBlockAt(lineFrom).top;
				let ox = 0;
				let oy = top;
				if (s.char) {
					const ln = text.lineAt(lineFrom).number - 1 + (s.char.line - s.anchor.line);
					if (ln >= 0 && ln < text.lines) {
						const line = text.line(ln + 1);
						const c = view.coordsAtPos(Math.min(line.from + s.char.ch, line.to), 1);
						if (c) {
							if (originX === null) {
								const cRect = view.contentDOM.getBoundingClientRect();
								originX = cRect.left + (parseFloat(getComputedStyle(view.contentDOM).paddingLeft) || 0);
							}
							[ox, oy] = charOrigin(s.char, (c.left - originX) / sx, (c.top - view.documentTop) / sy);
						}
					}
				}
				origins.set(s.id, [ox, oy]);
			}
		}
		return { geo, origins, spaceTops };
	}

	private write(m: Measured): void {
		this.geo = m.geo;
		this.origins = m.origins;
		this.spaceTops = m.spaceTops;
		this.applyGeometry();
		const doc = this.doc;
		const strokes = doc?.ink.strokes ?? [];
		const review = this.path ? this.host.reviewFor(this.path) : { status: "" as const, round: 0 };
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
			const tf = `translate(${o[0]} ${o[1]})`;
			if (rec.transform !== tf) {
				rec.el.setAttribute("transform", tf);
				rec.transform = tf;
			}
			rec.el.classList.toggle("inkback-earlier", isEarlierRound(s.round, review));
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
		for (const s of this.doc.ink.strokes) {
			if (d.erased.has(s.id)) continue;
			const o = this.origins.get(s.id);
			if (!o) continue;
			if (hitsStroke(s.points, s.size, o[0], o[1], d.lastX, d.lastY, x, y, ERASER_RADIUS)) d.erased.add(s.id);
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
		const round = drawRound(this.host.reviewFor(doc.notePath));
		const sp = this.spaceAt(d.points[0][1]);
		let stroke: Stroke;
		if (sp) {
			const [id, top, h] = sp;
			const space = doc.ink.spaces.find((s) => s.id === id);
			const after: Anchor = space && space.after !== "end" ? space.after : { line: text.lines - 1, hash: hashLine(text.line(text.lines).text) };
			stroke = { ...base, id: newId(), anchor: { ...after }, points: quantizePoints(d.points.map(([x, y, p]) => [x, y - top, p])), space: id, round };
			const bottom = Math.max(...stroke.points.map((p) => p[1])) + stroke.size / 2;
			doc.addStrokes([stroke]);
			if (bottom > h - GROW_ZONE) doc.resizeSpace(id, Math.min(SPACE_MAX_HEIGHT, Math.ceil(bottom + GROW_ROOM)));
			return;
		}
		const box = bbox(d.points);
		const cy = Math.max(0, box.y + box.h / 2);
		const blk = this.view.lineBlockAtHeight(cy);
		const line = text.lineAt(Math.min(blk.from, text.length));
		const top = this.view.lineBlockAt(line.from).top;
		stroke = {
			...base,
			id: newId(),
			anchor: { line: line.number - 1, hash: hashLine(line.text) },
			points: quantizePoints(d.points.map(([x, y, p]) => [x, y - top, p])),
			round,
		};
		const char = this.charUnder(line.from, line.to, box.x, cy, line.number - 1, top);
		if (char) stroke.char = char;
		this.pos.set(stroke.id, line.from);
		doc.addStrokes([stroke]);
	}

	/**
	 * The char at the stroke's left edge on the row it was drawn over, as a char anchor that leaves
	 * the stroke where it is now. When the line later wraps differently, the stroke follows that char.
	 */
	private charUnder(from: number, to: number, x: number, y: number, line: number, lineTop: number): CharAnchor | null {
		const view = this.view;
		const sx = view.scaleX || 1;
		const sy = view.scaleY || 1;
		const cRect = view.contentDOM.getBoundingClientRect();
		const originX = cRect.left + (parseFloat(getComputedStyle(view.contentDOM).paddingLeft) || 0);
		const hit = view.posAtCoords({ x: originX + Math.max(0, x) * sx, y: view.documentTop + y * sy }, false);
		const pos = Math.min(Math.max(hit, from), to);
		const c = view.coordsAtPos(pos, 1);
		if (!c) return null;
		return charAnchorAt(line, pos - from, (c.left - originX) / sx, (c.top - view.documentTop) / sy, lineTop);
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
		(e.target as Element).setPointerCapture?.(e.pointerId);
		this.resize = { id, pointerId: e.pointerId, startY: e.clientY, startH: sp.height, h: sp.height };
		this.view.scrollDOM.setPointerCapture(e.pointerId);
	}

	private moveResize(e: PointerEvent): void {
		const r = this.resize;
		const doc = this.doc;
		if (!r || !doc) return;
		const inkBottom = Math.max(0, ...doc.ink.strokes.filter((s) => s.space === r.id).flatMap((s) => s.points.map((p) => p[1] + s.size / 2)));
		const min = Math.max(SPACE_MIN_HEIGHT, Math.ceil(inkBottom + 8));
		r.h = Math.round(Math.min(SPACE_MAX_HEIGHT, Math.max(min, r.startH + (e.clientY - r.startY) / (this.view.scaleY || 1))));
		const field = this.view.state.field(spacesField, false);
		if (!field) return;
		this.view.dispatch({ effects: setSpaces.of(field.spaces.map((s) => (s.id === r.id ? { ...s, height: r.h } : s))) });
	}

	private endResize(): void {
		const r = this.resize;
		this.resize = null;
		if (r) this.doc?.resizeSpace(r.id, r.h);
	}
}

let inkOverlay: ViewPlugin<InkLayer> | null = null;

/** The editor extension: the spaces field and the ink layer plugin. */
export function registerInk(host: InkHost): { extension: Extension; plugin: ViewPlugin<InkLayer> } {
	const plugin = ViewPlugin.define((view) => new InkLayer(view, host));
	inkOverlay = plugin;
	return { extension: [spacesField, plugin], plugin };
}
