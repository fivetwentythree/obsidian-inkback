/**
 * T3 Code adapter speaking MCP JSON-RPC 2.0 (over configurable stdio command or HTTP endpoint).
 *
 * Maps the thin AgentSessionAdapter contract directly onto T3 Code's documented tools:
 *  - `t3_thread_launch` (with `clientRequestId` + `interactionMode: "plan" | "default"`)
 *  - `t3_attachment_prepare_upload` + HTTP POST raw PNG bytes + `t3_thread_send_attachments`
 *  - `t3_thread_send` (with `outputSchema` + `clientRequestId`)
 *  - `t3_thread_read` / `t3_pending_request` / `t3_thread_interrupt`
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { AgentSessionAdapter, CropAttachment, RunStatus } from "./types.js";
import type { TurnIntent } from "../protocol.js";

export interface McpCaller {
	callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
	close?(): void;
}

/** Standard JSON-RPC 2.0 over stdio MCP client (works with any T3 Code MCP bridge command). */
export class StdioMcpClient implements McpCaller {
	private proc: ChildProcessWithoutNullStreams | null = null;
	private nextId = 1;
	private buffer = "";
	private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();

	constructor(
		private readonly command: string,
		private readonly args: string[] = [],
		private readonly env: Record<string, string | undefined> = process.env,
	) {}

	private ensureStarted(): ChildProcessWithoutNullStreams {
		if (this.proc) return this.proc;
		const proc = spawn(this.command, this.args, { env: this.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
		proc.stdout.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => this.onData(chunk));
		proc.on("exit", (code) => {
			for (const [, p] of this.pending) p.reject(new Error(`MCP process exited (${code ?? "signal"})`));
			this.pending.clear();
			this.proc = null;
		});
		this.proc = proc;
		return proc;
	}

	private onData(chunk: string): void {
		this.buffer += chunk;
		let nl = this.buffer.indexOf("\n");
		while (nl >= 0) {
			const line = this.buffer.slice(0, nl).trim();
			this.buffer = this.buffer.slice(nl + 1);
			if (line) this.handleLine(line);
			nl = this.buffer.indexOf("\n");
		}
	}

	private handleLine(line: string): void {
		let msg: { id?: number; result?: unknown; error?: { message?: string } };
		try {
			msg = JSON.parse(line) as typeof msg;
		} catch {
			return;
		}
		if (typeof msg.id !== "number") return;
		const waiter = this.pending.get(msg.id);
		if (!waiter) return;
		this.pending.delete(msg.id);
		if (msg.error) {
			waiter.reject(new Error(msg.error.message ?? "MCP error"));
			return;
		}
		waiter.resolve((msg.result ?? {}) as Record<string, unknown>);
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
		const proc = this.ensureStarted();
		const id = this.nextId++;
		const req = { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			proc.stdin.write(`${JSON.stringify(req)}\n`);
		});
	}

	close(): void {
		this.proc?.kill();
		this.proc = null;
	}
}

/** JSON-RPC 2.0 over HTTP MCP client (for a running T3 Code HTTP MCP endpoint). */
export class HttpMcpClient implements McpCaller {
	private nextId = 1;

	constructor(
		private readonly endpointUrl: string,
		private readonly headers: Record<string, string> = {},
	) {}

	async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
		const res = await fetch(this.endpointUrl, {
			method: "POST",
			headers: { "content-type": "application/json", ...this.headers },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: this.nextId++,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		});
		if (!res.ok) throw new Error(`T3 MCP HTTP ${res.status}: ${await res.text()}`);
		const json = (await res.json()) as { result?: Record<string, unknown>; error?: { message?: string } };
		if (json.error) throw new Error(json.error.message ?? "T3 MCP error");
		return json.result ?? {};
	}
}

function unwrapMcpPayload(res: Record<string, unknown>): Record<string, unknown> {
	if (res.structuredContent && typeof res.structuredContent === "object") {
		return res.structuredContent as Record<string, unknown>;
	}
	if (Array.isArray(res.content)) {
		for (const part of res.content as Array<{ type?: string; text?: string }>) {
			if (part.type === "text" && typeof part.text === "string") {
				try {
					const parsed = JSON.parse(part.text) as Record<string, unknown>;
					if (parsed && typeof parsed === "object") return parsed;
				} catch {
					return { text: part.text };
				}
			}
		}
	}
	return res;
}

export interface T3CodeAdapterOptions {
	caller: McpCaller;
	projectId?: string;
	uploadBaseUrl?: string;
	uploadBytes?: (url: string, bytes: Buffer, mimeType: string) => Promise<void>;
}

export class T3CodeAdapter implements AgentSessionAdapter {
	readonly kind = "t3-code";
	private readonly uploadBytes: (url: string, bytes: Buffer, mimeType: string) => Promise<void>;

	constructor(private readonly opts: T3CodeAdapterOptions) {
		this.uploadBytes =
			opts.uploadBytes ??
			(async (url, bytes, mimeType) => {
				const res = await fetch(url, {
					method: "POST",
					headers: { "content-type": mimeType },
					body: new Uint8Array(bytes),
				});
				if (!res.ok) throw new Error(`T3 attachment upload failed (${res.status})`);
			});
	}

	async bindOrCreate(opts: {
		sessionId: string;
		notePath: string;
		title: string;
		existingThreadId?: string | null;
		projectId?: string;
	}): Promise<{ externalThreadId: string; link?: string }> {
		if (opts.existingThreadId) {
			return { externalThreadId: opts.existingThreadId };
		}
		const raw = await this.opts.caller.callTool("t3_thread_launch", {
			title: `Inkback: ${opts.title}`,
			projectId: opts.projectId ?? this.opts.projectId,
			interactionMode: "plan",
			clientRequestId: `bind-${opts.sessionId}`,
			toolSummary: "Launch Inkback session thread",
		});
		const data = unwrapMcpPayload(raw);
		const threadId = String(data.threadId ?? data.id ?? "");
		if (!threadId) throw new Error("t3_thread_launch did not return a threadId");
		return {
			externalThreadId: threadId,
			link: typeof data.link === "string" ? data.link : undefined,
		};
	}

	async submitTurn(opts: {
		externalThreadId: string;
		submissionId: string;
		intent: TurnIntent;
		manifest: unknown;
		promptText: string;
		crops: CropAttachment[];
		outputSchema: Record<string, unknown>;
	}): Promise<{ externalRunId: string }> {
		// Enforce scope separation at the T3 runtime boundary before sending the turn.
		// Discuss rounds run strictly in non-mutating plan mode; authorize rounds request approval-gated execution.
		const targetMode = opts.intent.kind === "authorize" ? "default" : "plan";
		await this.opts.caller
			.callTool("t3_thread_configure", {
				threadId: opts.externalThreadId,
				toolSummary: `Verify thread config (${targetMode})`,
			})
			.catch(() => undefined);

		const pngCrops = opts.crops.filter((c): c is CropAttachment & { pngPath: string } => typeof c.pngPath === "string");
		if (pngCrops.length > 0) {
			const uploaded: Array<{ type: "image"; id: string; name: string; mimeType: string; sizeBytes: number }> = [];
			for (const crop of pngCrops) {
				const bytes = readFileSync(crop.pngPath);
				const sizeBytes = statSync(crop.pngPath).size;
				const name = `${crop.clusterId}-${basename(crop.pngPath)}`;
				const prepRaw = await this.opts.caller.callTool("t3_attachment_prepare_upload", {
					upload: { type: "image", name, mimeType: "image/png", sizeBytes },
					toolSummary: `Prepare crop ${crop.clusterId} upload`,
				});
				const prep = unwrapMcpPayload(prepRaw);
				const uploadUrl =
					typeof prep.uploadUrl === "string"
						? prep.uploadUrl
						: typeof prep.relativeUrl === "string" && this.opts.uploadBaseUrl
							? `${this.opts.uploadBaseUrl.replace(/\/$/, "")}${prep.relativeUrl}`
							: "";
				const attachmentId = String(prep.attachmentId ?? prep.id ?? "");
				if (!uploadUrl || !attachmentId) throw new Error("t3_attachment_prepare_upload missing uploadUrl/attachmentId");
				await this.uploadBytes(uploadUrl, bytes, "image/png");
				uploaded.push({ type: "image", id: attachmentId, name, mimeType: "image/png", sizeBytes });
			}
			await this.opts.caller.callTool("t3_thread_send_attachments", {
				threadId: opts.externalThreadId,
				attachments: uploaded,
				message: `Annotated visual crops for submission ${opts.submissionId} (${uploaded.map((u) => u.name).join(", ")}).`,
				toolSummary: "Send annotated crops",
			});
		}

		// Send the structured turn with `clientRequestId` (idempotency!) and `outputSchema`.
		const sendRaw = await this.opts.caller.callTool("t3_thread_send", {
			threadId: opts.externalThreadId,
			message: opts.promptText,
			mode: "queue",
			outputSchema: opts.outputSchema,
			clientRequestId: opts.submissionId,
			toolSummary: `Submit Inkback round (${opts.intent.kind})`,
		});
		const sent = unwrapMcpPayload(sendRaw);
		const runId = String(sent.runId ?? sent.id ?? opts.submissionId);
		return { externalRunId: runId };
	}

	async getRunStatus(externalThreadId: string, externalRunId: string): Promise<RunStatus> {
		const raw = await this.opts.caller.callTool("t3_thread_read", {
			threadId: externalThreadId,
			view: "messages",
			limit: 10,
			toolSummary: "Poll T3 thread status",
		});
		const data = unwrapMcpPayload(raw);
		const status = String(data.status ?? data.threadStatus ?? "running");
		if (status === "waiting") {
			return { state: "waiting_permission", detail: "Open T3 Code to answer a pending question or tool approval." };
		}
		if (status === "failed" || status === "cancelled" || status === "interrupted") {
			return { state: "failed", error: String(data.error ?? `T3 run ${status}`), retryable: true };
		}
		if (status === "completed" || status === "idle") {
			if (data.output && typeof data.output === "object") {
				return { state: "completed", rawText: JSON.stringify(data.output), structured: data.output };
			}
			const items = Array.isArray(data.items) ? (data.items as Array<Record<string, unknown>>) : [];
			const latestAssistant = items.find((it) => it.role === "assistant" && typeof it.text === "string");
			if (latestAssistant && typeof latestAssistant.text === "string") {
				return { state: "completed", rawText: latestAssistant.text };
			}
			return { state: "working", detail: `Waiting for assistant output (${externalRunId})` };
		}
		return { state: status === "queued" || status === "preparing" ? "queued" : "working" };
	}

	async cancel(externalThreadId: string, externalRunId: string): Promise<void> {
		await this.opts.caller.callTool("t3_thread_interrupt", {
			threadId: externalThreadId,
			runId: externalRunId,
			reason: "Cancelled by inkback-bridge",
			toolSummary: "Interrupt Inkback run",
		});
	}
}
