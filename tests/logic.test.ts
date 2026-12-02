import { readFileSync } from "node:fs";
import { EditorState, Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { blockEnds, spaceSlots } from "../src/blocks";
import { createInputLockExtension, setInputLocked } from "../src/editor";
import { thin } from "../src/geometry";
import {
	PEN_PALM_COOLDOWN_MS,
	blocksPalmTouch,
	exceededTapMove,
	isPenPalmCooldownActive,
	locksEditorInput,
	shouldSuppressTouchTap,
	startsSingleFingerScroll,
	startsTwoFingerScroll,
} from "../src/input";
import { createEditorHarness } from "./editor-harness";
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

describe("mobile editor input lock", () => {
	it("locks editor input only on mobile when a drawing tool is active", () => {
		expect(locksEditorInput("text", true)).toBe(false);
		expect(locksEditorInput("pen", true)).toBe(true);
		expect(locksEditorInput("highlighter", true)).toBe(true);
		expect(locksEditorInput("eraser", true)).toBe(true);
		expect(locksEditorInput("space", true)).toBe(true);

		expect(locksEditorInput("text", false)).toBe(false);
		expect(locksEditorInput("pen", false)).toBe(false);
		expect(locksEditorInput("highlighter", false)).toBe(false);
		expect(locksEditorInput("eraser", false)).toBe(false);
		expect(locksEditorInput("space", false)).toBe(false);
	});

	it("overrides editable=true while locked, keeps programmatic edits working, and defers when unlocked", () => {
		const lock = createInputLockExtension(() => true);
		let state = EditorState.create({
			doc: "hello",
			extensions: [EditorView.editable.of(true), lock.extension],
		});
		expect(state.facet(EditorView.editable)).toBe(false);

		// Programmatic updates (e.g. staged agent replies) still apply while DOM editing is locked.
		state = state.update({ changes: { from: 5, to: 5, insert: " world" } }).state;
		expect(state.doc.toString()).toBe("hello world");
		expect(state.facet(EditorView.editable)).toBe(false);

		// Switching back to the Text tool restores normal editing.
		state = state.update({ effects: setInputLocked.of(false) }).state;
		expect(state.facet(EditorView.editable)).toBe(true);

		// Switching back to a drawing tool locks editing again.
		state = state.update({ effects: setInputLocked.of(true) }).state;
		expect(state.facet(EditorView.editable)).toBe(false);
	});

	it("does not override an external read-only editable=false when unlocked", () => {
		const lock = createInputLockExtension(() => false);
		const state = EditorState.create({
			doc: "read-only",
			extensions: [EditorView.editable.of(false), lock.extension],
		});
		expect(state.facet(EditorView.editable)).toBe(false);
		expect(state.facet(EditorView.contentAttributes)).toEqual([]);
	});

	it("forces contenteditable=false and inputmode=none via contentAttributes even against Prec.highest editable=true", () => {
		const lock = createInputLockExtension(() => true);
		let state = EditorState.create({
			doc: "hello",
			extensions: [Prec.highest(EditorView.editable.of(true)), lock.extension],
		});
		expect(state.facet(EditorView.contentAttributes)).toEqual([{ contenteditable: "false", inputmode: "none" }]);

		state = state.update({ effects: setInputLocked.of(false) }).state;
		expect(state.facet(EditorView.contentAttributes)).toEqual([]);
	});

	it("suppresses non-stylus tap touchend when locked while allowing scrolls, stylus, active strokes, and unlocked taps", () => {
		expect(exceededTapMove(100, 100, 104, 103)).toBe(false);
		expect(exceededTapMove(100, 100, 100, 112)).toBe(true);

		expect(shouldSuppressTouchTap("direct", false, true, 0, false)).toBe(true);
		expect(shouldSuppressTouchTap(undefined, false, true, 0, false)).toBe(true);
		expect(shouldSuppressTouchTap("direct", true, true, 0, false)).toBe(false);
		expect(shouldSuppressTouchTap("stylus", false, true, 0, false)).toBe(false);
		expect(shouldSuppressTouchTap("direct", false, false, 0, false)).toBe(false);
		expect(shouldSuppressTouchTap("direct", false, true, 1, false)).toBe(false);
		expect(shouldSuppressTouchTap("direct", false, true, 0, true)).toBe(false);
	});

	it("blocks palm touch scrolling during active drawing, stylus contact, and cooldown, then restores finger scrolling", () => {
		expect(isPenPalmCooldownActive(0, 1000)).toBe(false);
		expect(isPenPalmCooldownActive(1000, 1200)).toBe(true);
		expect(isPenPalmCooldownActive(1000, 1000 + PEN_PALM_COOLDOWN_MS)).toBe(false);

		expect(blocksPalmTouch(true, false, 0, 1000)).toBe(true);
		expect(blocksPalmTouch(false, true, 0, 1000)).toBe(true);
		expect(blocksPalmTouch(false, false, 1000, 1300)).toBe(true);
		expect(blocksPalmTouch(false, false, 1000, 1000 + PEN_PALM_COOLDOWN_MS)).toBe(false);
	});

	it("starts programmatic scrolling only on deliberate vertical 1-finger or same-direction 2-finger drags", () => {
		// Small or horizontal palm shifts never trigger 1-finger scroll.
		expect(startsSingleFingerScroll(0, 10)).toBe(false);
		expect(startsSingleFingerScroll(25, 16)).toBe(false);
		// Deliberate vertical 1-finger drag starts scrolling.
		expect(startsSingleFingerScroll(4, -20)).toBe(true);
		expect(startsSingleFingerScroll(5, 18)).toBe(true);

		// Two fingers moving in opposite directions or barely moving do not scroll.
		expect(startsTwoFingerScroll(-4, -4)).toBe(false);
		expect(startsTwoFingerScroll(-12, 12)).toBe(false);
		// Two fingers dragging together vertically start scrolling.
		expect(startsTwoFingerScroll(-10, -8)).toBe(true);
		expect(startsTwoFingerScroll(7, 9)).toBe(true);
	});

	it("recovers cleanly when a previous pen stroke never received pointerup (both new and reused pointerId)", async () => {
		const h = await createEditorHarness("Note.md", "First line of text.\nSecond line of text.");
		// Simulate an interrupted stroke whose pointerup/pointercancel was dropped by iOS WebKit.
		h.startStroke([40, 10], "pen", 1);
		h.moveStroke([[60, 12]], 1);
		// Next pen stroke arrives with the EXACT SAME pointerId (Apple Pencil Hover reuses pointerId=1).
		h.startStroke([80, 10], "pen", 1);
		h.moveStroke([[110, 12]], 1);
		// And another stroke arrives with a different pointerId without pointerup.
		h.startStroke([130, 10], "pen", 2);
		h.moveStroke([[160, 12]], 2);
		h.endStroke([160, 12], 2);

		expect(h.store.get(h.notePath).ink.strokes).toHaveLength(3);
		h.destroy();
	});

	it.each([true, false])("recovers from a lost pen pointer release with a palm on the screen (pointerdown first: %s)", async (pointerFirst) => {
		const h = await createEditorHarness("Note.md", "First line of text.\nSecond line of text.");
		const scroller = h.view.scrollDOM as unknown as { dispatch(type: string, event: unknown): void };
		const palm = { identifier: 77, clientX: 270, clientY: 90, touchType: "direct" };
		const touch = (type: string, id: number, x: number, y: number) => {
			const pen = { identifier: id, clientX: x, clientY: y, force: 0.6, touchType: "stylus" };
			scroller.dispatch(type, {
				type,
				target: h.view.contentDOM,
				cancelable: true,
				touches: type === "touchend" ? [palm] : [palm, pen],
				changedTouches: [pen],
				preventDefault() {},
				stopPropagation() {},
			});
		};
		const strokes = () => h.store.get(h.notePath).ink.strokes;
		try {
			if (pointerFirst) h.startStroke([40, 10], "pen", 7);
			touch("touchstart", 98, 40, 10);
			if (!pointerFirst) h.startStroke([40, 10], "pen", 7);
			h.moveStroke([[60, 12], [75, 14]], 7);
			touch("touchend", 98, 75, 14);
			expect(strokes()).toHaveLength(1);

			touch("touchstart", 99, 100, 10);
			touch("touchmove", 99, 130, 14);
			touch("touchend", 99, 130, 14);
			expect(strokes()).toHaveLength(2);

			touch("touchstart", 100, 160, 10);
			h.startStroke([160, 10], "pen", 7);
			h.moveStroke([[180, 12]], 7);
			h.endStroke([180, 12], 7);
			touch("touchend", 100, 180, 12);
			expect(strokes()).toHaveLength(3);
		} finally {
			h.destroy();
		}
	});

	it("recovers strokes when WebKit drops pointerdown (via pointermove) or suppresses PointerEvents entirely (via stylus TouchEvents)", async () => {
		const h = await createEditorHarness("Note.md", "First line of text.\nSecond line of text.");
		const sd = h.view.scrollDOM as unknown as {
			dispatch(type: string, e: unknown): void;
		};

		// Case 1: pointerdown dropped, only pen pointermove (with contact) and pointerup arrive.
		const mkPenMove = (x: number, y: number, id: number) => ({
			type: "pointermove",
			currentTarget: h.view.scrollDOM,
			target: h.view.contentDOM,
			pointerId: id,
			pointerType: "pen",
			button: 0,
			buttons: 1,
			clientX: x,
			clientY: y,
			pressure: 0.5,
			preventDefault: () => {},
			stopPropagation: () => {},
			getCoalescedEvents: () => [],
		});
		sd.dispatch("pointermove", mkPenMove(40, 10, 7));
		sd.dispatch("pointermove", mkPenMove(70, 12, 7));
		h.endStroke([70, 12], 7);
		expect(h.store.get(h.notePath).ink.strokes).toHaveLength(1);

		// Case 2: PointerEvents completely dropped under palm contact, only stylus TouchEvents fire.
		const mkTouch = (type: string, x: number, y: number, id: number, remaining: number) => {
			const touch = { identifier: id, clientX: x, clientY: y, force: 0.6, touchType: "stylus" };
			return {
				type,
				target: h.view.contentDOM,
				cancelable: true,
				touches: remaining ? [touch] : [],
				changedTouches: [touch],
				preventDefault: () => {},
				stopPropagation: () => {},
			};
		};
		sd.dispatch("touchstart", mkTouch("touchstart", 100, 10, 99, 1));
		sd.dispatch("touchmove", mkTouch("touchmove", 130, 14, 99, 1));
		sd.dispatch("touchend", mkTouch("touchend", 130, 14, 99, 0));
		expect(h.store.get(h.notePath).ink.strokes).toHaveLength(2);

		h.destroy();
	});
});
