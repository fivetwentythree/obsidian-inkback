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

/**
 * Whether mobile drawing mode should lock the editor's editable surface so resting palms and
 * stray touches cannot summon the virtual keyboard while still allowing native finger scrolling.
 */
export function locksEditorInput(tool: ActiveTool, isMobile: boolean): boolean {
	return isMobile && tool !== "text";
}

/** Movement threshold (CSS px) separating a finger/palm tap from an intentional scroll gesture. */
export const TAP_MOVE_THRESHOLD = 8;

/** Vertical drag threshold (CSS px) before a single-finger drag starts programmatic scrolling. */
export const SINGLE_FINGER_SCROLL_PX = 14;

/** Vertical drag threshold (CSS px) before a two-finger drag starts programmatic scrolling. */
export const TWO_FINGER_SCROLL_PX = 6;

/** Grace window (ms) after pen activity during which resting palm touches must not start a scroll. */
export const PEN_PALM_COOLDOWN_MS = 500;

/** Whether a touch has moved far enough from its start to count as a scroll rather than a tap. */
export function exceededTapMove(startX: number, startY: number, x: number, y: number): boolean {
	return Math.hypot(x - startX, y - startY) > TAP_MOVE_THRESHOLD;
}

/** Whether a single non-stylus touch has moved deliberately vertically enough to scroll the note. */
export function startsSingleFingerScroll(dx: number, dy: number): boolean {
	const ady = Math.abs(dy);
	return ady >= SINGLE_FINGER_SCROLL_PX && ady >= Math.abs(dx) * 1.4;
}

/** Whether two non-stylus touches moving in the same vertical direction should scroll the note. */
export function startsTwoFingerScroll(dy1: number, dy2: number): boolean {
	return dy1 * dy2 > 0 && (Math.abs(dy1) + Math.abs(dy2)) / 2 >= TWO_FINGER_SCROLL_PX;
}

/** Whether recent Apple Pencil activity should keep palm touches from initiating a native scroll. */
export function isPenPalmCooldownActive(lastPenAt: number, now: number): boolean {
	return lastPenAt > 0 && now - lastPenAt < PEN_PALM_COOLDOWN_MS;
}

/**
 * Whether a non-stylus touch during drawing mode must be prevented from scrolling so a resting
 * palm cannot hijack the viewport or fire `pointercancel` on the Pencil mid-stroke or between letters.
 */
export function blocksPalmTouch(isDrawing: boolean, hasStylusTouch: boolean, lastPenAt: number, now: number): boolean {
	return isDrawing || hasStylusTouch || isPenPalmCooldownActive(lastPenAt, now);
}

/**
 * Whether a non-stylus `touchend` should be cancelled so iOS WebKit does not synthesize
 * `mousedown`/`click`/focus and summon the virtual keyboard while leaving scroll gestures and
 * active multi-touch pen strokes intact.
 */
export function shouldSuppressTouchTap(
	touchType: string | undefined,
	moved: boolean,
	inputLocked: boolean,
	activeTouchesAfter = 0,
	isDrawing = false,
): boolean {
	return inputLocked && touchType !== "stylus" && !moved && activeTouchesAfter === 0 && !isDrawing;
}

/** Which colour list the toolbar shows: the highlighter's while it was the last drawing tool. */
export function paletteFor(tool: ActiveTool, lastDrawTool: "pen" | "highlighter"): "pen" | "highlighter" {
	if (tool === "highlighter") return "highlighter";
	if (tool === "pen") return "pen";
	return lastDrawTool;
}
