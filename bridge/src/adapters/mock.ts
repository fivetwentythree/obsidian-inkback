/**
 * Programmable MockAdapter for deterministic fault-injection, crash-restart recovery tests,
 * scope-enforcement assertions, and golden-corpus grounding evaluation.
 */
import type { TurnManifest } from "../cluster.js";
import type { AgentReplyPayload, TurnIntent } from "../protocol.js";
import type { AgentSessionAdapter, CropAttachment, RunStatus } from "./types.js";

export interface RecordedInvocation {
	externalThreadId: string;
	submissionId: string;
	round: number;
	intent: TurnIntent;
	permissionMode: "read-only" | "workspace-write";
	cropCount: number;
	cropClusterIds: string[];
	promptText: string;
}

export type MockResponder = (input: {
	manifest: TurnManifest;
	intent: TurnIntent;
	crops: CropAttachment[];
	promptText: string;
}) => AgentReplyPayload | { error: string; retryable?: boolean };

export class MockSessionAdapter implements AgentSessionAdapter {
	readonly kind = "mock";
	readonly invocations: RecordedInvocation[] = [];
	private readonly runs = new Map<string, RunStatus>();
	private runSeq = 0;

	constructor(private readonly responder?: MockResponder) {}

	/** Pre-seed a run state to simulate reattaching after a Mac bridge restart! */
	seedRun(externalRunId: string, status: RunStatus): void {
		this.runs.set(externalRunId, status);
	}

	async bindOrCreate(opts: {
		sessionId: string;
		notePath: string;
		title: string;
		existingThreadId?: string | null;
	}): Promise<{ externalThreadId: string; link?: string }> {
		const id = opts.existingThreadId ?? `t3_thread_${opts.sessionId}`;
		return { externalThreadId: id, link: `t3://thread/${id}` };
	}

	async submitTurn(opts: {
		externalThreadId: string;
		submissionId: string;
		intent: TurnIntent;
		manifest: TurnManifest;
		promptText: string;
		crops: CropAttachment[];
	}): Promise<{ externalRunId: string }> {
		const runId = `mock_run_${++this.runSeq}`;
		this.invocations.push({
			externalThreadId: opts.externalThreadId,
			submissionId: opts.submissionId,
			round: opts.manifest.round,
			intent: opts.intent,
			permissionMode: opts.intent.kind === "authorize" ? "workspace-write" : "read-only",
			cropCount: opts.crops.length,
			cropClusterIds: opts.crops.map((c) => c.clusterId),
			promptText: opts.promptText,
		});

		if (this.responder) {
			const out = this.responder({
				manifest: opts.manifest,
				intent: opts.intent,
				crops: opts.crops,
				promptText: opts.promptText,
			});
			if ("error" in out) {
				this.runs.set(runId, { state: "failed", error: out.error, retryable: out.retryable ?? true });
			} else {
				this.runs.set(runId, { state: "completed", rawText: JSON.stringify(out), structured: out });
			}
			return { externalRunId: runId };
		}

		// Default deterministic responder anchored to every cluster in the manifest
		const entries = opts.manifest.clusters.map((c) => ({
			clusterId: c.id,
			anchor: {
				line: c.anchorLine,
				hash: c.anchorHash,
				quote: c.highlightedQuotes[0] ?? c.quotedLines.find((q) => q.line === c.anchorLine)?.text ?? "",
			},
			kind: "reply" as const,
			confidence: "high" as const,
			markdown: `Addressed ${c.kind} (${c.id}) on line ${c.anchorLine + 1}.`,
		}));
		const payload: AgentReplyPayload = {
			summary: `Completed round ${opts.manifest.round} (${opts.intent.kind}).`,
			openDecisions: [],
			resolvedQuestions: entries.map((e) => e.clusterId ?? "typed"),
			entries,
			executionReport:
				opts.intent.kind === "authorize"
					? {
							summary: `Executed: ${opts.intent.scopeSummary}`,
							checksRun: ["npm run check"],
							artifacts: [{ label: "diff", path: "git://HEAD" }],
						}
					: undefined,
		};
		this.runs.set(runId, { state: "completed", rawText: JSON.stringify(payload), structured: payload });
		return { externalRunId: runId };
	}

	async getRunStatus(_externalThreadId: string, externalRunId: string): Promise<RunStatus> {
		return this.runs.get(externalRunId) ?? { state: "failed", error: "Run not found", retryable: true };
	}

	async cancel(_externalThreadId: string, externalRunId: string): Promise<void> {
		this.runs.set(externalRunId, { state: "failed", error: "Cancelled", retryable: true });
	}
}
