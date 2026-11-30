/**
 * Client-side session binding, single-writer outbox, honest 5-state delivery tracking,
 * and staged reply application coordinator.
 *
 * Uses only the Obsidian Vault API (mobile-safe, zero Node built-ins).
 * Writer ownership:
 *  - This controller writes ONLY `meta.json` (on initial bind), `sub-*.json` (immutable once
 *    written), and `rename-*.json` under `<inkFolder>/_inkback/<sessionId>/`.
 *  - Only the Mac bridge writes `ack-*.json` and `reply-*.json`.
 */
import { App, TAbstractFile, TFile, normalizePath } from "obsidian";
import { newId, parseInk, serializeInk, type InkFile } from "./model";
import {
	PROTOCOL_DIR,
	PROTOCOL_VERSION,
	applyTextChanges,
	buildReplyPatch,
	deriveDeliveryState,
	diffLines,
	parseAckReceipt,
	parseProtocolPath,
	parseReplyReceipt,
	parseSessionMeta,
	renameRecordPath,
	sessionMetaPath,
	sha256Hex,
	submissionDigest,
	submissionPath,
	type AckReceipt,
	type DeliveryView,
	type RenameRecord,
	type ReplyPatchPlan,
	type ReplyReceipt,
	type SessionMeta,
	type SubmissionEnvelope,
	type TextChangeOp,
	type TurnIntent,
} from "./protocol";
import { drawRound, isEarlierRound, sessionIdFromFrontmatter, upsertFrontmatterField, type ReviewState } from "./review";
import type { InkDoc, InkStore } from "./store";

export type SubmitRoundResult =
	| { ok: true; envelope: SubmissionEnvelope }
	| { ok: false; reason: "nothing-new" | "missing-note" | "stale-authorization" };

export interface ApplyReplyResult {
	applied: boolean;
	reason?: "no-reply" | "busy" | "missing-note";
	reply?: ReplyReceipt;
}

interface SessionState {
	sessionId: string;
	notePath: string;
	meta: SessionMeta | null;
	submissions: Map<string, SubmissionEnvelope>;
	acks: Map<string, AckReceipt>;
	replies: Map<string, ReplyReceipt>;
	appliedSubmissionIds: Set<string>;
	baselineText: string;
	baselineHash: string;
	localDraftRound: number;
}

function readExtraDraftRound(ink: InkFile): number {
	const v = ink.review?.extra?.localDraftRound;
	return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 1;
}

function readExtraAppliedIds(ink: InkFile): string[] {
	const v = ink.review?.extra?.appliedSubmissions;
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function readExtraSessionId(ink: InkFile): string | null {
	const v = ink.review?.extra?.sessionId;
	return typeof v === "string" && v.length > 0 ? v : null;
}

function readExtraBaselineHash(ink: InkFile): string {
	const v = ink.review?.extra?.baselineHash;
	return typeof v === "string" ? v : "";
}

function parseSubmissionJson(text: string): SubmissionEnvelope | null {
	if (!text || text.trim() === "") return null;
	try {
		const raw = JSON.parse(text) as Partial<SubmissionEnvelope>;
		if (
			typeof raw.sessionId !== "string" ||
			typeof raw.submissionId !== "string" ||
			typeof raw.round !== "number" ||
			typeof raw.submittedNoteText !== "string" ||
			typeof raw.submittedNoteHash !== "string"
		) {
			return null;
		}
		return raw as SubmissionEnvelope;
	} catch {
		return null;
	}
}

export class SessionController {
	private readonly sessions = new Map<string, SessionState>();
	private readonly noteToSession = new Map<string, string>();
	private readonly listeners = new Set<(notePath: string) => void>();
	private hydrated = false;

	constructor(
		private readonly app: App,
		private readonly store: InkStore,
		private readonly inkFolder: () => string,
		private readonly reviewFor: (notePath: string) => ReviewState,
	) {}

	subscribe(fn: (notePath: string) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private emit(notePath: string): void {
		for (const fn of [...this.listeners]) fn(notePath);
	}

	/** Scan existing protocol files in the vault on startup. */
	async hydrate(): Promise<void> {
		if (this.hydrated) return;
		this.hydrated = true;
		const prefix = normalizePath(`${this.inkFolder()}/${PROTOCOL_DIR}/`);
		const files = typeof this.app.vault.getFiles === "function" ? this.app.vault.getFiles() : [];
		for (const f of files) {
			if (f.path.startsWith(prefix) && f.extension === "json") {
				await this.onProtocolFile(f);
			}
		}
	}

	/** Current draft round for a note: always strictly greater than any submitted or answered round. */
	draftRoundFor(notePath: string): number {
		const review = this.reviewFor(notePath);
		const doc = this.store.peek(notePath);
		const sid = this.sessionIdForNote(notePath);
		const sess = sid ? this.sessions.get(sid) : undefined;
		let localDraft = Math.max(doc ? readExtraDraftRound(doc.ink) : 1, sess?.localDraftRound ?? 1);
		if (sess) {
			for (const sub of sess.submissions.values()) localDraft = Math.max(localDraft, sub.round + 1);
		}
		return drawRound(review, localDraft);
	}

	sessionIdForNote(notePath: string): string | null {
		const cached = this.noteToSession.get(notePath);
		if (cached) return cached;
		const file = this.app.vault.getFileByPath(notePath);
		const fm = file ? this.app.metadataCache?.getFileCache(file)?.frontmatter : undefined;
		const fromFm = sessionIdFromFrontmatter(fm);
		if (fromFm) {
			this.bindNotePointer(notePath, fromFm);
			return fromFm;
		}
		const doc = this.store.peek(notePath);
		const fromInk = doc ? readExtraSessionId(doc.ink) : null;
		if (fromInk) {
			this.bindNotePointer(notePath, fromInk);
			return fromInk;
		}
		return null;
	}

	private bindNotePointer(notePath: string, sessionId: string): SessionState {
		this.noteToSession.set(notePath, sessionId);
		let s = this.sessions.get(sessionId);
		if (!s) {
			s = {
				sessionId,
				notePath,
				meta: null,
				submissions: new Map(),
				acks: new Map(),
				replies: new Map(),
				appliedSubmissionIds: new Set(),
				baselineText: "",
				baselineHash: "",
				localDraftRound: 1,
			};
			this.sessions.set(sessionId, s);
		} else {
			s.notePath = notePath;
		}
		const doc = this.store.peek(notePath);
		if (doc) {
			for (const id of readExtraAppliedIds(doc.ink)) s.appliedSubmissionIds.add(id);
			s.localDraftRound = Math.max(s.localDraftRound, readExtraDraftRound(doc.ink));
			if (!s.baselineHash) s.baselineHash = readExtraBaselineHash(doc.ink);
		}
		return s;
	}

	/** Derive honest 5-state delivery status for a note. */
	deliveryState(notePath: string, currentNoteText?: string): DeliveryView {
		const sid = this.sessionIdForNote(notePath);
		const sess = sid ? this.sessions.get(sid) : undefined;
		const doc = this.store.peek(notePath);
		const review = this.reviewFor(notePath);
		const draftRound = this.draftRoundFor(notePath);
		const hasNewInk = doc ? doc.ink.strokes.some((s) => !isEarlierRound(s.round, review, draftRound)) : false;
		let hasNewText = false;
		if (currentNoteText !== undefined && sess && sess.baselineHash) {
			hasNewText = sha256Hex(currentNoteText.replace(/\r\n?/g, "\n")) !== sess.baselineHash;
		}
		const applied = new Set<string>(sess?.appliedSubmissionIds ?? []);
		if (doc) for (const id of readExtraAppliedIds(doc.ink)) applied.add(id);
		return deriveDeliveryState({
			hasLocalDraft: hasNewInk || hasNewText,
			submissions: sess ? [...sess.submissions.values()] : [],
			acks: sess?.acks ?? new Map(),
			replies: sess?.replies ?? new Map(),
			appliedSubmissionIds: applied,
		});
	}

	/** Bind a note to a persistent session (or return its existing binding). */
	async ensureBound(
		notePath: string,
		noteText: string,
		writeNoteFrontmatter?: (nextText: string) => Promise<void>,
		existingThreadId?: string,
	): Promise<SessionMeta> {
		let sid = this.sessionIdForNote(notePath);
		const isNew = !sid;
		if (!sid) sid = `sess_${newId()}`;
		const sess = this.bindNotePointer(notePath, sid);
		const metaFile = normalizePath(sessionMetaPath(this.inkFolder(), sid));
		const existing = this.app.vault.getFileByPath(metaFile);
		if (existing && !sess.meta) {
			sess.meta = parseSessionMeta(await this.app.vault.read(existing));
		}
		if (!sess.meta) {
			const title = notePath.split("/").pop()?.replace(/\.md$/i, "") ?? notePath;
			const meta: SessionMeta = {
				version: PROTOCOL_VERSION,
				sessionId: sid,
				notePath,
				title,
				externalThreadId: existingThreadId ?? null,
				createdAt: new Date().toISOString(),
			};
			await this.ensureFolder(metaFile);
			if (!this.app.vault.getFileByPath(metaFile)) {
				await this.app.vault.create(metaFile, JSON.stringify(meta, null, 2));
			}
			sess.meta = meta;
		}
		if (isNew && writeNoteFrontmatter) {
			const updated = upsertFrontmatterField(noteText, "inkback_session", sid);
			if (updated !== noteText) await writeNoteFrontmatter(updated);
		}
		const doc = this.store.get(notePath);
		await this.store.load(doc);
		const extra = { ...(doc.ink.review?.extra ?? {}), sessionId: sid };
		doc.setReview({ extra });
		this.emit(notePath);
		return sess.meta;
	}

	/**
	 * Freeze an immutable round submission envelope and write it synchronously before returning
	 * (iOS sleep-safe). Immediately advances `localDraftRound` so subsequent edits belong to R+1.
	 */
	async submitRound(opts: {
		notePath: string;
		doc: InkDoc;
		intent: TurnIntent;
		readNoteText: () => Promise<string>;
		saveNote?: () => Promise<void>;
		writeNoteFrontmatter?: (nextText: string) => Promise<void>;
	}): Promise<SubmitRoundResult> {
		const { notePath, doc, intent, readNoteText, saveNote, writeNoteFrontmatter } = opts;
		if (!doc.loaded) await this.store.load(doc);
		if (saveNote) await saveNote();

		const initialText = (await readNoteText()).replace(/\r\n?/g, "\n");
		const meta = await this.ensureBound(notePath, initialText, writeNoteFrontmatter);
		const sess = this.bindNotePointer(notePath, meta.sessionId);

		// Re-read after optional frontmatter bind so the submitted snapshot matches disk exactly.
		const submittedNoteText = (await readNoteText()).replace(/\r\n?/g, "\n");
		const submittedNoteHash = sha256Hex(submittedNoteText);

		if (intent.kind === "authorize" && intent.approvedNoteHash !== submittedNoteHash) {
			return { ok: false, reason: "stale-authorization" };
		}

		// Refresh live anchors before taking the frozen ink snapshot.
		doc.owner?.refreshAnchors(doc);
		const review = this.reviewFor(notePath);
		const round = this.draftRoundFor(notePath);
		const roundStrokes = doc.ink.strokes.filter((s) => !isEarlierRound(s.round, review, round));
		const roundStrokeIds = roundStrokes.map((s) => s.id);
		const referencedSpaces = new Set(roundStrokes.map((s) => s.space).filter((id): id is string => typeof id === "string"));
		const roundSpaceIds = doc.ink.spaces.filter((sp) => referencedSpaces.has(sp.id)).map((sp) => sp.id);

		const baselineText = sess.baselineText;
		const baseRevisionHash = sess.baselineHash || sha256Hex(baselineText);
		const typedDiff = diffLines(baselineText, submittedNoteText);

		if (intent.kind === "discuss" && roundStrokeIds.length === 0 && roundSpaceIds.length === 0 && typedDiff.length === 0) {
			return { ok: false, reason: "nothing-new" };
		}

		// Stamp any unstamped current-round strokes with `round` so the snapshot and live doc agree.
		for (const s of roundStrokes) {
			if (s.round === undefined) s.round = round;
		}
		const inkSnapshot = parseInk(serializeInk(doc.ink));
		const submissionId = `sub_${newId()}`;
		const contentDigest = submissionDigest({
			sessionId: meta.sessionId,
			round,
			submittedNoteHash,
			roundStrokeIds,
			roundSpaceIds,
			intent,
		});

		const envelope: SubmissionEnvelope = {
			version: PROTOCOL_VERSION,
			sessionId: meta.sessionId,
			round,
			submissionId,
			createdAt: new Date().toISOString(),
			notePath,
			baseRevisionHash,
			submittedNoteHash,
			submittedNoteText,
			typedDiff,
			roundStrokeIds,
			roundSpaceIds,
			inkSnapshot,
			intent,
			contentDigest,
		};

		const outPath = normalizePath(submissionPath(this.inkFolder(), meta.sessionId, round, submissionId));
		await this.ensureFolder(outPath);
		await this.app.vault.create(outPath, JSON.stringify(envelope));

		// Update local session state immediately so post-Send drafting belongs to round + 1.
		sess.submissions.set(submissionId, envelope);
		sess.localDraftRound = Math.max(sess.localDraftRound, round + 1);
		sess.baselineText = submittedNoteText;
		sess.baselineHash = submittedNoteHash;

		const nextExtra: Record<string, unknown> = {
			...(doc.ink.review?.extra ?? {}),
			sessionId: meta.sessionId,
			localDraftRound: sess.localDraftRound,
			lastSubmissionId: submissionId,
			baselineHash: submittedNoteHash,
			appliedSubmissions: [...sess.appliedSubmissionIds],
		};
		doc.setReview({ round, submittedAt: envelope.createdAt, extra: nextExtra });
		await this.store.flush(doc);
		this.emit(notePath);
		return { ok: true, envelope };
	}

	/** Re-submit the latest failed submission with a fresh submissionId (same intent & snapshot). */
	async retryFailed(opts: {
		notePath: string;
		doc: InkDoc;
		readNoteText: () => Promise<string>;
		saveNote?: () => Promise<void>;
	}): Promise<SubmitRoundResult> {
		const view = this.deliveryState(opts.notePath);
		if (view.status !== "failed" || !view.activeSubmission) {
			return { ok: false, reason: "nothing-new" };
		}
		const prev = view.activeSubmission;
		const sess = this.sessions.get(prev.sessionId);
		if (!sess) return { ok: false, reason: "missing-note" };

		const submissionId = `sub_${newId()}`;
		const retryEnv: SubmissionEnvelope = {
			...prev,
			submissionId,
			createdAt: new Date().toISOString(),
		};
		const outPath = normalizePath(submissionPath(this.inkFolder(), prev.sessionId, prev.round, submissionId));
		await this.ensureFolder(outPath);
		await this.app.vault.create(outPath, JSON.stringify(retryEnv));
		sess.submissions.set(submissionId, retryEnv);
		// Mark the failed attempt as superseded locally so status tracks the retry.
		sess.appliedSubmissionIds.add(prev.submissionId);
		this.emit(opts.notePath);
		return { ok: true, envelope: retryEnv };
	}

	/**
	 * Apply the next ready reply using the provided transactional applier (CodeMirror ChangeSet)
	 * or closed-note fallback. Never mutates protocol files written by the bridge.
	 */
	async applyReadyReply(opts: {
		notePath: string;
		isBusy?: () => boolean;
		getNoteText: () => Promise<string>;
		applyTransaction?: (changes: TextChangeOp[], plan: ReplyPatchPlan) => Promise<boolean>;
		writeClosedNote?: (nextText: string) => Promise<void>;
	}): Promise<ApplyReplyResult> {
		const state = this.deliveryState(opts.notePath);
		const reply = state.pendingReply;
		if (!reply) return { applied: false, reason: "no-reply" };
		if (opts.isBusy?.()) return { applied: false, reason: "busy", reply };

		const currentText = (await opts.getNoteText()).replace(/\r\n?/g, "\n");
		const plan = buildReplyPatch(currentText, reply);

		let nextText: string;
		if (opts.applyTransaction) {
			const ok = await opts.applyTransaction(plan.changes, plan);
			if (!ok) return { applied: false, reason: "busy", reply };
			nextText = (await opts.getNoteText()).replace(/\r\n?/g, "\n");
		} else if (opts.writeClosedNote) {
			const patched = applyTextChanges(currentText, plan.changes);
			nextText = upsertFrontmatterField(patched, "review_round", reply.round);
			await opts.writeClosedNote(nextText);
		} else {
			return { applied: false, reason: "missing-note", reply };
		}

		const sess = this.bindNotePointer(opts.notePath, reply.sessionId);
		sess.appliedSubmissionIds.add(reply.submissionId);
		sess.localDraftRound = Math.max(sess.localDraftRound, reply.round + 1);
		sess.baselineText = nextText;
		sess.baselineHash = sha256Hex(nextText);

		const doc = this.store.get(opts.notePath);
		await this.store.load(doc);
		const nextExtra: Record<string, unknown> = {
			...(doc.ink.review?.extra ?? {}),
			sessionId: reply.sessionId,
			localDraftRound: sess.localDraftRound,
			baselineHash: sess.baselineHash,
			appliedSubmissions: [...sess.appliedSubmissionIds],
		};
		doc.setReview({ extra: nextExtra });
		await this.store.flush(doc);
		doc.redraw();
		this.emit(opts.notePath);
		return { applied: true, reply };
	}

	repliesForNote(notePath: string): ReplyReceipt[] {
		const sid = this.sessionIdForNote(notePath);
		return sid ? [...(this.sessions.get(sid)?.replies.values() ?? [])] : [];
	}

	/** Handle any create/modify event in the vault; reacts to protocol files under `_inkback/`. */
	async onProtocolFile(file: TAbstractFile): Promise<void> {
		if (!(file instanceof TFile) || file.extension !== "json") return;
		const parsed = parseProtocolPath(file.path, this.inkFolder());
		if (!parsed) return;
		const live = this.app.vault.getFileByPath(file.path);
		if (!live) return;
		const text = await this.app.vault.read(live);
		// Ignore empty/in-flight Sync files (same invariant as InkStore.onChange).
		if (text.trim() === "") return;

		if (parsed.kind === "meta") {
			const meta = parseSessionMeta(text);
			if (!meta) return;
			const sess = this.bindNotePointer(meta.notePath, meta.sessionId);
			sess.meta = meta;
			this.emit(meta.notePath);
			return;
		}
		if (parsed.kind === "sub") {
			const sub = parseSubmissionJson(text);
			if (!sub) return;
			const sess = this.bindNotePointer(sub.notePath, sub.sessionId);
			sess.submissions.set(sub.submissionId, sub);
			sess.localDraftRound = Math.max(sess.localDraftRound, sub.round + 1);
			this.emit(sess.notePath);
			return;
		}
		if (parsed.kind === "ack") {
			const ack = parseAckReceipt(text);
			if (!ack) return;
			const sess = this.sessions.get(ack.sessionId) ?? this.findOrCreateSessionById(ack.sessionId);
			const prev = sess.acks.get(ack.submissionId);
			if (prev && prev.updatedAt > ack.updatedAt) return;
			sess.acks.set(ack.submissionId, ack);
			if (ack.externalThreadId && sess.meta && !sess.meta.externalThreadId) {
				sess.meta = { ...sess.meta, externalThreadId: ack.externalThreadId, externalLink: ack.externalLink };
			}
			if (sess.notePath) this.emit(sess.notePath);
			return;
		}
		if (parsed.kind === "reply") {
			const reply = parseReplyReceipt(text);
			if (!reply) return;
			const sess = this.sessions.get(reply.sessionId) ?? this.findOrCreateSessionById(reply.sessionId);
			sess.replies.set(reply.submissionId, reply);
			if (sess.notePath) this.emit(sess.notePath);
		}
	}

	/** Track note renames by writing a client-owned rename record into the session directory. */
	async onNoteRename(file: TAbstractFile, oldPath: string): Promise<void> {
		if (!(file instanceof TFile) || file.extension !== "md") return;
		const sid = this.noteToSession.get(oldPath) ?? this.sessionIdForNote(file.path);
		if (!sid) return;
		this.noteToSession.delete(oldPath);
		const sess = this.bindNotePointer(file.path, sid);
		if (sess.meta) sess.meta = { ...sess.meta, notePath: file.path };
		const stamp = `${Date.now()}-${newId().slice(-4)}`;
		const rec: RenameRecord = {
			version: PROTOCOL_VERSION,
			sessionId: sid,
			oldPath,
			newPath: file.path,
			renamedAt: new Date().toISOString(),
		};
		const path = normalizePath(renameRecordPath(this.inkFolder(), sid, stamp));
		await this.ensureFolder(path);
		await this.app.vault.create(path, JSON.stringify(rec));
		this.emit(file.path);
	}

	private findOrCreateSessionById(sessionId: string): SessionState {
		const existing = this.sessions.get(sessionId);
		if (existing) return existing;
		let matchedPath = "";
		for (const [p, sid] of this.noteToSession) {
			if (sid === sessionId) {
				matchedPath = p;
				break;
			}
		}
		const s: SessionState = {
			sessionId,
			notePath: matchedPath,
			meta: null,
			submissions: new Map(),
			acks: new Map(),
			replies: new Map(),
			appliedSubmissionIds: new Set(),
			baselineText: "",
			baselineHash: "",
			localDraftRound: 1,
		};
		this.sessions.set(sessionId, s);
		return s;
	}

	private async ensureFolder(filePath: string): Promise<void> {
		const parts = filePath.split("/").slice(0, -1);
		let cur = "";
		for (const p of parts) {
			cur = cur ? `${cur}/${p}` : p;
			if (!this.app.vault.getAbstractFileByPath(cur)) {
				try {
					await this.app.vault.createFolder(cur);
				} catch {
					// created concurrently
				}
			}
		}
	}
}
