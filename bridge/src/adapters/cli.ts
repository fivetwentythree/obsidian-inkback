/**
 * Local CLI fallback adapter supporting Codex CLI (`codex exec`) and Claude Code CLI (`claude -p`).
 *
 * Uses `spawn` with `stdio: ["ignore", "pipe", "pipe"]` so `codex exec` never blocks waiting for
 * stdin EOF, streams diagnostic logs cleanly, and enforces protocol-level scope isolation:
 *  - `discuss`   -> codex `--sandbox read-only` | claude `--permission-mode plan`
 *  - `authorize` -> codex `--sandbox workspace-write` | claude `--permission-mode default`
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionAdapter, CropAttachment, RunStatus } from "./types.js";
import type { TurnIntent } from "../protocol.js";

export type CliBackend = "codex" | "claude";

interface RunRecord {
	status: RunStatus;
	proc?: ChildProcess;
}

export class CliSessionAdapter implements AgentSessionAdapter {
	readonly kind: string;
	private readonly runs = new Map<string, RunRecord>();

	constructor(
		private readonly backend: CliBackend,
		private readonly cwd: string = process.cwd(),
		private readonly binaryPath?: string,
	) {
		this.kind = `cli-${backend}`;
	}

	async bindOrCreate(opts: {
		sessionId: string;
		notePath: string;
		title: string;
		existingThreadId?: string | null;
	}): Promise<{ externalThreadId: string }> {
		return { externalThreadId: opts.existingThreadId ?? `${this.backend}-${opts.sessionId}` };
	}

	async submitTurn(opts: {
		externalThreadId: string;
		submissionId: string;
		intent: TurnIntent;
		promptText: string;
		crops: CropAttachment[];
		outputSchema: Record<string, unknown>;
	}): Promise<{ externalRunId: string }> {
		const runId = `run_${randomUUID().slice(0, 8)}`;
		const bin = this.binaryPath ?? this.backend;
		const schemaPath = join(tmpdir(), `inkback-schema-${runId}.json`);
		const outPath = join(tmpdir(), `inkback-out-${runId}.json`);
		writeFileSync(schemaPath, JSON.stringify(opts.outputSchema), "utf8");

		const pngPaths = opts.crops.map((c) => c.pngPath).filter((p): p is string => typeof p === "string");
		const args =
			this.backend === "codex"
				? [
						"exec",
						"--skip-git-repo-check",
						"--sandbox",
						opts.intent.kind === "authorize" ? "workspace-write" : "read-only",
						"-c",
						'model_reasoning_effort="medium"',
						"--output-schema",
						schemaPath,
						"--output-last-message",
						outPath,
						...pngPaths.flatMap((p) => ["--image", p]),
						// --image accepts multiple values; end options before the prompt so
						// it cannot be consumed as another image filename.
						"--",
						opts.promptText,
					]
				: [
						"-p",
						opts.promptText,
						"--permission-mode",
						opts.intent.kind === "authorize" ? "default" : "plan",
						"--output-format",
						"text",
					];

		// Critical: stdin MUST be "ignore" (/dev/null) so `codex exec` never blocks waiting for stdin EOF!
		const proc = spawn(bin, args, {
			cwd: this.cwd,
			stdio: ["ignore", "pipe", "pipe"],
		});
		this.runs.set(runId, { status: { state: "working" }, proc });

		let stdout = "";
		let stderr = "";
		proc.stdout?.setEncoding("utf8");
		proc.stderr?.setEncoding("utf8");
		proc.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		proc.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});

		proc.on("error", (err) => {
			this.runs.set(runId, { status: { state: "failed", error: err.message, retryable: true } });
		});

		proc.on("close", (code) => {
			if (code !== 0) {
				const errLine =
					stderr
						.split("\n")
						.filter((l) => /error/i.test(l))
						.slice(-2)
						.join(" | ") ||
					stderr.slice(-400) ||
					`${bin} exited with code ${code}`;
				process.stderr.write(`[inkback-bridge] ${bin} failed (${code}): ${errLine}\n`);
				this.runs.set(runId, { status: { state: "failed", error: errLine, retryable: true } });
				return;
			}
			try {
				const rawText = this.backend === "codex" && existsSync(outPath) ? readFileSync(outPath, "utf8") : stdout;
				this.runs.set(runId, { status: { state: "completed", rawText } });
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				this.runs.set(runId, { status: { state: "failed", error: message, retryable: true } });
			}
		});

		return { externalRunId: runId };
	}

	async getRunStatus(_externalThreadId: string, externalRunId: string): Promise<RunStatus> {
		const active = this.runs.get(externalRunId);
		if (active) return active.status;
		// Codex writes its final reply to disk. Recover that result after a bridge restart
		// without submitting the same round again.
		if (this.backend === "codex" && /^run_[a-f0-9-]+$/.test(externalRunId)) {
			const outPath = join(tmpdir(), `inkback-out-${externalRunId}.json`);
			if (existsSync(outPath)) {
				return { state: "completed", rawText: readFileSync(outPath, "utf8") };
			}
		}
		return { state: "failed", error: "The local agent run could not be recovered after a bridge restart. Retry this round.", retryable: true };
	}

	async cancel(_externalThreadId: string, externalRunId: string): Promise<void> {
		const rec = this.runs.get(externalRunId);
		rec?.proc?.kill("SIGTERM");
		const forceKill = setTimeout(() => {
			if (rec?.proc && rec.proc.exitCode === null && rec.proc.signalCode === null) rec.proc.kill("SIGKILL");
		}, 5000);
		forceKill.unref();
	}
}
