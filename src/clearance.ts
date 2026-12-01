/** Blank layout space for submitted ink. Nothing here changes the note or the sidecar. */
import { StateEffect, StateField, RangeSetBuilder, type Text } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { blockEnds } from "./blocks";
import type { Stroke } from "./model";

export interface InkClearance {
	/** End of the Markdown block whose handwriting needs room. */
	pos: number;
	height: number;
}

export function strokeBottom(stroke: Stroke, originY: number, scaleY: number): number {
	let bottom = -Infinity;
	for (const point of stroke.points) bottom = Math.max(bottom, point[1]);
	// Include the freehand outline, not just the centre line of each stroke.
	return originY + (bottom + stroke.size * 1.5) * scaleY;
}

export function clearanceHeight(inkBottom: number, nextTextTop: number, gap: number): number {
	return Number.isFinite(inkBottom) && inkBottom > nextTextTop ? Math.ceil(inkBottom - nextTextTop + gap) : 0;
}

class InkClearanceWidget extends WidgetType {
	constructor(readonly height: number) { super(); }
	eq(other: InkClearanceWidget): boolean { return this.height === other.height; }
	get estimatedHeight(): number { return this.height; }
	toDOM(): HTMLElement {
		const el = createDiv({ cls: "inkback-clearance", attr: { "aria-hidden": "true" } });
		el.setCssProps({ "--inkback-clearance-h": `${this.height}px` });
		return el;
	}
	ignoreEvent(): boolean { return true; }
}

interface ClearanceValue {
	clearances: InkClearance[];
	deco: DecorationSet;
}

export const setInkClearances = StateEffect.define<InkClearance[]>();

function buildClearances(doc: Text, clearances: readonly InkClearance[]): ClearanceValue {
	if (!clearances.length) return { clearances: [], deco: Decoration.none };
	const ends = blockEnds({ count: doc.lines, get: (i) => doc.line(i + 1).text });
	const byPos = new Map<number, number>();
	for (const item of clearances) {
		if (!Number.isFinite(item.height) || item.height <= 0) continue;
		const line = doc.lineAt(Math.min(Math.max(0, item.pos), doc.length));
		const pos = doc.line(ends[line.number - 1] + 1).to;
		byPos.set(pos, Math.max(byPos.get(pos) ?? 0, item.height));
	}
	const normalized = [...byPos].sort((a, b) => a[0] - b[0]).map(([pos, height]) => ({ pos, height }));
	const builder = new RangeSetBuilder<Decoration>();
	for (const { pos, height } of normalized) {
		builder.add(pos, pos, Decoration.widget({ widget: new InkClearanceWidget(height), block: true, side: 2 }));
	}
	return { clearances: normalized, deco: builder.finish() };
}

export const inkClearanceField = StateField.define<ClearanceValue>({
	create: () => ({ clearances: [], deco: Decoration.none }),
	update(value, tr) {
		for (const effect of tr.effects) {
			if (effect.is(setInkClearances)) return buildClearances(tr.state.doc, effect.value);
		}
		if (!tr.docChanged || !value.clearances.length) return value;
		// A reply inserted at a block's end belongs AFTER that block's existing ink room.
		return buildClearances(tr.state.doc, value.clearances.map((item) => ({ ...item, pos: tr.changes.mapPos(item.pos, -1) })));
	},
	provide: (field) => EditorView.decorations.from(field, (value) => value.deco),
});
