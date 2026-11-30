import { describe, expect, it, vi } from "vitest";
import type { App, MarkdownView } from "obsidian";
import InkbackPlugin from "../src/main";
import { mergeInk } from "../src/merge";
import { emptyInk, hashLine, parseInk, serializeInk, sidecarPath, type InkFile, type Space, type Stroke } from "../src/model";
import { InkStore } from "../src/store";
import { AsyncFakeVault, TFile, deferred, notices } from "./obsidian-stub";
import { createEditorHarness, installFakeDomGlobals } from "./editor-harness";

const stroke = (id: string, line = 0, extra: Partial<Stroke> = {}): Stroke => ({
	id,
	tool: "pen",
	color: "#0072B2",
	size: 2.4,
	style: "notes",
	anchor: { line, hash: hashLine(`line ${line}`) },
	points: [
		[10, 4, 0.5],
		[40, 8, 0.6],
	],
	...extra,
});

const space = (id: string, line = 0, height = 160, extra: Partial<Space> = {}): Space => ({
	id,
	after: { line, hash: hashLine(`line ${line}`) },
	height,
	...extra,
});

const ink = (strokes: Stroke[] = [], spaces: Space[] = [], extra: Partial<InkFile> = {}): InkFile => ({
	...emptyInk(),
	strokes,
	spaces,
	...extra,
});

describe("store async serialization & fault tolerance", () => {
	it("serializes overlapping flush() calls on a brand-new sidecar without double-create", async () => {
		installFakeDomGlobals();
		const vault = new AsyncFakeVault();
		const store = new InkStore({ vault } as unknown as App, () => "Attachments/Ink", () => 500);
		const doc = store.get("Plan.md");
		await store.load(doc);

		doc.addStrokes([stroke("s1", 1)]);
		const g1 = deferred();
		vault.createGates.push(g1);

		const p1 = store.flush(doc);
		// Second flush starts before first vault.create completes (e.g., user taps Send during debounce)
		doc.addStrokes([stroke("s2", 2)]);
		const p2 = store.flush(doc);

		g1.resolve();
		await expect(Promise.all([p1, p2])).resolves.toBeDefined();

		const saved = parseInk(vault.files.get(sidecarPath("Plan.md", "Attachments/Ink")) ?? "");
		expect(saved.strokes.map((s) => s.id)).toEqual(["s1", "s2"]);
	});

	it("prevents an older out-of-order onChange read from reverting newer synced strokes", async () => {
		installFakeDomGlobals();
		const vault = new AsyncFakeVault();
		const side = sidecarPath("Plan.md", "Attachments/Ink");
		vault.files.set(side, serializeInk(ink([stroke("s0", 0)])));

		const store = new InkStore({ vault } as unknown as App, () => "Attachments/Ink", () => 500);
		const doc = store.get("Plan.md");
		await store.load(doc);

		// Remote revision R1 arrives and starts reading, paused mid-read
		const r1 = serializeInk(ink([stroke("s0", 0), stroke("s1", 1)]));
		vault.files.set(side, r1);
		const g1 = deferred();
		vault.readGates.push(g1);
		const c1 = store.onChange(new TFile(side));

		// Remote revision R2 arrives and reads immediately while R1 is still paused
		const r2 = serializeInk(ink([stroke("s0", 0), stroke("s1", 1), stroke("s2", 2)]));
		vault.files.set(side, r2);
		const c2 = store.onChange(new TFile(side));

		g1.resolve();
		await Promise.all([c1, c2]);

		expect(doc.ink.strokes.map((s) => s.id)).toEqual(["s0", "s1", "s2"]);
	});

	it("preserves strokes drawn during a delayed Vault.process and never corrupts base on failure", async () => {
		installFakeDomGlobals();
		const vault = new AsyncFakeVault();
		const side = sidecarPath("Plan.md", "Attachments/Ink");
		vault.files.set(side, serializeInk(ink([stroke("s0", 0)])));

		const store = new InkStore({ vault } as unknown as App, () => "Attachments/Ink", () => 500);
		const doc = store.get("Plan.md");
		await store.load(doc);

		// Draw s1, start flush, pause before write finishes, draw s2 in the meantime
		doc.addStrokes([stroke("s1", 1)]);
		const gWrite = deferred();
		vault.processBeforeWriteGates.push(gWrite);
		const f1 = store.flush(doc);

		// Wait until process callback has run
		await new Promise((r) => setTimeout(r, 0));
		doc.addStrokes([stroke("s2", 2)]);
		gWrite.resolve();
		await f1;
		await store.flush(doc);

		const saved = parseInk(vault.files.get(side) ?? "");
		expect(saved.strokes.map((s) => s.id)).toEqual(["s0", "s1", "s2"]);

		// Now inject a transient process write error: doc.lastText/base must not claim the failed write landed
		doc.addStrokes([stroke("s3", 3)]);
		vault.failProcessErrors.push(new Error("EIO"));
		await expect(store.flush(doc)).rejects.toThrow("EIO");
		// Retry must succeed and write s3
		await store.flush(doc);
		const afterRetry = parseInk(vault.files.get(side) ?? "");
		expect(afterRetry.strokes.map((s) => s.id)).toEqual(["s0", "s1", "s2", "s3"]);
	});

	it("recovers from a transient load() failure and does not drop sync events during initial load", async () => {
		installFakeDomGlobals();
		const vault = new AsyncFakeVault();
		const side = sidecarPath("Plan.md", "Attachments/Ink");
		vault.files.set(side, serializeInk(ink([stroke("s0", 0)])));

		const store = new InkStore({ vault } as unknown as App, () => "Attachments/Ink", () => 500);
		vault.failReadErrors.push(new Error("Sync lock"));
		const doc = store.get("Plan.md");
		await expect(store.load(doc)).rejects.toThrow("Sync lock");

		// Next load succeeds instead of returning a cached rejected promise forever
		await store.load(doc);
		expect(doc.loaded).toBe(true);
		expect(doc.ink.strokes.map((s) => s.id)).toEqual(["s0"]);

		// Sync event arriving while initial load is in flight is not dropped
		const vault2 = new AsyncFakeVault();
		vault2.files.set(side, serializeInk(ink([stroke("a", 0)])));
		const gLoad = deferred();
		vault2.readGates.push(gLoad);
		const store2 = new InkStore({ vault: vault2 } as unknown as App, () => "Attachments/Ink", () => 500);
		const doc2 = store2.get("Plan.md");
		// Remote sync updates file while doc2's initial load is still in flight
		vault2.files.set(side, serializeInk(ink([stroke("a", 0), stroke("b", 1)])));
		const onCh = store2.onChange(new TFile(side));
		gLoad.resolve();
		await Promise.all([store2.load(doc2), onCh]);
		expect(doc2.ink.strokes.map((s) => s.id)).toEqual(["a", "b"]);
	});

	it("ignores empty in-flight Sync files and loads once populated", async () => {
		installFakeDomGlobals();
		const vault = new AsyncFakeVault();
		const side = sidecarPath("Plan.md", "Attachments/Ink");
		vault.files.set(side, serializeInk(ink([stroke("s0", 0)])));
		const store = new InkStore({ vault } as unknown as App, () => "Attachments/Ink", () => 500);
		const doc = store.get("Plan.md");
		await store.load(doc);

		vault.files.set(side, "   ");
		await store.onChange(new TFile(side));
		expect(doc.ink.strokes.map((s) => s.id)).toEqual(["s0"]);

		vault.files.set(side, serializeInk(ink([stroke("s0", 0), stroke("s1", 1)])));
		await store.onChange(new TFile(side));
		expect(doc.ink.strokes.map((s) => s.id)).toEqual(["s0", "s1"]);
	});
});

describe("mergeInk field preservation & referential integrity", () => {
	it("preserves local space resize when remote re-anchors the space", () => {
		const base = ink([], [space("sp1", 5, 160)]);
		const local = ink([], [space("sp1", 5, 320)]);
		const remote = ink([], [space("sp1", 9, 160)]);
		const m = mergeInk(base, local, remote);
		expect(m.ink.spaces).toEqual([space("sp1", 9, 320)]);
		expect(m.dirty).toBe(true);
	});

	it("preserves review.extra, stroke.extra, space.extra, and file extra across merges", () => {
		const base = ink(
			[stroke("s1", 1, { extra: { a: 1 } })],
			[space("sp1", 2, 160, { extra: { tint: "warm" } })],
			{ review: { round: 1, submittedAt: "2026-01-01T00:00:00.000Z", extra: { resolved: [1] } }, extra: { meta: "base" } },
		);
		const local = ink(
			[stroke("s1", 1, { extra: { a: 1, localTag: true } })],
			[space("sp1", 2, 160, { extra: { tint: "warm", pad: 4 } })],
			{ review: { round: 2, submittedAt: "2026-01-02T00:00:00.000Z", extra: { resolved: [1] } }, extra: { meta: "base", localFileKey: 42 } },
		);
		const remote = ink(
			[stroke("s1", 4, { extra: { a: 1, remoteTag: "ok" } })],
			[space("sp1", 5, 160, { extra: { tint: "warm", origin: "cli" } })],
			{ review: { round: 1, submittedAt: "2026-01-01T00:00:00.000Z", extra: { resolved: [1], agentId: "t3" } }, extra: { meta: "base", remoteFileKey: "r" } },
		);

		const m = mergeInk(base, local, remote);
		expect(m.ink.review).toEqual({
			round: 2,
			submittedAt: "2026-01-02T00:00:00.000Z",
			extra: { resolved: [1], agentId: "t3" },
		});
		expect(m.ink.strokes[0].anchor.line).toBe(4);
		expect(m.ink.strokes[0].extra).toEqual({ a: 1, remoteTag: "ok", localTag: true });
		expect(m.ink.spaces[0].extra).toEqual({ tint: "warm", origin: "cli", pad: 4 });
		expect(m.ink.extra).toEqual({ meta: "base", remoteFileKey: "r", localFileKey: 42 });
		expect(m.dirty).toBe(true);
	});

	it("does not orphan a locally added stroke when its space is deleted remotely", () => {
		const sp = space("sp1", 2, 160);
		const base = ink([stroke("old", 2, { space: "sp1" })], [sp]);
		const local = ink([stroke("old", 2, { space: "sp1" }), stroke("fresh", 2, { space: "sp1" })], [sp]);
		const remote = ink([], []);
		const m = mergeInk(base, local, remote);
		expect(m.ink.strokes.map((s) => s.id)).toEqual(["fresh"]);
		expect(m.ink.spaces.map((s) => s.id)).toEqual(["sp1"]);
		expect(m.dirty).toBe(true);
	});
});

describe("send() ordering and round guard", () => {
	it("saves unsaved Markdown edits before writing the sidecar", async () => {
		installFakeDomGlobals();
		const vault = new AsyncFakeVault();
		const notePath = "Plan.md";
		vault.files.set(notePath, "# Old\n");
		const order: string[] = [];

		const store = new InkStore({ vault } as unknown as App, () => "Attachments/Ink", () => 500);
		const doc = store.get(notePath);
		await store.load(doc);
		doc.addStrokes([stroke("s1", 0, { round: 1 })]);

		const plugin = Object.create(InkbackPlugin.prototype) as InkbackPlugin;
		plugin.store = store;
		plugin.app = {
			vault,
			metadataCache: { getFileCache: () => ({ frontmatter: { review_round: 0 } }) },
		} as unknown as App;

		const origCreate = vault.create.bind(vault);
		vault.create = async (p: string, text: string) => {
			order.push(`sidecar:${p}`);
			return origCreate(p, text);
		};

		const view = {
			file: new TFile(notePath),
			getMode: () => "source",
			save: vi.fn(async () => {
				order.push("md:save");
				vault.files.set(notePath, "# Updated in buffer\n");
			}),
		} as unknown as MarkdownView;

		const ok = await plugin.send(view);
		expect(ok).toBe(true);
		expect(order).toEqual(["md:save", `sidecar:${sidecarPath(notePath, "Attachments/Ink")}`]);
	});

	it("does not stamp a new review round when only earlier-round ink exists", async () => {
		installFakeDomGlobals();
		notices.length = 0;
		const vault = new AsyncFakeVault();
		const notePath = "Plan.md";
		vault.files.set(notePath, "---\nreview_round: 1\nreview_status: answered\n---\n# Plan\n");
		const side = sidecarPath(notePath, "Attachments/Ink");
		// Round 1 was already sent; note frontmatter now says review_round: 1 (so next round is 2)
		const initial = ink([stroke("r1", 0, { round: 1 })], [], {
			review: { round: 1, submittedAt: "2026-01-01T00:00:00.000Z" },
		});
		vault.files.set(side, serializeInk(initial));

		const store = new InkStore({ vault } as unknown as App, () => "Attachments/Ink", () => 500);
		const doc = store.get(notePath);
		await store.load(doc);

		const plugin = Object.create(InkbackPlugin.prototype) as InkbackPlugin;
		plugin.store = store;
		plugin.app = {
			vault,
			metadataCache: { getFileCache: () => ({ frontmatter: { review_round: 1, review_status: "answered" } }) },
		} as unknown as App;

		const view = {
			file: new TFile(notePath),
			getMode: () => "source",
			save: vi.fn(async () => {}),
		} as unknown as MarkdownView;

		const ok = await plugin.send(view);
		expect(ok).toBe(false);
		expect(doc.ink.review?.round).toBe(1);
		expect(notices[notices.length - 1]).toMatch(/no new ink/i);
	});
});

describe("out-of-order sync (.json arrives before .md after reply)", () => {
	it("does not overwrite remote post-reply anchors with stale pre-reply lines when flushed before .md arrives", async () => {
		const initialLines = [
			"# Plan",
			"",
			"1. Collect the sample set.",
			"2. Fit the baseline.",
			"3. Compare against holdout.",
			"",
			"Open question: how many seeds?",
		];
		const h = await createEditorHarness("Plan.md", initialLines.join("\n"), 600);
		try {
			const side = sidecarPath("Plan.md", "Attachments/Ink");
			const seedsHash = hashLine("Open question: how many seeds?");
			// Initial synced state: stroke s1 is on line 6 ("Open question: how many seeds?")
			const s1: Stroke = {
				id: "s1",
				tool: "pen",
				color: "#0072B2",
				size: 2.4,
				style: "notes",
				anchor: { line: 6, hash: seedsHash },
				points: [
					[10, 8, 0.5],
					[60, 8, 0.5],
				],
				round: 1,
			};
			h.vault.files.set(side, serializeInk(ink([s1])));
			await h.store.onChange(new TFile(side));

			// Now inkback reply inserts 4 lines after line 3, so "Open question..." moves to line 10.
			// Obsidian Sync delivers the re-anchored .json FIRST while .md still has only 7 lines!
			const reanchored: Stroke = { ...s1, anchor: { line: 10, hash: seedsHash } };
			h.vault.files.set(side, serializeInk(ink([reanchored])));
			await h.store.onChange(new TFile(side));

			// Before .md arrives, user draws a new stroke on line 2 and flushes to disk
			const y2 = h.lineTop(2) + 10;
			h.drawStroke([
				[10, y2],
				[60, y2],
			]);
			await h.store.flush(h.store.get("Plan.md"));

			// Remote s1's post-reply anchor (line 10) MUST NOT have been clobbered back to line 6!
			const onDisk = parseInk(h.vault.files.get(side) ?? "");
			expect(onDisk.strokes.find((s) => s.id === "s1")?.anchor).toEqual({ line: 10, hash: seedsHash });

			// Now the matching .md arrives from Sync with the 4-line reply inserted after line 3
			const replyInsert = "\n> [!quote] Agent reply\n> Use 5 seeds.\n> Tested on split A.\n";
			const afterLine3 = h.view.state.doc.line(4).to;
			h.dispatchExternal({ from: afterLine3, insert: replyInsert });
			await h.store.flush(h.store.get("Plan.md"));

			const finalDisk = parseInk(h.vault.files.get(side) ?? "");
			const s1Final = finalDisk.strokes.find((s) => s.id === "s1")!;
			expect(s1Final.anchor).toEqual({ line: 10, hash: seedsHash });
			expect(h.renderedOrigin("s1")?.[1]).toBe(h.lineTop(10));
		} finally {
			h.destroy();
		}
	});
});
