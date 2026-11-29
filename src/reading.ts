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
import { strokePath } from "./geometry";
import type { InkHost } from "./host";
import { arrayLines, resolveAnchor, splitLines } from "./model";
import { isEarlierRound } from "./review";
import type { InkDoc } from "./store";

const SVG_NS = "http://www.w3.org/2000/svg";

function svg<K extends keyof SVGElementTagNameMap>(tag: K, cls: string): SVGElementTagNameMap[K] {
	const el = activeDocument.createElementNS(SVG_NS, tag);
	el.setAttribute("class", cls);
	return el;
}

class InkSection extends MarkdownRenderChild {
	private layer: SVGSVGElement | null = null;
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
		this.observer = new ResizeObserver(() => this.queue());
		this.observer.observe(this.containerEl);
		this.queue();
	}

	onunload(): void {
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
		const mode = this.host.settings.earlierRounds;

		const paint = (parent: SVGElement, s: (typeof ink.strokes)[number], ox: number, oy: number): void => {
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
			p.setAttribute("transform", `translate(${ox} ${oy})`);
			if (isEarlierRound(s.round, review)) p.classList.add("inkback-earlier");
			if (s.tool === "highlighter") p.classList.add("inkback-hl-stroke");
			parent.appendChild(p);
		};

		const height = el.offsetHeight;
		const span = L1 - L0 + 1;
		const inSection = ink.strokes.filter((s) => {
			if (s.space) return false;
			const [ln] = resolveAnchor(src, s.anchor.line, s.anchor.hash);
			return ln >= L0 && ln <= L1;
		});
		if (inSection.length) {
			const layer = svg("svg", "inkback-layer inkback-reading-layer");
			layer.classList.toggle("inkback-dim", mode === "dim");
			layer.classList.toggle("inkback-hide", mode === "hide");
			for (const s of inSection) {
				const [ln] = resolveAnchor(src, s.anchor.line, s.anchor.hash);
				paint(layer, s, 0, ((ln - L0) / span) * height);
			}
			el.addClass("inkback-section");
			el.appendChild(layer);
			this.layer = layer;
		}

		const slots = spaceSlots(src, ink.spaces).filter((sl) => sl.line >= L0 && sl.line <= L1);
		for (const { space } of slots) {
			const band = el.createDiv({ cls: "inkback-reading-space" });
			band.setCssProps({ "--inkback-space-h": `${space.height}px` });
			const layer = svg("svg", "inkback-layer inkback-band-layer");
			layer.classList.toggle("inkback-dim", mode === "dim");
			layer.classList.toggle("inkback-hide", mode === "hide");
			for (const s of ink.strokes) if (s.space === space.id) paint(layer, s, 0, 0);
			band.appendChild(layer);
			this.bands.push(band);
		}
	}
}

/** Register the reading-view post processor. */
export function registerReading(host: InkHost, add: (pp: (el: HTMLElement, ctx: MarkdownPostProcessorContext) => void) => void): void {
	add((el, ctx) => {
		if (!ctx.sourcePath.endsWith(".md")) return;
		const doc = host.store.get(ctx.sourcePath);
		ctx.addChild(new InkSection(el, host, doc, ctx));
	});
}
