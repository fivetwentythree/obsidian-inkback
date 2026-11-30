/**
 * Floating toolbar, one per markdown view. A solid theme surface: no backdrop-filter, which ghosts
 * on transparent macOS windows. Every state is shown by shape and text as well as colour.
 */
import { MarkdownView, setIcon, setTooltip } from "obsidian";
import type { DeliveryView } from "./protocol";
import { HIGHLIGHTER_COLORS, PEN_COLORS, type ActiveTool, type EarlierRounds } from "./settings";

export interface ToolbarHost {
	tool(): ActiveTool;
	palette(): "pen" | "highlighter";
	setTool(t: ActiveTool): void;
	color(): { value: string; name: string };
	setColor(value: string): void;
	earlierRounds(): EarlierRounds;
	cycleEarlierRounds(): void;
	undo(view: MarkdownView): void;
	redo(view: MarkdownView): void;
	send(view: MarkdownView): Promise<boolean>;
	approve(view: MarkdownView): Promise<boolean>;
	deliveryFor?(view: MarkdownView): DeliveryView;
	onStatusClick?(view: MarkdownView): Promise<void>;
}

const TOOLS: { id: ActiveTool; icon: string; label: string }[] = [
	{ id: "text", icon: "text-cursor", label: "Text" },
	{ id: "pen", icon: "pen-line", label: "Pen" },
	{ id: "highlighter", icon: "highlighter", label: "Highlighter" },
	{ id: "eraser", icon: "eraser", label: "Eraser" },
	{ id: "space", icon: "separator-horizontal", label: "Add space" },
];

const ROUND_LABEL: Record<EarlierRounds, string> = { show: "All", dim: "Dim", hide: "Hide" };
const ROUND_TIP: Record<EarlierRounds, string> = {
	show: "Earlier rounds shown",
	dim: "Earlier rounds dimmed",
	hide: "Earlier rounds hidden",
};

function button(parent: HTMLElement, icon: string, tip: string, text?: string): HTMLButtonElement {
	const b = parent.createEl("button", { cls: "inkback-btn", attr: { type: "button", "aria-label": tip } });
	const i = b.createSpan({ cls: "inkback-icon" });
	setIcon(i, icon);
	if (text) b.createSpan({ cls: "inkback-label", text });
	setTooltip(b, tip, { placement: "bottom" });
	return b;
}

export class Toolbar {
	readonly el: HTMLElement;
	private readonly toolBtns = new Map<ActiveTool, HTMLButtonElement>();
	private readonly colorBtn: HTMLButtonElement;
	private readonly roundsBtn: HTMLButtonElement;
	private readonly statusBtn: HTMLButtonElement;
	private readonly sendBtn: HTMLButtonElement;
	private readonly approveBtn: HTMLButtonElement;
	private popover: HTMLElement | null = null;
	private readonly flashTimers = new Map<HTMLElement, number>();
	private readonly onOutside = (e: PointerEvent): void => {
		if (this.popover && !this.popover.contains(e.target as Node) && !this.colorBtn.contains(e.target as Node)) this.closePopover();
	};

	constructor(private readonly view: MarkdownView, private readonly host: ToolbarHost) {
		view.contentEl.addClasses(["inkback-host", "inkback-has-bar"]);
		this.el = view.contentEl.createDiv({ cls: "inkback-toolbar", attr: { role: "toolbar", "aria-label": "Ink" } });
		const tools = this.el.createDiv({ cls: "inkback-group" });
		for (const t of TOOLS) {
			const b = button(tools, t.icon, t.label);
			b.addEventListener("click", () => {
				this.host.setTool(t.id);
				this.sync();
			});
			this.toolBtns.set(t.id, b);
		}

		this.colorBtn = this.el.createEl("button", { cls: "inkback-btn inkback-color", attr: { type: "button" } });
		this.colorBtn.addEventListener("click", () => (this.popover ? this.closePopover() : this.openPopover()));

		const edit = this.el.createDiv({ cls: "inkback-group" });
		button(edit, "undo-2", "Undo ink").addEventListener("click", () => this.host.undo(this.view));
		button(edit, "redo-2", "Redo ink").addEventListener("click", () => this.host.redo(this.view));
		this.roundsBtn = button(edit, "layers", "Earlier rounds", "Dim");
		this.roundsBtn.addEventListener("click", () => {
			this.host.cycleEarlierRounds();
			this.sync();
		});

		const review = this.el.createDiv({ cls: "inkback-group" });
		this.statusBtn = review.createEl("button", { cls: "inkback-btn inkback-status", attr: { type: "button", "aria-label": "Round status" } });
		this.statusBtn.createSpan({ cls: "inkback-status-dot" });
		this.statusBtn.createSpan({ cls: "inkback-label", text: "Ready" });
		this.statusBtn.addEventListener("click", () => {
			if (this.host.onStatusClick) void this.host.onStatusClick(this.view);
		});
		this.sendBtn = button(review, "send", "Submit this round to the agent", "Send");
		this.sendBtn.addClass("inkback-send");
		this.sendBtn.addEventListener("click", () => void this.run(this.sendBtn, () => this.host.send(this.view), "Queued"));
		this.approveBtn = button(review, "check", "Authorize action on this note", "Authorize");
		this.approveBtn.addEventListener("click", () => void this.run(this.approveBtn, () => this.host.approve(this.view), "Authorized"));

		this.sync();
	}

	private async run(btn: HTMLButtonElement, fn: () => Promise<boolean>, done: string): Promise<void> {
		btn.disabled = true;
		const label = btn.querySelector(".inkback-label");
		const before = label?.textContent ?? "";
		try {
			const ok = await fn();
			if (ok && label) {
				label.textContent = done;
				btn.addClass("is-done");
				window.clearTimeout(this.flashTimers.get(btn));
				this.flashTimers.set(
					btn,
					window.setTimeout(() => {
						label.textContent = before;
						btn.removeClass("is-done");
						this.flashTimers.delete(btn);
					}, 1600),
				);
			}
		} finally {
			btn.disabled = false;
		}
	}

	sync(): void {
		const tool = this.host.tool();
		for (const [id, b] of this.toolBtns) {
			const on = id === tool;
			b.toggleClass("is-active", on);
			b.setAttribute("aria-pressed", String(on));
		}
		const c = this.host.color();
		const usesColor = tool === "pen" || tool === "highlighter";
		this.colorBtn.empty();
		const dot = this.colorBtn.createSpan({ cls: "inkback-dot" });
		dot.toggleClass("is-ink", c.value === "ink");
		if (c.value !== "ink") dot.setCssProps({ "--inkback-dot": c.value });
		this.colorBtn.createSpan({ cls: "inkback-label", text: c.name });
		this.colorBtn.setAttribute("aria-label", `Color: ${c.name}`);
		this.colorBtn.toggleClass("is-muted", !usesColor);
		const r = this.host.earlierRounds();
		const rl = this.roundsBtn.querySelector(".inkback-label");
		if (rl) rl.textContent = ROUND_LABEL[r];
		this.roundsBtn.setAttribute("aria-label", ROUND_TIP[r]);
		setTooltip(this.roundsBtn, ROUND_TIP[r], { placement: "bottom" });

		const dv = this.host.deliveryFor?.(this.view);
		if (dv) {
			const sl = this.statusBtn.querySelector(".inkback-label");
			if (sl) sl.textContent = dv.status === "reply_ready" ? "Apply reply" : dv.label;
			const tip = dv.detail ? `${dv.label}: ${dv.detail}` : dv.label;
			this.statusBtn.setAttribute("aria-label", tip);
			setTooltip(this.statusBtn, tip, { placement: "bottom" });
			this.statusBtn.setAttribute("data-status", dv.status);
			this.statusBtn.toggleClass("is-actionable", dv.status === "reply_ready" || (dv.status === "failed" && dv.canRetry));
			this.statusBtn.toggleClass("is-hidden", dv.status === "idle");
		} else {
			this.statusBtn.addClass("is-hidden");
		}
	}

	private openPopover(): void {
		const hl = this.host.palette() === "highlighter";
		const list = hl ? HIGHLIGHTER_COLORS : PEN_COLORS;
		const cur = this.host.color().value;
		const pop = this.el.createDiv({ cls: "inkback-popover", attr: { role: "menu" } });
		for (const c of list) {
			const row = pop.createEl("button", { cls: "inkback-row", attr: { type: "button", role: "menuitemradio", "aria-checked": String(c.value === cur) } });
			const dot = row.createSpan({ cls: "inkback-dot" });
			dot.toggleClass("is-ink", c.value === "ink");
			if (c.value !== "ink") dot.setCssProps({ "--inkback-dot": c.value });
			row.createSpan({ cls: "inkback-label", text: c.name });
			const tick = row.createSpan({ cls: "inkback-tick" });
			if (c.value === cur) setIcon(tick, "check");
			row.addEventListener("click", () => {
				this.host.setColor(c.value);
				this.closePopover();
				this.sync();
			});
		}
		pop.setCssProps({ "--inkback-pop-left": `${this.colorBtn.offsetLeft - this.el.scrollLeft}px` });
		this.popover = pop;
		this.el.addClass("inkback-has-popover");
		activeDocument.addEventListener("pointerdown", this.onOutside, true);
	}

	private closePopover(): void {
		this.popover?.remove();
		this.popover = null;
		this.el.removeClass("inkback-has-popover");
		activeDocument.removeEventListener("pointerdown", this.onOutside, true);
	}

	setVisible(v: boolean): void {
		this.el.toggleClass("is-hidden", !v);
		this.view.contentEl.toggleClass("inkback-has-bar", v);
	}

	destroy(): void {
		this.closePopover();
		for (const t of this.flashTimers.values()) window.clearTimeout(t);
		this.flashTimers.clear();
		this.el.remove();
		this.view.contentEl.removeClasses(["inkback-host", "inkback-has-bar"]);
	}
}
