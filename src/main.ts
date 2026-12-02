import { App, MarkdownView, Modal, Notice, Platform, Plugin, Setting } from "obsidian";
import type { StateField } from "@codemirror/state";
import type { EditorView, ViewPlugin } from "@codemirror/view";
import { InkLayer, registerInk, setInputLocked } from "./editor";
import type { InkHost } from "./host";
import { locksEditorInput, paletteFor, toolForPointer } from "./input";
import { DELIVERY_LABEL, applyTextChanges, buildUnboxedReplyPatch, sha256Hex, type DeliveryView } from "./protocol";
import { registerReading } from "./reading";
import { applyLineEdit, approveEdit, reviewState, upsertFrontmatterField, type ReviewState } from "./review";
import { SessionController } from "./session";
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

class AuthorizeActionModal extends Modal {
	private scopeSummary = "Implement the agreed approach and run relevant checks.";
	private resolved = false;

	constructor(
		app: App,
		private readonly noteHash: string,
		private readonly onConfirm: (scope: string | null) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		this.titleEl.setText("Authorize agent action");
		contentEl.createEl("p", {
			text: "Discussion rounds never modify code. Confirm the exact scope to authorize against this note revision.",
		});
		contentEl.createEl("p", {
			cls: "inkback-auth-hash",
			text: `Revision digest: ${this.noteHash.slice(0, 12)}`,
		});
		new Setting(contentEl).setName("Authorized scope").addText((t) => {
			t.setValue(this.scopeSummary).onChange((v) => {
				this.scopeSummary = v.trim();
			});
		});
		const actions = contentEl.createDiv({ cls: "inkback-auth-actions" });
		const cancel = actions.createEl("button", { text: "Cancel", attr: { type: "button" } });
		cancel.addEventListener("click", () => this.finish(null));
		const ok = actions.createEl("button", { text: "Authorize", cls: "mod-cta", attr: { type: "button" } });
		ok.addEventListener("click", () => this.finish(this.scopeSummary || "Implement the agreed approach."));
	}

	onClose(): void {
		if (!this.resolved) this.onConfirm(null);
		this.contentEl.empty();
	}

	private finish(scope: string | null): void {
		if (this.resolved) return;
		this.resolved = true;
		this.close();
		this.onConfirm(scope);
	}
}

export default class InkbackPlugin extends Plugin implements InkHost, ToolbarHost {
	readonly replyFormatVersion = 4;
	declare settings: InkbackSettings;
	store!: InkStore;
	sessions?: SessionController;
	private activeTool: ActiveTool = "text";
	private lastDrawTool: "pen" | "highlighter" = "pen";
	private inkPlugin!: ViewPlugin<InkLayer>;
	private inputLockField!: StateField<boolean>;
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
		this.sessions = new SessionController(
			this.app,
			this.store,
			() => this.settings.inkFolder,
			(p) => this.reviewFor(p),
		);
		this.register(
			this.sessions.subscribe((notePath) => {
				this.store.peek(notePath)?.redraw();
				this.syncToolbars();
			}),
		);

		const ink = registerInk(this);
		this.inkPlugin = ink.plugin;
		this.inputLockField = ink.inputLockField;
		this.registerEditorExtension(ink.extension);
		this.register(registerReading(this, (pp) => this.registerMarkdownPostProcessor(pp)));

		const { vault, workspace, metadataCache } = this.app;
		this.registerEvent(
			vault.on("modify", (f) => {
				void this.store.onChange(f);
				void this.sessions?.onProtocolFile(f);
			}),
		);
		this.registerEvent(
			vault.on("create", (f) => {
				void this.store.onChange(f);
				void this.sessions?.onProtocolFile(f);
			}),
		);
		this.registerEvent(vault.on("delete", (f) => void this.store.onDelete(f)));
		this.registerEvent(
			vault.on("rename", (f, old) => {
				void this.store.onRename(f, old);
				void this.sessions?.onNoteRename(f, old);
			}),
		);
		this.registerEvent(
			metadataCache.on("changed", (file) => {
				this.store.peek(file.path)?.redraw();
				this.syncToolbars();
			}),
		);
		this.registerEvent(
			workspace.on("layout-change", () => {
				this.syncToolbars();
				this.syncInputLocks();
			}),
		);
		this.registerEvent(
			workspace.on("active-leaf-change", () => {
				this.syncToolbars();
				this.syncInputLocks();
			}),
		);
		this.registerEvent(workspace.on("file-open", () => this.refreshLayers()));
		workspace.onLayoutReady(() => {
			void this.sessions?.hydrate().then(() => this.syncToolbars());
			this.syncToolbars();
			this.syncInputLocks();
		});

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

	locksEditorInput(): boolean {
		return locksEditorInput(this.activeTool, Platform.isMobile);
	}

	reviewFor(notePath: string): ReviewState {
		const file = this.app.vault.getFileByPath(notePath);
		const fm = file ? this.app.metadataCache.getFileCache(file)?.frontmatter : undefined;
		return reviewState(fm);
	}

	draftRoundFor(notePath: string): number {
		if (this.sessions) return this.sessions.draftRoundFor(notePath);
		return this.reviewFor(notePath).round + 1;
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
		this.syncInputLocks(true);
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

	deliveryFor(view: MarkdownView): DeliveryView {
		const file = view.file;
		if (!file || !this.sessions) return { status: "idle", label: DELIVERY_LABEL.idle, canRetry: false };
		const text = view.getMode() === "source" && view.editor ? view.editor.getValue() : undefined;
		return this.sessions.deliveryState(file.path, text);
	}

	async onStatusClick(view: MarkdownView): Promise<void> {
		const dv = this.deliveryFor(view);
		if (dv.status === "reply_ready") {
			await this.applyReply(view);
			return;
		}
		if (dv.status === "failed" && dv.canRetry) {
			await this.retrySubmission(view);
			return;
		}
		new Notice(dv.detail ? `${dv.label}: ${dv.detail}` : dv.label);
	}

	/** Freeze and submit the current discussion round (supports ink, typed text, or both). */
	async send(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file) return false;
		const doc = this.store.get(file.path);
		if (!this.sessions) {
			const res = await this.store.send(
				doc,
				this.reviewFor(file.path),
				view.getMode() === "source" ? () => view.save() : undefined,
			);
			if (res === "empty") {
				new Notice("No ink on this note yet.");
				return false;
			}
			if (res === "no-new-ink") {
				new Notice("No new ink for this round yet.");
				return false;
			}
			return true;
		}
		const res = await this.sessions.submitRound({
			notePath: file.path,
			doc,
			intent: { kind: "discuss" },
			readNoteText: () => this.readViewText(view),
			saveNote: view.getMode() === "source" ? () => view.save() : undefined,
			writeNoteFrontmatter: (nextText) => this.replaceViewText(view, nextText),
		});
		if (!res.ok) {
			new Notice("No new ink or text changes for this round yet.");
			return false;
		}
		this.syncToolbars();
		return true;
	}

	/**
	 * Explicit non-handwritten execution authorization bound to the current note revision hash.
	 * Falls back to legacy approve checkbox when no session controller is active.
	 */
	async approve(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file) return false;
		if (!this.sessions) return this.tickLegacyApprove(view);
		if (view.getMode() === "source") await view.save();
		const text = (await this.readViewText(view)).replace(/\r\n?/g, "\n");
		const hash = sha256Hex(text);
		const scope = await new Promise<string | null>((resolve) => {
			new AuthorizeActionModal(this.app, hash, resolve).open();
		});
		if (!scope) return false;
		const doc = this.store.get(file.path);
		const res = await this.sessions.submitRound({
			notePath: file.path,
			doc,
			intent: { kind: "authorize", approvedNoteHash: hash, scopeSummary: scope },
			readNoteText: () => this.readViewText(view),
			saveNote: view.getMode() === "source" ? () => view.save() : undefined,
			writeNoteFrontmatter: (nextText) => this.replaceViewText(view, nextText),
		});
		if (!res.ok) {
			new Notice(res.reason === "stale-authorization" ? "Note changed before authorization; review and try again." : "Could not submit authorization.");
			return false;
		}
		this.syncToolbars();
		new Notice("Action authorized and queued for the agent.");
		return true;
	}

	async applyReply(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file || !this.sessions) return false;
		const layer = this.layerFor(view);
		const res = await this.sessions.applyReadyReply({
			notePath: file.path,
			isBusy: () => layer?.isBusy(0) ?? false,
			getNoteText: () => this.readViewText(view),
			applyTransaction: layer
				? async (changes) => {
						const ok = layer.applyReplyChanges(changes);
						if (!ok) return false;
						if (view.getMode() === "source") {
							const updated = upsertFrontmatterField(view.editor.getValue(), "review_round", this.deliveryFor(view).pendingReply?.round ?? 1);
							if (updated !== view.editor.getValue()) await this.replaceViewText(view, updated);
							await view.save();
						}
						return true;
					}
				: undefined,
			writeClosedNote: (nextText) => this.app.vault.modify(file, nextText),
		});
		if (!res.applied) {
			if (res.reason === "busy") new Notice("Finish your stroke before applying the reply.");
			else new Notice("No ready reply for this note.");
			return false;
		}
		this.syncToolbars();
		new Notice(`Applied round ${res.reply?.round ?? ""} reply.`.trim());
		return true;
	}

	async unboxReplies(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file) return false;
		const text = await this.readViewText(view);
		const changes = buildUnboxedReplyPatch(text, this.sessions?.repliesForNote(file.path));
		if (changes.length === 0) {
			new Notice("No boxed agent replies in this note.");
			return false;
		}
		const layer = this.layerFor(view);
		if (layer) {
			if (!layer.applyReplyChanges(changes)) {
				new Notice("Finish your stroke before converting the replies.");
				return false;
			}
			await view.save();
			const doc = this.store.peek(file.path);
			if (doc) await this.store.flush(doc);
		} else {
			await this.app.vault.modify(file, applyTextChanges(text, changes));
		}
		new Notice("Agent replies now use normal note text.");
		return true;
	}

	async retrySubmission(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file || !this.sessions) return false;
		const doc = this.store.get(file.path);
		const res = await this.sessions.retryFailed({
			notePath: file.path,
			doc,
			readNoteText: () => this.readViewText(view),
			saveNote: view.getMode() === "source" ? () => view.save() : undefined,
		});
		if (!res.ok) {
			new Notice("No failed submission to retry.");
			return false;
		}
		this.syncToolbars();
		new Notice("Retried submission.");
		return true;
	}

	async startSession(view: MarkdownView): Promise<boolean> {
		const file = view.file;
		if (!file || !this.sessions) return false;
		if (view.getMode() === "source") await view.save();
		const text = await this.readViewText(view);
		const meta = await this.sessions.ensureBound(file.path, text, (next) => this.replaceViewText(view, next));
		this.syncToolbars();
		new Notice(`Session bound (${meta.sessionId}).`);
		return true;
	}

	private async readViewText(view: MarkdownView): Promise<string> {
		if (view.getMode() === "source" && view.editor) return view.editor.getValue();
		if (view.file) return this.app.vault.read(view.file);
		return "";
	}

	private async replaceViewText(view: MarkdownView, nextText: string): Promise<void> {
		const file = view.file;
		if (!file) return;
		if (view.getMode() === "source" && view.editor) {
			const cur = view.editor.getValue();
			if (cur !== nextText) {
				const lines = cur.split("\n");
				view.editor.replaceRange(nextText, { line: 0, ch: 0 }, { line: lines.length - 1, ch: (lines[lines.length - 1] ?? "").length });
				await view.save();
			}
			return;
		}
		await this.app.vault.modify(file, nextText);
	}

	/** Legacy approve checkbox tick (used when no session controller is bound). */
	private async tickLegacyApprove(view: MarkdownView): Promise<boolean> {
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
			await view.save();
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
		this.syncToolbars();
		this.syncInputLocks();
	}

	private syncInputLocks(blurActive = false): void {
		const locked = this.locksEditorInput();
		for (const v of this.markdownViews()) {
			const cm = (v.editor as unknown as { cm?: EditorView }).cm;
			if (!cm) continue;
			if (cm.state.field(this.inputLockField, false) !== locked) {
				cm.dispatch({ effects: setInputLocked.of(locked) });
			}
			if (locked && blurActive) cm.contentDOM.blur();
		}
		if (locked && blurActive) {
			const active = activeDocument.activeElement;
			if (active && active.instanceOf(HTMLElement) && active.closest(".markdown-source-view")) active.blur();
		}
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
		for (const v of views) {
			let tb = this.toolbars.get(v);
			if (!tb) {
				tb = new Toolbar(v, this);
				this.toolbars.set(v, tb);
			} else {
				tb.sync();
			}
		}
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
		this.addCommand({ id: "start-session", name: "Start or bind agent session", checkCallback: withView((v) => void this.startSession(v)) });
		this.addCommand({ id: "send", name: "Send round to agent", checkCallback: withView((v) => void this.send(v).then((ok) => ok && new Notice("Round queued for agent."))) });
		this.addCommand({ id: "approve", name: "Authorize action on this note", checkCallback: withView((v) => void this.approve(v)) });
		this.addCommand({ id: "apply-reply", name: "Apply ready reply", checkCallback: withView((v) => void this.applyReply(v)) });
		this.addCommand({ id: "unbox-replies", name: "Remove reply boxes and summaries", checkCallback: withView((v) => void this.unboxReplies(v)) });
		this.addCommand({ id: "retry-submission", name: "Retry failed submission", checkCallback: withView((v) => void this.retrySubmission(v)) });
		this.addCommand({ id: "cycle-earlier-rounds", name: "Show, dim or hide earlier rounds", callback: () => this.cycleEarlierRounds() });
		this.addCommand({ id: "undo", name: "Undo ink", checkCallback: withView((v) => this.undo(v)) });
		this.addCommand({ id: "redo", name: "Redo ink", checkCallback: withView((v) => this.redo(v)) });
		this.addCommand({
			id: "anchor-table-ink", name: "Anchor visible table ink to this layout",
			checkCallback: withView(v => {
				const count = this.layerFor(v)?.anchorVisibleTableInk() ?? 0;
				new Notice(count ? `Anchored ${count} table strokes. Open this note on your other device to check alignment.` : "No unanchored table ink found. Run this with the table visible on the device where the ink lines up.");
			}),
		});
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
