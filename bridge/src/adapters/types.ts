/**
 * Minimal, harness-agnostic AgentSessionAdapter contract + shared prompt builder.
 */
import type { TurnManifest } from "../cluster.js";
import type { TurnIntent } from "../protocol.js";

export interface CropAttachment {
	clusterId: string;
	pngPath?: string;
	htmlPath?: string;
}

export type RunStatus =
	| { state: "queued" | "working"; detail?: string }
	| { state: "waiting_permission"; detail: string }
	| { state: "completed"; rawText: string; structured?: unknown }
	| { state: "failed"; error: string; retryable: boolean };

export interface AgentSessionAdapter {
	readonly kind: string;

	bindOrCreate(opts: {
		sessionId: string;
		notePath: string;
		title: string;
		existingThreadId?: string | null;
		projectId?: string;
	}): Promise<{ externalThreadId: string; link?: string }>;

	submitTurn(opts: {
		externalThreadId: string;
		submissionId: string;
		intent: TurnIntent;
		manifest: TurnManifest;
		promptText: string;
		crops: CropAttachment[];
		outputSchema: Record<string, unknown>;
	}): Promise<{ externalRunId: string }>;

	getRunStatus(externalThreadId: string, externalRunId: string): Promise<RunStatus>;

	cancel(externalThreadId: string, externalRunId: string): Promise<void>;
}

/** Build a tightly scoped, ambiguity-aware multimodal prompt from the round manifest. */
export function buildTurnPrompt(manifest: TurnManifest, submittedNoteText: string): string {
	const modeRule =
		manifest.intent.kind === "discuss"
			? "MODE: DISCUSS (strictly read-only). Do NOT modify repository files or run mutating commands, even if handwritten marks include checkmarks or praise."
			: `MODE: AUTHORIZE EXECUTION. Authorized scope: "${manifest.intent.scopeSummary}". Execute within this scope, run relevant checks, and include an executionReport with checksRun and artifact links.`;

	const clusterSummary =
		manifest.clusters.length > 0
			? JSON.stringify(manifest.clusters, null, 2)
			: "None (typed-only or clean authorization round).";

	const diffSummary =
		manifest.typedDiff.length > 0 ? JSON.stringify(manifest.typedDiff, null, 2) : "No typed text changes since previous round.";

	const openDecisions =
		manifest.priorOpenDecisions.length > 0
			? manifest.priorOpenDecisions.map((d, i) => `${i + 1}. ${d}`).join("\n")
			: "None recorded yet.";

	return [
		`You are continuing an Obsidian Inkback annotation session for "${manifest.notePath}" (round ${manifest.round}, submission ${manifest.submissionId}).`,
		modeRule,
		"",
		"Rules:",
		"1. Address EVERY cluster in `clusters` AND every new typed change in `typedDiff`.",
		"2. Each cluster image is labeled `[c1]`, `[c2]`, etc. Match each crop to its manifest anchor `{ line, hash, quote }`.",
		"3. If handwriting is illegible or an arrow target is genuinely ambiguous, set `kind: \"clarification\"`, `confidence: \"low\"`, and write a focused `clarificationPrompt` instead of guessing.",
		"4. Return ONLY a JSON object matching the required AgentReplyPayload schema (`summary`, `openDecisions`, `resolvedQuestions`, `entries`, optional `executionReport`).",
		"",
		"## Prior Open Decisions",
		openDecisions,
		"",
		"## Typed Diff Since Previous Round",
		"```json",
		diffSummary,
		"```",
		"",
		"## New-Round Ink & Drawing Space Clusters",
		"```json",
		clusterSummary,
		"```",
		"",
		"## Current Note Text",
		"```markdown",
		submittedNoteText,
		"```",
	].join("\n");
}
