import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	arrayLines,
	hashLine,
	noteForSidecar,
	parseInk,
	quantizePoints,
	resolveAnchor,
	sanitizeFolder,
	serializeInk,
	sidecarPath,
	splitLines,
} from "../src/model";

const GOLD = JSON.parse(readFileSync(new URL("./fixtures/golden_model.json", import.meta.url), "utf8")) as {
	hashes: Record<string, string>;
	doc: string[];
	anchors: { line: number; hash: string }[];
	resolved: number[];
	disk: unknown;
	reparsed: { strokes: { id: string; points: number[][]; [k: string]: unknown }[]; spaces: { id: string; height: number }[] };
};
const EXAMPLE = readFileSync(new URL("./fixtures/example.md.json", import.meta.url), "utf8");

describe("line hash", () => {
	it("matches inkback for every golden line", () => {
		for (const [text, want] of Object.entries(GOLD.hashes)) expect(hashLine(text), JSON.stringify(text)).toBe(want);
	});
});

describe("anchor resolution", () => {
	it("matches inkback on the golden document", () => {
		const src = arrayLines(GOLD.doc);
		GOLD.anchors.forEach((a, i) => expect(resolveAnchor(src, a.line, a.hash)[0]).toBe(GOLD.resolved[i]));
	});

	it("reports exact, moved and clamped", () => {
		const src = arrayLines(GOLD.doc);
		expect(resolveAnchor(src, 2, hashLine("alpha"))[1]).toBe("exact");
		expect(resolveAnchor(src, 4, hashLine("alpha"))[1]).toBe("moved");
		expect(resolveAnchor(src, 50, hashLine("nope"))).toEqual([6, "clamped"]);
		expect(resolveAnchor(arrayLines([]), 3, "x")).toEqual([0, "clamped"]);
	});

	it("splits lines like CodeMirror", () => {
		expect(splitLines("a\r\nb\rc\n")).toEqual(["a", "b", "c", ""]);
	});
});

describe("sidecar parse and serialize", () => {
	it("decodes the golden disk file to inkback's model", () => {
		const ink = parseInk(JSON.stringify(GOLD.disk));
		expect(ink.malformed).toBeFalsy();
		expect(ink.strokes.map((s) => s.id)).toEqual(GOLD.reparsed.strokes.map((s) => s.id));
		ink.strokes.forEach((s, i) => {
			const w = GOLD.reparsed.strokes[i];
			expect(s.points.length).toBe(w.points.length);
			s.points.forEach((p, j) => p.forEach((v, k) => expect(v).toBeCloseTo(w.points[j][k], 6)));
			expect(s.tool).toBe(w.tool);
			expect(s.style).toBe(w.style);
			expect(s.anchor).toEqual(w.anchor);
		});
		expect(ink.spaces.map((s) => s.height)).toEqual(GOLD.reparsed.spaces.map((s) => s.height));
	});

	it("writes an inkback-authored sidecar back with every value unchanged", () => {
		expect(JSON.parse(serializeInk(parseInk(EXAMPLE)))).toEqual(JSON.parse(EXAMPLE));
	});

	it("round-trips the golden file", () => {
		const once = serializeInk(parseInk(JSON.stringify(GOLD.disk)));
		expect(serializeInk(parseInk(once))).toBe(once);
	});

	it("delta-encodes points at 0.1 px and pressure at 0.01", () => {
		const pts = quantizePoints([
			[10.04, 20.06, 0.333],
			[12.5, 19.94, 0.9],
		]);
		const ink = parseInk(JSON.stringify({ version: 2, contentWidth: 600, strokes: [] }));
		ink.strokes.push({ id: "a", tool: "pen", color: "ink", size: 2, style: "notes", anchor: { line: 0, hash: hashLine("x") }, points: pts });
		const disk = JSON.parse(serializeInk(ink)) as { strokes: { xy: number[]; p: number[] }[] };
		expect(disk.strokes[0].xy).toEqual([100, 201, 25, -2]);
		expect(disk.strokes[0].p).toEqual([33, 57]);
		expect(parseInk(serializeInk(ink)).strokes[0].points).toEqual(pts);
	});

	it("keeps keys it does not know, and writes round and review", () => {
		const text = JSON.stringify({
			version: 2,
			contentWidth: 640,
			future: { a: 1 },
			strokes: [{ id: "s", tool: "pen", color: "ink", size: 2, anchor: { line: 0, hash: "h" }, xy: [0, 0, 10, 10], round: 2, mood: "x" }],
			spaces: [{ id: "p", after: "end", height: 100, tint: "y" }],
			review: { round: 2, submittedAt: "2026-01-01T00:00:00.000Z" },
		});
		const ink = parseInk(text);
		expect(ink.strokes[0].round).toBe(2);
		expect(ink.review).toEqual({ round: 2, submittedAt: "2026-01-01T00:00:00.000Z" });
		const back = JSON.parse(serializeInk(ink)) as Record<string, unknown> & { strokes: Record<string, unknown>[]; spaces: Record<string, unknown>[] };
		expect(back.future).toEqual({ a: 1 });
		expect(back.strokes[0].mood).toBe("x");
		expect(back.strokes[0].round).toBe(2);
		expect(back.spaces[0].tint).toBe("y");
	});

	it("flags text that is not a sidecar", () => {
		expect(parseInk("{not json").malformed).toBe(true);
		expect(parseInk("[]").malformed).toBe(true);
		expect(parseInk(null).malformed).toBeFalsy();
	});
});

describe("sidecar paths", () => {
	it("maps note to sidecar and back", () => {
		const p = sidecarPath("Plans/a b.md", "Attachments/Ink");
		expect(p).toBe("Attachments/Ink/Plans/a b.md.json");
		expect(noteForSidecar(p, "Attachments/Ink")).toBe("Plans/a b.md");
		expect(noteForSidecar("Other/x.md.json", "Attachments/Ink")).toBeNull();
	});

	it("never accepts a hidden folder", () => {
		expect(sanitizeFolder(".ink", "Attachments/Ink")).toBe("Attachments/Ink");
		expect(sanitizeFolder("a/../b", "Attachments/Ink")).toBe("Attachments/Ink");
		expect(sanitizeFolder("\\Ink\\Files/", "x")).toBe("Ink/Files");
	});
});
