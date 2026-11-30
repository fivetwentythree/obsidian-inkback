import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { App } from "obsidian";
import { charAnchorAt, charOrigin, parseInk, serializeInk } from "../src/model";
import { blocksTouch, paletteFor, toolForPointer } from "../src/input";
import { InkStore } from "../src/store";
import { FakeVault } from "./obsidian-stub";

describe("char anchors on new strokes", () => {
	it("keeps the stroke where it was drawn while the word has not moved", () => {
		// Word starts 212 px into the column, its row top is 340 px down; the anchor line top is 336.
		const c = charAnchorAt(7, 18, 212, 340, 336);
		expect(c).toEqual({ line: 7, ch: 18, dx: -212, dy: -4 });
		expect(charOrigin(c, 212, 340)).toEqual([0, 336]);
	});

	it("moves the stroke with its word when the line wraps", () => {
		const c = charAnchorAt(7, 18, 212, 340, 336);
		// Narrower screen: the word wrapped to the next row, 40 px from the column edge.
		expect(charOrigin(c, 40, 366)).toEqual([40 - 212, 362]);
	});
});

describe("finger drawing", () => {
	it("routes a finger to the tool only when finger drawing is on", () => {
		expect(toolForPointer({ pointerType: "touch", button: 0, buttons: 1 }, "pen", false)).toBeNull();
		expect(toolForPointer({ pointerType: "touch", button: 0, buttons: 1 }, "pen", true)).toBe("pen");
		expect(toolForPointer({ pointerType: "pen", button: 0, buttons: 1 }, "highlighter", false)).toBe("highlighter");
		expect(toolForPointer({ pointerType: "pen", button: 5, buttons: 32 }, "pen", false)).toBe("eraser");
		expect(toolForPointer({ pointerType: "pen", button: 0, buttons: 1 }, "text", false)).toBeNull();
		expect(toolForPointer({ pointerType: "mouse", button: 0, buttons: 1 }, "pen", false)).toBe("pen");
	});

	it("stops the page scrolling under a drawing finger, and only then", () => {
		expect(blocksTouch("stylus", false)).toBe(true);
		expect(blocksTouch("direct", true)).toBe(true);
		expect(blocksTouch(undefined, true)).toBe(true);
		expect(blocksTouch("direct", false)).toBe(false);
		expect(blocksTouch(undefined, false)).toBe(false);
	});
});

describe("highlighter layer", () => {
	const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
	it("draws highlights under the text instead of blending over it", () => {
		expect(css).not.toMatch(/mix-blend-mode/);
		expect(css).toMatch(/\.inkback-under\s*\{[^}]*z-index:\s*-1/);
		expect(css).toMatch(/\.inkback-section[^{]*\{[^}]*isolation:\s*isolate/);
	});

	it("puts editor and reading-view highlights in the under layer", () => {
		const editor = readFileSync(new URL("../src/editor.ts", import.meta.url), "utf8");
		const reading = readFileSync(new URL("../src/reading.ts", import.meta.url), "utf8");
		expect(editor).toMatch(/inkback-layer inkback-under/);
		expect(reading).toMatch(/inkback-under/);
	});
});

describe("colour palette after the highlighter", () => {
	it("keeps the highlighter palette on eraser, text and space", () => {
		expect(paletteFor("eraser", "highlighter")).toBe("highlighter");
		expect(paletteFor("text", "highlighter")).toBe("highlighter");
		expect(paletteFor("space", "highlighter")).toBe("highlighter");
		expect(paletteFor("highlighter", "pen")).toBe("highlighter");
	});
	it("uses the pen palette for the pen", () => {
		expect(paletteFor("pen", "highlighter")).toBe("pen");
		expect(paletteFor("eraser", "pen")).toBe("pen");
	});
});

describe("damaged sidecar", () => {
	it("keeps a .bak copy before the first save overwrites it", async () => {
		const vault = new FakeVault();
		const path = "Attachments/Ink/Plan.md.json";
		vault.files.set(path, "{ not json");
		const store = new InkStore({ vault } as unknown as App, () => "Attachments/Ink", () => 1000);
		const doc = store.get("Plan.md");
		await store.load(doc);
		doc.ink.strokes.push(...parseInk(readFileSync(new URL("./fixtures/example.md.json", import.meta.url), "utf8")).strokes.slice(0, 1));
		await store.flush(doc);
		expect(vault.files.get(`${path}.bak`)).toBe("{ not json");
		const saved = parseInk(vault.files.get(path) ?? "");
		expect(saved.malformed).toBeUndefined();
		expect(saved.strokes).toHaveLength(1);
	});
});

describe("sidecar format as documented", () => {
	it("parses the ink format guide sample with nothing dropped", () => {
		const guide = readFileSync(new URL("../docs/sidecar-format.md", import.meta.url), "utf8");
		const json = /```json\n([\s\S]*?)```/.exec(guide)?.[1] ?? "";
		const ink = parseInk(json);
		const raw = JSON.parse(json) as { strokes: unknown[]; spaces: unknown[] };
		expect(ink.malformed).toBeUndefined();
		expect(ink.strokes).toHaveLength(raw.strokes.length);
		expect(ink.spaces).toHaveLength(raw.spaces.length);
		expect(JSON.parse(serializeInk(ink))).toEqual(JSON.parse(json));
	});

	it("keeps keys it does not know inside review", () => {
		const text = JSON.stringify({ version: 2, strokes: [], review: { round: 2, submittedAt: "2026-11-29T10:12:04.000Z", resolved: [1] } });
		const back = JSON.parse(serializeInk(parseInk(text))) as { review: unknown };
		expect(back.review).toEqual({ round: 2, submittedAt: "2026-11-29T10:12:04.000Z", resolved: [1] });
	});
});
