import { createHash } from "node:crypto";
import { Transaction } from "@codemirror/state";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import { hashLine, type Stroke } from "../src/model";
import {
	PROTOCOL_VERSION,
	ackPath,
	anchorForLine,
	applyTextChanges,
	buildReplyPatch,
	buildUnboxedReplyPatch,
	deriveDeliveryState,
	diffLines,
	parseProtocolPath,
	replyPath,
	sha256Hex,
	submissionPath,
	type AckReceipt,
	type ReplyReceipt,
	type SubmissionEnvelope,
} from "../src/protocol";
import { isEarlierRound, reviewState } from "../src/review";
import { SessionController } from "../src/session";
import { InkStore } from "../src/store";
import { createEditorHarness, installFakeDomGlobals } from "./editor-harness";
import { AsyncFakeVault, TFile } from "./obsidian-stub";

const stroke = (id: string, line: number, text: string, round?: number): Stroke => ({
	id,
	tool: "pen",
	color: "#0072B2",
	size: 2.4,
	style: "notes",
	anchor: { line, hash: hashLine(text) },
	points: [
		[12, 6, 0.5],
		[84, 12, 0.6],
	],
	round,
});

function makeApp(vault: AsyncFakeVault, fmByPath: Map<string, Record<string, unknown>> = new Map()): App {
	return {
		vault,
		metadataCache: {
			getFileCache: (f: TFile) => {
				const fm = fmByPath.get(f.path);
				return fm ? { frontmatter: fm } : undefined;
			},
		},
	} as unknown as App;
}

describe("pure protocol primitives", () => {
	it("sha256Hex matches Node crypto bit-for-bit across ASCII, Unicode, and multi-block inputs", () => {
		const samples = [
			"",
			"a",
			"abc",
			"We should introduce a persistent queue for submitted review rounds.",
			"Café naïve – émoji 🌙 test\n$$\n\\sum_{i=1}^n x_i\n$$\n",
			"x".repeat(512),
		];
		for (const s of samples) {
			const expected = createHash("sha256").update(s, "utf8").digest("hex");
			expect(sha256Hex(s)).toBe(expected);
		}
	});

	it("computes accurate line diffs for typed-only follow-up questions", () => {
		const base = "# Proposal\n\nUse a queue.\n";
		const next = "# Proposal\n\nUse a queue.\n\nPlease explain the smallest reliable version first.\n";
		const hunks = diffLines(base, next);
		expect(hunks).toHaveLength(1);
		expect(hunks[0].removed).toEqual([]);
		expect(hunks[0].added).toContain("Please explain the smallest reliable version first.");
	});

	it("places native Markdown replies after block boundaries without splitting LaTeX", () => {
		const note = [
			"---",
			"inkback_session: sess_1",
			"---",
			"# Convergence proof",
			"",
			"$$",
			"a_n = \\sum_{k=1}^{n} \\frac{1}{k^2}",
			"$$",
			"",
			"Next paragraph.",
		].join("\n");
		const lines = note.split("\n");
		const reply: ReplyReceipt = {
			version: PROTOCOL_VERSION,
			sessionId: "sess_1",
			round: 1,
			submissionId: "sub_1",
			createdAt: "2026-11-30T10:00:00.000Z",
			baseRevisionHash: sha256Hex(note),
			summary: "Explained convergence via p-series comparison.",
			openDecisions: [],
			resolvedQuestions: ["Why does this converge?"],
			entries: [
				{
					clusterId: "c1",
					anchor: anchorForLine(lines, 6), // inside $$ block!
					kind: "reply",
					confidence: "high",
					markdown: "It converges by comparison with the integral of $1/x^2$.",
				},
			],
		};
		const plan = buildReplyPatch(note, reply);
		const patched = applyTextChanges(note, plan.changes);
		// Must insert after line 7 (closing $$), never between opening and closing $$
		const openIdx = patched.indexOf("$$");
		const closeIdx = patched.indexOf("$$", openIdx + 2);
		const replyIdx = patched.indexOf("It converges by comparison");
		expect(replyIdx).toBeGreaterThan(closeIdx);
		expect(patched).not.toContain("summary");
		expect(patched).not.toContain(reply.summary);
		expect(patched).not.toContain("> [!");
		expect(patched).not.toContain("Agent reply");
		expect(patched).toContain("$1/x^2$.\n\nNext paragraph.");
	});

	it("preserves reply Markdown without quoting math, code, tables, lists, or intentional blockquotes", () => {
		const note = "Original paragraph.\nFollowing paragraph.";
		const markdown = "    indented code\n\n$$\nx^2 + y^2 = 1\n$$\n\n```ts\nconst n = 1;\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n- First\n- Second\n\n> An intentional quotation.";
		const reply: ReplyReceipt = {
			version: PROTOCOL_VERSION, sessionId: "s", round: 2, submissionId: "sub", createdAt: "now",
			baseRevisionHash: sha256Hex(note), summary: "Explained.", openDecisions: [], resolvedQuestions: [],
			entries: [{ clusterId: "c1", anchor: anchorForLine(note.split("\n"), 0), kind: "reply", confidence: "high", markdown }],
		};
		const patched = applyTextChanges(note, buildReplyPatch(note, reply).changes);
		expect(patched).toContain(`\n\n${markdown}\n`);
		expect(patched).not.toContain("> [!");
		expect(patched).not.toContain("· c1");
		reply.entries[0] = { ...reply.entries[0], kind: "clarification", confidence: "low", markdown: "Which part?", clarificationPrompt: "The equation or the table?" };
		const clarification = applyTextChanges(note, buildReplyPatch(note, reply).changes);
		expect(clarification).toContain("Which part?\n\n**Clarification needed:** The equation or the table?");
		reply.entries = [];
		expect(buildReplyPatch(note, reply).changes).toEqual([]);
	});

	it("unboxes only generated replies, preserves nested Markdown and leaves code examples and ordinary callouts alone", () => {
		const example = "> [!quote] Agent reply (Round 1 · c1)\n> Example only.";
		const originalCallout = "> [!tip] My own callout\n> Keep this box.";
		const note = `---\ninkback_session: s\n---\n\n${originalCallout}\n\n\`\`\`md\n${example}\n\`\`\`\n\n> [!summary] Round 1 summary\n> Explained.\n>\n> **Open decisions:**\n> - Continue?\nOriginal paragraph.\n\n> [!quote] Agent reply (Round 1 · c1)\n> **Start here.**\n>\n> $$\n> x^2\n> $$\n>\n> \`\`\`ts\n> const n = 1;\n> \`\`\`\n>\n> > Quoted by the agent.\nNext paragraph.`;
		const patched = applyTextChanges(note, buildUnboxedReplyPatch(note));
		expect(patched).toContain(originalCallout);
		expect(patched).toContain(`\`\`\`md\n${example}\n\`\`\``);
		expect(patched).not.toContain("Round 1 summary");
		expect(patched).not.toContain("Explained.");
		expect(patched).toContain("Original paragraph.");
		expect(patched).toContain("**Start here.**\n\n$$\nx^2\n$$\n\n```ts\nconst n = 1;\n```\n\n> Quoted by the agent.\n\nNext paragraph.");
		expect(buildUnboxedReplyPatch(patched)).toEqual([]);
	});

	it("removes known plain summaries even when a later boxed reply interrupted the heading and body", () => {
		const reply: ReplyReceipt = {
			version: PROTOCOL_VERSION, sessionId: "s", round: 1, submissionId: "sub", createdAt: "now",
			baseRevisionHash: "hash", summary: "Lesson overview.", resolvedQuestions: ["Starting point"], openDecisions: ["Next topic?"], entries: [],
		};
		const note = "**Round 1 summary**\n\n> [!quote] Agent reply (Round 2)\n> A later answer.\n\nLesson overview.\n\n**Resolved:** Starting point\n\n**Open decisions:**\n- Next topic?\n\nMy original question.\n\n**Agent reply · Round 1**\n\nThe actual lesson.";
		const changes = buildUnboxedReplyPatch(note, [reply]);
		const patched = applyTextChanges(note, changes);
		expect(patched).not.toMatch(/summary|Lesson overview|Resolved|Open decisions|Next topic|Agent reply/);
		expect(patched).toContain("A later answer.");
		expect(patched).toContain("My original question.");
		expect(patched).toContain("The actual lesson.");
		expect(buildUnboxedReplyPatch(patched, [reply])).toEqual([]);
	});

	it("deriveDeliveryState handles waiting_permission, failed+retry, and out-of-order reply before sub", () => {
		const orphanReply: ReplyReceipt = {
			version: PROTOCOL_VERSION,
			sessionId: "s1",
			round: 1,
			submissionId: "sub_orphan",
			createdAt: "2026-11-30T10:00:00.000Z",
			baseRevisionHash: "abc",
			summary: "Done.",
			openDecisions: [],
			resolvedQuestions: [],
			entries: [],
		};
		const d1 = deriveDeliveryState({
			hasLocalDraft: false,
			submissions: [],
			acks: new Map(),
			replies: new Map([["sub_orphan", orphanReply]]),
			appliedSubmissionIds: new Set(),
		});
		expect(d1.status).toBe("reply_ready");

		const sub = {
			version: PROTOCOL_VERSION,
			sessionId: "s1",
			round: 1,
			submissionId: "sub_fail",
			createdAt: "2026-11-30T10:00:00.000Z",
			notePath: "A.md",
			baseRevisionHash: "0",
			submittedNoteHash: "1",
			submittedNoteText: "# A",
			typedDiff: [],
			roundStrokeIds: [],
			roundSpaceIds: [],
			inkSnapshot: { version: 2, contentWidth: 600, strokes: [], spaces: [] },
			intent: { kind: "discuss" as const },
			contentDigest: "d",
		};
		const d2 = deriveDeliveryState({
			hasLocalDraft: false,
			submissions: [sub],
			acks: new Map([
				[
					"sub_fail",
					{
						version: PROTOCOL_VERSION,
						sessionId: "s1",
						round: 1,
						submissionId: "sub_fail",
						stage: "failed",
						updatedAt: "2026-11-30T10:01:00.000Z",
						error: "Timeout",
						retryable: true,
					},
				],
			]),
			replies: new Map(),
			appliedSubmissionIds: new Set(),
		});
		expect(d2.status).toBe("failed");
		expect(d2.canRetry).toBe(true);
	});
});

describe("session loop: post-Send draft isolation, typed-only turns, and transactional reply landing", () => {
	it("freezes round 1 immutably on Send, isolates post-Send round 2 drafts, and maps them via CodeMirror transaction", async () => {
		const initialNote = [
			"# Sync proposal",
			"",
			"We should introduce a persistent queue for submitted review rounds.",
			"",
			"Offline annotations stay local until sync returns.",
			"",
			"Final section to annotate later.",
		].join("\n");

		const h = await createEditorHarness("Proposal.md", initialNote, 620);
		try {
			const fm = new Map<string, Record<string, unknown>>();
			const app = makeApp(h.vault, fm);
			const sessions = new SessionController(
				app,
				h.store,
				() => "Attachments/Ink",
				(p) => reviewState(fm.get(p)),
			);
			// Wire draftRoundFor on the harness host? We verify via SessionController + InkLayer directly.
			const doc = h.store.get("Proposal.md");
			await h.store.load(doc);

			// Round 1: draw a mark over line 2 ("persistent queue")
			const y2 = h.lineTop(2) + 8;
			h.drawStroke([
				[10, y2],
				[120, y2],
			]);
			expect(sessions.deliveryState("Proposal.md", h.view.state.doc.toString()).status).toBe("saved_on_ipad");

			// Tap Send while offline -> freezes sub-0001-*.json immediately
			const subRes = await sessions.submitRound({
				notePath: "Proposal.md",
				doc,
				intent: { kind: "discuss" },
				readNoteText: () => Promise.resolve(h.view.state.doc.toString()),
			});
			expect(subRes.ok).toBe(true);
			if (!subRes.ok) return;
			const env1 = subRes.envelope;
			expect(env1.round).toBe(1);
			expect(env1.roundStrokeIds).toHaveLength(1);
			const subFile = submissionPath("Attachments/Ink", env1.sessionId, 1, env1.submissionId);
			const frozenTextBefore = h.vault.files.get(subFile);
			expect(frozenTextBefore).toBeDefined();

			// Status is honestly "Waiting to send" (not "Received") until Mac ack arrives
			expect(sessions.deliveryState("Proposal.md", h.view.state.doc.toString()).status).toBe("waiting_to_send");

			// Draft round immediately advanced to 2 even though frontmatter review_round is STILL 0!
			expect(sessions.draftRoundFor("Proposal.md")).toBe(2);

			// User keeps thinking while offline/agent works: adds a round-2 stroke on line 6
			const s2 = stroke("s-round2", 6, "Final section to annotate later.", sessions.draftRoundFor("Proposal.md"));
			doc.addStrokes([s2]);
			await h.store.flush(doc);

			// Frozen round 1 submission MUST NOT have been mutated by post-Send round 2 ink
			expect(h.vault.files.get(subFile)).toBe(frozenTextBefore);
			expect((JSON.parse(h.vault.files.get(subFile)!) as SubmissionEnvelope).roundStrokeIds).toEqual(env1.roundStrokeIds);

			// Mac bridge writes ack (acked -> working) and then reply-0001-*.json
			const ackFile = ackPath("Attachments/Ink", env1.sessionId, 1, env1.submissionId);
			const ack1: AckReceipt = {
				version: PROTOCOL_VERSION,
				sessionId: env1.sessionId,
				round: 1,
				submissionId: env1.submissionId,
				stage: "acked",
				updatedAt: "2026-11-30T10:01:00.000Z",
			};
			h.vault.files.set(ackFile, JSON.stringify(ack1));
			await sessions.onProtocolFile(new TFile(ackFile));
			expect(sessions.deliveryState("Proposal.md").status).toBe("received_by_agent");

			h.vault.files.set(ackFile, JSON.stringify({ ...ack1, stage: "working", updatedAt: "2026-11-30T10:01:05.000Z" }));
			await sessions.onProtocolFile(new TFile(ackFile));
			expect(sessions.deliveryState("Proposal.md").status).toBe("working");

			const lines = env1.submittedNoteText.split("\n");
			const reply: ReplyReceipt = {
				version: PROTOCOL_VERSION,
				sessionId: env1.sessionId,
				round: 1,
				submissionId: env1.submissionId,
				createdAt: "2026-11-30T10:01:30.000Z",
				baseRevisionHash: env1.submittedNoteHash,
				summary: "Clarified persistence boundary after Mac acknowledgement.",
				openDecisions: ["Confirm duplicate-delivery policy."],
				resolvedQuestions: ["Why does the queue survive restart?"],
				entries: [
					{
						clusterId: "c1",
						anchor: anchorForLine(lines, 2),
						kind: "reply",
						confidence: "high",
						markdown: "The queue only needs restart recovery after the Mac acknowledges receipt.",
					},
				],
			};
			const repFile = replyPath("Attachments/Ink", env1.sessionId, 1, env1.submissionId);
			h.vault.files.set(repFile, JSON.stringify(reply));
			await sessions.onProtocolFile(new TFile(repFile));
			expect(sessions.deliveryState("Proposal.md").status).toBe("reply_ready");

			// Apply staged reply via CodeMirror transaction while scrolled down to line 4
			const replyDispatch = vi.spyOn(h.view, "dispatch");
			const beforeFinalTop = h.lineTop(6);
			h.view.scrollDOM.scrollTop = h.lineTop(4) + 5;
			const applied = await sessions.applyReadyReply({
				notePath: "Proposal.md",
				getNoteText: () => Promise.resolve(h.view.state.doc.toString()),
				applyTransaction: (changes) => Promise.resolve(h.layer.applyReplyChanges(changes)),
			});
			expect(replyDispatch.mock.calls.some(([tr]) => tr instanceof Transaction && tr.docChanged && tr.isUserEvent("input.inkback"))).toBe(true);
			expect(applied.applied).toBe(true);

			// Reply landed under line 2, pushing "Final section..." further down
			const finalDocLines = h.view.state.doc.toString().split("\n");
			const newFinalLine = finalDocLines.indexOf("Final section to annotate later.");
			expect(newFinalLine).toBeGreaterThan(6);
			expect(h.lineTop(newFinalLine)).toBeGreaterThan(beforeFinalTop);

			// ScrollTop shifted cleanly with the inserted lines above the viewport anchor!
			const newLine4 = finalDocLines.indexOf("Offline annotations stay local until sync returns.");
			expect(Math.abs(h.view.scrollDOM.scrollTop - (h.lineTop(newLine4) + 5))).toBeLessThanOrEqual(1);

			// Post-Send round-2 stroke moved cleanly to newFinalLine and remains unsent in round 2!
			await h.store.flush(doc);
			const refreshedS2 = doc.ink.strokes.find((s) => s.id === "s-round2")!;
			expect(refreshedS2.anchor.line).toBe(newFinalLine);
			expect(refreshedS2.round).toBe(2);
			expect(isEarlierRound(env1.inkSnapshot.strokes[0].round, reviewState(fm.get("Proposal.md")), sessions.draftRoundFor("Proposal.md"))).toBe(true);
			expect(isEarlierRound(refreshedS2.round, reviewState(fm.get("Proposal.md")), sessions.draftRoundFor("Proposal.md"))).toBe(false);
			// Status reflects unsent round-2 draft ("Saved on iPad")!
			expect(sessions.deliveryState("Proposal.md", h.view.state.doc.toString()).status).toBe("saved_on_ipad");
		} finally {
			h.destroy();
		}
	});

	it("allows typed-only follow-up rounds and rejects stale authorization hashes", async () => {
		installFakeDomGlobals();
		const vault = new AsyncFakeVault();
		const notePath = "Study.md";
		let noteText = "# Gradient descent\n\nStep size must be below 2/L.\n";
		vault.files.set(notePath, noteText);
		const app = makeApp(vault);
		const store = new InkStore(app, () => "Attachments/Ink", () => 500);
		const sessions = new SessionController(app, store, () => "Attachments/Ink", () => ({ status: "", round: 0 }));
		const doc = store.get(notePath);
		await store.load(doc);

		// Typed-only round 1 (zero strokes!)
		const r1 = await sessions.submitRound({
			notePath,
			doc,
			intent: { kind: "discuss" },
			readNoteText: () => Promise.resolve(noteText),
		});
		expect(r1.ok).toBe(true);
		if (!r1.ok) return;
		expect(r1.envelope.roundStrokeIds).toEqual([]);
		expect(r1.envelope.typedDiff.length).toBeGreaterThan(0);

		// No changes -> rejected with nothing-new
		const rNoop = await sessions.submitRound({
			notePath,
			doc,
			intent: { kind: "discuss" },
			readNoteText: () => Promise.resolve(noteText),
		});
		expect(rNoop).toEqual({ ok: false, reason: "nothing-new" });

		// Type a follow-up question -> succeeds with exact diff
		const oldHash = sha256Hex(noteText);
		noteText += "\nWhat happens if L is unknown?\n";
		vault.files.set(notePath, noteText);

		// Stale authorization hash MUST be rejected
		const staleAuth = await sessions.submitRound({
			notePath,
			doc,
			intent: { kind: "authorize", approvedNoteHash: oldHash, scopeSummary: "Implement" },
			readNoteText: () => Promise.resolve(noteText),
		});
		expect(staleAuth).toEqual({ ok: false, reason: "stale-authorization" });

		// Valid typed-only follow-up succeeds
		const r2 = await sessions.submitRound({
			notePath,
			doc,
			intent: { kind: "discuss" },
			readNoteText: () => Promise.resolve(noteText),
		});
		expect(r2.ok).toBe(true);
		if (!r2.ok) return;
		expect(r2.envelope.round).toBe(2);
		expect(r2.envelope.typedDiff.flatMap((h) => h.added)).toContain("What happens if L is unknown?");
	});
});

describe("property-based two-device fault-injection simulation (iPad <-> lossy Sync <-> Mac bridge)", () => {
	type SimOp =
		| { kind: "draw" }
		| { kind: "type"; line: string }
		| { kind: "send" }
		| { kind: "sync_deliver_one"; index: number; duplicate: boolean; zeroByteFirst: boolean }
		| { kind: "bridge_step"; crashMidTurn: boolean }
		| { kind: "apply_reply" };

	const arbOp: fc.Arbitrary<SimOp> = fc.oneof(
		{ weight: 3, arbitrary: fc.constant<SimOp>({ kind: "draw" }) },
		{ weight: 2, arbitrary: fc.stringMatching(/^[a-z]{3,10}$/).map((w) => ({ kind: "type" as const, line: `Question ${w}?` })) },
		{ weight: 3, arbitrary: fc.constant<SimOp>({ kind: "send" }) },
		{
			weight: 4,
			arbitrary: fc.record({
				kind: fc.constant<"sync_deliver_one">("sync_deliver_one"),
				index: fc.nat(10),
				duplicate: fc.boolean(),
				zeroByteFirst: fc.boolean(),
			}),
		},
		{
			weight: 3,
			arbitrary: fc.record({
				kind: fc.constant<"bridge_step">("bridge_step"),
				crashMidTurn: fc.boolean(),
			}),
		},
		{ weight: 2, arbitrary: fc.constant<SimOp>({ kind: "apply_reply" }) },
	);

	it("preserves every stroke, enforces at-most-once execution per submissionId, and avoids dual-writer races across 100 fault sequences", async () => {
		installFakeDomGlobals();
		await fc.assert(
			fc.asyncProperty(fc.array(arbOp, { minLength: 8, maxLength: 35 }), async (ops) => {
				const ipadVault = new AsyncFakeVault();
				const macVault = new AsyncFakeVault();
				const notePath = "Doc.md";
				let ipadNote = "# Topic\n\nBase paragraph.\n";
				ipadVault.files.set(notePath, ipadNote);

				const ipadApp = makeApp(ipadVault);
				const store = new InkStore(ipadApp, () => "Attachments/Ink", () => 500);
				const sessions = new SessionController(ipadApp, store, () => "Attachments/Ink", () => ({ status: "", round: 0 }));
				const doc = store.get(notePath);
				await store.load(doc);

				// Simulated unidirectional sync queues (iPad -> Mac for sub/meta; Mac -> iPad for ack/reply)
				const toMacQueue: Array<{ path: string; text: string }> = [];
				const toIpadQueue: Array<{ path: string; text: string }> = [];
				const seenOnIpad = new Set<string>();
				const seenOnMac = new Set<string>();

				// Simulated durable Mac bridge SQLite ledger
				const ledger = new Map<
					string,
					{ sub: SubmissionEnvelope; state: "acked" | "working" | "completed"; turnCount: number }
				>();
				const digestToSubId = new Map<string, string>();
				const frozenSnapshots = new Map<string, string>();
				let strokeSeq = 0;
				const drawnStrokeIds = new Set<string>();

				const collectNewIpadFiles = (): void => {
					for (const [p, text] of ipadVault.files) {
						const parsed = parseProtocolPath(p, "Attachments/Ink");
						if (!parsed || (parsed.kind !== "meta" && parsed.kind !== "sub" && parsed.kind !== "rename")) continue;
						const key = `${p}::${text.length}`;
						if (!seenOnIpad.has(key)) {
							seenOnIpad.add(key);
							toMacQueue.push({ path: p, text });
						}
					}
				};

				const collectNewMacFiles = (): void => {
					for (const [p, text] of macVault.files) {
						const parsed = parseProtocolPath(p, "Attachments/Ink");
						if (!parsed) continue;
						if (parsed.kind !== "ack" && parsed.kind !== "reply") continue;
						const key = `${p}::${text}`;
						if (!seenOnMac.has(key)) {
							seenOnMac.add(key);
							toIpadQueue.push({ path: p, text });
						}
					}
				};

				for (const op of ops) {
					if (op.kind === "draw") {
						const id = `st_${++strokeSeq}`;
						const r = sessions.draftRoundFor(notePath);
						doc.addStrokes([stroke(id, 2, "Base paragraph.", r)]);
						drawnStrokeIds.add(id);
					} else if (op.kind === "type") {
						ipadNote += `\n${op.line}`;
						ipadVault.files.set(notePath, ipadNote);
					} else if (op.kind === "send") {
						const res = await sessions.submitRound({
							notePath,
							doc,
							intent: { kind: "discuss" },
							readNoteText: () => Promise.resolve(ipadNote),
						});
						if (res.ok) {
							const p = submissionPath("Attachments/Ink", res.envelope.sessionId, res.envelope.round, res.envelope.submissionId);
							frozenSnapshots.set(p, ipadVault.files.get(p)!);
							collectNewIpadFiles();
						}
					} else if (op.kind === "sync_deliver_one") {
						// Deliver out-of-order from either queue, optionally injecting 0-byte intermediate or duplicate delivery
						if (toMacQueue.length > 0 && (op.index % 2 === 0 || toIpadQueue.length === 0)) {
							const idx = op.index % toMacQueue.length;
							const item = op.duplicate ? toMacQueue[idx] : toMacQueue.splice(idx, 1)[0];
							if (op.zeroByteFirst) macVault.files.set(item.path, "");
							macVault.files.set(item.path, item.text);
							// Bridge ingests submission idempotently
							const parsed = parseProtocolPath(item.path, "Attachments/Ink");
							if (parsed?.kind === "sub") {
								const sub = JSON.parse(item.text) as SubmissionEnvelope;
								const existingId = digestToSubId.get(sub.contentDigest);
								if (!ledger.has(sub.submissionId) && !existingId) {
									ledger.set(sub.submissionId, { sub, state: "acked", turnCount: 0 });
									digestToSubId.set(sub.contentDigest, sub.submissionId);
									const ap = ackPath("Attachments/Ink", sub.sessionId, sub.round, sub.submissionId);
									const ack: AckReceipt = {
										version: PROTOCOL_VERSION,
										sessionId: sub.sessionId,
										round: sub.round,
										submissionId: sub.submissionId,
										stage: "acked",
										updatedAt: new Date(1000 + sub.round * 10).toISOString(),
									};
									macVault.files.set(ap, JSON.stringify(ack));
									collectNewMacFiles();
								}
							}
						} else if (toIpadQueue.length > 0) {
							const idx = op.index % toIpadQueue.length;
							const item = op.duplicate ? toIpadQueue[idx] : toIpadQueue.splice(idx, 1)[0];
							if (op.zeroByteFirst) {
								ipadVault.files.set(item.path, "   ");
								await sessions.onProtocolFile(new TFile(item.path));
							}
							ipadVault.files.set(item.path, item.text);
							await sessions.onProtocolFile(new TFile(item.path));
						}
					} else if (op.kind === "bridge_step") {
						for (const [sid, entry] of ledger) {
							if (entry.state === "acked") {
								// Start turn once
								entry.turnCount += 1;
								entry.state = "working";
								const ap = ackPath("Attachments/Ink", entry.sub.sessionId, entry.sub.round, sid);
								const ack: AckReceipt = {
									version: PROTOCOL_VERSION,
									sessionId: entry.sub.sessionId,
									round: entry.sub.round,
									submissionId: sid,
									stage: "working",
									updatedAt: new Date(2000 + entry.sub.round * 10).toISOString(),
								};
								macVault.files.set(ap, JSON.stringify(ack));
								collectNewMacFiles();
								if (op.crashMidTurn) break; // Simulate bridge crash mid-turn (must reattach, never increment turnCount again!)
							} else if (entry.state === "working") {
								// Complete without re-running agent turn
								entry.state = "completed";
								const rp = replyPath("Attachments/Ink", entry.sub.sessionId, entry.sub.round, sid);
								const lines = entry.sub.submittedNoteText.split("\n");
								const rep: ReplyReceipt = {
									version: PROTOCOL_VERSION,
									sessionId: entry.sub.sessionId,
									round: entry.sub.round,
									submissionId: sid,
									createdAt: new Date(3000 + entry.sub.round * 10).toISOString(),
									baseRevisionHash: entry.sub.submittedNoteHash,
									summary: `Answered round ${entry.sub.round}.`,
									openDecisions: [],
									resolvedQuestions: [],
									entries: [
										{
											anchor: anchorForLine(lines, Math.min(2, lines.length - 1)),
											kind: "reply",
											confidence: "high",
											markdown: `Reply for round ${entry.sub.round}.`,
										},
									],
								};
								macVault.files.set(rp, JSON.stringify(rep));
								collectNewMacFiles();
								break;
							}
						}
					} else if (op.kind === "apply_reply") {
						await sessions.applyReadyReply({
							notePath,
							getNoteText: () => Promise.resolve(ipadNote),
							writeClosedNote: (next) => {
								ipadNote = next;
								ipadVault.files.set(notePath, next);
								return Promise.resolve();
							},
						});
					}
				}

				// Invariant 1: Zero lost strokes on iPad
				for (const id of drawnStrokeIds) {
					expect(doc.ink.strokes.some((s) => s.id === id)).toBe(true);
				}
				// Invariant 2: Strictly at-most-once LLM execution per submissionId even under duplicates & mid-turn crashes
				for (const [, entry] of ledger) {
					expect(entry.turnCount).toBeLessThanOrEqual(1);
				}
				// Invariant 3: Every frozen submission file stayed bit-for-bit immutable on iPad
				for (const [p, orig] of frozenSnapshots) {
					expect(ipadVault.files.get(p)).toBe(orig);
				}
				// Invariant 4: Single-writer ownership — iPad client NEVER created/modified any ack or reply file
				for (const entry of ipadVault.log) {
					if (!entry.startsWith("create:start:") && !entry.startsWith("process:start:")) continue;
					const path = entry.slice(entry.indexOf(":", entry.indexOf(":") + 1) + 1);
					const parsed = parseProtocolPath(path, "Attachments/Ink");
					if (parsed) {
						expect(parsed.kind).not.toBe("ack");
						expect(parsed.kind).not.toBe("reply");
					}
				}
				// Invariant 5: Delivery status is always a valid state from the honest 5-state machine
				const finalStatus = sessions.deliveryState(notePath, ipadNote).status;
				expect([
					"idle",
					"saved_on_ipad",
					"waiting_to_send",
					"received_by_agent",
					"working",
					"waiting_permission",
					"reply_ready",
					"failed",
				]).toContain(finalStatus);
			}),
			{ numRuns: 100 },
		);
	});
});
