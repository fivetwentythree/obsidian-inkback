import { App, Platform, PluginSettingTab, Setting, type SettingDefinitionItem } from "obsidian";
import type InkbackPlugin from "./main";
import { sanitizeFolder } from "./model";

export const DEFAULT_INK_FOLDER = "Attachments/Ink";

export type EarlierRounds = "show" | "dim" | "hide";
export type InkTool = "pen" | "highlighter" | "eraser" | "space";
export type ActiveTool = InkTool | "text";

/** Okabe-Ito colours: distinct in lightness as well as hue, each with a name shown beside it. */
export const PEN_COLORS: { value: string; name: string }[] = [
	{ value: "ink", name: "Ink" },
	{ value: "#0072B2", name: "Blue" },
	{ value: "#D55E00", name: "Vermilion" },
	{ value: "#009E73", name: "Green" },
	{ value: "#CC79A7", name: "Purple" },
];
export const HIGHLIGHTER_COLORS: { value: string; name: string }[] = [
	{ value: "#F0E442", name: "Yellow" },
	{ value: "#56B4E9", name: "Sky" },
	{ value: "#E69F00", name: "Orange" },
	{ value: "#CC79A7", name: "Pink" },
];

export interface InkbackSettings {
	inkFolder: string;
	showToolbar: boolean;
	fingerDraws: boolean;
	earlierRounds: EarlierRounds;
	penColor: string;
	penSize: number;
	highlighterColor: string;
	highlighterSize: number;
	saveDelayMs: number;
}

export const DEFAULT_SETTINGS: InkbackSettings = {
	inkFolder: DEFAULT_INK_FOLDER,
	showToolbar: true,
	fingerDraws: false,
	earlierRounds: "dim",
	penColor: "ink",
	penSize: 2.4,
	highlighterColor: "#F0E442",
	highlighterSize: 14,
	saveDelayMs: 1200,
};

export function normalizeSettings(raw: unknown): InkbackSettings {
	const s: InkbackSettings = { ...DEFAULT_SETTINGS, ...(typeof raw === "object" && raw !== null ? (raw as Partial<InkbackSettings>) : {}) };
	s.inkFolder = sanitizeFolder(s.inkFolder, DEFAULT_INK_FOLDER);
	if (!["show", "dim", "hide"].includes(s.earlierRounds)) s.earlierRounds = "dim";
	const num = (v: unknown, d: number, lo: number, hi: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
	s.penSize = num(s.penSize, DEFAULT_SETTINGS.penSize, 0.5, 12);
	s.highlighterSize = num(s.highlighterSize, DEFAULT_SETTINGS.highlighterSize, 4, 40);
	s.saveDelayMs = num(s.saveDelayMs, DEFAULT_SETTINGS.saveDelayMs, 200, 10000);
	return s;
}

export class InkbackSettingTab extends PluginSettingTab {
	constructor(app: App, private readonly plugin: InkbackPlugin) {
		super(app, plugin);
	}

	/** Obsidian 1.13 and later render these, and list them in settings search. */
	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{ name: "Ink folder", desc: "Sidecar files go here, one per note. Must not start with a dot, or sync skips it.", control: { type: "folder", key: "inkFolder", placeholder: DEFAULT_INK_FOLDER } },
			{ name: "Show toolbar", control: { type: "toggle", key: "showToolbar" } },
			{
				name: "Draw with finger",
				desc: Platform.isMobile ? "Off: only the pencil draws and fingers scroll." : "Applies on touch screens.",
				control: { type: "toggle", key: "fingerDraws" },
			},
			{
				name: "Earlier rounds",
				desc: "Ink from review rounds already sent.",
				control: { type: "dropdown", key: "earlierRounds", options: { show: "Show", dim: "Dim", hide: "Hide" } },
			},
			{ name: "Pen width", control: { type: "slider", key: "penSize", min: 1, max: 8, step: 0.2 } },
			{ name: "Highlighter width", control: { type: "slider", key: "highlighterSize", min: 6, max: 32, step: 1 } },
			{
				name: "Save delay",
				desc: "Milliseconds after the last stroke before the sidecar is written. Send writes at once.",
				control: { type: "number", key: "saveDelayMs", min: 200, max: 10000, step: 100 },
			},
		];
	}

	getControlValue(key: string): unknown {
		return (this.plugin.settings as unknown as Record<string, unknown>)[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const next = normalizeSettings({ ...this.plugin.settings, [key]: value });
		Object.assign(this.plugin.settings, next);
		await this.plugin.saveSettings();
	}

	/** Fallback for Obsidian before 1.13. */
	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;

		new Setting(containerEl)
			.setName("Ink folder")
			.setDesc("Sidecar files go here, one per note. Must not start with a dot, or sync skips it.")
			.addText((t) =>
				t.setPlaceholder(DEFAULT_INK_FOLDER).setValue(s.inkFolder).onChange(async (v) => {
					s.inkFolder = sanitizeFolder(v, DEFAULT_INK_FOLDER);
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Show toolbar")
			.addToggle((t) =>
				t.setValue(s.showToolbar).onChange(async (v) => {
					s.showToolbar = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Draw with finger")
			.setDesc(Platform.isMobile ? "Off: only the pencil draws and fingers scroll." : "Applies on touch screens.")
			.addToggle((t) =>
				t.setValue(s.fingerDraws).onChange(async (v) => {
					s.fingerDraws = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Earlier rounds")
			.setDesc("Ink from review rounds already sent.")
			.addDropdown((d) =>
				d
					.addOptions({ show: "Show", dim: "Dim", hide: "Hide" })
					.setValue(s.earlierRounds)
					.onChange(async (v) => {
						s.earlierRounds = v as EarlierRounds;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Pen width")
			.addSlider((sl) =>
				sl.setLimits(1, 8, 0.2).setValue(s.penSize).onChange(async (v) => {
					s.penSize = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Highlighter width")
			.addSlider((sl) =>
				sl.setLimits(6, 32, 1).setValue(s.highlighterSize).onChange(async (v) => {
					s.highlighterSize = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Save delay")
			.setDesc("Milliseconds after the last stroke before the sidecar is written. Send writes at once.")
			.addText((t) =>
				t.setValue(String(s.saveDelayMs)).onChange(async (v) => {
					const n = Number(v);
					if (Number.isFinite(n)) {
						s.saveDelayMs = Math.min(10000, Math.max(200, n));
						await this.plugin.saveSettings();
					}
				}),
			);
	}
}
