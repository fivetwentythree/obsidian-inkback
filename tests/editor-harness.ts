/**
 * Minimal headless CodeMirror 6 + DOM harness for running the real InkLayer in Vitest.
 * Uses real @codemirror/state EditorState, transactions, ChangeSets and spacesField, paired with
 * configurable typographic device profiles (fontSize, lineHeight, charWidth, contentWidth).
 */
import { EditorState, Transaction, type TransactionSpec } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import type { App } from "obsidian";
import { InkLayer, spacesField } from "../src/editor";
import { bbox } from "../src/geometry";
import type { InkHost } from "../src/host";
import type { ReviewState } from "../src/review";
import { DEFAULT_SETTINGS, type InkTool, type InkbackSettings } from "../src/settings";
import { InkStore } from "../src/store";
import { AsyncFakeVault, TFile, editorInfoField } from "./obsidian-stub";

export const CHAR_W = 8;
export const ROW_H = 24;

export interface DeviceProfile {
	fontSize: number;
	lineHeight: number;
	charWidth: number;
	contentWidth: number;
	/** Optional poisoned CodeMirror heightOracle metrics (e.g. when a # Heading is the first short line in viewport). */
	oracleCharWidth?: number;
	oracleLineHeight?: number;
}

export const IPAD_PROFILE: DeviceProfile = {
	fontSize: 14,
	lineHeight: 22,
	charWidth: 7.5,
	contentWidth: 480,
};

export const MACOS_PROFILE: DeviceProfile = {
	fontSize: 20,
	lineHeight: 32,
	charWidth: 10.8,
	contentWidth: 700,
};

class FakeClassList {
	private readonly set = new Set<string>();
	constructor(cls?: string) {
		if (cls) for (const c of cls.split(/\s+/)) if (c) this.set.add(c);
	}
	add(...cs: string[]): void {
		for (const c of cs) this.set.add(c);
	}
	remove(...cs: string[]): void {
		for (const c of cs) this.set.delete(c);
	}
	toggle(c: string, force?: boolean): boolean {
		const on = force === undefined ? !this.set.has(c) : force;
		if (on) this.set.add(c);
		else this.set.delete(c);
		return on;
	}
	has(c: string): boolean {
		return this.set.has(c);
	}
}

class FakeEl {
	readonly attrs = new Map<string, string>();
	readonly props = new Map<string, string>();
	readonly children: FakeEl[] = [];
	readonly listeners = new Map<string, Set<(e: unknown) => void>>();
	readonly classList: FakeClassList;
	parentNode: FakeEl | null = null;
	parentElement: FakeEl | null = null;
	scrollLeft = 0;
	scrollTop = 0;
	clientWidth = 500;
	fontSizePx = 16;
	lineHeightPx = ROW_H;
	private captured = new Set<number>();
	rect = { left: 0, top: 0, right: 500, bottom: 400, width: 500, height: 400 };

	constructor(public readonly tag: string, cls?: string) {
		this.classList = new FakeClassList(cls);
		if (cls) this.attrs.set("class", cls);
	}

	setAttribute(k: string, v: string): void {
		this.attrs.set(k, v);
		if (k === "class") {
			for (const c of v.split(/\s+/)) if (c) this.classList.add(c);
		}
	}
	getAttribute(k: string): string | null {
		return this.attrs.get(k) ?? null;
	}
	setCssProps(p: Record<string, string>): void {
		for (const [k, v] of Object.entries(p)) this.props.set(k, v);
	}
	append(...els: FakeEl[]): void {
		for (const el of els) this.appendChild(el);
	}
	appendChild(el: FakeEl): FakeEl {
		if (el.parentNode) el.remove();
		el.parentNode = this;
		el.parentElement = this;
		this.children.push(el);
		return el;
	}
	remove(): void {
		if (!this.parentNode) return;
		const i = this.parentNode.children.indexOf(this);
		if (i >= 0) this.parentNode.children.splice(i, 1);
		this.parentNode = null;
		this.parentElement = null;
	}
	closest(): FakeEl | null {
		return null;
	}
	addEventListener(type: string, fn: (e: unknown) => void): void {
		let s = this.listeners.get(type);
		if (!s) {
			s = new Set();
			this.listeners.set(type, s);
		}
		s.add(fn);
	}
	removeEventListener(type: string, fn: (e: unknown) => void): void {
		this.listeners.get(type)?.delete(fn);
	}
	dispatch(type: string, e: unknown): void {
		for (const fn of [...(this.listeners.get(type) ?? [])]) fn(e);
	}
	setPointerCapture(id: number): void {
		this.captured.add(id);
	}
	hasPointerCapture(id: number): boolean {
		return this.captured.has(id);
	}
	releasePointerCapture(id: number): void {
		this.captured.delete(id);
	}
	getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
		return { ...this.rect };
	}
}

let globalsInstalled = false;
const fontCharWidthByFamily = new Map<string, number>();

export function installFakeDomGlobals(): void {
	if (globalsInstalled) return;
	globalsInstalled = true;
	const g = globalThis as Record<string, unknown>;
	const makeEl = (tag: string) => {
		if (tag !== "canvas") return new FakeEl(tag);
		let font = "400 16px sans-serif";
		const ctx = {
			get font() {
				return font;
			},
			set font(v: string) {
				font = v;
			},
			measureText(text: string) {
				for (const [fam, cw] of fontCharWidthByFamily) {
					if (font.includes(fam)) return { width: text.length * cw };
				}
				const m = /([\d.]+)px/.exec(font);
				const fs = m ? Number(m[1]) : 16;
				return { width: text.length * fs * 0.55 };
			},
		};
		return { getContext: () => ctx };
	};
	g.createEl = makeEl;
	g.activeDocument = {
		createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
	};
	g.window = {
		setTimeout: globalThis.setTimeout.bind(globalThis),
		clearTimeout: globalThis.clearTimeout.bind(globalThis),
		requestAnimationFrame: (fn: FrameRequestCallback) => globalThis.setTimeout(() => fn(Date.now()), 0) as unknown as number,
		cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
	};
	g.ResizeObserver = class {
		observe(): void {}
		disconnect(): void {}
	};
	g.MutationObserver = class {
		observe(): void {}
		disconnect(): void {}
	};
	g.getComputedStyle = (el?: FakeEl) => ({
		paddingLeft: "0",
		paddingRight: "0",
		fontSize: `${el?.fontSizePx ?? 16}px`,
		lineHeight: `${el?.lineHeightPx ?? ROW_H}px`,
		fontWeight: "400",
		fontFamily: el?.attrs.get("data-font-family") ?? "sans-serif",
	});
	if (typeof g.Element === "undefined") g.Element = FakeEl;
}

interface LineLayout {
	lineNum: number; // 1-based
	from: number;
	to: number;
	top: number;
	height: number;
	rows: number;
	charsPerRow: number;
}

export interface RenderedTransform {
	ox: number;
	oy: number;
	kx: number;
	ky: number;
}

export interface EditorHarness {
	vault: AsyncFakeVault;
	store: InkStore;
	layer: InkLayer;
	view: EditorView;
	notePath: string;
	tool: InkTool;
	review: ReviewState;
	profile(): DeviceProfile;
	setWidth(width: number): void;
	setProfile(profile: Partial<DeviceProfile>): void;
	setScrollOffset(dy: number): void;
	lineTop(line0: number): number;
	lineEndX(line0: number): number;
	charCoords(line0: number, ch: number): { x: number; y: number };
	wordBox(line0: number, startCh: number, endCh: number): { x: number; y: number; w: number; h: number };
	dispatchUser(changes: TransactionSpec["changes"], userEvent?: string): void;
	dispatchExternal(changes: TransactionSpec["changes"]): void;
	drawStroke(points: [number, number, number?][], tool?: InkTool): void;
	startStroke(pt: [number, number, number?], tool?: InkTool, pointerId?: number): void;
	moveStroke(pts: [number, number, number?][], pointerId?: number): void;
	endStroke(pt: [number, number, number?], pointerId?: number): void;
	eraseLine(from: [number, number], to: [number, number]): void;
	flushMicrotasks(): Promise<void>;
	renderedOrigin(strokeId: string): [number, number] | null;
	renderedTransform(strokeId: string): RenderedTransform | null;
	renderedStrokeBox(strokeId: string): { x: number; y: number; w: number; h: number } | null;
	renderedPoint(strokeId: string, idx: number): [number, number] | null;
	destroy(): void;
}

function parseSvgTransform(tf: string | null): RenderedTransform | null {
	if (!tf) return null;
	const tr = /translate\(([-+\d.eE]+)[,\s]+([-+\d.eE]+)\)/.exec(tf);
	if (!tr) return null;
	const sc = /scale\(([-+\d.eE]+)(?:[,\s]+([-+\d.eE]+))?\)/.exec(tf);
	const kx = sc ? Number(sc[1]) : 1;
	const ky = sc ? Number(sc[2] ?? sc[1]) : 1;
	return { ox: Number(tr[1]), oy: Number(tr[2]), kx, ky };
}

export async function createEditorHarness(
	notePath: string,
	initialText: string,
	widthOrProfile: number | Partial<DeviceProfile> = 500,
	existingVault?: AsyncFakeVault,
): Promise<EditorHarness> {
	installFakeDomGlobals();
	const vault = existingVault ?? new AsyncFakeVault();
	if (!vault.files.has(notePath)) vault.files.set(notePath, initialText);
	const store = new InkStore({ vault } as unknown as App, () => "Attachments/Ink", () => 50);
	const file = new TFile(notePath);
	let state = EditorState.create({
		doc: initialText,
		extensions: [spacesField, editorInfoField.init(() => ({ file }))],
	});

	const prof: DeviceProfile =
		typeof widthOrProfile === "number"
			? { fontSize: 16, lineHeight: ROW_H, charWidth: CHAR_W, contentWidth: widthOrProfile }
			: {
					fontSize: widthOrProfile.fontSize ?? 16,
					lineHeight: widthOrProfile.lineHeight ?? ROW_H,
					charWidth: widthOrProfile.charWidth ?? CHAR_W,
					contentWidth: widthOrProfile.contentWidth ?? 500,
					oracleCharWidth: widthOrProfile.oracleCharWidth,
					oracleLineHeight: widthOrProfile.oracleLineHeight,
				};

	let docTop = 0;
	const scrollDOM = new FakeEl("div", "cm-scroller");
	const contentDOM = new FakeEl("div", "cm-content");
	const fontTag = `HarnessFont_${Math.random().toString(36).slice(2, 10)}`;
	contentDOM.setAttribute("data-font-family", fontTag);
	fontCharWidthByFamily.set(fontTag, prof.charWidth);
	scrollDOM.append(contentDOM);

	const computeLayout = (): LineLayout[] => {
		const charsPerRow = Math.max(1, Math.floor(prof.contentWidth / prof.charWidth));
		const out: LineLayout[] = [];
		let y = 0;
		for (let i = 1; i <= state.doc.lines; i++) {
			const ln = state.doc.line(i);
			const rows = Math.max(1, Math.ceil(Math.max(1, ln.length) / charsPerRow));
			const height = rows * prof.lineHeight;
			out.push({ lineNum: i, from: ln.from, to: ln.to, top: y, height, rows, charsPerRow });
			y += height;
		}
		return out;
	};

	const updateRects = (): void => {
		const layout = computeLayout();
		const totalH = layout.length ? layout[layout.length - 1].top + layout[layout.length - 1].height : prof.lineHeight;
		scrollDOM.rect = { left: 0, top: 0, right: prof.contentWidth, bottom: totalH, width: prof.contentWidth, height: totalH };
		contentDOM.clientWidth = prof.contentWidth;
		contentDOM.fontSizePx = prof.fontSize;
		contentDOM.lineHeightPx = prof.lineHeight;
		fontCharWidthByFamily.set(fontTag, prof.charWidth);
		contentDOM.rect = { left: 0, top: docTop, right: prof.contentWidth, bottom: docTop + totalH, width: prof.contentWidth, height: totalH };
		for (const ch of scrollDOM.children) {
			if (ch.tag === "svg") {
				ch.rect = { left: 0, top: docTop, right: prof.contentWidth, bottom: docTop + totalH, width: prof.contentWidth, height: totalH };
			}
		}
	};

	let tool: InkTool = "pen";
	let review: ReviewState = { status: "waiting_for_ink", round: 0 };
	const settings: InkbackSettings = { ...DEFAULT_SETTINGS };
	const host: InkHost = {
		store,
		settings,
		toolFor: () => tool,
		inkEnabled: () => true,
		reviewFor: () => review,
		afterSpaceInserted: () => {},
	};

	let layer!: InkLayer;

	const view = {
		get state() {
			return state;
		},
		scrollDOM,
		contentDOM,
		scaleX: 1,
		scaleY: 1,
		get defaultCharacterWidth() {
			return prof.oracleCharWidth ?? prof.charWidth;
		},
		get defaultLineHeight() {
			return prof.oracleLineHeight ?? prof.lineHeight;
		},
		get documentTop() {
			return docTop;
		},
		dispatch(spec: TransactionSpec) {
			const prev = state;
			const tr = state.update(spec);
			state = tr.state;
			updateRects();
			const u = {
				view,
				state,
				startState: prev,
				docChanged: tr.docChanged,
				changes: tr.changes,
				transactions: [tr],
				geometryChanged: false,
				heightChanged: tr.docChanged,
				viewportChanged: false,
			} as unknown as ViewUpdate;
			layer.update(u);
		},
		lineBlockAt(pos: number) {
			const clamped = Math.min(Math.max(0, pos), state.doc.length);
			const ln = state.doc.lineAt(clamped).number;
			const lay = computeLayout()[ln - 1];
			return { from: lay.from, to: lay.to, top: lay.top, bottom: lay.top + lay.height, height: lay.height, type: 0 };
		},
		lineBlockAtHeight(y: number) {
			const layout = computeLayout();
			for (const lay of layout) {
				if (y < lay.top + lay.height) {
					return { from: lay.from, to: lay.to, top: lay.top, bottom: lay.top + lay.height, height: lay.height, type: 0 };
				}
			}
			const last = layout[layout.length - 1];
			return { from: last.from, to: last.to, top: last.top, bottom: last.top + last.height, height: last.height, type: 0 };
		},
		posAtCoords(coords: { x: number; y: number }) {
			const layout = computeLayout();
			const ly = coords.y - docTop;
			let target = layout[layout.length - 1];
			for (const lay of layout) {
				if (ly < lay.top + lay.height) {
					target = lay;
					break;
				}
			}
			const row = Math.min(target.rows - 1, Math.max(0, Math.floor((ly - target.top) / prof.lineHeight)));
			const lineLen = target.to - target.from;
			const rowStart = Math.min(lineLen, row * target.charsPerRow);
			const rowEnd = Math.min(lineLen, (row + 1) * target.charsPerRow);
			const col = Math.min(rowEnd - rowStart, Math.max(0, Math.round(coords.x / prof.charWidth)));
			return target.from + rowStart + col;
		},
		coordsAtPos(pos: number) {
			const clamped = Math.min(Math.max(0, pos), state.doc.length);
			const ln = state.doc.lineAt(clamped);
			const lay = computeLayout()[ln.number - 1];
			const off = clamped - ln.from;
			const row = Math.min(lay.rows - 1, Math.floor(off / lay.charsPerRow));
			const col = off - row * lay.charsPerRow;
			const left = col * prof.charWidth;
			const top = docTop + lay.top + row * prof.lineHeight;
			return { left, right: left, top, bottom: top + prof.lineHeight };
		},
		coordsForChar(pos: number) {
			if (pos < 0 || pos >= state.doc.length) return null;
			const ln = state.doc.lineAt(pos);
			if (pos >= ln.to) return null;
			const lay = computeLayout()[ln.number - 1];
			const off = pos - ln.from;
			const row = Math.min(lay.rows - 1, Math.floor(off / lay.charsPerRow));
			const col = off - row * lay.charsPerRow;
			const left = col * prof.charWidth;
			const top = docTop + lay.top + row * prof.lineHeight;
			return { left, right: left + prof.charWidth, top, bottom: top + prof.lineHeight };
		},
		requestMeasure(spec: { read?: (v: EditorView) => unknown; write?: (m: unknown, v: EditorView) => void }) {
			updateRects();
			const m = spec.read?.(view as unknown as EditorView);
			spec.write?.(m, view as unknown as EditorView);
		},
	};

	updateRects();
	layer = new InkLayer(view as unknown as EditorView, host);
	updateRects();
	await store.load(store.get(notePath));
	layer.scheduleRender();

	const mkPointer = (type: string, pt: [number, number, number?], pointerId: number) => ({
		type,
		pointerId,
		pointerType: "pen",
		button: 0,
		buttons: type === "pointerup" ? 0 : 1,
		clientX: pt[0],
		clientY: pt[1],
		pressure: pt[2] ?? 0.5,
		target: contentDOM,
		preventDefault: () => {},
		stopPropagation: () => {},
		getCoalescedEvents: () => [],
	});

	const getRenderedTransform = (strokeId: string): RenderedTransform | null => {
		layer.scheduleRender();
		const els = (layer as unknown as { els: Map<string, { el: FakeEl; transform: string }> }).els;
		const rec = els.get(strokeId);
		if (!rec) return null;
		return parseSvgTransform(rec.el.getAttribute("transform") ?? rec.transform);
	};

	let nextPointerId = 1;
	return {
		vault,
		store,
		layer,
		view: view as unknown as EditorView,
		notePath,
		get tool() {
			return tool;
		},
		set tool(t: InkTool) {
			tool = t;
		},
		get review() {
			return review;
		},
		set review(r: ReviewState) {
			review = r;
		},
		profile() {
			return { ...prof };
		},
		setWidth(w: number) {
			prof.contentWidth = w;
			updateRects();
			layer.scheduleRender();
		},
		setProfile(next: Partial<DeviceProfile>) {
			Object.assign(prof, next);
			updateRects();
			layer.scheduleRender();
		},
		setScrollOffset(dy: number) {
			docTop += dy;
			updateRects();
		},
		lineTop(line0: number) {
			return computeLayout()[line0].top;
		},
		lineEndX(line0: number) {
			const ln = state.doc.line(line0 + 1);
			const lay = computeLayout()[line0];
			const rem = ln.length - (lay.rows - 1) * lay.charsPerRow;
			return rem * prof.charWidth;
		},
		charCoords(line0: number, ch: number) {
			const ln = state.doc.line(line0 + 1);
			const c = view.coordsAtPos(ln.from + ch);
			return { x: c.left, y: c.top - docTop };
		},
		wordBox(line0: number, startCh: number, endCh: number) {
			const ln = state.doc.line(line0 + 1);
			const a = view.coordsAtPos(ln.from + startCh);
			const b = view.coordsAtPos(ln.from + endCh);
			return { x: a.left, y: a.top - docTop, w: b.left - a.left, h: prof.lineHeight };
		},
		dispatchUser(changes, userEvent = "input.type") {
			view.dispatch({ changes, annotations: Transaction.userEvent.of(userEvent) });
		},
		dispatchExternal(changes) {
			view.dispatch({ changes });
		},
		startStroke(pt, t, pointerId = nextPointerId++) {
			if (t) tool = t;
			scrollDOM.dispatch("pointerdown", mkPointer("pointerdown", pt, pointerId));
		},
		moveStroke(pts, pointerId = nextPointerId - 1) {
			for (const pt of pts) scrollDOM.dispatch("pointermove", mkPointer("pointermove", pt, pointerId));
		},
		endStroke(pt, pointerId = nextPointerId - 1) {
			scrollDOM.dispatch("pointerup", mkPointer("pointerup", pt, pointerId));
		},
		drawStroke(points, t) {
			const pid = nextPointerId++;
			if (t) tool = t;
			scrollDOM.dispatch("pointerdown", mkPointer("pointerdown", points[0], pid));
			for (let i = 1; i < points.length; i++) {
				scrollDOM.dispatch("pointermove", mkPointer("pointermove", points[i], pid));
			}
			scrollDOM.dispatch("pointerup", mkPointer("pointerup", points[points.length - 1], pid));
		},
		eraseLine(from, to) {
			const prev = tool;
			const pid = nextPointerId++;
			tool = "eraser";
			scrollDOM.dispatch("pointerdown", mkPointer("pointerdown", from, pid));
			scrollDOM.dispatch("pointermove", mkPointer("pointermove", to, pid));
			scrollDOM.dispatch("pointerup", mkPointer("pointerup", to, pid));
			tool = prev;
		},
		async flushMicrotasks() {
			await new Promise((r) => setTimeout(r, 0));
		},
		renderedOrigin(strokeId: string) {
			const tf = getRenderedTransform(strokeId);
			return tf ? [tf.ox, tf.oy] : null;
		},
		renderedTransform: getRenderedTransform,
		renderedStrokeBox(strokeId: string) {
			const tf = getRenderedTransform(strokeId);
			const s = store.get(notePath).ink.strokes.find((x) => x.id === strokeId);
			if (!tf || !s) return null;
			const b = bbox(s.points);
			return { x: tf.ox + b.x * tf.kx, y: tf.oy + b.y * tf.ky, w: b.w * tf.kx, h: b.h * tf.ky };
		},
		renderedPoint(strokeId: string, idx: number) {
			const tf = getRenderedTransform(strokeId);
			const s = store.get(notePath).ink.strokes.find((x) => x.id === strokeId);
			if (!tf || !s || !s.points[idx]) return null;
			return [tf.ox + s.points[idx][0] * tf.kx, tf.oy + s.points[idx][1] * tf.ky];
		},
		destroy() {
			layer.destroy();
		},
	};
}
