import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { mergeInk } from "../src/merge";
import { emptyInk, hashLine, inkScale, parseInk, serializeInk, sidecarPath } from "../src/model";
import { IPAD_PROFILE, MACOS_PROFILE, createEditorHarness, type DeviceProfile } from "./editor-harness";
import { AsyncFakeVault } from "./obsidian-stub";

const SCREENSHOT_NOTE = [
	"3. Is this the simplest and most direct solution?",
	"4. Is it feasible in terms of resources and costs?",
	"5. Will the solution have the expected impact, and is it sustainable?",
	"6. Are there ways to simplify or improve the solution?",
	"7. What are the essential requirements versus those that are just a plus?",
	"8. Show me the minimal reproducible example.",
	"9. What edge cases should we consider?",
	"10. What testing approach would validate this solution?",
].join("\n");

describe("cross-device ink fidelity (iPad -> macOS)", () => {
	it.each([{ offset: 3, glyphInset: 0 }, { offset: 1, glyphInset: 2 }])("anchors an underline in the inter-row gap to the word above ($offset px below, $glyphInset px glyph inset)", async ({ offset, glyphInset }) => {
		const note = "For the typed sentence, “ides” looks like a typo for “ideas”: **“New ideas are hard to come by.”** The added session frontmatter needs no editorial change.";
		const author = { fontSize: 16, lineHeight: 24, charWidth: 7.97, contentWidth: 640 };
		const vault = new AsyncFakeVault();
		const ipad = await createEditorHarness("Underline.md", note, author, vault);
		// Real glyph boxes can start below the row boundary used by posAtCoords.
		const coordsForChar = ipad.view.coordsForChar.bind(ipad.view);
		const glyphs = vi.spyOn(ipad.view, "coordsForChar").mockImplementation((pos) => {
			const rect = coordsForChar(pos);
			return rect ? { ...rect, top: rect.top + glyphInset } : null;
		});
		try {
			const start = note.indexOf("typo");
			const word = ipad.wordBox(0, start, start + 4);
			ipad.drawStroke([[word.x, word.y + word.h + offset], [word.x + word.w, word.y + word.h + offset - 1]]);
			const doc = ipad.store.get("Underline.md");
			await ipad.store.flush(doc);
			const stroke = doc.ink.strokes[0];
			expect(stroke.char?.ch).toBe(start);
			const originalPoints = JSON.stringify(stroke.points);
			const mac = await createEditorHarness("Underline.md", note, { ...MACOS_PROFILE, contentWidth: 840 }, vault);
			try {
				for (const width of [840, 320, 620]) {
					mac.setWidth(width);
					const target = mac.wordBox(0, start, start + 4);
					const point = mac.renderedPoint(stroke.id, 0)!;
					expect(Math.abs(point[0] - target.x)).toBeLessThan(0.5);
					expect(Math.abs(point[1] - (target.y + target.h + offset * MACOS_PROFILE.lineHeight / author.lineHeight))).toBeLessThan(0.5);
				}
				expect(JSON.stringify(mac.store.get("Underline.md").ink.strokes[0].points)).toBe(originalPoints);
			} finally { mac.destroy(); }
		} finally { glyphs.mockRestore(); ipad.destroy(); }
	});

	it("keeps a strike through the next wrapped row anchored to that row", async () => {
		const note = "For the typed sentence, “ides” looks like a typo for “ideas”: **“New ideas are hard to come by.”** The added session frontmatter needs no editorial change.";
		const h = await createEditorHarness("Strike.md", note, { fontSize: 16, lineHeight: 24, charWidth: 7.97, contentWidth: 640 });
		try {
			const start = note.indexOf("frontmatter");
			const word = h.wordBox(0, start, start + 11);
			h.drawStroke([[word.x, word.y + word.h / 2], [word.x + word.w, word.y + word.h / 2]]);
			const doc = h.store.get("Strike.md");
			await h.store.flush(doc);
			expect(doc.ink.strokes[0].char?.ch).toBe(start);
		} finally { h.destroy(); }
	});

	it("keeps 'mostly the brunt / work' (tall k vs w-o-r) rigid and clear of macOS text", async () => {
		// Author on iPad profile (wide enough that list items don't wrap, matching screenshot)
		const ipad = { ...IPAD_PROFILE, contentWidth: 620 };
		const macos = { ...MACOS_PROFILE, contentWidth: 900 };
		const vault = new AsyncFakeVault();
		const hIpad = await createEditorHarness("Checklist.md", SCREENSHOT_NOTE, ipad, vault);
		try {
			const y4 = hIpad.lineTop(1);
			const y5 = hIpad.lineTop(2);
			const line4End = hIpad.lineEndX(1);

			// Leader line right of "costs?" on line 4
			hIpad.drawStroke([
				[line4End + 6, y4 + 12],
				[line4End + 32, y4 + 9],
			]);
			// "mostly", "the", "brunt" in right margin beside line 4
			hIpad.drawStroke([
				[line4End + 44, y4 + 14],
				[line4End + 95, y4 + 10],
			]);
			hIpad.drawStroke([
				[line4End + 112, y4 + 14],
				[line4End + 142, y4 + 10],
			]);
			hIpad.drawStroke([
				[line4End + 160, y4 + 14],
				[line4End + 215, y4 + 10],
			]);
			// "w", "o", "r" on row below "brunt" (vertically inside line 5's band!)
			hIpad.drawStroke([
				[line4End + 165, y5 + 4],
				[line4End + 178, y5 + 14],
			]);
			hIpad.drawStroke([
				[line4End + 184, y5 + 5],
				[line4End + 194, y5 + 14],
			]);
			hIpad.drawStroke([
				[line4End + 198, y5 + 5],
				[line4End + 206, y5 + 14],
			]);
			// Tall "k" whose top ascender reaches up into line 4's vertical band!
			hIpad.drawStroke([
				[line4End + 212, y4 + 18],
				[line4End + 212, y5 + 14],
			]);

			const docIpad = hIpad.store.get("Checklist.md");
			await hIpad.store.flush(docIpad);
			const ids = docIpad.ink.strokes.map((s) => s.id);
			const ipadPts = ids.map((id) => hIpad.renderedPoint(id, 0)!);
			const kx = macos.charWidth / ipad.charWidth;
			const ky = macos.lineHeight / ipad.lineHeight;

			// Open exact saved sidecar on macOS profile
			const hMac = await createEditorHarness("Checklist.md", SCREENSHOT_NOTE, macos, vault);
			try {
				const macPts = ids.map((id) => hMac.renderedPoint(id, 0)!);
				// Every pair (including tall 'k' vs 'w','o','r' and 'brunt') must preserve exact scaled relative vector
				for (let i = 1; i < ids.length; i++) {
					const wantDx = (ipadPts[i][0] - ipadPts[0][0]) * kx;
					const wantDy = (ipadPts[i][1] - ipadPts[0][1]) * ky;
					const gotDx = macPts[i][0] - macPts[0][0];
					const gotDy = macPts[i][1] - macPts[0][1];
					expect(Math.abs(gotDx - wantDx)).toBeLessThanOrEqual(0.5);
					expect(Math.abs(gotDy - wantDy)).toBeLessThanOrEqual(0.5);
				}
				// Right-margin "mostly" must remain strictly to the right of wider macOS line 4 ("costs?")
				const mostlyBox = hMac.renderedStrokeBox(ids[1])!;
				expect(mostlyBox.x).toBeGreaterThan(hMac.lineEndX(1));
			} finally {
				hMac.destroy();
			}
		} finally {
			hIpad.destroy();
		}
	});

	it("keeps 'Some texts are / not rendering' rigid even when tall S/t poke under longer line 7", async () => {
		const ipad = { ...IPAD_PROFILE, contentWidth: 620 };
		const macos = { ...MACOS_PROFILE, contentWidth: 900 };
		const vault = new AsyncFakeVault();
		const hIpad = await createEditorHarness("Checklist.md", SCREENSHOT_NOTE, ipad, vault);
		try {
			const line6Text = SCREENSHOT_NOTE.split("\n")[3];
			const solStart = line6Text.indexOf("solution?");
			const solEnd = solStart + "solution?".length;
			const solBox = hIpad.wordBox(3, solStart, solEnd);

			const y8 = hIpad.lineTop(5); // line 8 ("8. Show me the minimal reproducible example.")
			const y9 = hIpad.lineTop(6); // line 9
			const line8End = hIpad.lineEndX(5); // much shorter than line 7 above it!

			// Circle around "solution?" on line 6
			hIpad.drawStroke([
				[solBox.x - 5, solBox.y - 2],
				[solBox.x + solBox.w + 5, solBox.y - 2],
				[solBox.x + solBox.w + 5, solBox.y + solBox.h + 2],
				[solBox.x - 5, solBox.y + solBox.h + 2],
				[solBox.x - 5, solBox.y - 2],
			]);
			// Curved arrow from line 8 margin up to the bottom of the circle around "solution?"
			const arrowTipX = solBox.x + solBox.w / 2;
			const arrowTipY = solBox.y + solBox.h + 2;
			hIpad.drawStroke([
				[line8End + 36, y8 + 14],
				[line8End + 24, y8 + 4],
				[arrowTipX, arrowTipY],
			]);
			// Tall 'S' of "Some": sits past line 8's end, top 3px pokes into line 7's band (under "just a plus?")!
			hIpad.drawStroke([
				[line8End + 55, y8 - 3],
				[line8End + 48, y8 + 8],
				[line8End + 56, y8 + 18],
			]);
			// 'o', 'm', 'e' strictly in line 8's band
			hIpad.drawStroke([
				[line8End + 64, y8 + 8],
				[line8End + 74, y8 + 16],
			]);
			hIpad.drawStroke([
				[line8End + 78, y8 + 8],
				[line8End + 92, y8 + 16],
			]);
			hIpad.drawStroke([
				[line8End + 96, y8 + 8],
				[line8End + 106, y8 + 16],
			]);
			// Tall 't' of "texts": stem pokes 4px into line 7 under "plus?", plus crossbar near seam!
			hIpad.drawStroke([
				[line8End + 126, y8 - 4],
				[line8End + 126, y8 + 18],
			]);
			hIpad.drawStroke([
				[line8End + 120, y8 + 1],
				[line8End + 134, y8 + 1],
			]);
			// 'e', 'x', 't', 's'
			hIpad.drawStroke([
				[line8End + 138, y8 + 8],
				[line8End + 165, y8 + 16],
			]);
			// "not" and "rendering" on row below (line 9 band)
			hIpad.drawStroke([
				[line8End + 105, y9 + 6],
				[line8End + 135, y9 + 18],
			]);
			hIpad.drawStroke([
				[line8End + 150, y9 + 6],
				[line8End + 210, y9 + 18],
			]);

			const docIpad = hIpad.store.get("Checklist.md");
			await hIpad.store.flush(docIpad);
			const [circleId, arrowId, ...noteIds] = docIpad.ink.strokes.map((s) => s.id);
			const clusterIds = [arrowId, ...noteIds];
			const ipadPts = clusterIds.map((id) => hIpad.renderedPoint(id, 0)!);
			const kx = macos.charWidth / ipad.charWidth;
			const ky = macos.lineHeight / ipad.lineHeight;

			const hMac = await createEditorHarness("Checklist.md", SCREENSHOT_NOTE, macos, vault);
			try {
				const macPts = clusterIds.map((id) => hMac.renderedPoint(id, 0)!);
				// Zero inter-letter scrambling across the entire arrow + "Some texts are" + "not rendering" cluster
				for (let i = 1; i < clusterIds.length; i++) {
					const wantDx = (ipadPts[i][0] - ipadPts[0][0]) * kx;
					const wantDy = (ipadPts[i][1] - ipadPts[0][1]) * ky;
					expect(Math.abs(macPts[i][0] - macPts[0][0] - wantDx)).toBeLessThanOrEqual(0.5);
					expect(Math.abs(macPts[i][1] - macPts[0][1] - wantDy)).toBeLessThanOrEqual(0.5);
				}
				// Arrow tip stays connected to the bottom of the circle around "solution?"
				const macCircleBox = hMac.renderedStrokeBox(circleId)!;
				const macArrowTip = hMac.renderedPoint(arrowId, 2)!;
				expect(Math.abs(macArrowTip[1] - (macCircleBox.y + macCircleBox.h))).toBeLessThanOrEqual(2);
				// Margin note stays clear of line 8's wider macOS text
				const sBox = hMac.renderedStrokeBox(noteIds[0])!;
				expect(sBox.x).toBeGreaterThan(hMac.lineEndX(5));
			} finally {
				hMac.destroy();
			}
		} finally {
			hIpad.destroy();
		}
	});

	it("keeps inline circle enclosing 'solution?' and underline spanning 'costs?' across macOS scale and rewrap", async () => {
		const ipad = { ...IPAD_PROFILE, contentWidth: 620 };
		const macos = { ...MACOS_PROFILE, contentWidth: 900 };
		const vault = new AsyncFakeVault();
		const hIpad = await createEditorHarness("Checklist.md", SCREENSHOT_NOTE, ipad, vault);
		try {
			const lines = SCREENSHOT_NOTE.split("\n");
			const costsStart = lines[1].indexOf("costs?");
			const costsEnd = costsStart + "costs?".length;
			const costsBox = hIpad.wordBox(1, costsStart, costsEnd);

			const solStart = lines[3].indexOf("solution?");
			const solEnd = solStart + "solution?".length;
			const solBox = hIpad.wordBox(3, solStart, solEnd);

			// Underline "costs?"
			hIpad.drawStroke([
				[costsBox.x, costsBox.y + costsBox.h - 2],
				[costsBox.x + costsBox.w, costsBox.y + costsBox.h - 2],
			]);
			// Circle around "solution?"
			hIpad.drawStroke([
				[solBox.x - 4, solBox.y - 2],
				[solBox.x + solBox.w + 4, solBox.y - 2],
				[solBox.x + solBox.w + 4, solBox.y + solBox.h + 2],
				[solBox.x - 4, solBox.y + solBox.h + 2],
				[solBox.x - 4, solBox.y - 2],
			]);

			const docIpad = hIpad.store.get("Checklist.md");
			await hIpad.store.flush(docIpad);
			const [ulId, circleId] = docIpad.ink.strokes.map((s) => s.id);

			const hMac = await createEditorHarness("Checklist.md", SCREENSHOT_NOTE, macos, vault);
			try {
				const macCosts = hMac.wordBox(1, costsStart, costsEnd);
				const macUl = hMac.renderedStrokeBox(ulId)!;
				expect(Math.abs(macUl.x - macCosts.x)).toBeLessThanOrEqual(1);
				expect(Math.abs(macUl.x + macUl.w - (macCosts.x + macCosts.w))).toBeLessThanOrEqual(1);

				const macSol = hMac.wordBox(3, solStart, solEnd);
				const macCircle = hMac.renderedStrokeBox(circleId)!;
				expect(macCircle.x).toBeLessThan(macSol.x);
				expect(macCircle.x + macCircle.w).toBeGreaterThan(macSol.x + macSol.w);
				expect(macCircle.y).toBeLessThan(macSol.y);
				expect(macCircle.y + macCircle.h).toBeGreaterThan(macSol.y + macSol.h);

				// Narrow macOS window so line 6 wraps and "solution?" moves to row 2: circle still encloses it!
				hMac.setWidth(460);
				const wrappedSol = hMac.wordBox(3, solStart, solEnd);
				const wrappedCircle = hMac.renderedStrokeBox(circleId)!;
				expect(wrappedCircle.x).toBeLessThan(wrappedSol.x);
				expect(wrappedCircle.x + wrappedCircle.w).toBeGreaterThan(wrappedSol.x + wrappedSol.w);
				expect(wrappedCircle.y).toBeLessThan(wrappedSol.y);
				expect(wrappedCircle.y + wrappedCircle.h).toBeGreaterThan(wrappedSol.y + wrappedSol.h);
			} finally {
				hMac.destroy();
			}
		} finally {
			hIpad.destroy();
		}
	});

	it("supports mixed-device authoring and scaled erasing (iPad -> macOS -> iPad)", async () => {
		const ipad = { ...IPAD_PROFILE, contentWidth: 620 };
		const macos = { ...MACOS_PROFILE, contentWidth: 900 };
		const vault = new AsyncFakeVault();
		const hIpad = await createEditorHarness("Checklist.md", SCREENSHOT_NOTE, ipad, vault);
		try {
			const y0 = hIpad.lineTop(0) + 10;
			// Draw two strokes on iPad
			hIpad.drawStroke([
				[20, y0],
				[80, y0],
			]);
			hIpad.drawStroke([
				[140, y0],
				[220, y0],
			]);
			const docIpad = hIpad.store.get("Checklist.md");
			await hIpad.store.flush(docIpad);
			const [keepId, eraseId] = docIpad.ink.strokes.map((s) => s.id);
			const ipadKeepP0 = hIpad.renderedPoint(keepId, 0)!;

			// Open on macOS: erase second stroke at its SCALED macOS visual coordinates, and draw a new stroke
			const hMac = await createEditorHarness("Checklist.md", SCREENSHOT_NOTE, macos, vault);
			try {
				const eraseBox = hMac.renderedStrokeBox(eraseId)!;
				hMac.eraseLine([eraseBox.x + eraseBox.w / 2, eraseBox.y - 10], [eraseBox.x + eraseBox.w / 2, eraseBox.y + eraseBox.h + 10]);
				const docMac = hMac.store.get("Checklist.md");
				expect(docMac.ink.strokes.map((s) => s.id)).toEqual([keepId]);

				// Draw a new stroke on macOS 40 visual px below keepId's start
				const macKeepP0 = hMac.renderedPoint(keepId, 0)!;
				hMac.drawStroke([
					[macKeepP0[0] + 60, macKeepP0[1] + 40],
					[macKeepP0[0] + 120, macKeepP0[1] + 40],
				]);
				await hMac.store.flush(docMac);
				const macStrokeId = docMac.ink.strokes[1].id;

				// Sync back to iPad: macOS-drawn stroke must render at exact inverse-scaled offset from keepId
				const hIpad2 = await createEditorHarness("Checklist.md", SCREENSHOT_NOTE, ipad, vault);
				try {
					const kx = macos.charWidth / ipad.charWidth;
					const ky = macos.lineHeight / ipad.lineHeight;
					const pKeep = hIpad2.renderedPoint(keepId, 0)!;
					const pMac = hIpad2.renderedPoint(macStrokeId, 0)!;
					expect(Math.abs(pKeep[0] - ipadKeepP0[0])).toBeLessThanOrEqual(0.5);
					expect(Math.abs(pMac[0] - pKeep[0] - 60 / kx)).toBeLessThanOrEqual(0.5);
					expect(Math.abs(pMac[1] - pKeep[1] - 40 / ky)).toBeLessThanOrEqual(0.5);
				} finally {
					hIpad2.destroy();
				}
			} finally {
				hMac.destroy();
			}
		} finally {
			hIpad.destroy();
		}
	});

	it("renders legacy sidecars without metrics at 1:1 without mutating them", async () => {
		const vault = new AsyncFakeVault();
		const side = sidecarPath("Legacy.md", "Attachments/Ink");
		const raw = JSON.stringify({
			version: 2,
			contentWidth: 700,
			strokes: [
				{
					id: "old1",
					tool: "pen",
					color: "#0072B2",
					size: 2,
					style: "notes",
					anchor: { line: 0, hash: "1yj924" },
					xy: [100, 50, 200, 0],
				},
			],
		});
		vault.files.set(side, raw);
		const hMac = await createEditorHarness("Legacy.md", "# Run 04: eval gate\n", MACOS_PROFILE, vault);
		try {
			const tf = hMac.renderedTransform("old1")!;
			expect(tf.kx).toBe(1);
			expect(tf.ky).toBe(1);
			expect(serializeInk(parseInk(raw))).toBe(raw);
		} finally {
			hMac.destroy();
		}
	});

	it("normalizes concurrent offline two-device initialization into one unified metric frame", () => {
		const base = emptyInk();
		const local = {
			...emptyInk(),
			contentWidth: 480,
			metrics: { fontSize: 14, lineHeight: 22, charWidth: 7.5 },
			strokes: [
				{
					id: "s_ipad",
					tool: "pen" as const,
					color: "#0072B2",
					size: 2,
					style: "notes" as const,
					anchor: { line: 0, hash: hashLine("hello") },
					points: [
						[100, 10, 0.5] as [number, number, number],
						[140, 20, 0.5] as [number, number, number],
					],
				},
			],
		};
		const remote = {
			...emptyInk(),
			contentWidth: 700,
			metrics: { fontSize: 20, lineHeight: 32, charWidth: 10.8 },
			strokes: [
				{
					id: "s_mac",
					tool: "pen" as const,
					color: "#D55E00",
					size: 2.8,
					style: "notes" as const,
					anchor: { line: 0, hash: hashLine("hello") },
					points: [
						[144, 14.5, 0.5] as [number, number, number],
						[201.6, 29.1, 0.5] as [number, number, number],
					],
				},
			],
		};
		const m = mergeInk(base, local, remote);
		expect(m.ink.metrics).toEqual(remote.metrics);
		const [kx, ky] = inkScale(local.metrics, remote.metrics);
		const sIpad = m.ink.strokes.find((s) => s.id === "s_ipad")!;
		expect(Math.abs(sIpad.points[0][0] - 100 * kx)).toBeLessThanOrEqual(0.2);
		expect(Math.abs(sIpad.points[0][1] - 10 * ky)).toBeLessThanOrEqual(0.2);
		expect(m.dirty).toBe(true);
	});

	it("ignores CodeMirror heading-poisoned heightOracle metrics and keeps circled 'model is' + arrow + note locked on 'model is'", async () => {
		const note = [
			"more attention to the system prompt and closely follow the instructions given in the prompt",
			"",
			"Not all parts in a prompt are equal, model is much better at understanding the prompt at the beginning and the end.",
			"",
			"There is test to check this which is called a needle in the haystack, - a piece of information is being fed into different parts of the prompt and ask the model to find it",
		].join("\n");

		// iPad has a # Heading in viewport poisoning view.defaultCharacterWidth (14px) and defaultLineHeight (42px),
		// while actual body typography is 16px / 24px / 7.5px!
		const ipad = {
			fontSize: 16,
			lineHeight: 24,
			charWidth: 7.5,
			contentWidth: 560, // wraps line 2 after "prompt" so row 2 is short ("at the beginning and the end.")
			oracleCharWidth: 14,
			oracleLineHeight: 42,
		};
		// macOS has normal body line in viewport (no heading poisoning) and slightly wider body font
		const macos = {
			fontSize: 16,
			lineHeight: 24,
			charWidth: 7.8,
			contentWidth: 700,
			oracleCharWidth: 7.8,
			oracleLineHeight: 24,
		};

		const vault = new AsyncFakeVault();
		const hIpad = await createEditorHarness("Prompt.md", note, ipad, vault);
		try {
			const line2 = note.split("\n")[2];
			const modelStart = line2.indexOf("model is");
			const modelEnd = modelStart + "model is".length;
			const modelBox = hIpad.wordBox(2, modelStart, modelEnd);

			// Closed circle around "model is" whose top and bottom arcs dip 6px above/below Row 1
			// (top pokes into blank line 1, bottom pokes past end of short Row 2!)
			hIpad.drawStroke([
				[modelBox.x + modelBox.w / 2, modelBox.y - 6],
				[modelBox.x - 6, modelBox.y + modelBox.h / 2],
				[modelBox.x + modelBox.w / 2, modelBox.y + modelBox.h + 6],
				[modelBox.x + modelBox.w + 6, modelBox.y + modelBox.h / 2],
				[modelBox.x + modelBox.w / 2 + 2, modelBox.y - 5],
			]);
			// Arrow starting on right edge of circle going up-right into blank line 1
			const arrowStartX = modelBox.x + modelBox.w + 5;
			const arrowStartY = modelBox.y + 4;
			hIpad.drawStroke([
				[arrowStartX, arrowStartY],
				[arrowStartX + 35, modelBox.y - 10],
			]);
			// Handwritten note "this again something" beside arrow tip in blank space above line 2
			hIpad.drawStroke([
				[arrowStartX + 46, modelBox.y - 16],
				[arrowStartX + 120, modelBox.y - 8],
			]);
			// Second row "I find hard to find" underneath
			hIpad.drawStroke([
				[arrowStartX + 60, modelBox.y + 18],
				[arrowStartX + 150, modelBox.y + 28],
			]);

			const docIpad = hIpad.store.get("Prompt.md");
			await hIpad.store.flush(docIpad);
			// Recorded metrics must reflect BODY typography (7.5 / 24), NOT the heading-poisoned oracle (14 / 42)!
			expect(docIpad.ink.metrics).toEqual({ fontSize: 16, lineHeight: 24, charWidth: 7.5 });

			const [circleId, arrowId, row1Id, row2Id] = docIpad.ink.strokes.map((s) => s.id);
			// Circle MUST be char-anchored to "model is" (not dropped by top/bottom arc extending outside Row 1)
			expect(docIpad.ink.strokes[0].char).toBeDefined();

			const ipadPts = [circleId, arrowId, row1Id, row2Id].map((id) => hIpad.renderedPoint(id, 0)!);
			const hMac = await createEditorHarness("Prompt.md", note, macos, vault);
			try {
				const tf = hMac.renderedTransform(circleId)!;
				// Scale on macOS must be ~1.04 (7.8 / 7.5), NOT 0.55!
				expect(tf.kx).toBeCloseTo(macos.charWidth / ipad.charWidth, 2);
				expect(tf.ky).toBeCloseTo(macos.lineHeight / ipad.lineHeight, 2);

				// Circle MUST still enclose "model is" on macOS (never slide left onto "in a prompt"!)
				const macModel = hMac.wordBox(2, modelStart, modelEnd);
				const macCircle = hMac.renderedStrokeBox(circleId)!;
				expect(macCircle.x).toBeLessThan(macModel.x);
				expect(macCircle.x + macCircle.w).toBeGreaterThan(macModel.x + macModel.w);

				// Entire cluster (circle + arrow + note rows) stays rigidly locked together!
				const macPts = [circleId, arrowId, row1Id, row2Id].map((id) => hMac.renderedPoint(id, 0)!);
				const kx = macos.charWidth / ipad.charWidth;
				const ky = macos.lineHeight / ipad.lineHeight;
				for (let i = 1; i < macPts.length; i++) {
					const wantDx = (ipadPts[i][0] - ipadPts[0][0]) * kx;
					const wantDy = (ipadPts[i][1] - ipadPts[0][1]) * ky;
					expect(Math.abs(macPts[i][0] - macPts[0][0] - wantDx)).toBeLessThanOrEqual(0.5);
					expect(Math.abs(macPts[i][1] - macPts[0][1] - wantDy)).toBeLessThanOrEqual(0.5);
				}
			} finally {
				hMac.destroy();
			}
		} finally {
			hIpad.destroy();
		}
	});

	it("anchors SVG layer to centered .cm-line under Readable line length (skipping hidden frontmatter lines)", async () => {
		const note = "ok this is a new one.Lets see how this woks now\n\n\n\n";
		const ipad: DeviceProfile = {
			fontSize: 16,
			lineHeight: 24,
			charWidth: 7.5,
			contentWidth: 700,
			paneWidth: 850,
			hiddenLeadingLines: 3,
			linePadLeft: 2,
		};
		const macos: DeviceProfile = {
			fontSize: 22,
			lineHeight: 33,
			charWidth: 10.35,
			contentWidth: 700,
			paneWidth: 1335,
			hiddenLeadingLines: 3,
			linePadLeft: 2,
		};
		const vault = new AsyncFakeVault();
		const hIpad = await createEditorHarness("Readable.md", note, ipad, vault);
		try {
			const howStart = note.indexOf("how");
			const howEnd = howStart + "how".length;
			const okIpad = hIpad.charCoords(0, 0);
			const howIpad = hIpad.wordBox(0, howStart, howEnd);

			// Circle around "how"
			hIpad.drawStroke([
				[howIpad.x - 5, howIpad.y - 6],
				[howIpad.x + howIpad.w + 5, howIpad.y - 6],
				[howIpad.x + howIpad.w + 5, howIpad.y + howIpad.h + 6],
				[howIpad.x - 5, howIpad.y + howIpad.h + 6],
				[howIpad.x - 4, howIpad.y - 5],
			]);
			// Separate unjoined standalone note far below (so char === undefined) aligned horizontally under "this woks"
			const noteX = howIpad.x + 120;
			const noteY = howIpad.y + 80;
			hIpad.drawStroke([
				[noteX, noteY],
				[noteX + 60, noteY + 12],
			]);

			const docIpad = hIpad.store.get("Readable.md");
			await hIpad.store.flush(docIpad);
			// Layer must sit at the centered text column, not the full-width .cm-content edge!
			expect(hIpad.svgLeft()).toBeCloseTo(okIpad.x, 1);
			expect(docIpad.ink.contentWidth).toBe(700);
			const [circle, standalone] = docIpad.ink.strokes;
			expect(circle.char).toBeDefined();
			expect(standalone.char).toBeUndefined();
			// dx must measure from 'o' of "ok" (~225px), never including the +75px Readable-line-length margin!
			expect(Math.abs(circle.char!.dx)).toBeLessThan(240);

			const ipadRelX = hIpad.screenPoint(standalone.id, 0)![0] - okIpad.x;
			const ipadRelY = hIpad.screenPoint(standalone.id, 0)![1] - okIpad.y;

			const hMac = await createEditorHarness("Readable.md", note, macos, vault);
			try {
				const okMac = hMac.charCoords(0, 0);
				expect(hMac.svgLeft()).toBeCloseTo(okMac.x, 1);
				const kx = macos.charWidth / ipad.charWidth;
				const ky = macos.lineHeight / ipad.lineHeight;

				// Circle encloses "how" at macOS scale
				const howMac = hMac.wordBox(0, howStart, howEnd);
				const macCircle = hMac.screenStrokeBox(circle.id)!;
				expect(macCircle.x).toBeLessThan(howMac.x);
				expect(macCircle.x + macCircle.w).toBeGreaterThan(howMac.x + howMac.w);

				// Standalone non-char stroke stays at exact scaled offset from 'o' of "ok" (zero -242px centering shift!)
				const macPt = hMac.screenPoint(standalone.id, 0)!;
				expect(Math.abs(macPt[0] - okMac.x - ipadRelX * kx)).toBeLessThanOrEqual(1);
				expect(Math.abs(macPt[1] - okMac.y - ipadRelY * ky)).toBeLessThanOrEqual(1);
			} finally {
				hMac.destroy();
			}
		} finally {
			hIpad.destroy();
		}
	});

	it("chains J-arrow grazing line bottom + following 'if this / is fine' into the circle's rigid char frame", async () => {
		// Exact layout of Make Ink Great.md: single last line with no trailing blank lines underneath!
		const note = "ok this is a new one.Lets see how this woks now";
		const ipad: DeviceProfile = {
			fontSize: 16,
			lineHeight: 24,
			charWidth: 7.97,
			contentWidth: 700,
			paneWidth: 850,
		};
		const macos: DeviceProfile = {
			fontSize: 22,
			lineHeight: 33,
			charWidth: 11.0,
			contentWidth: 700,
			paneWidth: 1335,
		};
		const vault = new AsyncFakeVault();
		const hIpad = await createEditorHarness("Make Ink Great.md", note, ipad, vault);
		try {
			const howStart = note.indexOf("how");
			const howEnd = howStart + "how".length;
			const howBox = hIpad.wordBox(0, howStart, howEnd);

			// 1. Circle around "how"
			hIpad.drawStroke([
				[howBox.x + howBox.w + 8, howBox.y],
				[howBox.x - 10, howBox.y - 8],
				[howBox.x - 12, howBox.y + howBox.h + 8],
				[howBox.x + howBox.w + 10, howBox.y + howBox.h + 8],
				[howBox.x + howBox.w + 4, howBox.y - 6],
			]);
			// 2. J-arrow starting just below line bottom (y=26.5 -> startHit === null),
			//    dipping up to y=23 (grazing line 0 bottom -> overMid.onMidLine >= 1),
			//    then sweeping down into blank space to y=56 -> endHit === null!
			const ax = howBox.x + howBox.w / 2;
			hIpad.drawStroke([
				[ax, howBox.y + howBox.h + 2.5],
				[ax - 2, howBox.y + howBox.h - 1],
				[ax + 2, howBox.y + howBox.h + 15],
				[ax + 12, howBox.y + howBox.h + 32],
				[ax + 17, howBox.y + howBox.h + 27],
			]);
			// 3. "i" of "if" 20px right of arrow tip
			const ix = ax + 37;
			hIpad.drawStroke([
				[ix, howBox.y + howBox.h + 22],
				[ix + 1, howBox.y + howBox.h + 35],
			]);
			// 4. "f" and "this" continuing right
			hIpad.drawStroke([
				[ix + 12, howBox.y + howBox.h + 15],
				[ix + 18, howBox.y + howBox.h + 45],
			]);
			hIpad.drawStroke([
				[ix + 38, howBox.y + howBox.h + 18],
				[ix + 78, howBox.y + howBox.h + 32],
			]);
			// 5. "is fine" on row below
			hIpad.drawStroke([
				[ix + 45, howBox.y + howBox.h + 46],
				[ix + 95, howBox.y + howBox.h + 58],
			]);

			const docIpad = hIpad.store.get("Make Ink Great.md");
			await hIpad.store.flush(docIpad);
			expect(docIpad.ink.strokes).toHaveLength(6);
			// Every stroke (circle, J-arrow, "i", "f", "this", "is fine") must share the exact same char frame!
			const baseChar = docIpad.ink.strokes[0].char;
			expect(baseChar).toBeDefined();
			for (const s of docIpad.ink.strokes) expect(s.char).toEqual(baseChar);

			const ids = docIpad.ink.strokes.map((s) => s.id);
			const ipadPts = ids.map((id) => hIpad.screenPoint(id, 0)!);

			const hMac = await createEditorHarness("Make Ink Great.md", note, macos, vault);
			try {
				const macPts = ids.map((id) => hMac.screenPoint(id, 0)!);
				const kx = macos.charWidth / ipad.charWidth;
				const ky = macos.lineHeight / ipad.lineHeight;
				for (let i = 1; i < ids.length; i++) {
					const wantDx = (ipadPts[i][0] - ipadPts[0][0]) * kx;
					const wantDy = (ipadPts[i][1] - ipadPts[0][1]) * ky;
					expect(Math.abs(macPts[i][0] - macPts[0][0] - wantDx)).toBeLessThanOrEqual(0.5);
					expect(Math.abs(macPts[i][1] - macPts[0][1] - wantDy)).toBeLessThanOrEqual(0.5);
				}
				// "i" of "if" must stay strictly to the right of the arrow tip and circle, never drifting left under "one.Lets"!
				expect(hMac.screenStrokeBox(ids[2])!.x).toBeGreaterThan(hMac.screenStrokeBox(ids[1])!.x + hMac.screenStrokeBox(ids[1])!.w);

				// Even on a freshly loaded tab (empty in-memory marginStrokes), continuing handwriting next to "this" joins cleanly!
				const thisBox = hMac.screenStrokeBox(ids[4])!;
				const contStart: [number, number] = [thisBox.x + thisBox.w + 24, thisBox.y + 4];
				const contEnd: [number, number] = [contStart[0] + 40, thisBox.y + 12];
				hMac.drawStroke([contStart, contEnd]);
				const docMac = hMac.store.get("Make Ink Great.md");
				const cont = docMac.ink.strokes[docMac.ink.strokes.length - 1];
				expect(cont.char).toEqual(baseChar);
				const gotCont = hMac.screenPoint(cont.id, 0)!;
				expect(Math.abs(gotCont[0] - contStart[0])).toBeLessThanOrEqual(0.5);
				expect(Math.abs(gotCont[1] - contStart[1])).toBeLessThanOrEqual(0.5);
			} finally {
				hMac.destroy();
			}
		} finally {
			hIpad.destroy();
		}
	});

	it("commits a stroke joined onto a wrapped/shifted char-anchored stroke at exact drawn coordinates (zero teleport)", async () => {
		const note = "ok this is a new one.Lets see how this woks now\n\n\n";
		const ipad: DeviceProfile = { fontSize: 16, lineHeight: 24, charWidth: 8, contentWidth: 700 };
		// Narrower macOS column wraps "how" onto row 2, so the circle's rendered origin has ox !== 0 and oy !== top!
		const macosWrapped: DeviceProfile = { fontSize: 20, lineHeight: 32, charWidth: 10, contentWidth: 260 };
		const vault = new AsyncFakeVault();
		const hIpad = await createEditorHarness("WrapJoin.md", note, ipad, vault);
		try {
			const howStart = note.indexOf("how");
			const howEnd = howStart + "how".length;
			const howBox = hIpad.wordBox(0, howStart, howEnd);
			// Draw circle around "how" on iPad (row 1)
			hIpad.drawStroke([
				[howBox.x - 4, howBox.y - 4],
				[howBox.x + howBox.w + 4, howBox.y - 4],
				[howBox.x + howBox.w + 4, howBox.y + howBox.h + 4],
				[howBox.x - 4, howBox.y + howBox.h + 4],
				[howBox.x - 4, howBox.y - 4],
			]);
			const docIpad = hIpad.store.get("WrapJoin.md");
			await hIpad.store.flush(docIpad);
			const circleId = docIpad.ink.strokes[0].id;

			const hMac = await createEditorHarness("WrapJoin.md", note, macosWrapped, vault);
			try {
				const tf = hMac.renderedTransform(circleId)!;
				// Verify circle actually shifted on wrap (ox !== 0, oy !== top)
				expect(Math.abs(tf.ox)).toBeGreaterThan(20);
				expect(tf.oy).toBeGreaterThan(0);

				// Draw an arrow on macOS starting directly on the bottom edge of the wrapped circle
				const macCircle = hMac.screenStrokeBox(circleId)!;
				const p0: [number, number] = [macCircle.x + macCircle.w / 2, macCircle.y + macCircle.h];
				const p1: [number, number] = [p0[0] + 20, p0[1] + 28];
				hMac.drawStroke([p0, p1]);

				const docMac = hMac.store.get("WrapJoin.md");
				await hMac.store.flush(docMac);
				const arrowId = docMac.ink.strokes[1].id;
				expect(docMac.ink.strokes[1].char).toEqual(docMac.ink.strokes[0].char);

				// The committed arrow MUST render at exact drawn coords p0..p1 (not teleported by ox/oy!)
				const got0 = hMac.screenPoint(arrowId, 0)!;
				const got1 = hMac.screenPoint(arrowId, 1)!;
				expect(Math.abs(got0[0] - p0[0])).toBeLessThanOrEqual(0.5);
				expect(Math.abs(got0[1] - p0[1])).toBeLessThanOrEqual(0.5);
				expect(Math.abs(got1[0] - p1[0])).toBeLessThanOrEqual(0.5);
				expect(Math.abs(got1[1] - p1[1])).toBeLessThanOrEqual(0.5);

				// Sync back to iPad: arrow still touches bottom of circle on iPad!
				const hIpad2 = await createEditorHarness("WrapJoin.md", note, ipad, vault);
				try {
					const ipadCircle2 = hIpad2.screenStrokeBox(circleId)!;
					const ipadArrow0 = hIpad2.screenPoint(arrowId, 0)!;
					expect(Math.abs(ipadArrow0[0] - (ipadCircle2.x + ipadCircle2.w / 2))).toBeLessThanOrEqual(1);
					expect(Math.abs(ipadArrow0[1] - (ipadCircle2.y + ipadCircle2.h))).toBeLessThanOrEqual(1);
				} finally {
					hIpad2.destroy();
				}
			} finally {
				hMac.destroy();
			}
		} finally {
			hIpad.destroy();
		}
	});

	it("measures body charWidth via DOM probe instead of Canvas 2D (immune to WKWebView -apple-system fallback)", async () => {
		const vault = new AsyncFakeVault();
		const ipad: DeviceProfile = {
			fontSize: 16,
			lineHeight: 24,
			charWidth: 7.5,
			contentWidth: 700,
			poisonCanvasCharWidth: 14.0,
		};
		const hIpad = await createEditorHarness("DomProbe.md", "hello world\n", ipad, vault);
		try {
			hIpad.drawStroke([
				[10, 10],
				[50, 10],
			]);
			const doc = hIpad.store.get("DomProbe.md");
			expect(doc.ink.metrics).toEqual({ fontSize: 16, lineHeight: 24, charWidth: 7.5 });
		} finally {
			hIpad.destroy();
		}
	});
});

const arbDevicePair: fc.Arbitrary<[DeviceProfile, DeviceProfile]> = fc
	.tuple(
		fc.record({
			fontSize: fc.integer({ min: 12, max: 22 }),
			lineHeight: fc.integer({ min: 18, max: 36 }),
			charWidth: fc.integer({ min: 60, max: 130 }).map((n) => n / 10),
		}),
		fc.record({
			fontSize: fc.integer({ min: 12, max: 22 }),
			lineHeight: fc.integer({ min: 18, max: 36 }),
			charWidth: fc.integer({ min: 60, max: 130 }).map((n) => n / 10),
		}),
	)
	.map(([a, b]) => [
		{ ...a, contentWidth: Math.ceil(a.charWidth * 90) },
		{ ...b, contentWidth: Math.ceil(b.charWidth * 90) },
	]);

describe("property-based cross-device geometric invariance (1,000 runs)", () => {
	it("preserves rigid cluster vectors (<= 0.5px), inline enclosure, margin clearance, and scaled erasing across random devices (1,000 runs)", async () => {
		const lines = SCREENSHOT_NOTE.split("\n");
		const solStart = lines[3].indexOf("solution?");
		const solEnd = solStart + "solution?".length;

		await fc.assert(
			fc.asyncProperty(
				arbDevicePair,
				fc.integer({ min: 20, max: 60 }),
				fc.integer({ min: 20, max: 80 }),
				async ([devA, devB], marginPad, macDx) => {
					const vault = new AsyncFakeVault();
					const hA = await createEditorHarness("Note.md", SCREENSHOT_NOTE, devA, vault);
					try {
						// 1. Inline circle around "solution?" on line 6 (index 3)
						const solA = hA.wordBox(3, solStart, solEnd);
						const padX = Math.max(3, devA.charWidth * 0.5);
						const padY = Math.max(2, devA.lineHeight * 0.1);
						hA.drawStroke([
							[solA.x - padX, solA.y - padY],
							[solA.x + solA.w + padX, solA.y - padY],
							[solA.x + solA.w + padX, solA.y + solA.h + padY],
							[solA.x - padX, solA.y + solA.h + padY],
							[solA.x - padX, solA.y - padY],
						]);

						// 2. Multi-stroke right-margin cluster on line 8 (index 5) underneath longer line 7 (index 4),
						//    with a tall letter poking slightly above line 8's top seam + a second row underneath!
						const y8 = hA.lineTop(5);
						const end8 = hA.lineEndX(5);
						const baseX = end8 + Math.max(marginPad, devA.charWidth * 2.5);
						const stepX = devA.charWidth * 1.4;
						hA.drawStroke([
							[baseX, y8 - 2],
							[baseX, y8 + devA.lineHeight * 0.8],
						]);
						hA.drawStroke([
							[baseX + stepX, y8 + devA.lineHeight * 0.3],
							[baseX + stepX * 2, y8 + devA.lineHeight * 0.8],
						]);
						hA.drawStroke([
							[baseX + stepX * 0.5, y8 + devA.lineHeight * 1.2],
							[baseX + stepX * 2.5, y8 + devA.lineHeight * 1.7],
						]);

						// 3. Separate erasable stroke on line 0
						const y0 = hA.lineTop(0) + devA.lineHeight * 0.5;
						hA.drawStroke([
							[devA.charWidth * 2, y0],
							[devA.charWidth * 12, y0],
						]);

						const docA = hA.store.get("Note.md");
						await hA.store.flush(docA);
						const [circleId, m1, m2, m3, eraseId] = docA.ink.strokes.map((s) => s.id);
						const mPtsA = [m1, m2, m3].map((id) => hA.renderedPoint(id, 0)!);
						const [kx, ky] = inkScale(devA, devB);

						// Render & interact on Device B
						const hB = await createEditorHarness("Note.md", SCREENSHOT_NOTE, devB, vault);
						try {
							// (a) Rigid-body cluster invariance (<= 0.5px relative error)
							const mPtsB = [m1, m2, m3].map((id) => hB.renderedPoint(id, 0)!);
							for (let i = 1; i < mPtsB.length; i++) {
								const wantDx = (mPtsA[i][0] - mPtsA[0][0]) * kx;
								const wantDy = (mPtsA[i][1] - mPtsA[0][1]) * ky;
								expect(Math.abs(mPtsB[i][0] - mPtsB[0][0] - wantDx)).toBeLessThanOrEqual(0.5);
								expect(Math.abs(mPtsB[i][1] - mPtsB[0][1] - wantDy)).toBeLessThanOrEqual(0.5);
							}

							// (b) Inline word enclosure preserved on Device B
							const solB = hB.wordBox(3, solStart, solEnd);
							const circleB = hB.renderedStrokeBox(circleId)!;
							expect(circleB.x).toBeLessThan(solB.x);
							expect(circleB.x + circleB.w).toBeGreaterThan(solB.x + solB.w);
							expect(circleB.y).toBeLessThan(solB.y);
							expect(circleB.y + circleB.h).toBeGreaterThan(solB.y + solB.h);

							// (c) Margin note stays strictly right of line 8 text on Device B
							const m1BoxB = hB.renderedStrokeBox(m1)!;
							expect(m1BoxB.x).toBeGreaterThan(hB.lineEndX(5));

							// (d) Scaled erasing hits the target stroke accurately on Device B
							const eraseBoxB = hB.renderedStrokeBox(eraseId)!;
							hB.eraseLine(
								[eraseBoxB.x + eraseBoxB.w / 2, eraseBoxB.y - 8],
								[eraseBoxB.x + eraseBoxB.w / 2, eraseBoxB.y + eraseBoxB.h + 8],
							);
							const docB = hB.store.get("Note.md");
							expect(docB.ink.strokes.some((s) => s.id === eraseId)).toBe(false);

							// (e) Mixed-device round-trip: draw on Device B, verify alignment back on Device A
							const refB = hB.renderedPoint(m1, 0)!;
							hB.drawStroke([
								[refB[0] + macDx, refB[1]],
								[refB[0] + macDx + 20, refB[1]],
							]);
							await hB.store.flush(docB);
							const addedId = docB.ink.strokes[docB.ink.strokes.length - 1].id;

							const hA2 = await createEditorHarness("Note.md", SCREENSHOT_NOTE, devA, vault);
							try {
								const pRef = hA2.renderedPoint(m1, 0)!;
								const pAdded = hA2.renderedPoint(addedId, 0)!;
								expect(Math.abs(pAdded[0] - pRef[0] - macDx / kx)).toBeLessThanOrEqual(0.5);
								expect(Math.abs(pAdded[1] - pRef[1])).toBeLessThanOrEqual(0.5);
							} finally {
								hA2.destroy();
							}
						} finally {
							hB.destroy();
						}
					} finally {
						hA.destroy();
					}
				},
			),
			{ numRuns: 1000 },
		);
	});
});
