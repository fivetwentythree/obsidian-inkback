/**
 * Runtime Zod schemas, path layout, FNV-1a line anchoring, and block boundaries shared with
 * `obsidian-inkback/src/protocol.ts` and `src/model.ts`.
 */
import { createHash } from "node:crypto";
import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const PROTOCOL_DIR = "_inkback";

export const AnchorSchema = z.object({
	line: z.number().int().nonnegative(),
	hash: z.string(),
});

export const TextRangeSchema = z.object({
	ch: z.number().int().nonnegative(),
	endLine: z.number().int().nonnegative(),
	endCh: z.number().int().nonnegative(),
});

export const CharAnchorSchema = z.object({
	line: z.number().int().nonnegative(),
	ch: z.number().int().nonnegative(),
	dx: z.number().finite(),
	dy: z.number().finite(),
});

export const MetricsSchema = z.object({
	fontSize: z.number().positive(),
	lineHeight: z.number().positive(),
	charWidth: z.number().positive(),
});

export const StrokeSchema = z.object({
	id: z.string().min(1),
	tool: z.enum(["pen", "highlighter"]),
	color: z.string().min(1),
	size: z.number().positive(),
	style: z.enum(["ball", "dashed", "dotted", "notes"]).optional(),
	anchor: AnchorSchema,
	points: z.array(z.tuple([z.number(), z.number(), z.number()])),
	shape: z.string().optional(),
	text: TextRangeSchema.optional(),
	char: CharAnchorSchema.optional(),
	space: z.string().optional(),
	round: z.number().int().positive().optional(),
	extra: z.record(z.string(), z.unknown()).optional(),
});

export const SpaceSchema = z.object({
	id: z.string().min(1),
	after: z.union([z.literal("end"), AnchorSchema]),
	height: z.number().positive(),
	extra: z.record(z.string(), z.unknown()).optional(),
});

export const InkFileSchema = z.object({
	version: z.number().int(),
	contentWidth: z.number().nonnegative(),
	metrics: MetricsSchema.optional(),
	strokes: z.array(StrokeSchema),
	spaces: z.array(SpaceSchema),
	review: z
		.object({
			round: z.number().int().nonnegative().optional(),
			submittedAt: z.string().optional(),
			extra: z.record(z.string(), z.unknown()).optional(),
		})
		.optional(),
	extra: z.record(z.string(), z.unknown()).optional(),
});

export const TurnIntentSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("discuss") }),
	z.object({
		kind: z.literal("authorize"),
		approvedNoteHash: z.string().min(1),
		scopeSummary: z.string().min(1),
	}),
]);

export const DiffHunkSchema = z.object({
	baseStart: z.number().int().nonnegative(),
	baseCount: z.number().int().nonnegative(),
	nextStart: z.number().int().nonnegative(),
	nextCount: z.number().int().nonnegative(),
	removed: z.array(z.string()),
	added: z.array(z.string()),
});

export const SessionMetaSchema = z.object({
	version: z.number().int().positive(),
	sessionId: z.string().min(1),
	notePath: z.string().min(1),
	title: z.string().min(1),
	adapter: z.string().optional(),
	externalThreadId: z.string().nullable().optional(),
	externalLink: z.string().nullable().optional(),
	createdAt: z.string().min(1),
});

export const SubmissionEnvelopeSchema = z.object({
	version: z.number().int().positive(),
	sessionId: z.string().min(1),
	round: z.number().int().positive(),
	submissionId: z.string().min(1),
	createdAt: z.string().min(1),
	notePath: z.string().min(1),
	baseRevisionHash: z.string(),
	submittedNoteHash: z.string().min(1),
	submittedNoteText: z.string(),
	typedDiff: z.array(DiffHunkSchema),
	roundStrokeIds: z.array(z.string()),
	roundSpaceIds: z.array(z.string()),
	inkSnapshot: InkFileSchema,
	intent: TurnIntentSchema,
	contentDigest: z.string().min(1),
});

export const AckStageSchema = z.enum(["acked", "working", "waiting_permission", "reply_ready", "failed"]);

export const AckReceiptSchema = z.object({
	version: z.number().int().positive(),
	sessionId: z.string().min(1),
	round: z.number().int().positive(),
	submissionId: z.string().min(1),
	stage: AckStageSchema,
	updatedAt: z.string().min(1),
	externalThreadId: z.string().optional(),
	externalLink: z.string().optional(),
	externalRunId: z.string().optional(),
	detail: z.string().optional(),
	error: z.string().optional(),
	retryable: z.boolean().optional(),
});

export const ReplyEntrySchema = z.object({
	clusterId: z
		.string()
		.nullish()
		.transform((v) => v ?? undefined)
		.optional(),
	anchor: z.object({
		line: z.number().int().nonnegative(),
		hash: z.string(),
		quote: z.string(),
	}),
	kind: z.enum(["reply", "revision", "clarification"]),
	confidence: z.enum(["high", "medium", "low"]),
	markdown: z.string().min(1),
	clarificationPrompt: z
		.string()
		.nullish()
		.transform((v) => v ?? undefined)
		.optional(),
});

export const ExecutionReportSchema = z.object({
	summary: z.string().min(1),
	checksRun: z.array(z.string()),
	artifacts: z.array(z.object({ label: z.string().min(1), path: z.string().min(1) })),
});

export const AgentReplyPayloadSchema = z.object({
	summary: z.string().min(1),
	openDecisions: z.array(z.string()),
	resolvedQuestions: z.array(z.string()),
	entries: z.array(ReplyEntrySchema),
	executionReport: ExecutionReportSchema.nullish()
		.transform((v) => v ?? undefined)
		.optional(),
});

export const ReplyReceiptSchema = AgentReplyPayloadSchema.extend({
	version: z.number().int().positive(),
	sessionId: z.string().min(1),
	round: z.number().int().positive(),
	submissionId: z.string().min(1),
	createdAt: z.string().min(1),
	baseRevisionHash: z.string(),
});

export const RenameRecordSchema = z.object({
	version: z.number().int().positive(),
	sessionId: z.string().min(1),
	oldPath: z.string().min(1),
	newPath: z.string().min(1),
	renamedAt: z.string().min(1),
});

export type Anchor = z.infer<typeof AnchorSchema>;
export type Metrics = z.infer<typeof MetricsSchema>;
export type Stroke = z.infer<typeof StrokeSchema>;
export type Space = z.infer<typeof SpaceSchema>;
export type InkFile = z.infer<typeof InkFileSchema>;
export type TurnIntent = z.infer<typeof TurnIntentSchema>;
export type DiffHunk = z.infer<typeof DiffHunkSchema>;
export type SessionMeta = z.infer<typeof SessionMetaSchema>;
export type SubmissionEnvelope = z.infer<typeof SubmissionEnvelopeSchema>;
export type AckStage = z.infer<typeof AckStageSchema>;
export type AckReceipt = z.infer<typeof AckReceiptSchema>;
export type ReplyEntry = z.infer<typeof ReplyEntrySchema>;
export type ExecutionReport = z.infer<typeof ExecutionReportSchema>;
export type AgentReplyPayload = z.infer<typeof AgentReplyPayloadSchema>;
export type ReplyReceipt = z.infer<typeof ReplyReceiptSchema>;
export type RenameRecord = z.infer<typeof RenameRecordSchema>;

export const AGENT_REPLY_JSON_SCHEMA: Record<string, unknown> = {
	type: "object",
	required: ["summary", "openDecisions", "resolvedQuestions", "entries", "executionReport"],
	additionalProperties: false,
	properties: {
		summary: { type: "string" },
		openDecisions: { type: "array", items: { type: "string" } },
		resolvedQuestions: { type: "array", items: { type: "string" } },
		entries: {
			type: "array",
			items: {
				type: "object",
				required: ["clusterId", "anchor", "kind", "confidence", "markdown", "clarificationPrompt"],
				additionalProperties: false,
				properties: {
					clusterId: { type: ["string", "null"] },
					anchor: {
						type: "object",
						required: ["line", "hash", "quote"],
						additionalProperties: false,
						properties: {
							line: { type: "integer", minimum: 0 },
							hash: { type: "string" },
							quote: { type: "string" },
						},
					},
					kind: { type: "string", enum: ["reply", "revision", "clarification"] },
					confidence: { type: "string", enum: ["high", "medium", "low"] },
					markdown: { type: "string" },
					clarificationPrompt: { type: ["string", "null"] },
				},
			},
		},
		executionReport: {
			anyOf: [
				{
					type: "object",
					required: ["summary", "checksRun", "artifacts"],
					additionalProperties: false,
					properties: {
						summary: { type: "string" },
						checksRun: { type: "array", items: { type: "string" } },
						artifacts: {
							type: "array",
							items: {
								type: "object",
								required: ["label", "path"],
								additionalProperties: false,
								properties: {
									label: { type: "string" },
									path: { type: "string" },
								},
							},
						},
					},
				},
				{ type: "null" },
			],
		},
	},
};

export function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Exact FNV-1a 32-bit line hash matching obsidian-inkback/src/model.ts. */
export function hashLine(text: string): string {
	const s = text.trim();
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(36);
}

export const BLANK_HASH = hashLine("");

export function splitLines(text: string): string[] {
	return text.split(/\r\n?|\n/);
}

export function resolveAnchor(lines: readonly string[], line: number, hash: string, radius = 200): [number, "exact" | "moved" | "clamped"] {
	const n = lines.length;
	if (n <= 0) return [0, "clamped"];
	const ln = Number.isFinite(line) ? Math.floor(line) : 0;
	const clamped = Math.min(Math.max(ln, 0), n - 1);
	if (ln >= 0 && ln < n && hashLine(lines[ln]) === hash) return [ln, "exact"];
	if (hash === BLANK_HASH) return [clamped, "clamped"];
	for (let d = 1; d <= radius; d++) {
		const below = ln + d;
		const above = ln - d;
		if (below >= n && above < 0) break;
		if (below >= 0 && below < n && lines[below].trim() !== "" && hashLine(lines[below]) === hash) return [below, "moved"];
		if (above >= 0 && above < n && lines[above].trim() !== "" && hashLine(lines[above]) === hash) return [above, "moved"];
	}
	return [clamped, "clamped"];
}

export const padRound = (round: number): string => String(Math.max(0, Math.floor(round))).padStart(4, "0");

export function ackFileName(round: number, submissionId: string): string {
	return `ack-${padRound(round)}-${submissionId}.json`;
}

export function replyFileName(round: number, submissionId: string): string {
	return `reply-${padRound(round)}-${submissionId}.json`;
}

export function subFileName(round: number, submissionId: string): string {
	return `sub-${padRound(round)}-${submissionId}.json`;
}

export function parseProtocolFileName(
	fileName: string,
): { kind: "meta" } | { kind: "sub" | "ack" | "reply"; round: number; submissionId: string } | { kind: "rename"; stamp: string } | null {
	if (fileName === "meta.json") return { kind: "meta" };
	const m = /^(sub|ack|reply)-(\d+)-([a-zA-Z0-9_-]+)\.json$/.exec(fileName);
	if (m) return { kind: m[1] as "sub" | "ack" | "reply", round: parseInt(m[2], 10), submissionId: m[3] };
	const rm = /^rename-([a-zA-Z0-9_-]+)\.json$/.exec(fileName);
	if (rm) return { kind: "rename", stamp: rm[1] };
	return null;
}

/** Extract a JSON object from raw model output (supports fenced ```json blocks or raw JSON). */
export function parseAgentReplyOutput(raw: unknown): AgentReplyPayload {
	if (typeof raw === "object" && raw !== null) {
		return AgentReplyPayloadSchema.parse(raw);
	}
	if (typeof raw !== "string") {
		throw new Error("Agent reply must be an object or JSON string");
	}
	const trimmed = raw.trim();
	const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
	const candidate = fenced ? fenced[1].trim() : trimmed;
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	const jsonStr = start >= 0 && end > start ? candidate.slice(start, end + 1) : candidate;
	const parsed: unknown = JSON.parse(jsonStr);
	return AgentReplyPayloadSchema.parse(parsed);
}
