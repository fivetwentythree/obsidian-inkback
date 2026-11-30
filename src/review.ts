/**
 * Review round state, read from the note's frontmatter the way the inkback CLI writes it:
 * `review_status` (waiting_for_ink, routed, answered, approved) and `review_round` (N).
 *
 * Ink drawn while `review_round` is N belongs to round N + 1: round N has already been rendered
 * and sent. Strokes from rounds before the current one are the ones that can be dimmed.
 */

export const APPROVE_TEXT = "Approve and go forward";
export const FOOTER_HEADING = "## Review status";
const CHECKBOX = /^(\s*[-*+]\s+)\[( |x|X)\](\s+Approve\b.*)$/;
const HEADING = /^\s{0,3}#{1,6}(?:\s|$)/;

export type ReviewStatus = "waiting_for_ink" | "routed" | "answered" | "approved" | "";

export interface ReviewState {
	status: ReviewStatus;
	/** Last round inkback rendered, 0 before the first. */
	round: number;
}

export function reviewState(frontmatter: Record<string, unknown> | null | undefined): ReviewState {
	const s = frontmatter?.review_status;
	const r = frontmatter?.review_round;
	const status = (typeof s === "string" && ["waiting_for_ink", "routed", "answered", "approved"].includes(s) ? s : "") as ReviewStatus;
	const n = typeof r === "number" ? r : typeof r === "string" ? parseInt(r, 10) : 0;
	return { status, round: Number.isFinite(n) && n > 0 ? Math.floor(n) : 0 };
}

/** The round new ink is drawn for. */
export function drawRound(state: ReviewState): number {
	return state.round + 1;
}

/** Whether a stroke with this round belongs to an earlier, already answered round. */
export function isEarlierRound(strokeRound: number | undefined, state: ReviewState): boolean {
	return strokeRound !== undefined && strokeRound < drawRound(state);
}

/** Whether the note has at least one stroke belonging to the current (unsent) review round. */
export function hasCurrentRoundInk(strokes: readonly { round?: number }[], state: ReviewState): boolean {
	return strokes.some((s) => !isEarlierRound(s.round, state));
}

/** [heading line, end line exclusive] of the last "## Review status" section, or null. */
export function footerRange(lines: readonly string[]): [number, number] | null {
	let idx: number | null = null;
	for (let i = 0; i < lines.length; i++) if (lines[i].trim() === FOOTER_HEADING) idx = i;
	if (idx === null) return null;
	let j = idx + 1;
	while (j < lines.length && !HEADING.test(lines[j])) j++;
	return [idx, j];
}

/** True when the approve box is ticked, false when unticked, null when there is none. */
export function approveState(lines: readonly string[]): boolean | null {
	const fr = footerRange(lines);
	if (!fr) return null;
	for (let i = fr[0] + 1; i < fr[1]; i++) {
		const m = CHECKBOX.exec(lines[i]);
		if (m) return m[2] !== " ";
	}
	return null;
}

/** A text edit in line/character terms, applied by the caller through the editor. */
export interface LineEdit {
	/** 0-based line; equal to the line count means "append at the end". */
	line: number;
	ch: number;
	deleteCount: number;
	insert: string;
}

/**
 * The edit that ticks the approve box. Ticking replaces one character, so no line moves and no
 * stroke shifts. Without a box, the footer is appended after the last line, which moves nothing
 * above it. Null when the box is already ticked.
 */
export function approveEdit(lines: readonly string[]): LineEdit | null {
	const fr = footerRange(lines);
	if (fr) {
		for (let i = fr[0] + 1; i < fr[1]; i++) {
			const m = CHECKBOX.exec(lines[i]);
			if (!m) continue;
			if (m[2] !== " ") return null;
			return { line: i, ch: m[1].length + 1, deleteCount: 1, insert: "x" };
		}
		let last = fr[1];
		while (last > fr[0] + 1 && lines[last - 1].trim() === "") last--;
		const prev = lines[last - 1] ?? "";
		return { line: last - 1, ch: prev.length, deleteCount: 0, insert: `\n- [x] ${APPROVE_TEXT}` };
	}
	const lastLine = Math.max(0, lines.length - 1);
	const tail = lines[lastLine] ?? "";
	const sep = tail.trim() === "" ? (lastLine > 0 && lines[lastLine - 1].trim() === "" ? "" : "\n") : "\n\n";
	return { line: lastLine, ch: tail.length, deleteCount: 0, insert: `${sep}${FOOTER_HEADING}\n- [x] ${APPROVE_TEXT}\n` };
}

/** Apply a LineEdit to text (used for notes that are not open in an editor, and in tests). */
export function applyLineEdit(text: string, edit: LineEdit): string {
	const lines = text.split("\n");
	let off = 0;
	for (let i = 0; i < edit.line && i < lines.length; i++) off += lines[i].length + 1;
	off += edit.ch;
	return text.slice(0, off) + edit.insert + text.slice(off + edit.deleteCount);
}
