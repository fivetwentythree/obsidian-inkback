import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { blockEnds, spaceSlots } from "../src/blocks";
import { thin } from "../src/geometry";
import { mergeInk } from "../src/merge";
import { arrayLines, emptyInk, hashLine, type InkFile, type Point, type Stroke } from "../src/model";
import { applyLineEdit, approveEdit, approveState, drawRound, isEarlierRound, reviewState } from "../src/review";

const PATHS = JSON.parse(readFileSync(new URL("./fixtures/golden_paths.json", import.meta.url), "utf8")) as { pts: Point[]; thin: Point[] };

const stroke = (id: string, line = 0, extra: Partial<Stroke> = {}): Stroke => ({
	id,
	tool: "pen",
	color: "ink",
	size: 2,
	style: "notes",
	anchor: { line, hash: "h" },
	points: [
		[0, 0, 0.5],
		[5, 5, 0.5],
	],
	...extra,
});
const ink = (...strokes: Stroke[]): InkFile => ({ ...emptyInk(), strokes });

describe("geometry", () => {
	it("thins points like inkback", () => {
		expect(thin(PATHS.pts, 1.5)).toEqual(PATHS.thin);
	});
});

describe("blocks and spaces", () => {
	it("puts a space after the block its anchor line is in, as inkback does", () => {
		const lines = ["# T", "", "- a", "- b", "", "para", "more", "", "```", "x", "```"];
		const ends = blockEnds(arrayLines(lines));
		// inkback core.block_ends on the same lines
		expect(ends).toEqual([0, 1, 2, 3, 4, 6, 6, 7, 10, 10, 10]);
		const slots = spaceSlots(arrayLines(lines), [
			{ id: "e", after: "end", height: 50 },
			{ id: "a", after: { line: 5, hash: hashLine("para") }, height: 50 },
		]);
		expect(slots.map((s) => [s.space.id, s.line])).toEqual([
			["a", 6],
			["e", 10],
		]);
	});
});

describe("three-way merge", () => {
	it("takes remote anchors and keeps strokes drawn here since the last read", () => {
		const base = ink(stroke("a", 3));
		const local = ink(stroke("a", 3), stroke("new", 1));
		const remote = ink(stroke("a", 7));
		const m = mergeInk(base, local, remote);
		expect(m.ink.strokes.map((s) => [s.id, s.anchor.line])).toEqual([
			["a", 7],
			["new", 1],
		]);
		expect(m.dirty).toBe(true);
	});

	it("keeps local erasures and remote removals", () => {
		const base = ink(stroke("a"), stroke("b"));
		const local = ink(stroke("b"));
		const remote = ink(stroke("a"));
		const m = mergeInk(base, local, remote);
		expect(m.ink.strokes).toEqual([]);
	});

	it("is clean when nothing local changed", () => {
		const base = ink(stroke("a", 1));
		const m = mergeInk(base, ink(stroke("a", 1)), ink(stroke("a", 4)));
		expect(m.dirty).toBe(false);
		expect(m.ink.strokes[0].anchor.line).toBe(4);
	});

	it("keeps a review stamp written here", () => {
		const local = { ...ink(), review: { round: 2, submittedAt: "t" } };
		const m = mergeInk(ink(), local, ink());
		expect(m.ink.review).toEqual({ round: 2, submittedAt: "t" });
		expect(m.dirty).toBe(true);
	});
});

describe("review rounds", () => {
	it("reads frontmatter the way inkback writes it", () => {
		expect(reviewState({ review_status: "answered", review_round: 2 })).toEqual({ status: "answered", round: 2 });
		expect(reviewState({ review_round: "3" }).round).toBe(3);
		expect(reviewState(undefined)).toEqual({ status: "", round: 0 });
	});

	it("draws for the next round and dims earlier ones", () => {
		const st = reviewState({ review_round: 2 });
		expect(drawRound(st)).toBe(3);
		expect(isEarlierRound(2, st)).toBe(true);
		expect(isEarlierRound(3, st)).toBe(false);
		expect(isEarlierRound(undefined, st)).toBe(false);
	});
});

describe("approve", () => {
	it("ticks the box with a one character edit", () => {
		const text = "# Plan\n\nstep\n\n## Review status\n- round 1 answered\n- [ ] Approve and go forward\n";
		const lines = text.split("\n");
		expect(approveState(lines)).toBe(false);
		const e = approveEdit(lines);
		expect(e).toEqual({ line: 6, ch: 3, deleteCount: 1, insert: "x" });
		const out = applyLineEdit(text, e!);
		expect(out).toBe(text.replace("- [ ] Approve", "- [x] Approve"));
		expect(out.split("\n").length).toBe(lines.length);
		expect(approveEdit(out.split("\n"))).toBeNull();
	});

	it("appends the footer when there is none, moving no line", () => {
		const text = "# Plan\nstep";
		const out = applyLineEdit(text, approveEdit(text.split("\n"))!);
		expect(out).toBe("# Plan\nstep\n\n## Review status\n- [x] Approve and go forward\n");
		expect(approveState(out.split("\n"))).toBe(true);
	});

	it("adds a box to a footer that has none", () => {
		const text = "x\n\n## Review status\n- round 1 answered\n";
		const out = applyLineEdit(text, approveEdit(text.split("\n"))!);
		expect(out).toBe("x\n\n## Review status\n- round 1 answered\n- [x] Approve and go forward\n");
	});
});

describe("tiny pen strokes", () => {
	it("draw a dot instead of tapering away", async () => {
		const { strokePath } = await import("../src/geometry");
		const p = strokePath({ tool: "pen", style: undefined, shape: undefined, size: 3, points: [[10, 10, 0.5], [10.5, 11, 0.6], [11, 11.5, 0.5]] } as never, 0, 0);
		expect(p.filled).toBe(true);
		expect(p.d).toMatch(/a[\d.]+,[\d.]+ 0 1,0/);
	});
});
