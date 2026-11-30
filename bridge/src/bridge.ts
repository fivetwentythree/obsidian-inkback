/**
 * Core Mac bridge daemon:
 *  - Watches `<vault>/<inkFolder>/_inkback/<sessionId>/`
 *  - Single-writer: writes ONLY `ack-*.json` and `reply-*.json` atomically via temp+rename
 *  - Backed by SQLite WAL ledger for strict idempotency (at-most-once execution per submissionId/digest)
 *  - Recovers in-flight `'acked'` and `'working'` submissions on restart without duplicating LLM turns
 *  - Enforces protocol-level `discuss` vs `authorize` scope boundaries (rejects mismatched revision hashes)
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildTurnPrompt, type AgentSessionAdapter } from "./adapters/types.js";
import { buildTurnManifest } from "./cluster.js";
import { BridgeLedger, type SubmissionRow } from "./ledger.js";
import {
	AGENT_REPLY_JSON_SCHEMA,
	PROTOCOL_DIR,
	PROTOCOL_VERSION,
	RenameRecordSchema,
	SessionMetaSchema,
	SubmissionEnvelopeSchema,
	ackFileName,
	parseAgentReplyOutput,
	parseProtocolFileName,
	replyFileName,
	sha256Hex,
	type AckReceipt,
	type ReplyReceipt,
	type SubmissionEnvelope,
} from "./protocol.js";
import { renderClustersToDir } from "./render.js";

export interface BridgeOptions {
	vaultPath: string;
	inkFolder?: string;
	ledgerPath: string;
	adapter: AgentSessionAdapter;
	projectId?: string;
	cropBaseDir?: string;
	rasterizeCrops?: boolean;
	pollIntervalMs?: number;
	runPollMs?: number;
	maxRunWaitMs?: number;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
	writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
	renameSync(tmp, filePath);
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

export class InkbackBridge {
	readonly ledger: BridgeLedger;
	private readonly protocolRoot: string;
	private readonly cropBaseDir: string;
	private readonly inProgress = new Set<string>();
	private watcher: FSWatcher | null = null;
	private pollTimer: NodeJS.Timeout | null = null;

	constructor(private readonly opts: BridgeOptions) {
		this.ledger = new BridgeLedger(opts.ledgerPath);
		this.protocolRoot = join(opts.vaultPath, opts.inkFolder ?? "Attachments/Ink", PROTOCOL_DIR);
		this.cropBaseDir = opts.cropBaseDir ?? join(tmpdir(), "inkback-bridge-crops");
	}

	sessionDir(sessionId: string): string {
		return join(this.protocolRoot, sessionId);
	}

	/** Start watching the vault and recover any in-flight submissions from before a restart. */
	async start(): Promise<void> {
		mkdirSync(this.protocolRoot, { recursive: true });
		await this.recoverInFlight();
		await this.scanOnce();
		try {
			this.watcher = watch(this.protocolRoot, { recursive: true }, () => {
				void this.scanOnce().catch(() => undefined);
			});
		} catch {
			// Fallback polling timer covers platforms where recursive fs.watch is unavailable.
		}
		const interval = this.opts.pollIntervalMs ?? 1500;
		this.pollTimer = setInterval(() => void this.scanOnce().catch(() => undefined), interval);
	}

	stop(): void {
		this.watcher?.close();
		this.watcher = null;
		if (this.pollTimer) clearInterval(this.pollTimer);
		this.pollTimer = null;
		this.ledger.close();
	}

	/**
	 * Crash recovery: resume any `'acked'` submission that crashed before adapter submission,
	 * and reattach any `'working'` / `'waiting_permission'` submission by `externalRunId`
	 * WITHOUT re-invoking `adapter.submitTurn`!
	 */
	async recoverInFlight(): Promise<void> {
		const rows = this.ledger.listInFlight();
		for (const row of rows) {
			await this.driveSubmission(row);
		}
	}

	/** Scan all session directories for new `meta.json`, `rename-*.json`, and `sub-*.json` files. */
	async scanOnce(): Promise<void> {
		if (!existsSync(this.protocolRoot)) return;
		const sessionIds = readdirSync(this.protocolRoot, { withFileTypes: true })
			.filter((d) => d.isDirectory())
			.map((d) => d.name)
			.sort();

		for (const sid of sessionIds) {
			const dir = join(this.protocolRoot, sid);
			const files = readdirSync(dir).sort();
			// Process meta & renames first, then submissions in round order.
			for (const f of files) {
				const parsed = parseProtocolFileName(f);
				if (!parsed) continue;
				if (parsed.kind === "meta") this.ingestMeta(join(dir, f));
				else if (parsed.kind === "rename") this.ingestRename(join(dir, f));
			}
			for (const f of files) {
				const parsed = parseProtocolFileName(f);
				if (parsed?.kind === "sub") {
					await this.ingestSubmissionFile(join(dir, f));
				}
			}
		}
	}

	private ingestMeta(filePath: string): void {
		const text = this.safeReadNonEmpty(filePath);
		if (!text) return;
		try {
			const meta = SessionMetaSchema.parse(JSON.parse(text));
			this.ledger.upsertSession({
				sessionId: meta.sessionId,
				notePath: meta.notePath,
				title: meta.title,
				adapter: meta.adapter ?? this.opts.adapter.kind,
				externalThreadId: meta.externalThreadId,
				externalLink: meta.externalLink,
			});
		} catch {
			// Ignore partial/malformed sync write.
		}
	}

	private ingestRename(filePath: string): void {
		const text = this.safeReadNonEmpty(filePath);
		if (!text) return;
		try {
			const rec = RenameRecordSchema.parse(JSON.parse(text));
			this.ledger.updateSessionNotePath(rec.sessionId, rec.newPath);
		} catch {
			// Ignore partial/malformed sync write.
		}
	}

	async ingestSubmissionFile(filePath: string): Promise<void> {
		const text = this.safeReadNonEmpty(filePath);
		if (!text) return;
		let sub: SubmissionEnvelope;
		try {
			sub = SubmissionEnvelopeSchema.parse(JSON.parse(text));
		} catch {
			return; // Partial sync write; wait for next event/poll.
		}

		// Verify submittedNoteHash integrity
		if (sha256Hex(sub.submittedNoteText) !== sub.submittedNoteHash) {
			return;
		}

		// Ensure session row exists in ledger
		const title = sub.notePath.split("/").pop()?.replace(/\.md$/i, "") ?? sub.notePath;
		this.ledger.upsertSession({
			sessionId: sub.sessionId,
			notePath: sub.notePath,
			title,
			adapter: this.opts.adapter.kind,
		});

		// Strict idempotent dedup by submissionId AND (sessionId, contentDigest)
		const { inserted, row } = this.ledger.recordSubmissionIfNew({
			submissionId: sub.submissionId,
			sessionId: sub.sessionId,
			round: sub.round,
			contentDigest: sub.contentDigest,
			intentKind: sub.intent.kind,
			envelopeJson: text,
		});

		if (!inserted) {
			// Already seen! Ensure ack/reply exist on disk for duplicate delivery and never re-run LLM.
			if (row.status === "completed" && row.replyJson) {
				const rp = join(this.sessionDir(sub.sessionId), replyFileName(sub.round, sub.submissionId));
				if (!existsSync(rp)) {
					writeJsonAtomic(rp, JSON.parse(row.replyJson));
				}
			}
			return;
		}

		// Step 1: Write durable `acked` receipt immediately -> iPad shows "Received by agent"!
		this.writeAck(sub, "acked", { detail: `Acknowledged round ${sub.round}` });
		process.stdout.write(`[inkback-bridge] acked round ${sub.round} (${sub.notePath}, ${sub.submissionId})\n`);

		// Step 2: Drive execution (render crops, invoke adapter, poll, write reply)
		await this.driveSubmission(row);
	}

	private async driveSubmission(row: SubmissionRow): Promise<void> {
		if (this.inProgress.has(row.submissionId)) return;
		this.inProgress.add(row.submissionId);
		try {
			const sub = SubmissionEnvelopeSchema.parse(JSON.parse(row.envelopeJson));
			const session = this.ledger.getSession(sub.sessionId);
			if (!session) return;

			// Protocol-level authorization verification (cannot be forged or stale)
			if (sub.intent.kind === "authorize" && sub.intent.approvedNoteHash !== sub.submittedNoteHash) {
				const err = "Rejected stale authorization: approvedNoteHash does not match submittedNoteHash.";
				this.ledger.markFailed(sub.submissionId, err);
				this.writeAck(sub, "failed", { error: err, retryable: false });
				return;
			}

			// Ensure external thread is bound
			let threadId = session.externalThreadId;
			let externalLink = session.externalLink ?? undefined;
			if (!threadId) {
				const bound = await this.opts.adapter.bindOrCreate({
					sessionId: sub.sessionId,
					notePath: session.notePath,
					title: session.title,
					existingThreadId: session.externalThreadId,
					projectId: this.opts.projectId,
				});
				threadId = bound.externalThreadId;
				externalLink = bound.link;
				this.ledger.updateSessionExternalThread(sub.sessionId, threadId, externalLink ?? null);
			}

			let runId = row.externalRunId;
			if (!runId) {
				// Build spatial clusters, render metrics-calibrated crops, and submit turn ONCE
				const manifest = buildTurnManifest(sub, session.openDecisions);
				const cropDir = join(this.cropBaseDir, sub.sessionId, `${sub.round}-${sub.submissionId}`);
				const rendered = await renderClustersToDir(sub, manifest, cropDir, {
					rasterize: this.opts.rasterizeCrops ?? true,
				});
				const promptText = buildTurnPrompt(manifest, sub.submittedNoteText);

				const submitted = await this.opts.adapter.submitTurn({
					externalThreadId: threadId,
					submissionId: sub.submissionId,
					intent: sub.intent,
					manifest,
					promptText,
					crops: rendered.map((r) => ({ clusterId: r.clusterId, pngPath: r.pngPath, htmlPath: r.htmlPath })),
					outputSchema: AGENT_REPLY_JSON_SCHEMA,
				});
				runId = submitted.externalRunId;
				this.ledger.markWorking(sub.submissionId, runId);
				process.stdout.write(`[inkback-bridge] working round ${sub.round} via ${this.opts.adapter.kind} (${rendered.length} crops, run=${runId})\n`);
				this.writeAck(sub, "working", {
					externalThreadId: threadId,
					externalLink,
					externalRunId: runId,
					detail: `Working on round ${sub.round}`,
				});
			}

			// Poll/reattach until terminal state
			const deadline = Date.now() + (this.opts.maxRunWaitMs ?? 10 * 60_000);
			const pollMs = this.opts.runPollMs ?? 500;
			let lastStage: "working" | "waiting_permission" = "working";

			while (Date.now() < deadline) {
				const st = await this.opts.adapter.getRunStatus(threadId, runId);
				if (st.state === "waiting_permission") {
					if (lastStage !== "waiting_permission") {
						lastStage = "waiting_permission";
						this.ledger.markWaitingPermission(sub.submissionId);
						this.writeAck(sub, "waiting_permission", {
							externalThreadId: threadId,
							externalLink,
							externalRunId: runId,
							detail: st.detail,
						});
					}
					await sleep(pollMs);
					continue;
				}
				if (st.state === "queued" || st.state === "working") {
					if (lastStage === "waiting_permission") {
						lastStage = "working";
						this.ledger.markWorking(sub.submissionId, runId);
						this.writeAck(sub, "working", {
							externalThreadId: threadId,
							externalLink,
							externalRunId: runId,
							detail: st.detail ?? `Working on round ${sub.round}`,
						});
					}
					await sleep(pollMs);
					continue;
				}
				if (st.state === "failed") {
					this.ledger.markFailed(sub.submissionId, st.error);
					this.writeAck(sub, "failed", {
						externalThreadId: threadId,
						externalLink,
						externalRunId: runId,
						error: st.error,
						retryable: st.retryable,
					});
					return;
				}

				if (st.state !== "completed") {
					await sleep(pollMs);
					continue;
				}
				// Completed! Validate reply payload strictly against Zod schema
				const payload = parseAgentReplyOutput(st.structured ?? st.rawText);
				// Scope guard: strip any accidental executionReport on a discuss round
				const sanitizedPayload = sub.intent.kind === "discuss" ? { ...payload, executionReport: undefined } : payload;

				const reply: ReplyReceipt = {
					version: PROTOCOL_VERSION,
					sessionId: sub.sessionId,
					round: sub.round,
					submissionId: sub.submissionId,
					createdAt: new Date().toISOString(),
					baseRevisionHash: sub.submittedNoteHash,
					...sanitizedPayload,
				};
				const replyPath = join(this.sessionDir(sub.sessionId), replyFileName(sub.round, sub.submissionId));
				writeJsonAtomic(replyPath, reply);
				this.ledger.markCompleted(sub.submissionId, JSON.stringify(reply));
				this.ledger.updateSessionAfterReply(
					sub.sessionId,
					sub.round,
					sub.submittedNoteHash,
					sub.submittedNoteText,
					reply.openDecisions,
				);
				this.writeAck(sub, "reply_ready", {
					externalThreadId: threadId,
					externalLink,
					externalRunId: runId,
					detail: reply.summary,
				});
				process.stdout.write(`[inkback-bridge] reply ready round ${sub.round} (${reply.entries.length} entries): ${reply.summary}\n`);
				return;
			}

			const timeoutErr = "Timed out waiting for agent response.";
			// Stop the underlying run as well, so a timed-out round cannot keep executing.
			await this.opts.adapter.cancel(threadId, runId).catch((err: unknown) => {
				process.stderr.write(`[inkback-bridge] could not cancel timed-out run ${runId}: ${String(err)}\n`);
			});
			this.ledger.markFailed(sub.submissionId, timeoutErr);
			this.writeAck(sub, "failed", { externalThreadId: threadId, externalRunId: runId, error: timeoutErr, retryable: true });
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.ledger.markFailed(row.submissionId, message);
			try {
				const sub = SubmissionEnvelopeSchema.parse(JSON.parse(row.envelopeJson));
				this.writeAck(sub, "failed", { error: message, retryable: true });
			} catch {
				// Envelope itself unreadable.
			}
		} finally {
			this.inProgress.delete(row.submissionId);
		}
	}

	private writeAck(
		sub: SubmissionEnvelope,
		stage: AckReceipt["stage"],
		extra: Partial<Pick<AckReceipt, "externalThreadId" | "externalLink" | "externalRunId" | "detail" | "error" | "retryable">> = {},
	): void {
		const ack: AckReceipt = {
			version: PROTOCOL_VERSION,
			sessionId: sub.sessionId,
			round: sub.round,
			submissionId: sub.submissionId,
			stage,
			updatedAt: new Date().toISOString(),
			...extra,
		};
		const outPath = join(this.sessionDir(sub.sessionId), ackFileName(sub.round, sub.submissionId));
		writeJsonAtomic(outPath, ack);
	}

	private safeReadNonEmpty(filePath: string): string | null {
		try {
			const text = readFileSync(filePath, "utf8");
			return text.trim() === "" ? null : text;
		} catch {
			return null;
		}
	}
}
