/**
 * Durable Mac-side idempotency and crash-recovery ledger backed by Node 26 built-in `node:sqlite`
 * in WAL mode with `synchronous = FULL`.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type LedgerSubmissionStatus = "acked" | "working" | "waiting_permission" | "completed" | "failed";

export interface SessionRow {
	sessionId: string;
	notePath: string;
	title: string;
	adapter: string;
	externalThreadId: string | null;
	externalLink: string | null;
	lastAckedRound: number;
	baselineNoteHash: string;
	baselineNoteText: string;
	openDecisions: string[];
	createdAt: string;
	updatedAt: string;
}

export interface SubmissionRow {
	submissionId: string;
	sessionId: string;
	round: number;
	contentDigest: string;
	intentKind: "discuss" | "authorize";
	status: LedgerSubmissionStatus;
	externalRunId: string | null;
	envelopeJson: string;
	replyJson: string | null;
	error: string | null;
	createdAt: string;
	updatedAt: string;
}

export class BridgeLedger {
	private readonly db: DatabaseSync;

	constructor(dbPath: string) {
		if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
		this.db = new DatabaseSync(dbPath);
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA synchronous = FULL;");
		this.db.exec("PRAGMA busy_timeout = 5000;");
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS sessions (
				session_id TEXT PRIMARY KEY,
				note_path TEXT NOT NULL,
				title TEXT NOT NULL,
				adapter TEXT NOT NULL,
				external_thread_id TEXT,
				external_link TEXT,
				last_acked_round INTEGER NOT NULL DEFAULT 0,
				baseline_note_hash TEXT NOT NULL DEFAULT '',
				baseline_note_text TEXT NOT NULL DEFAULT '',
				open_decisions_json TEXT NOT NULL DEFAULT '[]',
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS submissions (
				submission_id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				round INTEGER NOT NULL,
				content_digest TEXT NOT NULL,
				intent_kind TEXT NOT NULL,
				status TEXT NOT NULL,
				external_run_id TEXT,
				envelope_json TEXT NOT NULL,
				reply_json TEXT,
				error TEXT,
				created_at TEXT NOT NULL,
				updated_at TEXT NOT NULL,
				UNIQUE(session_id, content_digest)
			);
			CREATE INDEX IF NOT EXISTS idx_sub_status ON submissions(status);
		`);
	}

	close(): void {
		this.db.close();
	}

	upsertSession(input: {
		sessionId: string;
		notePath: string;
		title: string;
		adapter: string;
		externalThreadId?: string | null;
		externalLink?: string | null;
	}): SessionRow {
		const now = new Date().toISOString();
		const existing = this.getSession(input.sessionId);
		if (!existing) {
			this.db
				.prepare(
					`INSERT INTO sessions (session_id, note_path, title, adapter, external_thread_id, external_link, created_at, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					input.sessionId,
					input.notePath,
					input.title,
					input.adapter,
					input.externalThreadId ?? null,
					input.externalLink ?? null,
					now,
					now,
				);
			return this.getSession(input.sessionId)!;
		}
		this.db
			.prepare(
				`UPDATE sessions
				 SET note_path = ?, title = ?,
				     external_thread_id = COALESCE(?, external_thread_id),
				     external_link = COALESCE(?, external_link),
				     updated_at = ?
				 WHERE session_id = ?`,
			)
			.run(
				input.notePath,
				input.title,
				input.externalThreadId ?? null,
				input.externalLink ?? null,
				now,
				input.sessionId,
			);
		return this.getSession(input.sessionId)!;
	}

	getSession(sessionId: string): SessionRow | null {
		const r = this.db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(sessionId) as Record<string, unknown> | undefined;
		if (!r) return null;
		return {
			sessionId: String(r.session_id),
			notePath: String(r.note_path),
			title: String(r.title),
			adapter: String(r.adapter),
			externalThreadId: r.external_thread_id === null ? null : String(r.external_thread_id),
			externalLink: r.external_link === null ? null : String(r.external_link),
			lastAckedRound: Number(r.last_acked_round),
			baselineNoteHash: String(r.baseline_note_hash),
			baselineNoteText: String(r.baseline_note_text),
			openDecisions: JSON.parse(String(r.open_decisions_json || "[]")) as string[],
			createdAt: String(r.created_at),
			updatedAt: String(r.updated_at),
		};
	}

	updateSessionExternalThread(sessionId: string, externalThreadId: string, externalLink?: string | null): void {
		this.db
			.prepare("UPDATE sessions SET external_thread_id = ?, external_link = COALESCE(?, external_link), updated_at = ? WHERE session_id = ?")
			.run(externalThreadId, externalLink ?? null, new Date().toISOString(), sessionId);
	}

	updateSessionNotePath(sessionId: string, newPath: string): void {
		this.db
			.prepare("UPDATE sessions SET note_path = ?, updated_at = ? WHERE session_id = ?")
			.run(newPath, new Date().toISOString(), sessionId);
	}

	updateSessionAfterReply(sessionId: string, round: number, noteHash: string, noteText: string, openDecisions: string[]): void {
		this.db
			.prepare(
				`UPDATE sessions
				 SET last_acked_round = MAX(last_acked_round, ?),
				     baseline_note_hash = ?,
				     baseline_note_text = ?,
				     open_decisions_json = ?,
				     updated_at = ?
				 WHERE session_id = ?`,
			)
			.run(round, noteHash, noteText, JSON.stringify(openDecisions), new Date().toISOString(), sessionId);
	}

	/**
	 * Atomically record a submission if neither its submissionId nor its (sessionId, contentDigest)
	 * has been seen before. Returns `{ inserted: false, row }` on duplicate sync delivery!
	 */
	recordSubmissionIfNew(input: {
		submissionId: string;
		sessionId: string;
		round: number;
		contentDigest: string;
		intentKind: "discuss" | "authorize";
		envelopeJson: string;
	}): { inserted: boolean; row: SubmissionRow } {
		const byId = this.getSubmission(input.submissionId);
		if (byId) return { inserted: false, row: byId };
		const byDigest = this.getSubmissionByDigest(input.sessionId, input.contentDigest);
		if (byDigest) return { inserted: false, row: byDigest };

		const now = new Date().toISOString();
		const res = this.db
			.prepare(
				`INSERT OR IGNORE INTO submissions
				 (submission_id, session_id, round, content_digest, intent_kind, status, envelope_json, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, 'acked', ?, ?, ?)`,
			)
			.run(input.submissionId, input.sessionId, input.round, input.contentDigest, input.intentKind, input.envelopeJson, now, now);

		const inserted = Number(res.changes) > 0;
		const row = this.getSubmission(input.submissionId) ?? this.getSubmissionByDigest(input.sessionId, input.contentDigest)!;
		return { inserted, row };
	}

	getSubmission(submissionId: string): SubmissionRow | null {
		const r = this.db.prepare("SELECT * FROM submissions WHERE submission_id = ?").get(submissionId) as Record<string, unknown> | undefined;
		return r ? this.mapSub(r) : null;
	}

	getSubmissionByDigest(sessionId: string, contentDigest: string): SubmissionRow | null {
		const r = this.db
			.prepare("SELECT * FROM submissions WHERE session_id = ? AND content_digest = ?")
			.get(sessionId, contentDigest) as Record<string, unknown> | undefined;
		return r ? this.mapSub(r) : null;
	}

	markWorking(submissionId: string, externalRunId: string): void {
		this.db
			.prepare("UPDATE submissions SET status = 'working', external_run_id = ?, updated_at = ? WHERE submission_id = ?")
			.run(externalRunId, new Date().toISOString(), submissionId);
	}

	markWaitingPermission(submissionId: string): void {
		this.db
			.prepare("UPDATE submissions SET status = 'waiting_permission', updated_at = ? WHERE submission_id = ?")
			.run(new Date().toISOString(), submissionId);
	}

	markCompleted(submissionId: string, replyJson: string): void {
		this.db
			.prepare("UPDATE submissions SET status = 'completed', reply_json = ?, error = NULL, updated_at = ? WHERE submission_id = ?")
			.run(replyJson, new Date().toISOString(), submissionId);
	}

	markFailed(submissionId: string, error: string): void {
		this.db
			.prepare("UPDATE submissions SET status = 'failed', error = ?, updated_at = ? WHERE submission_id = ?")
			.run(error, new Date().toISOString(), submissionId);
	}

	/** All non-terminal submissions to resume or reattach after a bridge crash/restart. */
	listInFlight(): SubmissionRow[] {
		const rows = this.db
			.prepare("SELECT * FROM submissions WHERE status IN ('acked', 'working', 'waiting_permission') ORDER BY created_at ASC")
			.all() as Record<string, unknown>[];
		return rows.map((r) => this.mapSub(r));
	}

	private mapSub(r: Record<string, unknown>): SubmissionRow {
		return {
			submissionId: String(r.submission_id),
			sessionId: String(r.session_id),
			round: Number(r.round),
			contentDigest: String(r.content_digest),
			intentKind: r.intent_kind === "authorize" ? "authorize" : "discuss",
			status: String(r.status) as LedgerSubmissionStatus,
			externalRunId: r.external_run_id === null ? null : String(r.external_run_id),
			envelopeJson: String(r.envelope_json),
			replyJson: r.reply_json === null ? null : String(r.reply_json),
			error: r.error === null ? null : String(r.error),
			createdAt: String(r.created_at),
			updatedAt: String(r.updated_at),
		};
	}
}
