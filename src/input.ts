/**
 * Which tool a pointer gets, and when a touch must not scroll the page. Pure, so it is testable
 * without a device.
 */
import type { ActiveTool, InkTool } from "./settings";

export interface PointerLike {
	pointerType: string;
	button: number;
	buttons: number;
}

/** The tool for a pointer, or null when it should edit and scroll as usual. */
export function toolForPointer(e: PointerLike, tool: ActiveTool, fingerDraws: boolean): InkTool | null {
	if (e.pointerType === "pen") {
		// The eraser end of a stylus reports button 5.
		if (e.button === 5 || (e.buttons & 32) !== 0) return "eraser";
		return tool === "text" ? null : tool;
	}
	if (tool === "text") return null;
	if (e.pointerType === "touch") return fingerDraws ? tool : null;
	return e.button === 0 ? tool : null;
}

/**
 * Whether a touch that starts on the ink layer must not scroll: always for the Pencil, and for a
 * finger when finger drawing is on (otherwise the scroll cancels the stroke).
 */
export function blocksTouch(touchType: string | undefined, fingerDraws: boolean): boolean {
	return touchType === "stylus" || fingerDraws;
}

/** Which colour list the toolbar shows: the highlighter's while it was the last drawing tool. */
export function paletteFor(tool: ActiveTool, lastDrawTool: "pen" | "highlighter"): "pen" | "highlighter" {
	if (tool === "highlighter") return "highlighter";
	if (tool === "pen") return "pen";
	return lastDrawTool;
}
