/**
 * Sidecar store: one InkDoc per note, loaded on first use and shared by every view of the note.
 *
 * Writes go through `Vault.process`, so the read-merge-write is atomic: if the file on disk is not
 * the text this plugin last read or wrote (inkback re-anchored it, or another device synced), the
 * disk version is merged in first (see merge.ts) and nothing drawn here is lost. Changes that
 * arrive while the note is open are merged the same way on the vault's modify event.
 */
import { App, Notice, TAbstractFile, TFile, normalizePath } from "obsidian";
import { mergeInk } from "./merge";
import { InkFile, ReviewMeta, Space, Stroke, emptyInk, noteForSidecar, parseInk, serializeInk, sidecarPath } from "./model";

/** load: first read. local: drawn here. remote: merged from disk. view: only the display changed (round, settings). */
export type ChangeReason = "load" | "local" | "remote" | "view";

/** A view that owns line positions for a doc: it rewrites anchors from them before a save. */
export interface AnchorOwner {
	refreshAnchors(doc: InkDoc): void;
	contentWidth(): number;
}

interface Action {
	addStrokes: Stroke[];
	removeStrokes: Stroke[];
	addSpaces: Space[];
	removeSpaces: Space[];
}

const isEmpty = (ink: InkFile): boolean => ink.strokes.length === 0 && ink.spaces.length === 0 && !ink.review;

export class InkDoc {
	ink: InkFile = emptyInk();
	/** The file as last read or written, for merges. */
	base: InkFile = emptyInk();
	/** Text last read or written; a modify event with this text is our own write. */
	lastText: string | null = null;
	loaded = false;
	loading: Promise<void> | null = null;
	owner: AnchorOwner | null = null;
	readonly owners = new Set<AnchorOwner>();
	/** Bumped on every change; views compare it to skip redundant renders. */
	version = 0;
	lastSavedAt = 0;
	private undoStack: Action[] = [];
	private redoStack: Action[] = [];
	private readonly listeners = new Set<(r: ChangeReason) => void>();

	constructor(readonly store: InkStore, public notePath: string) {}

	get sidecar(): string {
		return this.store.sidecarFor(this.notePath);
	}

	subscribe(fn: (r: ChangeReason) => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	emit(r: ChangeReason): void {
		this.version++;
		for (const fn of [...this.listeners]) fn(r);
	}

	/** Redraw every view of this doc without touching its ink. */
	redraw(): void {
		this.emit("view");
	}

	attach(owner: AnchorOwner): void {
		this.owners.add(owner);
		this.owner ??= owner;
	}

	detach(owner: AnchorOwner): void {
		this.owners.delete(owner);
		if (this.owner === owner) this.owner = this.owners.values().next().value ?? null;
	}

	/** The view the user last drew or typed in owns the anchors. */
	claim(owner: AnchorOwner): void {
		this.owners.add(owner);
		this.owner = owner;
	}

	canUndo(): boolean {
		return this.undoStack.length > 0;
	}

	canRedo(): boolean {
		return this.redoStack.length > 0;
	}

	addStrokes(strokes: Stroke[]): void {
		if (strokes.length) this.apply({ addStrokes: strokes, removeStrokes: [], addSpaces: [], removeSpaces: [] });
	}

	eraseStrokes(ids: ReadonlySet<string>): void {
		const removed = this.ink.strokes.filter((s) => ids.has(s.id));
		if (removed.length) this.apply({ addStrokes: [], removeStrokes: removed, addSpaces: [], removeSpaces: [] });
	}

	addSpace(space: Space): void {
		this.apply({ addStrokes: [], removeStrokes: [], addSpaces: [space], removeSpaces: [] });
	}

	/** Remove a space and the ink drawn in it, as one undo step. */
	removeSpace(id: string): void {
		const sp = this.ink.spaces.find((s) => s.id === id);
		if (!sp) return;
		const inside = this.ink.strokes.filter((s) => s.space === id);
		this.apply({ addStrokes: [], removeStrokes: inside, addSpaces: [], removeSpaces: [sp] });
	}

	resizeSpace(id: string, height: number): void {
		const sp = this.ink.spaces.find((s) => s.id === id);
		if (!sp || sp.height === height) return;
		sp.height = height;
		this.emit("local");
		this.store.scheduleSave(this);
	}

	setReview(review: ReviewMeta): void {
		this.ink.review = { ...this.ink.review, ...review };
		this.emit("local");
	}

	undo(): void {
		const a = this.undoStack.pop();
		if (!a) return;
		this.run({ addStrokes: a.removeStrokes, removeStrokes: a.addStrokes, addSpaces: a.removeSpaces, removeSpaces: a.addSpaces });
		this.redoStack.push(a);
		this.changed();
	}

	redo(): void {
		const a = this.redoStack.pop();
		if (!a) return;
		this.run(a);
		this.undoStack.push(a);
		this.changed();
	}

	private apply(a: Action): void {
		this.run(a);
		this.undoStack.push(a);
		if (this.undoStack.length > 200) this.undoStack.shift();
		this.redoStack = [];
		this.changed();
	}

	/** Id-based, so undo still works after a merge rewrote anchors. */
	private run(a: Action): void {
		const rmS = new Set(a.removeStrokes.map((s) => s.id));
		const rmP = new Set(a.removeSpaces.map((s) => s.id));
		const haveS = new Set(this.ink.strokes.map((s) => s.id));
		const haveP = new Set(this.ink.spaces.map((s) => s.id));
		this.ink.strokes = this.ink.strokes.filter((s) => !rmS.has(s.id)).concat(a.addStrokes.filter((s) => !haveS.has(s.id) || rmS.has(s.id)));
		this.ink.spaces = this.ink.spaces.filter((s) => !rmP.has(s.id)).concat(a.addSpaces.filter((s) => !haveP.has(s.id) || rmP.has(s.id)));
	}

	private changed(): void {
		this.emit("local");
		this.store.scheduleSave(this);
	}
}

export class InkStore {
	private readonly docs = new Map<string, InkDoc>();
	private readonly timers = new Map<InkDoc, number>();

	constructor(
		private readonly app: App,
		private readonly folder: () => string,
		private readonly delay: () => number,
	) {}

	sidecarFor(notePath: string): string {
		return normalizePath(sidecarPath(notePath, this.folder()));
	}

	get(notePath: string): InkDoc {
		let doc = this.docs.get(notePath);
		if (!doc) {
			doc = new InkDoc(this, notePath);
			this.docs.set(notePath, doc);
			void this.load(doc);
		}
		return doc;
	}

	peek(notePath: string): InkDoc | undefined {
		return this.docs.get(notePath);
	}

	all(): InkDoc[] {
		return [...this.docs.values()];
	}

	load(doc: InkDoc): Promise<void> {
		doc.loading ??= (async () => {
			const file = this.app.vault.getFileByPath(doc.sidecar);
			const text = file ? await this.app.vault.read(file) : null;
			const ink = parseInk(text);
			if (!ink.malformed) {
				doc.ink = ink;
				doc.base = parseInk(text);
			}
			// A damaged file is never "what we last saw", so the first save backs it up before writing.
			doc.lastText = ink.malformed ? null : text;
			doc.loaded = true;
			doc.emit("load");
		})();
		return doc.loading;
	}

	scheduleSave(doc: InkDoc): void {
		const t = this.timers.get(doc);
		if (t !== undefined) window.clearTimeout(t);
		this.timers.set(doc, window.setTimeout(() => void this.flush(doc), this.delay()));
	}

	isPending(doc: InkDoc): boolean {
		return this.timers.has(doc);
	}

	async flush(doc: InkDoc): Promise<void> {
		const t = this.timers.get(doc);
		if (t !== undefined) window.clearTimeout(t);
		this.timers.delete(doc);
		if (!doc.loaded) await this.load(doc);
		doc.owner?.refreshAnchors(doc);
		const w = doc.owner?.contentWidth() ?? 0;
		if (w > 0) doc.ink.contentWidth = w;
		const path = doc.sidecar;
		const file = this.app.vault.getFileByPath(path);
		if (!file) {
			if (isEmpty(doc.ink)) return;
			await this.ensureFolder(path);
			const text = serializeInk(doc.ink);
			doc.lastText = text;
			doc.base = parseInk(text);
			await this.app.vault.create(path, text);
			doc.lastSavedAt = Date.now();
			return;
		}
		let backup: string | null = null;
		let merged = false;
		await this.app.vault.process(file, (cur) => {
			if (cur !== doc.lastText && cur.trim() !== "") {
				const remote = parseInk(cur);
				if (remote.malformed) backup = cur;
				else {
					doc.ink = mergeInk(doc.base, doc.ink, remote).ink;
					merged = true;
				}
			}
			const text = serializeInk(doc.ink);
			doc.lastText = text;
			doc.base = parseInk(text);
			return text;
		});
		doc.lastSavedAt = Date.now();
		if (backup !== null) await this.writeBackup(path, backup);
		if (merged) doc.emit("remote");
	}

	async flushAll(): Promise<void> {
		await Promise.all([...this.timers.keys()].map((d) => this.flush(d)));
	}

	/** A vault file was created or modified: reload the doc it is the sidecar of. */
	async onChange(file: TAbstractFile): Promise<void> {
		if (!(file instanceof TFile) || file.extension !== "json") return;
		const note = noteForSidecar(file.path, this.folder());
		const doc = note === null ? undefined : this.docs.get(note);
		if (!doc || !doc.loaded) return;
		const text = await this.app.vault.read(file);
		// An empty sidecar is a write still in flight (Sync creates the file, then fills it): wait for it.
		if (text === doc.lastText || text.trim() === "") return;
		const remote = parseInk(text);
		if (remote.malformed) return;
		doc.owner?.refreshAnchors(doc);
		const m = mergeInk(doc.base, doc.ink, remote);
		doc.ink = m.ink;
		doc.base = remote;
		doc.lastText = text;
		doc.emit("remote");
		if (m.dirty) this.scheduleSave(doc);
	}

	/** The sidecar went away (inkback archives it on approval): keep only ink drawn since. */
	onDelete(file: TAbstractFile): void {
		const note = noteForSidecar(file.path, this.folder());
		const doc = note === null ? undefined : this.docs.get(note);
		if (!doc || !doc.loaded) return;
		const m = mergeInk(doc.base, doc.ink, emptyInk());
		doc.ink = m.ink;
		doc.base = emptyInk();
		doc.lastText = null;
		doc.emit("remote");
		if (m.dirty) this.scheduleSave(doc);
	}

	/** A note was renamed: its sidecar follows it. */
	async onRename(file: TAbstractFile, oldPath: string): Promise<void> {
		if (!(file instanceof TFile) || file.extension !== "md") return;
		const doc = this.docs.get(oldPath);
		if (doc) {
			await this.flush(doc);
			this.docs.delete(oldPath);
			doc.notePath = file.path;
			this.docs.set(file.path, doc);
		}
		const from = this.app.vault.getFileByPath(this.sidecarFor(oldPath));
		const to = this.sidecarFor(file.path);
		if (!from || this.app.vault.getAbstractFileByPath(to)) return;
		await this.ensureFolder(to);
		await this.app.vault.rename(from, to);
	}

	private async ensureFolder(filePath: string): Promise<void> {
		const parts = filePath.split("/").slice(0, -1);
		let cur = "";
		for (const p of parts) {
			cur = cur ? `${cur}/${p}` : p;
			if (!this.app.vault.getAbstractFileByPath(cur)) {
				try {
					await this.app.vault.createFolder(cur);
				} catch {
					// created by a concurrent save
				}
			}
		}
	}

	private async writeBackup(path: string, text: string): Promise<void> {
		const bak = `${path}.bak`;
		const f = this.app.vault.getFileByPath(bak);
		if (f) await this.app.vault.modify(f, text);
		else await this.app.vault.create(bak, text);
		new Notice("Ink file was damaged. A copy was saved as .bak.");
	}
}
