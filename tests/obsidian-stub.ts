import { StateField } from "@codemirror/state";

/** Runtime stubs for the Obsidian symbols imported by src/ modules, for Vitest. */
export class TAbstractFile {
	vault = null as never;
	parent = null;
	get name(): string {
		return this.path.split("/").pop() ?? "";
	}
	constructor(public path: string) {}
}

export class TFile extends TAbstractFile {
	stat = { ctime: 0, mtime: 0, size: 0 };
	get basename(): string {
		const n = this.name;
		const i = n.lastIndexOf(".");
		return i > 0 ? n.slice(0, i) : n;
	}
	get extension(): string {
		return this.path.split(".").pop() ?? "";
	}
}

export const notices: string[] = [];
export class Notice {
	constructor(message: string) {
		notices.push(message);
	}
}

export const Platform = { isMobile: false };

export function normalizePath(p: string): string {
	return p.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

export function setIcon(): void {}
export function setTooltip(): void {}

export const editorInfoField = StateField.define<{ file?: TFile | null }>({
	create: () => ({ file: null }),
	update: (v) => v,
});

export class MarkdownRenderChild {
	constructor(public containerEl: HTMLElement) {}
	onload(): void {}
	onunload(): void {}
	unload(): void {
		this.onunload();
	}
	register(): void {}
}

export class MarkdownView {
	file: TFile | null = null;
	contentEl = null as unknown as HTMLElement;
	editor = null as unknown as { getValue(): string; replaceRange(...args: unknown[]): void };
	getMode(): "source" | "preview" {
		return "source";
	}
	save(): Promise<void> {
		return Promise.resolve();
	}
}

export class Modal {
	contentEl = null as unknown as HTMLElement;
	titleEl = null as unknown as HTMLElement;
	constructor(public app: unknown) {}
	open(): void {}
	close(): void {}
	onOpen(): void {}
	onClose(): void {}
}

export class Plugin {
	app: unknown;
	loadData(): Promise<unknown> {
		return Promise.resolve(null);
	}
	saveData(): Promise<void> {
		return Promise.resolve();
	}
	register(): void {}
	registerEvent(): void {}
	registerEditorExtension(): void {}
	registerMarkdownPostProcessor(): void {}
	addCommand(): void {}
	addSettingTab(): void {}
}

export class PluginSettingTab {
	containerEl = null as unknown as HTMLElement;
	constructor(public app: unknown, public plugin: unknown) {}
}

export class Setting {
	constructor(public containerEl: HTMLElement) {}
	setName(): this {
		return this;
	}
	setDesc(): this {
		return this;
	}
	addText(): this {
		return this;
	}
	addToggle(): this {
		return this;
	}
	addDropdown(): this {
		return this;
	}
	addSlider(): this {
		return this;
	}
}

/** An in-memory vault with the calls the store makes. */
export class FakeVault {
	files = new Map<string, string>();
	getFiles(): TFile[] {
		return [...this.files.keys()].map((p) => new TFile(p));
	}
	getFileByPath(p: string): TFile | null {
		return this.files.has(p) ? new TFile(p) : null;
	}
	getAbstractFileByPath(p: string): TAbstractFile | null {
		if (this.files.has(p)) return new TFile(p);
		for (const k of this.files.keys()) if (k.startsWith(`${p}/`)) return new TAbstractFile(p);
		return null;
	}
	read(f: TFile): Promise<string> {
		return Promise.resolve(this.files.get(f.path) ?? "");
	}
	process(f: TFile, fn: (cur: string) => string): Promise<string> {
		const out = fn(this.files.get(f.path) ?? "");
		this.files.set(f.path, out);
		return Promise.resolve(out);
	}
	create(p: string, text: string): Promise<TFile> {
		this.files.set(p, text);
		return Promise.resolve(new TFile(p));
	}
	modify(f: TFile, text: string): Promise<void> {
		this.files.set(f.path, text);
		return Promise.resolve();
	}
	rename(f: TAbstractFile, newPath: string): Promise<void> {
		const text = this.files.get(f.path);
		if (text !== undefined) {
			this.files.delete(f.path);
			this.files.set(newPath, text);
		}
		f.path = newPath;
		return Promise.resolve();
	}
	createFolder(): Promise<void> {
		return Promise.resolve();
	}
}

export interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (v: T) => void;
	reject: (err: unknown) => void;
}

export function deferred<T = void>(): Deferred<T> {
	let resolve!: (v: T) => void;
	let reject!: (err: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/**
 * Deterministic fault-injecting vault for reproducing async races, out-of-order reads,
 * delayed Vault.process, duplicate creates, and transient I/O errors.
 */
export class AsyncFakeVault extends FakeVault {
	readonly log: string[] = [];
	readonly readGates: Deferred[] = [];
	readonly createGates: Deferred[] = [];
	readonly processBeforeReadGates: Deferred[] = [];
	readonly processBeforeWriteGates: Deferred[] = [];
	readonly failReadErrors: Error[] = [];
	readonly failProcessErrors: Error[] = [];
	strictCreate = true;

	override async read(f: TFile): Promise<string> {
		this.log.push(`read:start:${f.path}`);
		const snapshot = this.files.get(f.path) ?? "";
		const gate = this.readGates.shift();
		if (gate) await gate.promise;
		const err = this.failReadErrors.shift();
		if (err) {
			this.log.push(`read:fail:${f.path}`);
			throw err;
		}
		this.log.push(`read:end:${f.path}`);
		return snapshot;
	}

	override async create(p: string, text: string): Promise<TFile> {
		this.log.push(`create:start:${p}`);
		const gate = this.createGates.shift();
		if (gate) await gate.promise;
		if (this.strictCreate && this.files.has(p)) {
			this.log.push(`create:exists:${p}`);
			throw new Error(`File already exists: ${p}`);
		}
		this.files.set(p, text);
		this.log.push(`create:end:${p}`);
		return new TFile(p);
	}

	override async process(f: TFile, fn: (cur: string) => string): Promise<string> {
		this.log.push(`process:start:${f.path}`);
		const before = this.processBeforeReadGates.shift();
		if (before) await before.promise;
		const cur = this.files.get(f.path) ?? "";
		const out = fn(cur);
		const after = this.processBeforeWriteGates.shift();
		if (after) await after.promise;
		const err = this.failProcessErrors.shift();
		if (err) {
			this.log.push(`process:fail:${f.path}`);
			throw err;
		}
		this.files.set(f.path, out);
		this.log.push(`process:end:${f.path}`);
		return out;
	}
}
