/** The few runtime values src/store.ts takes from obsidian, for tests. */
export class TAbstractFile {
	constructor(public path: string) {}
}
export class TFile extends TAbstractFile {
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
export function normalizePath(p: string): string {
	return p.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

/** An in-memory vault with the calls the store makes. */
export class FakeVault {
	files = new Map<string, string>();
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
	createFolder(): Promise<void> {
		return Promise.resolve();
	}
}
