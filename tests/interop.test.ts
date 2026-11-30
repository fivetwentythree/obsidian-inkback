/**
 * Interop with the inkback CLI. Runs when INKBACK_SRC points at inkback's `src` folder:
 *   INKBACK_SRC=../inkback/src npx vitest run tests/interop.test.ts
 * A sidecar written by this plugin's serializer is rendered and replied to by the real inkback,
 * and the re-anchored file it writes back must still resolve to the same words here.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyLineEdit, approveEdit } from "../src/review";
import { arrayLines, emptyInk, hashLine, parseInk, resolveAnchor, serializeInk, sidecarPath, splitLines, type Stroke } from "../src/model";

const SRC = process.env.INKBACK_SRC;

const NOTE = [
	"---",
	"review_status: waiting_for_ink",
	"review_round: 0",
	"---",
	"# Example plan",
	"",
	"1. Collect the sample set.",
	"2. Fit the baseline.",
	"3. Compare against the holdout.",
	"",
	"Open question: how many seeds?",
	"",
].join("\n");

function run(vault: string, args: string[]): string {
	return execFileSync("python3", ["-m", "inkback", "--vault", vault, ...args], { env: { ...process.env, PYTHONPATH: SRC }, encoding: "utf8" });
}

describe.skipIf(!SRC)("inkback CLI interop", () => {
	it("renders our sidecar and re-anchors it on reply, keeping round and review", () => {
		const vault = mkdtempSync(join(tmpdir(), "inkback-interop-"));
		const note = "Plans/example.md";
		mkdirSync(join(vault, "Plans"), { recursive: true });
		writeFileSync(join(vault, note), NOTE);
		const lines = splitLines(NOTE);
		const at = (n: number, id: string, extra: Partial<Stroke> = {}): Stroke => ({
			id,
			tool: "pen",
			color: "#0072B2",
			size: 2.4,
			style: "notes",
			anchor: { line: n, hash: hashLine(lines[n]) },
			points: [
				[10, 4, 0.4],
				[60, 12, 0.6],
				[110, 6, 0.5],
			],
			round: 1,
			...extra,
		});
		const ink = emptyInk();
		ink.contentWidth = 700;
		ink.strokes = [
			at(7, "s-fit"),
			at(10, "s-seeds"),
			at(8, "s-hl", {
				tool: "highlighter",
				color: "#F0E442",
				size: 14,
				style: undefined,
				text: { ch: 3, endLine: 8, endCh: 20 },
			}),
			// Cross-line arrow + arrowheads anchored together on line 8, like commitStroke now produces.
			at(8, "s-arrow", {
				points: [
					[160, 8, 0.5],
					[280, -24, 0.5],
				],
			}),
			at(8, "s-head", {
				points: [
					[272, -28, 0.5],
					[280, -24, 0.5],
				],
			}),
		];
		ink.spaces = [{ id: "sp1", after: { line: 8, hash: hashLine(lines[8]) }, height: 160 }];
		ink.strokes.push({ ...at(8, "s-space"), space: "sp1" });
		ink.review = { round: 1, submittedAt: "2026-01-01T00:00:00.000Z", extra: { origin: "ipad" } };
		const side = join(vault, sidecarPath(note, "Attachments/Ink"));
		mkdirSync(join(side, ".."), { recursive: true });
		writeFileSync(side, serializeInk(ink));
		const old = new Date(Date.now() - 120_000);
		utimesSync(side, old, old);

		const rendered = JSON.parse(run(vault, ["render", note, "--json"])) as { anchored: string; strokes: number; malformed: boolean };
		expect(rendered.malformed).toBe(false);
		expect(rendered.strokes).toBe(6);
		const idx = JSON.parse(readFileSync(rendered.anchored, "utf8")) as {
			strokes_dropped: number;
			spaces: { id: string; after_line: number; strokes: number }[];
			clusters: { stroke_ids: string[]; anchor_lines: number[]; anchor_status: string[] }[];
		};
		expect(idx.strokes_dropped).toBe(0);
		expect(idx.spaces).toMatchObject([{ id: "sp1", after_line: 9, strokes: 1 }]);
		const ids = idx.clusters.flatMap((c) => c.stroke_ids).sort();
		expect(ids).toEqual(expect.arrayContaining(["s-arrow", "s-fit", "s-head", "s-hl", "s-seeds"]));
		for (const c of idx.clusters) expect(c.anchor_status.every((st) => st === "exact")).toBe(true);
		// 1-based in inkback's index: line 8 is "2. Fit the baseline."
		expect(idx.clusters.find((c) => c.stroke_ids.includes("s-fit"))!.anchor_lines).toContain(8);
		expect(idx.clusters.find((c) => c.stroke_ids.includes("s-seeds"))!.anchor_lines).toContain(11);

		run(vault, ["reply", note, "--after-line", "8", "--body", "Use the 2025 split.", "--round", "1", "--wait-s", "0", "--json"]);
		const after = readFileSync(join(vault, note), "utf8");
		expect(after.split("\n").length).toBeGreaterThan(lines.length);
		const shifted = parseInk(readFileSync(side, "utf8"));
		expect(shifted.malformed).toBeFalsy();
		const now = arrayLines(splitLines(after));
		const want: Record<string, string> = {
			"s-fit": lines[7],
			"s-seeds": lines[10],
			"s-hl": lines[8],
			"s-arrow": lines[8],
			"s-head": lines[8],
			"s-space": lines[8],
		};
		for (const s of shifted.strokes) {
			const [ln, status] = resolveAnchor(now, s.anchor.line, s.anchor.hash);
			expect(status, s.id).toBe("exact");
			expect(splitLines(after)[ln], s.id).toBe(want[s.id]);
			expect(s.round, s.id).toBe(1);
		}
		const hlAfter = shifted.strokes.find((s) => s.id === "s-hl")!;
		expect(hlAfter.text).toEqual({ ch: 3, endLine: hlAfter.anchor.line, endCh: 20 });
		expect(shifted.strokes.find((s) => s.id === "s-arrow")!.anchor.line).toBe(shifted.strokes.find((s) => s.id === "s-head")!.anchor.line);
		expect(shifted.strokes.find((s) => s.id === "s-seeds")!.anchor.line).toBeGreaterThan(10);
		expect(shifted.review).toEqual({ round: 1, submittedAt: "2026-01-01T00:00:00.000Z", extra: { origin: "ipad" } });
		if (process.env.INKBACK_KEEP) writeFileSync(process.env.INKBACK_KEEP, JSON.stringify({ vault, png: rendered.anchored.replace(/anchored\.json$/, "p1.png") }));
		const sp = shifted.spaces[0];
		expect(sp.after !== "end" && splitLines(after)[sp.after.line]).toBe(lines[8]);

		// The approve tick this plugin writes is the one inkback's approval wake reads.
		const approved = applyLineEdit(after, approveEdit(after.split("\n"))!);
		expect(approved.split("\n").length).toBe(after.split("\n").length);
		const py = "import sys,json; from inkback import loop; print(json.dumps(loop.checkbox_state(sys.stdin.read().split('\\n'))))";
		const state = (text: string): unknown =>
			JSON.parse(execFileSync("python3", ["-c", py], { input: text, env: { ...process.env, PYTHONPATH: SRC }, encoding: "utf8" }));
		expect(state(after)).toBe(false);
		expect(state(approved)).toBe(true);
	});
});
