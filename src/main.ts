import { MarkdownView, Notice, Platform, Plugin } from "obsidian";
import type { EditorView, ViewPlugin } from "@codemirror/view";
import { InkLayer, registerInk } from "./editor";
import type { InkHost } from "./host";
import { paletteFor, toolForPointer } from "./input";
import { registerReading } from "./reading";
import { applyLineEdit, approveEdit, drawRound, reviewState, type ReviewState } from "./review";
import {
	HIGHLIGHTER_COLORS,
	InkbackSettingTab,
	PEN_COLORS,
	normalizeSettings,
	type ActiveTool,
	type EarlierRounds,
	type InkTool,
	type InkbackSettings,
} from "./settings";
import { InkStore } from "./store";
import { Toolbar, type ToolbarHost } from "./toolbar";

const ROUND_ORDER: EarlierRounds[] = ["dim", "hide", "show"];

export default class InkbackPlugin extends Plugin implements InkHost, ToolbarHost {
	declare settings: InkbackSettings;
	store!: InkStore;
	private activeTool: ActiveTool = "text";
	private lastDrawTool: "pen" | "highlighter" = "pen";
	private inkPlugin!: ViewPlugin<InkLayer>;
	private readonly toolbars = new Map<MarkdownView, Toolbar>();

	async onload(): Promise<void> {
		this.settings = normalizeSettings(await this.loadData());
		this.activeTool = Platform.isMobile ? "pen" : "text";
		activeDocument.body.toggleClass("inkback-drawing", this.activeTool !== "text");
		this.store = new InkStore(
			this.app,
			() => this.settings.inkFolder,
			() => this.settings.saveDelayMs,
		);

		const ink = registerInk(this);
		this.inkPlugin = ink.plugin;
		this.registerEditorExtension(ink.extension);
		this.register(registerReading(this, (pp) => this.registerMarkdownPostProcessor(pp)));

		const { vault, workspace, metadataCache } = this.app;
		this.registerEvent(vault.on("modify", (f) => void this.store.onChange(f)));
		this.registerEvent(vault.on("create", (f) => void this.store.onChange(f)));
		this.registerEvent(vault.on("delete", (f) => this.store.onDelete(f)));
		this.registerEvent(vault.on("rename", (f, old) => void this.store.onRename(f, old)));
		this.registerEvent(
			metadataCache.on("changed", (file) => {
				this.store.peek(file.path)?.redraw();
			}),
		);
		this.registerEvent(workspace.on("layout-change", () => this.syncToolbars()));
		this.registerEvent(workspace.on("active-leaf-change", () => this.syncToolbars()));
		this.registerEvent(workspace.on("file-open", () => this.refreshLayers()));
		workspace.onLayoutReady(() => this.syncToolbars());

		this.addCommands();
		this.addSettingTab(new InkbackSettingTab(this.app, this));
	}

	onunload(): void {
		activeDocument.body.removeClass("inkback-drawing");
		void this.store.flushAll();
		for (const t of this.toolbars.values()) t.destroy();
		this.toolbars.clear();
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.redrawAll();
		this.syncToolbars();
	}

	// -- InkHost ------------------------------------------------------------------------------

	toolFor(e: PointerEvent): InkTool | null {
		return toolForPointer(e, this.activeTool, this.settings.fingerDraws);
	}

	inkEnabled(): boolean {
		return this.activeTool !== "text";
	}

	reviewFor(notePath: string): ReviewState {
		const file = this.app.vault.getFileByPath(notePath);
		const fm = file ? this.app.metadataCache.getFileCache(file)?.frontmatter : undefined;
		return reviewState(fm);
	}

	afterSpaceInserted(): void {
		this.setTool(this.lastDrawTool);
	}

	// -- ToolbarHost --------------------------------------------------------------------------

	tool(): ActiveTool {
		return this.activeTool;
	}

	setTool(t: ActiveTool): void {
		this.activeTool = t;
		if (t === "pen" || t === "highlighter") this.lastDrawTool = t;
		activeDocument.body.toggleClass("inkback-drawing", t !== "text");
		for (const tb of this.toolbars.values()) tb.sync();
	}

	color(): { value: string; name: string } {
		if (this.isHighlighting()) {
			return HIGHLIGHTER_COLORS.find((c) => c.value === this.settings.highlighterColor) ?? HIGHLIGHTER_COLORS[0];
		}
		return PEN_COLORS.find((c) => c.value === this.settings.penColor) ?? PEN_COLORS[0];
	}

	setColor(value: string): void {
		if (this.isHighlighting()) this.settings.highlighterColor = value;
		else this.settings.penColor = value;
		void this.saveData(this.settings);
		for (const tb of this.toolbars.values()) tb.sync();
	}

	palette(): "pen" | "highlighter" {
		return paletteFor(this.activeTool, this.lastDrawTool);
	}

	private isHighlighting(): boolean {
		return this.palette() === "highlighter";
	}

	earlierRounds(): EarlierRounds {
		return this.settings.earlierRounds;
	}

	cycleEarlierRounds(): void {
		const i = ROUND_ORDER.indexOf(this.settings.earlierRounds);
		this.settings.earlierRounds = ROUND_ORDER[(i + 1) % ROUND_ORDER.length];
		void this.saveSettings();
	}

	undo(view: MarkdownView): void {
		if (view.file) this.store.get(view.file.path).undo();
	}

	redo(view: MarkdownView): void {
		if (view.file) this.store.get(view.file.path).redo();
	}

	/** Write the sidecar now and stamp the round, so the agent does not wait on the save delay. */
	async send(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file) return false;
		const doc = this.store.get(file.path);
		await this.store.load(doc);
		if (doc.ink.strokes.length === 0 && doc.ink.spaces.length === 0) {
			// Erasing the last stroke is still a change to save.
			if (this.store.isPending(doc)) await this.store.flush(doc);
			new Notice("No ink on this note yet.");
			return false;
		}
		doc.setReview({ round: drawRound(this.reviewFor(file.path)), submittedAt: new Date().toISOString() });
		await this.store.flush(doc);
		return true;
	}

	/** Tick the approve box (or add it). One character changes, so no ink moves. */
	async approve(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file) return false;
		const doc = this.store.peek(file.path);
		if (doc && this.store.isPending(doc)) await this.store.flush(doc);
		if (view.getMode() === "source") {
			const ed = view.editor;
			const edit = approveEdit(ed.getValue().split("\n"));
			if (!edit) {
				new Notice("Already approved.");
				return true;
			}
			ed.replaceRange(edit.insert, { line: edit.line, ch: edit.ch }, { line: edit.line, ch: edit.ch + edit.deleteCount });
			return true;
		}
		let already = false;
		await this.app.vault.process(file, (text) => {
			const edit = approveEdit(text.split("\n"));
			if (!edit) {
				already = true;
				return text;
			}
			return applyLineEdit(text, edit);
		});
		if (already) new Notice("Already approved.");
		return true;
	}

	// -- views --------------------------------------------------------------------------------

	private markdownViews(): MarkdownView[] {
		const out: MarkdownView[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) out.push(leaf.view);
		});
		return out;
	}

	private layerFor(view: MarkdownView): InkLayer | null {
		const cm = (view.editor as unknown as { cm?: EditorView }).cm;
		return cm?.plugin(this.inkPlugin) ?? null;
	}

	private refreshLayers(): void {
		for (const v of this.markdownViews()) this.layerFor(v)?.refreshFile();
	}

	private redrawAll(): void {
		for (const d of this.store.all()) d.redraw();
	}

	private syncToolbars(): void {
		const views = new Set(this.markdownViews());
		for (const [v, tb] of this.toolbars) {
			if (!views.has(v) || !this.settings.showToolbar) {
				tb.destroy();
				this.toolbars.delete(v);
			}
		}
		if (!this.settings.showToolbar) return;
		for (const v of views) if (!this.toolbars.has(v)) this.toolbars.set(v, new Toolbar(v, this));
	}

	private activeView(): MarkdownView | null {
		return this.app.workspace.getActiveViewOfType(MarkdownView);
	}

	private addCommands(): void {
		const withView = (fn: (v: MarkdownView) => void) => (checking: boolean) => {
			const v = this.activeView();
			if (!v?.file) return false;
			if (!checking) fn(v);
			return true;
		};
		this.addCommand({ id: "send", name: "Send ink to agent", checkCallback: withView((v) => void this.send(v).then((ok) => ok && new Notice("Ink sent."))) });
		this.addCommand({ id: "approve", name: "Approve and go forward", checkCallback: withView((v) => void this.approve(v)) });
		this.addCommand({ id: "cycle-earlier-rounds", name: "Show, dim or hide earlier rounds", callback: () => this.cycleEarlierRounds() });
		this.addCommand({ id: "undo", name: "Undo ink", checkCallback: withView((v) => this.undo(v)) });
		this.addCommand({ id: "redo", name: "Redo ink", checkCallback: withView((v) => this.redo(v)) });
		const tools: [ActiveTool, string][] = [
			["pen", "Use pen"],
			["highlighter", "Use highlighter"],
			["eraser", "Use eraser"],
			["text", "Stop drawing"],
		];
		for (const [t, name] of tools) this.addCommand({ id: `tool-${t}`, name, callback: () => this.setTool(t) });
		this.addCommand({
			id: "insert-space",
			name: "Add drawing space below cursor",
			checkCallback: withView((v) => this.layerFor(v)?.insertSpaceAtCursor()),
		});
		this.addCommand({
			id: "toggle-toolbar",
			name: "Show or hide toolbar",
			callback: () => {
				this.settings.showToolbar = !this.settings.showToolbar;
				void this.saveSettings();
			},
		});
	}
}
