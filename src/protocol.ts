/**
 * Pure protocol types, deterministic SHA-256, line diffing, single-writer path layout,
 * 5-state delivery machine, and transactional reply patch planning.
 *
 * Zero Obsidian or Node imports: runs identically on iOS/iPadOS WKWebView, desktop Electron,
 * and Vitest.
 */
import { blockEnds } from "./blocks";
import { hashLine, resolveAnchor, splitLines, type InkFile, type LineSource, arrayLines } from "./model";

export const PROTOCOL_VERSION = 1;
export const PROTOCOL_DIR = "_inkback";

export type TurnIntent =
	| { kind: "discuss" }
	| { kind: "authorize"; approvedNoteHash: string; scopeSummary: string };

export interface DiffHunk {
	baseStart: number;
	baseCount: number;
	nextStart: number;
	nextCount: number;
	removed: string[];
	added: string[];
}

export interface SessionMeta {
	version: number;
	sessionId: string;
	notePath: string;
	title: string;
	adapter?: string;
	externalThreadId?: string | null;
	externalLink?: string | null;
	createdAt: string;
}

export interface SubmissionEnvelope {
	version: number;
	sessionId: string;
	round: number;
	submissionId: string;
	createdAt: string;
	notePath: string;
	baseRevisionHash: string;
	submittedNoteHash: string;
	submittedNoteText: string;
	typedDiff: DiffHunk[];
	roundStrokeIds: string[];
	roundSpaceIds: string[];
	inkSnapshot: InkFile;
	intent: TurnIntent;
	contentDigest: string;
}

export type AckStage = "acked" | "working" | "waiting_permission" | "reply_ready" | "failed";

export interface AckReceipt {
	version: number;
	sessionId: string;
	round: number;
	submissionId: string;
	stage: AckStage;
	updatedAt: string;
	externalThreadId?: string;
	externalLink?: string;
	externalRunId?: string;
	detail?: string;
	error?: string;
	retryable?: boolean;
}

export interface ReplyAnchor {
	line: number;
	hash: string;
	quote: string;
}

export type ReplyEntryKind = "reply" | "revision" | "clarification";
export type ReplyConfidence = "high" | "medium" | "low";

export interface ReplyEntry {
	clusterId?: string;
	anchor: ReplyAnchor;
	kind: ReplyEntryKind;
	confidence: ReplyConfidence;
	markdown: string;
	clarificationPrompt?: string;
}

export interface ExecutionArtifact {
	label: string;
	path: string;
}

export interface ExecutionReport {
	summary: string;
	checksRun: string[];
	artifacts: ExecutionArtifact[];
}

export interface ReplyReceipt {
	version: number;
	sessionId: string;
	round: number;
	submissionId: string;
	createdAt: string;
	baseRevisionHash: string;
	summary: string;
	openDecisions: string[];
	resolvedQuestions: string[];
	entries: ReplyEntry[];
	executionReport?: ExecutionReport;
}

export interface RenameRecord {
	version: number;
	sessionId: string;
	oldPath: string;
	newPath: string;
	renamedAt: string;
}

// ---------------------------------------------------------------------------------------------
// Pure-JS synchronous SHA-256 (FIPS 180-4, zero Node/WebCrypto dependency, iOS sleep-safe)
// ---------------------------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(str: string): Uint8Array {
	const out: number[] = [];
	for (let i = 0; i < str.length; i++) {
		let c = str.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
			const c2 = str.charCodeAt(i + 1);
			if (c2 >= 0xdc00 && c2 <= 0xdfff) {
				c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
				i++;
			}
		}
		if (c < 0x80) out.push(c);
		else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
		else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
		else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
	}
	return new Uint8Array(out);
}

/** Synchronous SHA-256 hex digest matching Node crypto.createHash("sha256"). */
export function sha256Hex(text: string): string {
	const data = utf8Bytes(text);
	const bitLen = data.length * 8;
	const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
	const buf = new Uint8Array(paddedLen);
	buf.set(data);
	buf[data.length] = 0x80;
	const view = new DataView(buf.buffer);
	view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
	view.setUint32(paddedLen - 4, bitLen >>> 0, false);

	let h0 = 0x6a09e667;
	let h1 = 0xbb67ae85;
	let h2 = 0x3c6ef372;
	let h3 = 0xa54ff53a;
	let h4 = 0x510e527f;
	let h5 = 0x9b05688c;
	let h6 = 0x1f83d9ab;
	let h7 = 0x5be0cd19;

	const w = new Uint32Array(64);
	for (let off = 0; off < paddedLen; off += 64) {
		for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
		for (let i = 16; i < 64; i++) {
			const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
			const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let a = h0;
		let b = h1;
		let c = h2;
		let d = h3;
		let e = h4;
		let f = h5;
		let g = h6;
		let h = h7;
		for (let i = 0; i < 64; i++) {
			const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
			const ch = (e & f) ^ (~e & g);
			const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const t2 = (S0 + maj) >>> 0;
			h = g;
			g = f;
			f = e;
			e = (d + t1) >>> 0;
			d = c;
			c = b;
			b = a;
			a = (t1 + t2) >>> 0;
		}
		h0 = (h0 + a) >>> 0;
		h1 = (h1 + b) >>> 0;
		h2 = (h2 + c) >>> 0;
		h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0;
		h5 = (h5 + f) >>> 0;
		h6 = (h6 + g) >>> 0;
		h7 = (h7 + h) >>> 0;
	}
	return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

/** Deterministic content digest for submission deduplication. */
export function submissionDigest(input: {
	sessionId: string;
	round: number;
	submittedNoteHash: string;
	roundStrokeIds: readonly string[];
	roundSpaceIds: readonly string[];
	intent: TurnIntent;
}): string {
	return sha256Hex(
		JSON.stringify({
			sessionId: input.sessionId,
			round: input.round,
			submittedNoteHash: input.submittedNoteHash,
			roundStrokeIds: [...input.roundStrokeIds].sort(),
			roundSpaceIds: [...input.roundSpaceIds].sort(),
			intent: input.intent,
		}),
	);
}

// ---------------------------------------------------------------------------------------------
// Line-level diff (Myers-style LCS over trimmed-prefix/suffix lines)
// ---------------------------------------------------------------------------------------------

export function diffLines(baseText: string, nextText: string): DiffHunk[] {
	if (baseText === nextText) return [];
	const a = baseText === "" ? [] : splitLines(baseText);
	const b = nextText === "" ? [] : splitLines(nextText);
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
	let suffix = 0;
	while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

	const aMid = a.slice(prefix, a.length - suffix);
	const bMid = b.slice(prefix, b.length - suffix);
	if (aMid.length === 0 && bMid.length === 0) return [];

	// Fallback to a single hunk if middle is huge so mobile never stalls on a giant diff.
	if (aMid.length * bMid.length > 250_000) {
		return [
			{
				baseStart: prefix,
				baseCount: aMid.length,
				nextStart: prefix,
				nextCount: bMid.length,
				removed: aMid,
				added: bMid,
			},
		];
	}

	const m = aMid.length;
	const n = bMid.length;
	const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
	for (let i = m - 1; i >= 0; i--) {
		for (let j = n - 1; j >= 0; j--) {
			dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
		}
	}

	type Op = { type: "=" | "-" | "+"; aIdx: number; bIdx: number; line: string };
	const ops: Op[] = [];
	let i = 0;
	let j = 0;
	while (i < m || j < n) {
		if (i < m && j < n && aMid[i] === bMid[j]) {
			ops.push({ type: "=", aIdx: prefix + i, bIdx: prefix + j, line: aMid[i] });
			i++;
			j++;
		} else if (j < n && (i === m || dp[i][j + 1] >= dp[i + 1][j])) {
			ops.push({ type: "+", aIdx: prefix + i, bIdx: prefix + j, line: bMid[j] });
			j++;
		} else {
			ops.push({ type: "-", aIdx: prefix + i, bIdx: prefix + j, line: aMid[i] });
			i++;
		}
	}

	const hunks: DiffHunk[] = [];
	let cur: DiffHunk | null = null;
	for (const op of ops) {
		if (op.type === "=") {
			if (cur) {
				hunks.push(cur);
				cur = null;
			}
			continue;
		}
		if (!cur) {
			cur = { baseStart: op.aIdx, baseCount: 0, nextStart: op.bIdx, nextCount: 0, removed: [], added: [] };
		}
		if (op.type === "-") {
			cur.baseCount++;
			cur.removed.push(op.line);
		} else {
			cur.nextCount++;
			cur.added.push(op.line);
		}
	}
	if (cur) hunks.push(cur);
	return hunks;
}

// ---------------------------------------------------------------------------------------------
// Single-writer protocol paths (non-dot folder inside inkFolder so Obsidian Sync replicates them)
// ---------------------------------------------------------------------------------------------

const padRound = (round: number): string => String(Math.max(0, Math.floor(round))).padStart(4, "0");

export function sessionDir(inkFolder: string, sessionId: string): string {
	return `${inkFolder}/${PROTOCOL_DIR}/${sessionId}`;
}

export function sessionMetaPath(inkFolder: string, sessionId: string): string {
	return `${sessionDir(inkFolder, sessionId)}/meta.json`;
}

export function submissionPath(inkFolder: string, sessionId: string, round: number, submissionId: string): string {
	return `${sessionDir(inkFolder, sessionId)}/sub-${padRound(round)}-${submissionId}.json`;
}

export function ackPath(inkFolder: string, sessionId: string, round: number, submissionId: string): string {
	return `${sessionDir(inkFolder, sessionId)}/ack-${padRound(round)}-${submissionId}.json`;
}

export function replyPath(inkFolder: string, sessionId: string, round: number, submissionId: string): string {
	return `${sessionDir(inkFolder, sessionId)}/reply-${padRound(round)}-${submissionId}.json`;
}

export function renameRecordPath(inkFolder: string, sessionId: string, stamp: string): string {
	return `${sessionDir(inkFolder, sessionId)}/rename-${stamp}.json`;
}

export type ParsedProtocolPath =
	| { sessionId: string; kind: "meta" }
	| { sessionId: string; kind: "sub" | "ack" | "reply"; round: number; submissionId: string }
	| { sessionId: string; kind: "rename"; stamp: string };

export function parseProtocolPath(path: string, inkFolder: string): ParsedProtocolPath | null {
	const prefix = `${inkFolder}/${PROTOCOL_DIR}/`;
	if (!path.startsWith(prefix) || !path.endsWith(".json")) return null;
	const rest = path.slice(prefix.length);
	const slash = rest.indexOf("/");
	if (slash <= 0 || rest.indexOf("/", slash + 1) !== -1) return null;
	const sessionId = rest.slice(0, slash);
	const file = rest.slice(slash + 1);
	if (file === "meta.json") return { sessionId, kind: "meta" };
	const m = /^(sub|ack|reply)-(\d+)-([a-zA-Z0-9_-]+)\.json$/.exec(file);
	if (m) {
		return {
			sessionId,
			kind: m[1] as "sub" | "ack" | "reply",
			round: parseInt(m[2], 10),
			submissionId: m[3],
		};
	}
	const rm = /^rename-([a-zA-Z0-9_-]+)\.json$/.exec(file);
	if (rm) return { sessionId, kind: "rename", stamp: rm[1] };
	return null;
}

// ---------------------------------------------------------------------------------------------
// Strict, non-throwing JSON parsers
// ---------------------------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isPosInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isNonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

function parseJson(text: string | null | undefined): Record<string, unknown> | null {
	if (!text || text.trim() === "") return null;
	try {
		const raw: unknown = JSON.parse(text);
		return isObj(raw) ? raw : null;
	} catch {
		return null;
	}
}

export function parseSessionMeta(text: string | null | undefined): SessionMeta | null {
	const raw = parseJson(text);
	if (!raw || !isStr(raw.sessionId) || !isStr(raw.notePath) || !isStr(raw.title) || !isStr(raw.createdAt)) return null;
	return {
		version: isPosInt(raw.version) ? raw.version : PROTOCOL_VERSION,
		sessionId: raw.sessionId,
		notePath: raw.notePath,
		title: raw.title,
		adapter: isStr(raw.adapter) ? raw.adapter : undefined,
		externalThreadId: isStr(raw.externalThreadId) || raw.externalThreadId === null ? raw.externalThreadId : undefined,
		externalLink: isStr(raw.externalLink) || raw.externalLink === null ? raw.externalLink : undefined,
		createdAt: raw.createdAt,
	};
}

export function parseTurnIntent(raw: unknown): TurnIntent | null {
	if (!isObj(raw) || !isStr(raw.kind)) return null;
	if (raw.kind === "discuss") return { kind: "discuss" };
	if (raw.kind === "authorize" && isStr(raw.approvedNoteHash) && raw.approvedNoteHash.length > 0 && isStr(raw.scopeSummary)) {
		return { kind: "authorize", approvedNoteHash: raw.approvedNoteHash, scopeSummary: raw.scopeSummary };
	}
	return null;
}

export function parseAckReceipt(text: string | null | undefined): AckReceipt | null {
	const raw = parseJson(text);
	if (!raw || !isStr(raw.sessionId) || !isPosInt(raw.round) || !isStr(raw.submissionId) || !isStr(raw.updatedAt)) return null;
	const stages: AckStage[] = ["acked", "working", "waiting_permission", "reply_ready", "failed"];
	if (!isStr(raw.stage) || !stages.includes(raw.stage as AckStage)) return null;
	return {
		version: isPosInt(raw.version) ? raw.version : PROTOCOL_VERSION,
		sessionId: raw.sessionId,
		round: raw.round,
		submissionId: raw.submissionId,
		stage: raw.stage as AckStage,
		updatedAt: raw.updatedAt,
		externalThreadId: isStr(raw.externalThreadId) ? raw.externalThreadId : undefined,
		externalLink: isStr(raw.externalLink) ? raw.externalLink : undefined,
		externalRunId: isStr(raw.externalRunId) ? raw.externalRunId : undefined,
		detail: isStr(raw.detail) ? raw.detail : undefined,
		error: isStr(raw.error) ? raw.error : undefined,
		retryable: typeof raw.retryable === "boolean" ? raw.retryable : undefined,
	};
}

export function parseReplyReceipt(text: string | null | undefined): ReplyReceipt | null {
	const raw = parseJson(text);
	if (
		!raw ||
		!isStr(raw.sessionId) ||
		!isPosInt(raw.round) ||
		!isStr(raw.submissionId) ||
		!isStr(raw.createdAt) ||
		!isStr(raw.baseRevisionHash) ||
		!isStr(raw.summary) ||
		!Array.isArray(raw.entries)
	) {
		return null;
	}
	const entries: ReplyEntry[] = [];
	for (const e of raw.entries) {
		if (!isObj(e) || !isObj(e.anchor) || !isNonNegInt(e.anchor.line) || !isStr(e.anchor.hash) || !isStr(e.anchor.quote)) continue;
		if (!isStr(e.markdown)) continue;
		const kind: ReplyEntryKind = e.kind === "revision" || e.kind === "clarification" ? e.kind : "reply";
		const confidence: ReplyConfidence = e.confidence === "medium" || e.confidence === "low" ? e.confidence : "high";
		entries.push({
			clusterId: isStr(e.clusterId) ? e.clusterId : undefined,
			anchor: { line: e.anchor.line, hash: e.anchor.hash, quote: e.anchor.quote },
			kind,
			confidence,
			markdown: e.markdown,
			clarificationPrompt: isStr(e.clarificationPrompt) ? e.clarificationPrompt : undefined,
		});
	}
	const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isStr) : []);
	let executionReport: ExecutionReport | undefined;
	if (isObj(raw.executionReport) && isStr(raw.executionReport.summary)) {
		const artifacts: ExecutionArtifact[] = [];
		if (Array.isArray(raw.executionReport.artifacts)) {
			for (const a of raw.executionReport.artifacts) {
				if (isObj(a) && isStr(a.label) && isStr(a.path)) artifacts.push({ label: a.label, path: a.path });
			}
		}
		executionReport = {
			summary: raw.executionReport.summary,
			checksRun: strArr(raw.executionReport.checksRun),
			artifacts,
		};
	}
	return {
		version: isPosInt(raw.version) ? raw.version : PROTOCOL_VERSION,
		sessionId: raw.sessionId,
		round: raw.round,
		submissionId: raw.submissionId,
		createdAt: raw.createdAt,
		baseRevisionHash: raw.baseRevisionHash,
		summary: raw.summary,
		openDecisions: strArr(raw.openDecisions),
		resolvedQuestions: strArr(raw.resolvedQuestions),
		entries,
		executionReport,
	};
}

// ---------------------------------------------------------------------------------------------
// Honest 5-state delivery machine (pure)
// ---------------------------------------------------------------------------------------------

export type DeliveryStatus =
	| "idle"
	| "saved_on_ipad"
	| "waiting_to_send"
	| "received_by_agent"
	| "working"
	| "waiting_permission"
	| "reply_ready"
	| "failed";

export interface DeliveryView {
	status: DeliveryStatus;
	label: string;
	detail?: string;
	activeSubmission?: SubmissionEnvelope;
	latestAck?: AckReceipt;
	pendingReply?: ReplyReceipt;
	canRetry: boolean;
}

export const DELIVERY_LABEL: Record<DeliveryStatus, string> = {
	idle: "Ready",
	saved_on_ipad: "Saved on iPad",
	waiting_to_send: "Waiting to send",
	received_by_agent: "Received by agent",
	working: "Working",
	waiting_permission: "Needs approval in T3",
	reply_ready: "Reply ready",
	failed: "Send failed",
};

/**
 * Derive honest UI status strictly from synced single-writer protocol records.
 *
 * Priority:
 *  1. Unapplied reply for any submission (oldest unapplied round first so replies never skip).
 *  2. Latest unapplied submission without a reply yet -> inspect its ack receipt.
 *  3. Local unsent draft ink or typed text -> "Saved on iPad".
 *  4. Otherwise -> "Ready".
 */
export function deriveDeliveryState(input: {
	hasLocalDraft: boolean;
	submissions: readonly SubmissionEnvelope[];
	acks: ReadonlyMap<string, AckReceipt>;
	replies: ReadonlyMap<string, ReplyReceipt>;
	appliedSubmissionIds: ReadonlySet<string>;
}): DeliveryView {
	const sorted = [...input.submissions].sort((a, b) => a.round - b.round || a.createdAt.localeCompare(b.createdAt));

	// 1. Any unapplied reply ready to land?
	for (const sub of sorted) {
		if (input.appliedSubmissionIds.has(sub.submissionId)) continue;
		const reply = input.replies.get(sub.submissionId);
		if (reply) {
			return {
				status: "reply_ready",
				label: DELIVERY_LABEL.reply_ready,
				detail: reply.summary,
				activeSubmission: sub,
				latestAck: input.acks.get(sub.submissionId),
				pendingReply: reply,
				canRetry: false,
			};
		}
	}

	// 2. Also handle a reply synced before its sub-*.json was seen locally (e.g. second device).
	const orphanReplies = [...input.replies.values()]
		.filter((r) => !input.appliedSubmissionIds.has(r.submissionId))
		.sort((a, b) => a.round - b.round || a.createdAt.localeCompare(b.createdAt));
	if (orphanReplies.length > 0) {
		const reply = orphanReplies[0];
		return {
			status: "reply_ready",
			label: DELIVERY_LABEL.reply_ready,
			detail: reply.summary,
			latestAck: input.acks.get(reply.submissionId),
			pendingReply: reply,
			canRetry: false,
		};
	}

	// 3. Latest unapplied submission still in flight.
	const inFlight = sorted.filter((s) => !input.appliedSubmissionIds.has(s.submissionId));
	if (inFlight.length > 0) {
		const latest = inFlight[inFlight.length - 1];
		const ack = input.acks.get(latest.submissionId);
		if (!ack) {
			return {
				status: "waiting_to_send",
				label: DELIVERY_LABEL.waiting_to_send,
				detail: `Round ${latest.round} queued locally`,
				activeSubmission: latest,
				canRetry: false,
			};
		}
		if (ack.stage === "failed") {
			return {
				status: "failed",
				label: DELIVERY_LABEL.failed,
				detail: ack.error ?? "Agent turn failed",
				activeSubmission: latest,
				latestAck: ack,
				canRetry: ack.retryable !== false,
			};
		}
		if (ack.stage === "waiting_permission") {
			return {
				status: "waiting_permission",
				label: DELIVERY_LABEL.waiting_permission,
				detail: ack.detail ?? "Check T3 Code to approve or answer",
				activeSubmission: latest,
				latestAck: ack,
				canRetry: false,
			};
		}
		if (ack.stage === "working" || ack.stage === "reply_ready") {
			return {
				status: "working",
				label: DELIVERY_LABEL.working,
				detail: ack.detail ?? `Working on round ${latest.round}`,
				activeSubmission: latest,
				latestAck: ack,
				canRetry: false,
			};
		}
		return {
			status: "received_by_agent",
			label: DELIVERY_LABEL.received_by_agent,
			detail: `Mac bridge acknowledged round ${latest.round}`,
			activeSubmission: latest,
			latestAck: ack,
			canRetry: false,
		};
	}

	// 4. Local draft vs idle.
	if (input.hasLocalDraft) {
		return { status: "saved_on_ipad", label: DELIVERY_LABEL.saved_on_ipad, canRetry: false };
	}
	return { status: "idle", label: DELIVERY_LABEL.idle, canRetry: false };
}

// ---------------------------------------------------------------------------------------------
// Transactional reply patch builder (CodeMirror ChangeSet compatible)
// ---------------------------------------------------------------------------------------------

export interface TextChangeOp {
	from: number;
	to: number;
	insert: string;
}

export interface ReplyPatchPlan {
	changes: TextChangeOp[];
	placedLines: Array<{ entryIndex: number; targetLine: number; matchedBy: "exact" | "moved" | "quote" | "end" }>;
}

function formatEntryBlock(entry: ReplyEntry): string {
	// Insert only the answer, with no generated message header or callout wrapper.
	const markdown = entry.markdown.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, "");
	if (entry.kind === "clarification" || entry.confidence === "low") {
		return entry.clarificationPrompt ? `${markdown}\n\n**Clarification needed:** ${entry.clarificationPrompt.trim()}` : markdown;
	}
	return markdown;
}

// Used only to identify and remove summaries written by earlier plugin versions.
function legacySummaryParts(reply: ReplyReceipt): string[] {
	const parts: string[] = [reply.summary.trim()];
	if (reply.resolvedQuestions.length > 0) {
		parts.push(`**Resolved:** ${reply.resolvedQuestions.join("; ")}`);
	}
	if (reply.openDecisions.length > 0) {
		parts.push("**Open decisions:**\n" + reply.openDecisions.map((d) => `- ${d}`).join("\n"));
	} else {
		parts.push("**Open decisions:** None.");
	}
	if (reply.executionReport) {
		const rep = reply.executionReport;
		parts.push(`**Execution result:** ${rep.summary.trim()}`);
		if (rep.checksRun.length > 0) parts.push(`**Checks:** ${rep.checksRun.join(", ")}`);
		if (rep.artifacts.length > 0) {
			parts.push("**Artifacts:** " + rep.artifacts.map((a) => `[${a.label}](${a.path})`).join(", "));
		}
	}
	return parts;
}

function findQuoteLine(src: LineSource, quote: string): number | null {
	const needle = quote.trim();
	if (needle.length < 4) return null;
	for (let i = 0; i < src.count; i++) {
		if (src.get(i).includes(needle)) return i;
	}
	return null;
}

function lineOffsets(lines: readonly string[]): number[] {
	const offs = new Array<number>(lines.length);
	let pos = 0;
	for (let i = 0; i < lines.length; i++) {
		offs[i] = pos;
		pos += lines[i].length + 1;
	}
	return offs;
}

function frontmatterEndLine(lines: readonly string[]): number {
	if (lines.length === 0 || lines[0].trim() !== "---") return -1;
	for (let i = 1; i < lines.length; i++) {
		if (/^(?:---|\.\.\.)$/.test(lines[i].trim())) return i;
	}
	return -1;
}

/** Convert the old generated callouts with small edits that can map existing ink anchors. */
export function buildUnboxedReplyPatch(noteText: string, replies: readonly ReplyReceipt[] = []): TextChangeOp[] {
	const normalized = noteText.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	const ends = blockEnds(arrayLines(lines));
	const offs = lineOffsets(lines);
	const changes: TextChangeOp[] = [];
	for (let i = 0; i < lines.length; i = ends[i] + 1) {
		const entry = /^> \[!(?:quote|question)\] (Agent reply|Revision|Clarification) \(Round (\d+)(?: · [\w-]+)?\)$/.exec(lines[i]);
		const summary = /^> \[!summary\] Round (\d+) summary$/.exec(lines[i]);
		const end = ends[i];
		const plainSummary = /^\*\*Round (\d+) summary\*\*$/.exec(lines[i]);
		const plainEntry = /^\*\*(?:Agent reply|Revision|Clarification) · Round \d+\*\*$/.test(lines[i]);
		if (plainSummary || plainEntry) {
			changes.push({ from: offs[i], to: offs[i] + lines[i].length + (i + 1 < lines.length ? 1 : 0), insert: "" });
			const receipt = plainSummary ? replies.find((r) => r.round === Number(plainSummary[1])) : undefined;
			if (receipt) {
				// Match known generated paragraphs, even if a later reply was inserted between
				// the summary heading and its body. Never delete arbitrary following note text.
				const start = offs[i] + lines[i].length;
				const nextHeader = /\n\*\*(?:Agent reply|Revision|Clarification) · Round \d+\*\*|\n\*\*Round \d+ summary\*\*/.exec(normalized.slice(start));
				const limit = nextHeader ? start + nextHeader.index : normalized.length;
				for (const part of legacySummaryParts(receipt)) {
					const pos = normalized.indexOf(part, start);
					if (pos >= start && pos + part.length <= limit && normalized[pos - 1] === "\n") {
						changes.push({ from: pos, to: pos + part.length, insert: "" });
					}
				}
			}
			continue;
		}
		if (summary) {
			changes.push({ from: offs[i], to: offs[end] + lines[end].length + (end + 1 < lines.length ? 1 : 0), insert: "" });
			continue;
		}
		if (!entry) continue;
		changes.push({ from: offs[i], to: offs[i] + lines[i].length + (i + 1 < lines.length ? 1 : 0), insert: "" });
		for (let j = i + 1; j <= end; j++) {
			const prefix = /^> ?/.exec(lines[j]);
			if (prefix) changes.push({ from: offs[j], to: offs[j] + prefix[0].length, insert: "" });
		}
		// Older replies sometimes run straight into the next paragraph or list item.
		if (end + 1 < lines.length && lines[end + 1].trim() && lines[end].replace(/^> ?/, "").trim()) {
			const pos = offs[end] + lines[end].length;
			changes.push({ from: pos, to: pos, insert: "\n" });
		}
	}
	return changes.sort((a, b) => a.from - b.from);
}

/**
 * Compute non-overlapping character-offset edits to insert a staged reply into `noteText`.
 * Respects Markdown block boundaries (`blockEnds`) so replies never split tables, fences, or `$$` blocks.
 */
export function buildReplyPatch(noteText: string, reply: ReplyReceipt): ReplyPatchPlan {
	const normalized = noteText.replace(/\r\n?/g, "\n");
	const lines = normalized.split("\n");
	const src = arrayLines(lines);
	const ends = blockEnds(src);
	const offs = lineOffsets(lines);
	const fmEnd = frontmatterEndLine(lines);

	// Group insertions by target insertion offset so multiple entries on the same block stay ordered and non-overlapping.
	const byOffset = new Map<number, string[]>();
	const placedLines: ReplyPatchPlan["placedLines"] = [];

	const pushAtLineEnd = (lineIdx: number, block: string): void => {
		const clamped = Math.min(Math.max(0, lineIdx), lines.length - 1);
		const pos = offs[clamped] + lines[clamped].length;
		const list = byOffset.get(pos) ?? [];
		list.push(block);
		byOffset.set(pos, list);
	};

	reply.entries.forEach((entry, idx) => {
		let line = lines.length - 1;
		let matchedBy: "exact" | "moved" | "quote" | "end" = "end";
		if (entry.anchor.hash) {
			const [resolved, status] = resolveAnchor(src, entry.anchor.line, entry.anchor.hash);
			if (status === "exact" || status === "moved") {
				line = resolved;
				matchedBy = status;
			}
		}
		if (matchedBy === "end") {
			const qLine = findQuoteLine(src, entry.anchor.quote);
			if (qLine !== null) {
				line = qLine;
				matchedBy = "quote";
			}
		}
		const blockEnd = ends[Math.min(Math.max(0, line), lines.length - 1)];
		const safeLine = Math.max(blockEnd, fmEnd + 1 < lines.length ? fmEnd : blockEnd);
		placedLines.push({ entryIndex: idx, targetLine: safeLine, matchedBy });
		pushAtLineEnd(safeLine, formatEntryBlock(entry));
	});
	if (reply.executionReport) {
		const report = reply.executionReport;
		const parts = [`**Execution result:** ${report.summary}`];
		if (report.checksRun.length) parts.push(`**Checks:** ${report.checksRun.join(", ")}`);
		if (report.artifacts.length) parts.push("**Artifacts:** " + report.artifacts.map((a) => `[${a.label}](${a.path})`).join(", "));
		pushAtLineEnd(lines.length - 1, parts.join("\n\n"));
	}

	const changes: TextChangeOp[] = [...byOffset.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([pos, chunks]) => ({
			from: pos,
			to: pos,
			insert: (pos === 0 ? "" : "\n\n") + chunks.join("\n\n") + (pos === 0 ? "\n\n" : normalized[pos + 1] === "\n" ? "" : "\n"),
		}));

	return { changes, placedLines };
}

/** Apply sorted non-overlapping TextChangeOps to plain text (for closed notes and tests). */
export function applyTextChanges(text: string, changes: readonly TextChangeOp[]): string {
	const normalized = text.replace(/\r\n?/g, "\n");
	const sorted = [...changes].sort((a, b) => b.from - a.from);
	let out = normalized;
	for (const c of sorted) {
		out = out.slice(0, c.from) + c.insert + out.slice(c.to);
	}
	return out;
}

/** Compute the hash of the target anchor line for tests and manifests. */
export function anchorForLine(lines: readonly string[], line: number): { line: number; hash: string; quote: string } {
	const clamped = Math.min(Math.max(0, line), Math.max(0, lines.length - 1));
	const text = lines[clamped] ?? "";
	return { line: clamped, hash: hashLine(text), quote: text.trim().slice(0, 120) };
}
