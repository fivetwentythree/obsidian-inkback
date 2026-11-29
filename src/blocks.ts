/**
 * Markdown blocks and drawing-space placement.
 *
 * A drawing space anchored after line L is shown after the last line of the Markdown block that
 * holds L: a paragraph with its soft-wrapped lines, a fenced code block, a `$$` block, a table, a
 * quote or callout, the frontmatter, a list item with its continuation lines. Headings, rules and
 * blank lines are one-line blocks. Spaces at "end" follow the last line, after the line-anchored
 * spaces there. The inkback renderer places spaces by the same rules.
 */
import { LineSource, Space, resolveAnchor } from "./model";

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/;
const HEADING = /^\s{0,3}#{1,6}(?:\s|$)/;
const FENCE = /^\s*(```+|~~~+)/;
const HR = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const QUOTE = /^\s*>/;
const TABLE = /^\s*\|/;

const blank = (s: string): boolean => s.trim() === "";

function startsBlock(t: string): boolean {
	return HEADING.test(t) || FENCE.test(t) || QUOTE.test(t) || TABLE.test(t) || HR.test(t) || LIST_ITEM.test(t) || t.trim().startsWith("$$");
}

/** For every line, the index of the last line of its block. */
export function blockEnds(src: LineSource): number[] {
	const n = src.count;
	const end = new Array<number>(n).fill(0);
	let i = 0;
	if (n > 0 && src.get(0).trim() === "---") {
		let j = 1;
		while (j < n && !/^(?:---|\.\.\.)$/.test(src.get(j).trim())) j++;
		if (j < n) {
			for (let k = 0; k <= j; k++) end[k] = j;
			i = j + 1;
		}
	}
	while (i < n) {
		const t = src.get(i);
		const tr = t.trim();
		let j = i;
		if (blank(t)) {
			end[i] = i;
			i++;
			continue;
		}
		const f = FENCE.exec(t);
		if (f) {
			const mark = f[1];
			j = i + 1;
			while (j < n && !src.get(j).trim().startsWith(mark)) j++;
			j = Math.min(j, n - 1);
		} else if (tr.startsWith("$$") && !(tr.length > 2 && tr.endsWith("$$"))) {
			j = i + 1;
			while (j < n && !src.get(j).trim().endsWith("$$")) j++;
			j = Math.min(j, n - 1);
		} else if (HEADING.test(t) || HR.test(t) || tr.startsWith("$$")) {
			j = i;
		} else if (QUOTE.test(t)) {
			while (j + 1 < n && QUOTE.test(src.get(j + 1))) j++;
		} else if (TABLE.test(t)) {
			while (j + 1 < n && TABLE.test(src.get(j + 1))) j++;
		} else {
			while (j + 1 < n) {
				const nx = src.get(j + 1);
				if (blank(nx) || startsBlock(nx)) break;
				j++;
			}
		}
		for (let k = i; k <= j; k++) end[k] = j;
		i = j + 1;
	}
	return end;
}

export interface SpaceSlot {
	space: Space;
	/** 0-based line the space is shown after. */
	line: number;
}

/** Spaces with the line each one follows, in document order. */
export function spaceSlots(src: LineSource, spaces: readonly Space[], anchorLine?: (sp: Space) => number): SpaceSlot[] {
	const n = src.count;
	const ends = blockEnds(src);
	const rows = spaces.map((sp, i) => {
		let line = 0;
		if (n > 0) {
			if (sp.after === "end") line = n - 1;
			else {
				const a = anchorLine ? anchorLine(sp) : resolveAnchor(src, sp.after.line, sp.after.hash)[0];
				line = ends[Math.min(Math.max(0, a), n - 1)];
			}
		}
		return { space: sp, line, end: sp.after === "end" ? 1 : 0, i };
	});
	rows.sort((a, b) => a.line - b.line || a.end - b.end || a.i - b.i);
	return rows.map(({ space, line }) => ({ space, line }));
}
