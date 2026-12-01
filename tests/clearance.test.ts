import { describe, expect, it } from "vitest";
import { inkClearanceField, strokeBottom } from "../src/clearance";
import { hashLine, serializeInk, type Stroke } from "../src/model";
import { anchorForLine, buildReplyPatch, PROTOCOL_VERSION, sha256Hex, type ReplyReceipt } from "../src/protocol";
import { createEditorHarness, type EditorHarness } from "./editor-harness";

const question = "new ides are hard to come by";
const handwriting = (): Stroke => ({
	id: "handwritten-question", tool: "pen", color: "ink", size: 2.4, style: "notes", round: 1,
	anchor: { line: 0, hash: hashLine(question) }, char: { line: 0, ch: 4, dx: -32, dy: 0 },
	points: [[80, 12, 0.5], [70, 60, 0.6], [210, 84, 0.5]],
});

async function settle(h: EditorHarness): Promise<void> {
	h.layer.scheduleRender();
	await h.flushMicrotasks();
	await h.flushMicrotasks();
}

describe("room for submitted handwriting", () => {
	it("moves an existing answer below handwriting without changing any note or ink data", async () => {
		const note = `${question}\n\nYes—give yourself a small, concrete process:\n\n- Collect problems.\n`;
		const h = await createEditorHarness("Study.md", note, 620);
		try {
			const doc = h.store.get("Study.md");
			doc.addStrokes([handwriting()]);
			await h.store.flush(doc);
			const before = serializeInk(doc.ink);
			const originalPoint = h.renderedPoint("handwritten-question", 1);
			expect(h.lineTop(2)).toBeLessThan(84); // Reproduces the screenshot before submission.
			h.review = { status: "answered", round: 1 };
			await settle(h);
			expect(h.lineTop(2)).toBeGreaterThan(strokeBottom(doc.ink.strokes[0], 0, 1));
			expect(h.renderedPoint("handwritten-question", 1)).toEqual(originalPoint);
			expect(h.view.state.doc.toString()).toBe(note);
			await h.store.flush(doc);
			expect(serializeInk(doc.ink)).toBe(before);
		} finally { h.destroy(); }
	});

	it("keeps incoming Markdown, later draft ink, and the reading position clear of the submitted marks", async () => {
		const note = `${question}\n\nThe next topic.\n`;
		const h = await createEditorHarness("Study.md", note, 620);
		try {
			const doc = h.store.get("Study.md");
			doc.addStrokes([handwriting()]);
			h.review = { status: "answered", round: 1 };
			h.view.scrollDOM.scrollTop = h.lineTop(2) + 5;
			await settle(h);
			expect(h.view.scrollDOM.scrollTop).toBe(h.lineTop(2) + 5);
			h.view.scrollDOM.scrollTop = 0;
			h.drawStroke([[12, h.lineTop(2) + 8], [65, h.lineTop(2) + 12]]);
			const draft = doc.ink.strokes[1];
			const draftPoints = JSON.stringify(draft.points);
			h.view.scrollDOM.scrollTop = h.lineTop(2) + 5;
			const reply: ReplyReceipt = {
				version: PROTOCOL_VERSION, sessionId: "study", round: 1, submissionId: "answer", createdAt: "now",
				baseRevisionHash: sha256Hex(note), summary: "Answered", openDecisions: [], resolvedQuestions: [],
				entries: [{ anchor: anchorForLine(note.split("\n"), 0), kind: "reply", confidence: "high", markdown: "A useful answer.\n\n- First step\n- Second step" }],
			};
			expect(h.layer.applyReplyChanges(buildReplyPatch(note, reply).changes)).toBe(true);
			await settle(h);
			const lines = h.view.state.doc.toString().split("\n");
			expect(h.lineTop(lines.indexOf("A useful answer."))).toBeGreaterThan(strokeBottom(doc.ink.strokes[0], 0, 1));
			await h.store.flush(doc);
			expect(draft.anchor.line).toBe(lines.indexOf("The next topic."));
			expect(draft.round).toBe(2);
			expect(JSON.stringify(draft.points)).toBe(draftPoints);
			expect(h.view.scrollDOM.scrollTop).toBe(h.lineTop(draft.anchor.line) + 5);
			expect(h.view.state.doc.toString()).not.toContain("> [!");
		} finally { h.destroy(); }
	});

	it("recalculates across screen sizes and fonts without accumulating gaps", async () => {
		const note = `${question}\n\nThe answer.\n`;
		const h = await createEditorHarness("Study.md", note, 620);
		try {
			const doc = h.store.get("Study.md");
			doc.addStrokes([handwriting()]);
			const points = JSON.stringify(doc.ink.strokes[0].points);
			h.review = { status: "answered", round: 1 };
			for (const profile of [
				{ fontSize: 20, lineHeight: 32, charWidth: 10.8, contentWidth: 840 },
				{ fontSize: 14, lineHeight: 22, charWidth: 7.5, contentWidth: 320 },
				{ fontSize: 16, lineHeight: 24, charWidth: 8, contentWidth: 620 },
			]) {
				h.setProfile(profile);
				await settle(h);
				const bounds = h.renderedStrokeBox("handwritten-question")!;
				expect(h.lineTop(2)).toBeGreaterThan(bounds.y + bounds.h + 8);
				const clearances = h.view.state.field(inkClearanceField).clearances;
				for (let i = 0; i < 5; i++) await settle(h);
				expect(h.view.state.field(inkClearanceField).clearances).toEqual(clearances);
			}
			expect(JSON.stringify(doc.ink.strokes[0].points)).toBe(points);
		} finally { h.destroy(); }
	});

	it("releases the space when earlier ink is hidden or erased", async () => {
		const h = await createEditorHarness("Study.md", `${question}\n\nThe answer.`, 620);
		try {
			const doc = h.store.get("Study.md");
			doc.addStrokes([handwriting()]);
			h.review = { status: "answered", round: 1 };
			await settle(h);
			const protectedTop = h.lineTop(2);
			h.setEarlierRounds("hide");
			await settle(h);
			expect(h.lineTop(2)).toBe(48);
			h.setEarlierRounds("dim");
			await settle(h);
			expect(h.lineTop(2)).toBe(protectedTop);
			doc.eraseStrokes(new Set(["handwritten-question"]));
			await settle(h);
			expect(h.lineTop(2)).toBe(48);
		} finally { h.destroy(); }
	});

	it("uses existing drawing-space room instead of adding a second gap", async () => {
		const h = await createEditorHarness("Study.md", `${question}\n\nThe answer.`, 620);
		try {
			const doc = h.store.get("Study.md");
			doc.addStrokes([handwriting()]);
			doc.addSpace({ id: "sketch", after: { line: 0, hash: hashLine(question) }, height: 160 });
			h.review = { status: "answered", round: 1 };
			await settle(h);
			expect(h.view.state.field(inkClearanceField).clearances).toEqual([]);
			expect(h.lineTop(2)).toBe(208);
		} finally { h.destroy(); }
	});

	it("keeps clearance outside math blocks and stable at the end of a note", async () => {
		for (const note of ["$$\nx^2 + y^2 = 1\n$$", question]) {
			const h = await createEditorHarness("Study.md", note, 620);
			try {
				const doc = h.store.get("Study.md");
				const s = handwriting();
				s.anchor = { line: 0, hash: hashLine(note.split("\n")[0]) };
				delete s.char;
				s.points = [[12, 10, 0.5], [120, 160, 0.5]];
				doc.addStrokes([s]);
				h.review = { status: "answered", round: 1 };
				await settle(h);
				const clearances = h.view.state.field(inkClearanceField).clearances;
				expect(clearances).toHaveLength(1);
				expect(clearances[0].pos).toBe(note.length);
				for (let i = 0; i < 5; i++) await settle(h);
				expect(h.view.state.field(inkClearanceField).clearances).toEqual(clearances);
			} finally { h.destroy(); }
		}
	});
});
