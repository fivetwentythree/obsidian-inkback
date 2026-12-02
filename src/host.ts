import type { InkbackSettings, InkTool } from "./settings";
import type { ReviewState } from "./review";
import type { InkStore } from "./store";

/** What the editor and reading-view layers need from the plugin. */
export interface InkHost {
	readonly store: InkStore;
	readonly settings: InkbackSettings;
	/** The tool a pointer press draws with, or null when the press belongs to the editor. */
	toolFor(e: PointerEvent): InkTool | null;
	/** Whether a pencil press should be taken from the editor at all. */
	inkEnabled(): boolean;
	/** Whether mobile drawing mode should lock the editor's editable surface against keyboard popups. */
	locksEditorInput?(): boolean;
	reviewFor(notePath: string): ReviewState;
	/** Active draft round for new strokes (strictly greater than any submitted or answered round). */
	draftRoundFor?(notePath: string): number;
	/** Current tool after a space was inserted. */
	afterSpaceInserted(): void;
}
