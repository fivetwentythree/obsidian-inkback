#!/usr/bin/env node
/**
 * CLI for inkback-bridge:
 *   inkback-bridge watch --vault <vaultPath> [--adapter t3|codex|claude|mock] [--t3-url <url> | --t3-cmd <cmd>]
 *   inkback-bridge bind-note --vault <vaultPath> --note <relPath.md> --thread <externalThreadId> [--title <title>]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CliSessionAdapter } from "./adapters/cli.js";
import { MockSessionAdapter } from "./adapters/mock.js";
import { HttpMcpClient, StdioMcpClient, T3CodeAdapter } from "./adapters/t3-code.js";
import type { AgentSessionAdapter } from "./adapters/types.js";
import { InkbackBridge } from "./bridge.js";
import { PROTOCOL_DIR, PROTOCOL_VERSION, type SessionMeta } from "./protocol.js";

function arg(args: string[], flag: string): string | undefined {
	const i = args.indexOf(flag);
	return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function upsertFrontmatter(text: string, key: string, value: string): string {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	if (lines[0]?.trim() === "---") {
		for (let i = 1; i < lines.length; i++) {
			if (/^(?:---|\.\.\.)$/.test(lines[i].trim())) {
				lines.splice(i, 0, `${key}: ${value}`);
				return lines.join("\n");
			}
			if (new RegExp(`^\\s*${key}\\s*:`).test(lines[i])) {
				lines[i] = `${key}: ${value}`;
				return lines.join("\n");
			}
		}
	}
	return `---\n${key}: ${value}\n---\n${text}`;
}

async function main(): Promise<void> {
	const [cmd, ...rest] = process.argv.slice(2);
	const vault = arg(rest, "--vault");
	const inkFolder = arg(rest, "--ink-folder") ?? "Attachments/Ink";

	if (cmd === "bind-note") {
		const note = arg(rest, "--note");
		const threadId = arg(rest, "--thread");
		if (!vault || !note || !threadId) {
			process.stderr.write("Usage: inkback-bridge bind-note --vault <path> --note <rel.md> --thread <id>\n");
			process.exit(1);
		}
		const sessionId = arg(rest, "--session") ?? `sess_${Date.now().toString(36)}`;
		const noteFull = join(vault, note);
		const existing = existsSync(noteFull) ? readFileSync(noteFull, "utf8") : `# ${arg(rest, "--title") ?? note}\n`;
		mkdirSync(join(noteFull, ".."), { recursive: true });
		writeFileSync(noteFull, upsertFrontmatter(existing, "inkback_session", sessionId), "utf8");
		const meta: SessionMeta = {
			version: PROTOCOL_VERSION,
			sessionId,
			notePath: note,
			title: arg(rest, "--title") ?? note.replace(/\.md$/i, ""),
			adapter: "t3-code",
			externalThreadId: threadId,
			externalLink: arg(rest, "--link") ?? null,
			createdAt: new Date().toISOString(),
		};
		const metaPath = join(vault, inkFolder, PROTOCOL_DIR, sessionId, "meta.json");
		mkdirSync(join(metaPath, ".."), { recursive: true });
		writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
		process.stdout.write(JSON.stringify({ sessionId, notePath: note, metaPath }) + "\n");
		return;
	}

	if (cmd === "watch") {
		if (!vault) {
			process.stderr.write("Usage: inkback-bridge watch --vault <path> [--adapter t3|codex|claude|mock]\n");
			process.exit(1);
		}
		const adapterKind = arg(rest, "--adapter") ?? "t3";
		let adapter: AgentSessionAdapter;
		if (adapterKind === "mock") {
			adapter = new MockSessionAdapter();
		} else if (adapterKind === "codex" || adapterKind === "claude") {
			adapter = new CliSessionAdapter(adapterKind, arg(rest, "--cwd") ?? process.cwd());
		} else {
			const t3Url = arg(rest, "--t3-url") ?? process.env.T3_MCP_URL;
			const t3Cmd = arg(rest, "--t3-cmd") ?? process.env.T3_MCP_CMD;
			if (!t3Url && !t3Cmd) {
				process.stderr.write("T3 adapter requires --t3-url / T3_MCP_URL or --t3-cmd / T3_MCP_CMD (or use --adapter codex|claude|mock).\n");
				process.exit(1);
			}
			const caller = t3Url ? new HttpMcpClient(t3Url) : new StdioMcpClient(t3Cmd!);
			adapter = new T3CodeAdapter({ caller, projectId: arg(rest, "--project-id"), uploadBaseUrl: t3Url });
		}

		const ledgerPath = arg(rest, "--ledger") ?? join(homedir(), ".local", "share", "inkback-bridge", "ledger.sqlite");
		const bridge = new InkbackBridge({ vaultPath: vault, inkFolder, ledgerPath, adapter });
		await bridge.start();
		process.stdout.write(`inkback-bridge watching ${vault} (adapter=${adapter.kind}, ledger=${ledgerPath})\n`);
		process.on("SIGINT", () => {
			bridge.stop();
			process.exit(0);
		});
		process.on("SIGTERM", () => {
			bridge.stop();
			process.exit(0);
		});
		return;
	}

	process.stderr.write("Commands:\n  watch      Watch an Obsidian vault and bridge rounds to T3 Code / CLI\n  bind-note  Create or bind an Obsidian note to an existing T3 thread\n");
	process.exit(1);
}

void main();
