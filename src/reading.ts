/**
 * Reading view: read-only ink over each rendered section.
 *
 * Reading view gives no per-line boxes, so a stroke anchored to line L of a section that spans
 * lines L0..L1 is placed at the fraction (L - L0) / (L1 - L0 + 1) of the section's height. Ink in
 * a drawing space is drawn in a band of the space's height appended to the section that ends on
 * the space's line, so the band sits where the editing view puts it.
 */
import { MarkdownPostProcessorContext, MarkdownRenderChild } from "obsidian";
import { spaceSlots } from "./blocks";
import { clearanceHeight, strokeBottom } from "./clearance";
import { strokePath } from "./geometry";
import type { InkHost } from "./host";
import { arrayLines, inkScale, resolveAnchor, splitLines, type InkRect, type Stroke } from "./model";
import { cellTextRects, measureTableCells } from "./table-dom";
import { placeTableStroke } from "./tables";
import { isEarlierRound } from "./review";
import type { InkDoc } from "./store";

const SVG_NS = "http://www.w3.org/2000/svg";
const CHAR_WIDTH_SAMPLE = "etaoin shrdlu cmfwyp vbgkqj xz 0123456789";

const readingCharWidthCache = new Map<string, number>();

function measureReadingCharWidth(host: HTMLElement, cs: CSSStyleDeclaration, fontSize: number): number {
	const family = cs.fontFamily || "sans-serif";
	const weight = cs.fontWeight || "400";
	const spacing = cs.letterSpacing || "normal";
	const key = `${family}|${fontSize}|${weight}|${spacing}`;
	const hit = readingCharWidthCache.get(key);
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
			const w = probe.getBoundingClientRect().width;
			if (Number.isFinite(w) && w > 0) measured = w / CHAR_WIDTH_SAMPLE.length;
		} finally {
			probe.remove();
		}
	}
	if (readingCharWidthCache.size >= 32) readingCharWidthCache.clear();
	readingCharWidthCache.set(key, measured);
	return measured;
}

function svg<K extends keyof SVGElementTagNameMap>(tag: K, cls: string): SVGElementTagNameMap[K] {
	const el = activeDocument.createElementNS(SVG_NS, tag);
	el.setAttribute("class", cls);
	return el;
}

class InkSection extends MarkdownRenderChild {
	private layer: SVGSVGElement | null = null;
	private under: SVGSVGElement | null = null;
	private bands: HTMLElement[] = [];
	private observer: ResizeObserver | null = null;
	private frame = 0;

	constructor(
		el: HTMLElement,
		private readonly host: InkHost,
		private readonly doc: InkDoc,
		private readonly ctx: MarkdownPostProcessorContext,
	) {
		super(el);
	}

	onload(): void {
		this.register(this.doc.subscribe(() => this.queue()));
		this.registerDomEvent(this.containerEl, "scroll", () => this.queue(), true);
		this.observer = new ResizeObserver(() => this.queue());
		this.observer.observe(this.containerEl);
		this.queue();
	}

	onunload(): void {
		live.delete(this);
		this.observer?.disconnect();
		if (this.frame) window.cancelAnimationFrame(this.frame);
		this.clear();
	}

	private queue(): void {
		if (this.frame) return;
		this.frame = window.requestAnimationFrame(() => {
			this.frame = 0;
			this.render();
		});
	}

	private clear(): void {
		this.layer?.remove();
		this.layer = null;
		this.under?.remove();
		this.under = null;
		for (const b of this.bands) b.remove();
		this.bands = [];
	}

	private render(): void {
		const el = this.containerEl;
		const info = this.ctx.getSectionInfo(el);
		this.clear();
		if (!info || !el.isConnected) return;
		const ink = this.doc.ink;
		if (ink.strokes.length === 0 && ink.spaces.length === 0) return;
		const lines = splitLines(info.text);
		const src = arrayLines(lines);
		const L0 = info.lineStart;
		const L1 = info.lineEnd;
		const review = this.host.reviewFor(this.doc.notePath);
		const draftRound = this.host.draftRoundFor ? this.host.draftRoundFor(this.doc.notePath) : undefined;
		const mode = this.host.settings.earlierRounds;
		const cs = getComputedStyle(el);
		const fontSize = parseFloat(cs.fontSize) || 16;
		const lineHeight = parseFloat(cs.lineHeight) || fontSize * 1.5;
		const [kx, ky] = inkScale(ink.metrics, { fontSize, lineHeight, charWidth: measureReadingCharWidth(el, cs, fontSize) });

		const paint = (parent: SVGElement, s: (typeof ink.strokes)[number], ox: number, oy: number, scale: [number, number] = [kx, ky]): void => {
			const spec = strokePath(s, 0, 0);
			if (!spec.d) return;
			const p = svg("path", "inkback-stroke");
			const color = s.color === "ink" ? "currentColor" : s.color;
			p.setAttribute("d", spec.d);
			if (spec.filled) p.setAttribute("fill", color);
			else {
				p.setAttribute("fill", "none");
				p.setAttribute("stroke", color);
				p.setAttribute("stroke-width", String(s.size));
				if (spec.dash) p.setAttribute("stroke-dasharray", spec.dash);
			}
			const [px, py] = scale;
			const tf = px === 1 && py === 1 ? `translate(${ox} ${oy})` : `translate(${ox} ${oy}) scale(${px} ${py})`;
			p.setAttribute("transform", tf);
			if (isEarlierRound(s.round, review, draftRound)) p.classList.add("inkback-earlier");
			if (s.tool === "highlighter") p.classList.add("inkback-hl-stroke");
			parent.appendChild(p);
		};

		const span = L1 - L0 + 1;
		const box = el.getBoundingClientRect();
		const local = (r: InkRect): InkRect => ({ ...r, x: r.x - box.left, y: r.y - box.top });
		const cells = measureTableCells(el, src, table => this.ctx.getSectionInfo(table)?.lineStart ?? L0)
			.map(c => ({ ...c, box: local(c.box), content: local(c.content) }));
		const placementFor = (s: Stroke, ln: number) => {
			const cell = s.table ? cells.find(c => c.line === ln + (s.table?.row ?? 0) && c.column === s.table?.column) : undefined;
			if (!cell) return null;
			const rects = s.table?.from !== undefined && s.table.to !== undefined
				? cell.el ? cellTextRects(cell.el, s.table.from, s.table.to, s.table).map(local) : [] : undefined;
			return placeTableStroke(s, cell, [kx, ky], rects);
		};
		let textHeight = el.offsetHeight;
		// List items carry their line (counted from the section start); other lines are spread evenly.
		const item = (ln: number): HTMLElement | null => el.querySelector<HTMLElement>(`li[data-line="${ln - L0}"]`);
		const rowTop = (ln: number): number => {
			const li = item(ln);
			return li ? li.getBoundingClientRect().top - box.top : ((ln - L0) / span) * textHeight;
		};
		// Bands first: they push later list items down, and ink is placed after they are in.
		const slots = spaceSlots(src, ink.spaces).filter((sl) => sl.line >= L0 && sl.line <= L1);
		for (const { space, line } of slots) {
			// Under its own list item, before any nested block (a reply callout, a sublist).
			const li = item(line);
			const band = createDiv({ cls: "inkback-reading-space" });
			const host = li ?? el;
			const nested = li ? Array.from(li.children).find((c) => c.matches("div, ul, ol, p, blockquote")) : undefined;
			if (nested) host.insertBefore(band, nested);
			else host.appendChild(band);
			if (li) band.setCssProps({ "--inkback-band-shift": `${box.left - band.getBoundingClientRect().left}px` });
			band.setCssProps({ "--inkback-space-h": `${Math.ceil(space.height * ky)}px` });
			const layer = svg("svg", "inkback-layer inkback-band-layer");
			layer.classList.toggle("inkback-dim", mode === "dim");
			layer.classList.toggle("inkback-hide", mode === "hide");
			for (const s of ink.strokes) if (s.space === space.id) paint(layer, s, 0, 0);
			band.appendChild(layer);
			this.bands.push(band);
		}
		textHeight = el.offsetHeight;

		const inSection = ink.strokes.filter((s) => {
			if (s.space) return false;
			const [ln] = resolveAnchor(src, s.anchor.line, s.anchor.hash);
			return ln >= L0 && ln <= L1;
		});
		if (inSection.length) {
			// Reserve normal document space before painting, so following paragraphs and
			// list items cannot sit on top of handwriting from a submitted round.
			const room = new Map<HTMLElement, number>();
			if (mode !== "hide") for (const s of inSection) {
				if (!isEarlierRound(s.round, review, draftRound)) continue;
				const [ln] = resolveAnchor(src, s.anchor.line, s.anchor.hash);
				const host = item(ln) ?? el;
				const placement = placementFor(s, ln);
				const bottom = placement?.parts ? Math.max(...placement.parts.flat().map(p => p[1])) + s.size * ky / 2 : strokeBottom(s, placement?.origin[1] ?? rowTop(ln), placement?.scale[1] ?? ky);
				const flowBottom = host === el ? textHeight : host.getBoundingClientRect().bottom - box.top;
				room.set(host, Math.max(room.get(host) ?? 0, clearanceHeight(bottom, flowBottom, lineHeight / 2)));
			}
			for (const [host, height] of room) if (height > 0) {
				const band = host.createDiv({ cls: "inkback-clearance", attr: { "aria-hidden": "true" } });
				band.setCssProps({ "--inkback-clearance-h": `${height}px` });
				this.bands.push(band);
			}
			// Highlights in a layer under the text, pens over it.
			const under = svg("svg", "inkback-layer inkback-reading-layer inkback-under");
			const layer = svg("svg", "inkback-layer inkback-reading-layer");
			for (const l of [under, layer]) {
				l.classList.toggle("inkback-dim", mode === "dim");
				l.classList.toggle("inkback-hide", mode === "hide");
			}
			for (const s of inSection) {
				const [ln] = resolveAnchor(src, s.anchor.line, s.anchor.hash);
				const parent = s.tool === "highlighter" ? under : layer;
				const placement = placementFor(s, ln);
				if (placement?.parts) {
					for (const points of placement.parts) paint(parent, { ...s, points, size: s.size * (kx + ky) / 2 }, 0, 0, [1, 1]);
				} else if (placement) paint(parent, s, ...placement.origin, placement.scale);
				else paint(parent, s, 0, rowTop(ln));
			}
			el.addClass("inkback-section");
			el.append(under, layer);
			this.layer = layer;
			this.under = under;
		}
	}
}

/** Sections drawn by this load of the plugin. The view owns them, so the plugin unloads them itself when it goes. */
const live = new Set<InkSection>();

/** Register the reading-view post processor. Returns the teardown for the plugin's unload. */
export function registerReading(host: InkHost, add: (pp: (el: HTMLElement, ctx: MarkdownPostProcessorContext) => void) => void): () => void {
	add((el, ctx) => {
		if (!ctx.sourcePath.endsWith(".md")) return;
		const doc = host.store.get(ctx.sourcePath);
		const section = new InkSection(el, host, doc, ctx);
		live.add(section);
		ctx.addChild(section);
	});
	return () => {
		for (const s of [...live]) s.unload();
		live.clear();
	};
}
