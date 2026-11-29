import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { charAnchorAt, charOrigin } from "../src/model";
import { blocksTouch, toolForPointer } from "../src/input";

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
