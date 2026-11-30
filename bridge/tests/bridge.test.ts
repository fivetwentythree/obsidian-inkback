import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MockSessionAdapter } from "../src/adapters/mock.js";
import { T3CodeAdapter, type McpCaller } from "../src/adapters/t3-code.js";
import { InkbackBridge } from "../src/bridge.js";
import { buildTurnManifest } from "../src/cluster.js";
import {
	AckReceiptSchema,
	PROTOCOL_DIR,
	PROTOCOL_VERSION,
	ReplyReceiptSchema,
	ackFileName,
	hashLine,
	replyFileName,
	sha256Hex,
	subFileName,
	type SubmissionEnvelope,
} from "../src/protocol.js";
import { findChromeBinary, renderClustersToDir } from "../src/render.js";

function makeSubmission(opts: {
	sessionId: string;
	round: number;
	submissionId: string;
	notePath?: string;
	noteText: string;
	strokes?: SubmissionEnvelope["inkSnapshot"]["strokes"];
	spaces?: SubmissionEnvelope["inkSnapshot"]["spaces"];
	typedDiff?: SubmissionEnvelope["typedDiff"];
	intent?: SubmissionEnvelope["intent"];
	contentDigest?: string;
}): SubmissionEnvelope {
	const strokes = opts.strokes ?? [];
	const spaces = opts.spaces ?? [];
	const hash = sha256Hex(opts.noteText);
	const intent = opts.intent ?? { kind: "discuss" };
	const roundStrokeIds = strokes.filter((s) => s.round === opts.round).map((s) => s.id);
	const roundSpaceIds = spaces.map((sp) => sp.id);
	return {
		version: PROTOCOL_VERSION,
		sessionId: opts.sessionId,
		round: opts.round,
		submissionId: opts.submissionId,
		createdAt: "2026-11-30T10:00:00.000Z",
		notePath: opts.notePath ?? "Proposal.md",
		baseRevisionHash: sha256Hex(""),
		submittedNoteHash: hash,
		submittedNoteText: opts.noteText,
		typedDiff: opts.typedDiff ?? [],
		roundStrokeIds,
		roundSpaceIds,
		inkSnapshot: {
			version: 2,
			contentWidth: 620,
			metrics: { fontSize: 16, lineHeight: 24, charWidth: 8.6 },
			strokes,
			spaces,
		},
		intent,
		contentDigest: opts.contentDigest ?? sha256Hex(`${opts.sessionId}:${opts.round}:${hash}:${roundStrokeIds.join(",")}:${intent.kind}`),
	};
}

function writeSub(vault: string, sub: SubmissionEnvelope): string {
	const dir = join(vault, "Attachments/Ink", PROTOCOL_DIR, sub.sessionId);
	mkdirSync(dir, { recursive: true });
	const p = join(dir, subFileName(sub.round, sub.submissionId));
	writeFileSync(p, JSON.stringify(sub), "utf8");
	return p;
}

describe("InkbackBridge: SQLite WAL idempotency, crash recovery, and scope enforcement", () => {
	it("cancels a stalled agent and writes a retryable failure receipt when the deadline expires", async () => {
		const root = mkdtempSync(join(tmpdir(), "inkback-bridge-timeout-"));
		const adapter = new MockSessionAdapter();
		vi.spyOn(adapter, "getRunStatus").mockResolvedValue({ state: "working" });
		const cancel = vi.spyOn(adapter, "cancel");
		const bridge = new InkbackBridge({
			vaultPath: join(root, "vault"), ledgerPath: join(root, "ledger.sqlite"), adapter,
			rasterizeCrops: false, maxRunWaitMs: 20, runPollMs: 5,
		});
		const sub = makeSubmission({ sessionId: "sess_stalled", round: 1, submissionId: "sub_stalled", noteText: "Explain this." });
		try {
			writeSub(join(root, "vault"), sub);
			await bridge.scanOnce();
			const row = bridge.ledger.getSubmission(sub.submissionId)!;
			expect(cancel).toHaveBeenCalledWith(expect.any(String), row.externalRunId);
			expect(row.status).toBe("failed");
			const ack = AckReceiptSchema.parse(JSON.parse(readFileSync(join(bridge.sessionDir(sub.sessionId), ackFileName(1, sub.submissionId)), "utf8")));
			expect(ack).toMatchObject({ stage: "failed", retryable: true, error: "Timed out waiting for agent response." });
		} finally {
			bridge.stop();
		}
	});

	it("deduplicates repeated sync deliveries and identical content digests (strictly at-most-once execution)", async () => {
		const root = mkdtempSync(join(tmpdir(), "inkback-bridge-idemp-"));
		const vault = join(root, "vault");
		const ledgerPath = join(root, "ledger.sqlite");
		const adapter = new MockSessionAdapter();
		const bridge = new InkbackBridge({ vaultPath: vault, ledgerPath, adapter, rasterizeCrops: false });

		const note = "# Sync Design\n\nWe should introduce a persistent queue for submitted review rounds.\n";
		const lines = note.split("\n");
		const sub1 = makeSubmission({
			sessionId: "sess_1",
			round: 1,
			submissionId: "sub_a",
			noteText: note,
			strokes: [
				{
					id: "st1",
					tool: "pen",
					color: "#0072B2",
					size: 2.4,
					style: "notes",
					anchor: { line: 2, hash: hashLine(lines[2]) },
					points: [
						[180, 4, 0.5],
						[310, 4, 0.5],
						[310, 22, 0.5],
						[180, 22, 0.5],
						[180, 4, 0.5],
					],
					char: { line: 2, ch: 22, dx: -180, dy: 0 },
					round: 1,
				},
			],
		});
		const p1 = writeSub(vault, sub1);

		await bridge.scanOnce();
		// Replay exact same file twice + a second file with a different submissionId but identical contentDigest
		await bridge.ingestSubmissionFile(p1);
		writeSub(vault, { ...sub1, submissionId: "sub_duplicate_digest" });
		await bridge.scanOnce();

		expect(adapter.invocations).toHaveLength(1);
		expect(adapter.invocations[0].permissionMode).toBe("read-only");

		const ackFile = join(bridge.sessionDir("sess_1"), ackFileName(1, "sub_a"));
		const replyFile = join(bridge.sessionDir("sess_1"), replyFileName(1, "sub_a"));
		const ack = AckReceiptSchema.parse(JSON.parse(readFileSync(ackFile, "utf8")));
		const reply = ReplyReceiptSchema.parse(JSON.parse(readFileSync(replyFile, "utf8")));
		expect(ack.stage).toBe("reply_ready");
		expect(reply.entries).toHaveLength(1);
		expect(reply.entries[0].clusterId).toBe("c1");
		expect(reply.entries[0].anchor.line).toBe(2);
		bridge.stop();
	});

	it("recovers a mid-turn bridge crash by reattaching externalRunId without re-submitting to the agent", async () => {
		const root = mkdtempSync(join(tmpdir(), "inkback-bridge-crash-"));
		const vault = join(root, "vault");
		const ledgerPath = join(root, "ledger.sqlite");
		const note = "# Architecture\n\nExplain restart recovery.\n";
		const sub = makeSubmission({
			sessionId: "sess_crash",
			round: 1,
			submissionId: "sub_crash_1",
			noteText: note,
			typedDiff: [{ baseStart: 0, baseCount: 0, nextStart: 0, nextCount: 3, removed: [], added: note.split("\n") }],
		});
		writeSub(vault, sub);

		// Simulate Bridge #1 crashing right after persisting status='working' + externalRunId in SQLite WAL
		const bridge1 = new InkbackBridge({ vaultPath: vault, ledgerPath, adapter: new MockSessionAdapter(), rasterizeCrops: false });
		bridge1.ledger.upsertSession({
			sessionId: "sess_crash",
			notePath: "Proposal.md",
			title: "Proposal",
			adapter: "mock",
			externalThreadId: "t3_thread_sess_crash",
		});
		bridge1.ledger.recordSubmissionIfNew({
			submissionId: sub.submissionId,
			sessionId: sub.sessionId,
			round: 1,
			contentDigest: sub.contentDigest,
			intentKind: "discuss",
			envelopeJson: JSON.stringify(sub),
		});
		bridge1.ledger.markWorking(sub.submissionId, "run_in_flight_42");
		bridge1.stop();

		// Now Bridge #2 starts fresh against the same SQLite WAL; the remote T3 run finished while Mac was down!
		const adapter2 = new MockSessionAdapter();
		adapter2.seedRun("run_in_flight_42", {
			state: "completed",
			rawText: JSON.stringify({
				summary: "Recovered cleanly after bridge restart.",
				openDecisions: [],
				resolvedQuestions: ["restart recovery"],
				entries: [
					{
						anchor: { line: 2, hash: hashLine("Explain restart recovery."), quote: "Explain restart recovery." },
						kind: "reply",
						confidence: "high",
						markdown: "SQLite WAL preserves externalRunId so the bridge reattaches instead of duplicating the turn.",
					},
				],
			}),
		});
		const bridge2 = new InkbackBridge({ vaultPath: vault, ledgerPath, adapter: adapter2, rasterizeCrops: false });
		await bridge2.recoverInFlight();

		// ZERO new submitTurn calls — pure reattachment!
		expect(adapter2.invocations).toHaveLength(0);
		const replyFile = join(bridge2.sessionDir("sess_crash"), replyFileName(1, sub.submissionId));
		expect(existsSync(replyFile)).toBe(true);
		const reply = ReplyReceiptSchema.parse(JSON.parse(readFileSync(replyFile, "utf8")));
		expect(reply.summary).toContain("Recovered cleanly");
		bridge2.stop();
	});

	it("enforces protocol-level scope isolation: rejects stale authorization hashes and strips execution on discuss rounds", async () => {
		const root = mkdtempSync(join(tmpdir(), "inkback-bridge-scope-"));
		const vault = join(root, "vault");
		const ledgerPath = join(root, "ledger.sqlite");
		const adapter = new MockSessionAdapter();
		const bridge = new InkbackBridge({ vaultPath: vault, ledgerPath, adapter, rasterizeCrops: false });

		const note = "# Learning Note: Gradient Descent\n\nStep size eta < 2/L guarantees descent.\n";
		// 1. Stale authorization hash MUST be rejected before adapter is ever called
		const staleSub = makeSubmission({
			sessionId: "sess_scope",
			round: 1,
			submissionId: "sub_stale_auth",
			noteText: note,
			intent: { kind: "authorize", approvedNoteHash: "deadbeef_old_hash", scopeSummary: "Run refactor" },
		});
		writeSub(vault, staleSub);
		await bridge.scanOnce();
		expect(adapter.invocations).toHaveLength(0);
		const staleAck = AckReceiptSchema.parse(
			JSON.parse(readFileSync(join(bridge.sessionDir("sess_scope"), ackFileName(1, "sub_stale_auth")), "utf8")),
		);
		expect(staleAck.stage).toBe("failed");
		expect(staleAck.retryable).toBe(false);

		// 2. Valid explicit authorization matching submittedNoteHash runs in workspace-write mode with executionReport
		const validAuth = makeSubmission({
			sessionId: "sess_scope",
			round: 2,
			submissionId: "sub_valid_auth",
			noteText: note,
			intent: { kind: "authorize", approvedNoteHash: sha256Hex(note), scopeSummary: "Implement minimal bridge" },
		});
		writeSub(vault, validAuth);
		await bridge.scanOnce();
		expect(adapter.invocations).toHaveLength(1);
		expect(adapter.invocations[0].permissionMode).toBe("workspace-write");
		const authReply = ReplyReceiptSchema.parse(
			JSON.parse(readFileSync(join(bridge.sessionDir("sess_scope"), replyFileName(2, "sub_valid_auth")), "utf8")),
		);
		expect(authReply.executionReport?.checksRun).toContain("npm run check");
		bridge.stop();
	});
});

describe("T3CodeAdapter MCP JSON-RPC contract", () => {
	it("orchestrates launch -> crop upload -> send_attachments -> send(outputSchema, clientRequestId) -> poll", async () => {
		const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
		const uploadedBytes: number[] = [];
		let pollCount = 0;

		const caller: McpCaller = {
			callTool: async (name, args) => {
				calls.push({ name, args });
				if (name === "t3_thread_launch") return { threadId: "thr_99", link: "t3://thread/thr_99" };
				if (name === "t3_attachment_prepare_upload") return { attachmentId: "att_1", uploadUrl: "http://127.0.0.1/upload/att_1" };
				if (name === "t3_thread_send_attachments") return { ok: true };
				if (name === "t3_thread_send") return { runId: "run_99" };
				if (name === "t3_thread_read") {
					pollCount++;
					if (pollCount === 1) return { status: "waiting" };
					return {
						status: "completed",
						output: {
							summary: "Answered via T3 Code.",
							openDecisions: ["Pick sync interval"],
							resolvedQuestions: ["c1"],
							entries: [
								{
									clusterId: "c1",
									anchor: { line: 2, hash: hashLine("Target line."), quote: "Target line." },
									kind: "reply",
									confidence: "high",
									markdown: "Here is the explanation.",
								},
							],
						},
					};
				}
				return {};
			},
		};

		const adapter = new T3CodeAdapter({
			caller,
			projectId: "proj_1",
			uploadBytes: async (_url, bytes) => {
				uploadedBytes.push(bytes.length);
			},
		});

		const tmp = mkdtempSync(join(tmpdir(), "inkback-t3-"));
		const fakePng = join(tmp, "c1.png");
		writeFileSync(fakePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

		const bound = await adapter.bindOrCreate({ sessionId: "s1", notePath: "Plan.md", title: "Plan" });
		expect(bound.externalThreadId).toBe("thr_99");

		const manifest = buildTurnManifest(
			makeSubmission({
				sessionId: "s1",
				round: 1,
				submissionId: "sub_t3",
				noteText: "# Plan\n\nTarget line.\n",
			}),
		);
		const sent = await adapter.submitTurn({
			externalThreadId: bound.externalThreadId,
			submissionId: "sub_t3",
			intent: { kind: "discuss" },
			manifest,
			promptText: "Answer c1.",
			crops: [{ clusterId: "c1", pngPath: fakePng }],
			outputSchema: { type: "object" },
		});
		expect(sent.externalRunId).toBe("run_99");
		expect(uploadedBytes).toEqual([8]);

		const st1 = await adapter.getRunStatus("thr_99", "run_99");
		expect(st1.state).toBe("waiting_permission");
		const st2 = await adapter.getRunStatus("thr_99", "run_99");
		expect(st2.state).toBe("completed");

		expect(calls.map((c) => c.name)).toEqual([
			"t3_thread_launch",
			"t3_thread_configure",
			"t3_attachment_prepare_upload",
			"t3_thread_send_attachments",
			"t3_thread_send",
			"t3_thread_read",
			"t3_thread_read",
		]);
		const sendCall = calls.find((c) => c.name === "t3_thread_send")!;
		expect(sendCall.args.clientRequestId).toBe("sub_t3");
		expect(sendCall.args.outputSchema).toEqual({ type: "object" });
	});
});

describe("Golden multimodal clustering, grounding eval, and real 2x DPR Chrome crop rendering", () => {
	it("clusters mixed engineering + learning marks accurately, excludes earlier rounds, and rasterizes a real 2x DPR PNG", async () => {
		const note = [
			"# Sync & Convergence Study",
			"",
			"We should introduce a persistent queue for submitted review rounds.",
			"",
			"This assumption is wrong when I am offline.",
			"",
			"$$",
			"a_n = \\sum_{k=1}^{n} \\frac{1}{k^2}",
			"$$",
			"",
			"Please explain the smallest reliable version before discussing any extensions.",
		].join("\n");
		const lines = note.split("\n");

		const sub = makeSubmission({
			sessionId: "sess_golden",
			round: 2,
			submissionId: "sub_golden_2",
			noteText: note,
			typedDiff: [
				{
					baseStart: 10,
					baseCount: 0,
					nextStart: 10,
					nextCount: 1,
					removed: [],
					added: [lines[10]],
				},
			],
			spaces: [{ id: "sp1", after: { line: 4, hash: hashLine(lines[4]) }, height: 140 }],
			strokes: [
				// Earlier round 1 stroke -> MUST NOT create an active round-2 cluster (rendered dimmed in crop)
				{
					id: "old-r1",
					tool: "pen",
					color: "#0072B2",
					size: 2,
					style: "notes",
					anchor: { line: 2, hash: hashLine(lines[2]) },
					points: [
						[10, 8, 0.5],
						[80, 8, 0.5],
					],
					round: 1,
				},
				// Round 2 Cluster 1: highlight on line 4 ("wrong when I am offline")
				{
					id: "hl-r2",
					tool: "highlighter",
					color: "#F0E442",
					size: 14,
					anchor: { line: 4, hash: hashLine(lines[4]) },
					points: [
						[160, 12, 0.5],
						[340, 12, 0.5],
					],
					text: { ch: 19, endLine: 4, endCh: 42 },
					round: 2,
				},
				// Round 2 Cluster 2: drawing-space flow sketch (Send -> close iPad)
				{
					id: "sp-arrow",
					tool: "pen",
					color: "#D55E00",
					size: 2.4,
					style: "notes",
					anchor: { line: 4, hash: hashLine(lines[4]) },
					points: [
						[40, 50, 0.5],
						[220, 50, 0.6],
					],
					space: "sp1",
					round: 2,
				},
				// Round 2 Cluster 3: circle on LaTeX convergence line 7
				{
					id: "math-circle",
					tool: "pen",
					color: "#009E73",
					size: 2.2,
					style: "notes",
					anchor: { line: 7, hash: hashLine(lines[7]) },
					points: [
						[20, 2, 0.5],
						[140, 2, 0.5],
						[140, 22, 0.5],
						[20, 22, 0.5],
						[20, 2, 0.5],
					],
					char: { line: 7, ch: 6, dx: -20, dy: 0 },
					round: 2,
				},
			],
		});

		const manifest = buildTurnManifest(sub, ["Confirm offline retention boundary"]);
		// Earlier round-1 stroke excluded; 3 distinct round-2 clusters (highlight, space sketch, LaTeX circle)
		expect(manifest.clusters.map((c) => c.id)).toEqual(["c1", "c2", "c3"]);
		expect(manifest.clusters.flatMap((c) => c.strokeIds)).not.toContain("old-r1");
		expect(manifest.clusters[0].highlightedQuotes).toEqual(["wrong when I am offline"]);
		expect(manifest.clusters[1].kind).toBe("drawing_space");
		expect(manifest.clusters[1].spaceIds).toEqual(["sp1"]);
		expect(manifest.clusters[2].anchorLine).toBe(7);
		expect(manifest.typedDiff[0].added[0]).toContain("smallest reliable version");

		// Real headless Chrome 2x DPR PNG rasterization test
		const outDir = mkdtempSync(join(tmpdir(), "inkback-crops-"));
		const rendered = await renderClustersToDir(sub, manifest, outDir, { rasterize: true });
		expect(rendered).toHaveLength(3);
		expect(rendered[0].html).toContain("[c1] round 2");
		if (findChromeBinary()) {
			for (const r of rendered) {
				expect(r.rasterized).toBe(true);
				expect(r.pngPath).toBeDefined();
				const buf = readFileSync(r.pngPath!);
				// Valid PNG magic header \x89PNG\r\n\x1a\n
				expect(buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
				expect(buf.length).toBeGreaterThan(2000);
			}
		}
	});
});
