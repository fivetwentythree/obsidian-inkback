import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliSessionAdapter } from "../src/adapters/cli.js";
import { AGENT_REPLY_JSON_SCHEMA, parseAgentReplyOutput } from "../src/protocol.js";

const cleanup: string[] = [];

afterEach(() => {
	for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fakeCli(source: string): { root: string; binary: string } {
	const root = mkdtempSync(join(tmpdir(), "inkback-cli-test-"));
	cleanup.push(root);
	const binary = join(root, "fake-codex");
	writeFileSync(binary, `#!${process.execPath}\n${source}`, { mode: 0o700 });
	return { root, binary };
}

async function submit(adapter: CliSessionAdapter): Promise<string> {
	const { externalRunId } = await adapter.submitTurn({
		externalThreadId: "codex-session-test",
		submissionId: "sub-test",
		intent: { kind: "discuss" },
		promptText: "Answer this annotation.",
		crops: [{ clusterId: "c1", pngPath: "/tmp/first annotation.png" }, { clusterId: "c2", pngPath: "/tmp/second.png" }],
		outputSchema: AGENT_REPLY_JSON_SCHEMA,
	});
	cleanup.push(join(tmpdir(), `inkback-schema-${externalRunId}.json`), join(tmpdir(), `inkback-out-${externalRunId}.json`));
	return externalRunId;
}

describe("local CLI execution", () => {
	it("closes stdin so a CLI that waits for EOF can finish, and recovers its saved result after restart", async () => {
		const { root, binary } = fakeCli(`
const fs = require("node:fs");
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on("end", () => {
	fs.writeFileSync("args.json", JSON.stringify(args));
	fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], JSON.stringify({
		summary: "Stdin closed; annotation answered.", openDecisions: [], resolvedQuestions: [], entries: [], executionReport: null
	}));
});
`);
		const adapter = new CliSessionAdapter("codex", root, binary);
		const runId = await submit(adapter);
		try {
			await vi.waitFor(async () => {
				const status = await adapter.getRunStatus("codex-session-test", runId);
				expect(status.state).toBe("completed");
				if (status.state === "completed") expect(parseAgentReplyOutput(status.rawText).summary).toContain("Stdin closed");
			});
			const args = JSON.parse(readFileSync(join(root, "args.json"), "utf8")) as string[];
			expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
			// The variadic --image flag must stop before the positional prompt.
			expect(args.slice(-6)).toEqual(["--image", "/tmp/first annotation.png", "--image", "/tmp/second.png", "--", "Answer this annotation."]);
			const restarted = new CliSessionAdapter("codex", root, binary);
			expect((await restarted.getRunStatus("codex-session-test", runId)).state).toBe("completed");
		} finally {
			await adapter.cancel("codex-session-test", runId);
		}
	});

	it("reports a CLI error instead of leaving a round working", async () => {
		const { root, binary } = fakeCli('process.stderr.write("Error: invalid response schema\\n"); process.exit(1);');
		const adapter = new CliSessionAdapter("codex", root, binary);
		const runId = await submit(adapter);
		await vi.waitFor(async () => {
			expect(await adapter.getRunStatus("codex-session-test", runId)).toMatchObject({
				state: "failed", error: "Error: invalid response schema", retryable: true,
			});
		});
	});

	it("uses a strict output schema and accepts null optional fields in a reply", () => {
		function checkObjects(schema: Record<string, unknown>): void {
			if (schema.type === "object") {
				const properties = schema.properties as Record<string, Record<string, unknown>>;
				expect(schema.additionalProperties).toBe(false);
				expect([...(schema.required as string[])].sort()).toEqual(Object.keys(properties).sort());
				Object.values(properties).forEach(checkObjects);
			}
			if (schema.items) checkObjects(schema.items as Record<string, unknown>);
			if (Array.isArray(schema.anyOf)) schema.anyOf.forEach(checkObjects);
		}
		checkObjects(AGENT_REPLY_JSON_SCHEMA);
		expect(parseAgentReplyOutput({
			summary: "Answered.", openDecisions: [], resolvedQuestions: [], executionReport: null,
			entries: [{ clusterId: null, anchor: { line: 0, hash: "abc", quote: "Test" }, kind: "reply", confidence: "high", markdown: "Yes.", clarificationPrompt: null }],
		})).toMatchObject({ executionReport: undefined, entries: [{ clusterId: undefined, clarificationPrompt: undefined }] });
	});
});
