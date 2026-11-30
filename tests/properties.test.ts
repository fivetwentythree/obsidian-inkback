import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { hitsStroke } from "../src/geometry";
import { mergeInk } from "../src/merge";
import {
	INK_VERSION,
	PEN_STYLES,
	SHAPE_KINDS,
	fitSpacesToInk,
	hashLine,
	parseInk,
	quantizePoints,
	serializeInk,
	sidecarPath,
	type Anchor,
	type CharAnchor,
	type InkFile,
	type Point,
	type ReviewMeta,
	type Space,
	type Stroke,
} from "../src/model";
import { CHAR_W, createEditorHarness } from "./editor-harness";
import { TFile } from "./obsidian-stub";

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

// ---------------------------------------------------------------------------------------------
// Arbitraries matching canonical v2 sidecar values
// ---------------------------------------------------------------------------------------------

const arbSafeKey = fc.oneof(
	fc.stringMatching(/^[a-z][a-z0-9_]{0,8}$/).filter(
		(k) =>
			![
				"id",
				"tool",
				"color",
				"size",
				"style",
				"anchor",
				"xy",
				"p",
				"points",
				"shape",
				"text",
				"char",
				"space",
				"round",
				"page",
				"after",
				"height",
				"submittedAt",
				"version",
				"contentWidth",
				"strokes",
				"spaces",
				"pages",
				"review",
			].includes(k),
	),
	fc.constantFrom("toString", "valueOf", "constructor"),
);

const arbJsonLeaf: fc.Arbitrary<unknown> = fc.oneof(
	fc.integer({ min: -1000, max: 1000 }),
	fc.string({ maxLength: 16 }),
	fc.boolean(),
	fc.constant(null),
);

const arbExtra = fc
	.array(fc.tuple(arbSafeKey, arbJsonLeaf), { minLength: 0, maxLength: 3 })
	.map((entries): Record<string, unknown> | undefined => {
		if (entries.length === 0) return undefined;
		const out: Record<string, unknown> = {};
		for (const [k, v] of entries) out[k] = v;
		return out;
	});

const arbPoint: fc.Arbitrary<Point> = fc
	.tuple(
		fc.integer({ min: -5000, max: 10000 }),
		fc.integer({ min: -5000, max: 10000 }),
		fc.integer({ min: 0, max: 100 }),
	)
	.map(([x, y, p]) => [x / 10, y / 10, p / 100]);

const arbAnchor: fc.Arbitrary<Anchor> = fc.record({
	line: fc.integer({ min: 0, max: 200 }),
	hash: fc.stringMatching(/^[a-z0-9]{1,8}$/),
});

const arbCharAnchor = (line: number): fc.Arbitrary<CharAnchor> =>
	fc.record({
		line: fc.constant(line),
		ch: fc.integer({ min: 0, max: 80 }),
		dx: fc.integer({ min: -5000, max: 5000 }).map((n) => n / 10),
		dy: fc.integer({ min: -1000, max: 1000 }).map((n) => n / 10),
	});

const arbSpace = (idArb: fc.Arbitrary<string>): fc.Arbitrary<Space> =>
	fc
		.record({
			id: idArb,
			after: fc.oneof(arbAnchor, fc.constant("end" as const)),
			height: fc.integer({ min: 48, max: 2000 }),
			extra: arbExtra,
		})
		.map((sp) => {
			const out: Space = { id: sp.id, after: sp.after, height: sp.height };
			if (sp.extra) out.extra = sp.extra;
			return out;
		});

const arbStroke = (idArb: fc.Arbitrary<string>, spaceIds: readonly string[]): fc.Arbitrary<Stroke> =>
	fc
		.record({
			id: idArb,
			tool: fc.constantFrom("pen" as const, "highlighter" as const),
			color: fc.constantFrom("ink", "#0072B2", "#D55E00", "#F0E442"),
			size: fc.integer({ min: 10, max: 300 }).map((n) => n / 10),
			style: fc.constantFrom(...PEN_STYLES),
			shape: fc.option(fc.constantFrom(...SHAPE_KINDS), { nil: undefined }),
			anchor: arbAnchor,
			points: fc.array(arbPoint, { minLength: 1, maxLength: 12 }),
			round: fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
			spaceIdx: spaceIds.length ? fc.option(fc.integer({ min: 0, max: spaceIds.length - 1 }), { nil: undefined }) : fc.constant(undefined),
			hasText: fc.boolean(),
			hasChar: fc.boolean(),
			textDeltaLine: fc.integer({ min: 0, max: 3 }),
			textCh: fc.integer({ min: 0, max: 40 }),
			textEndCh: fc.integer({ min: 0, max: 40 }),
			extra: arbExtra,
		})
		.chain((r) =>
			arbCharAnchor(r.anchor.line).map((char) => {
				const s: Stroke = {
					id: r.id,
					tool: r.tool,
					color: r.color,
					size: r.size,
					anchor: r.anchor,
					points: quantizePoints(r.points),
				};
				if (r.tool === "pen") s.style = r.style;
				if (r.shape) s.shape = r.shape;
				if (r.tool === "highlighter" && r.hasText) {
					const endLine = r.anchor.line + r.textDeltaLine;
					const endCh = r.textDeltaLine === 0 ? Math.max(r.textCh, r.textEndCh) : r.textEndCh;
					s.text = { ch: r.textCh, endLine, endCh };
				} else if (r.hasChar) {
					s.char = char;
				}
				if (r.spaceIdx !== undefined) s.space = spaceIds[r.spaceIdx];
				if (r.round !== undefined) s.round = r.round;
				if (r.extra) s.extra = r.extra;
				return s;
			}),
		);

const arbReview: fc.Arbitrary<ReviewMeta | undefined> = fc
	.option(
		fc.record({
			round: fc.option(fc.integer({ min: 1, max: 10 }), { nil: undefined }),
			submittedAt: fc.option(
				fc.integer({ min: 0, max: 5000 }).map((s) => new Date(1700000000000 + s * 1000).toISOString()),
				{ nil: undefined },
			),
			extra: arbExtra,
		}),
		{ nil: undefined },
	)
	.map((r) => {
		if (!r || (r.round === undefined && r.submittedAt === undefined && !r.extra)) return undefined;
		const out: ReviewMeta = {};
		if (r.round !== undefined) out.round = r.round;
		if (r.submittedAt !== undefined) out.submittedAt = r.submittedAt;
		if (r.extra) out.extra = r.extra;
		return out;
	});

const arbMetrics = fc.option(
	fc.record({
		fontSize: fc.integer({ min: 1000, max: 2800 }).map((n) => n / 100),
		lineHeight: fc.integer({ min: 1400, max: 4400 }).map((n) => n / 100),
		charWidth: fc.integer({ min: 500, max: 1600 }).map((n) => n / 100),
	}),
	{ nil: undefined },
);

const arbInkFile: fc.Arbitrary<InkFile> = fc
	.uniqueArray(fc.stringMatching(/^sp[0-9]{1,3}$/), { minLength: 0, maxLength: 4 })
	.chain((spIds) =>
		fc.record({
			contentWidth: fc.integer({ min: 0, max: 1400 }),
			metrics: arbMetrics,
			spaces: fc.tuple(...spIds.map((id) => arbSpace(fc.constant(id)))),
			strokeIds: fc.uniqueArray(fc.stringMatching(/^s[0-9]{1,3}$/), { minLength: 0, maxLength: 8 }),
			review: arbReview,
			extra: arbExtra,
		}).chain((base) =>
			fc.tuple(...base.strokeIds.map((id) => arbStroke(fc.constant(id), spIds))).map((strokes) => {
				const out: InkFile = {
					version: INK_VERSION,
					contentWidth: base.contentWidth,
					strokes,
					spaces: base.spaces,
				};
				if (base.metrics) out.metrics = base.metrics;
				if (base.review) out.review = base.review;
				if (base.extra) out.extra = base.extra;
				return out;
			}),
		),
	);

function cloneInk(f: InkFile): InkFile {
	return parseInk(serializeInk(f));
}

// ---------------------------------------------------------------------------------------------
// Property tests (1,000+ runs each)
// ---------------------------------------------------------------------------------------------

describe("property-based sidecar round-trip determinism", () => {
	it("parseInk(serializeInk(x)) is strictly idempotent and preserves all unknown keys (1,000 runs)", () => {
		fc.assert(
			fc.property(arbInkFile, (ink) => {
				fitSpacesToInk(ink);
				const once = serializeInk(ink);
				const parsed = parseInk(once);
				expect(parsed.malformed).toBeUndefined();
				expect(parsed.dropped).toBeUndefined();
				expect(serializeInk(parsed)).toBe(once);
				expect(serializeInk(parseInk(serializeInk(parsed)))).toBe(once);

				if (ink.extra) {
					for (const [k, v] of Object.entries(ink.extra)) {
						expect(parsed.extra && hasOwn(parsed.extra, k)).toBe(true);
						expect(parsed.extra?.[k]).toEqual(v);
					}
				}
				if (ink.review?.extra) {
					for (const [k, v] of Object.entries(ink.review.extra)) {
						expect(parsed.review?.extra && hasOwn(parsed.review.extra, k)).toBe(true);
						expect(parsed.review?.extra?.[k]).toEqual(v);
					}
				}
				for (let i = 0; i < ink.strokes.length; i++) {
					const ex = ink.strokes[i].extra;
					if (!ex) continue;
					const got = parsed.strokes[i].extra;
					for (const [k, v] of Object.entries(ex)) {
						expect(got !== undefined && hasOwn(got, k)).toBe(true);
						expect(got?.[k]).toEqual(v);
					}
				}
				for (let i = 0; i < ink.spaces.length; i++) {
					const ex = ink.spaces[i].extra;
					if (!ex) continue;
					const got = parsed.spaces[i].extra;
					for (const [k, v] of Object.entries(ex)) {
						expect(got !== undefined && hasOwn(got, k)).toBe(true);
						expect(got?.[k]).toEqual(v);
					}
				}
			}),
			{ numRuns: 1000 },
		);
	});
});

describe("property-based three-way merge laws", () => {
	it("satisfies left-identity when nothing changed locally (1,000 runs)", () => {
		fc.assert(
			fc.property(arbInkFile, arbInkFile, (rawBase, rawRemote) => {
				const base = cloneInk(rawBase);
				const remote = cloneInk(rawRemote);
				if (remote.contentWidth === 0) remote.contentWidth = base.contentWidth;
				if (!remote.metrics && base.metrics) remote.metrics = { ...base.metrics };
				const m = mergeInk(base, cloneInk(base), remote);
				expect(m.dirty).toBe(false);
				expect(serializeInk(m.ink)).toBe(serializeInk(remote));
			}),
			{ numRuns: 1000 },
		);
	});

	it("satisfies right-identity when nothing changed remotely (1,000 runs)", () => {
		fc.assert(
			fc.property(arbInkFile, arbInkFile, (rawBase, rawLocal) => {
				const base = cloneInk(rawBase);
				const local = cloneInk(rawLocal);
				if (local.contentWidth === 0) local.contentWidth = base.contentWidth;
				if (base.metrics) local.metrics = { ...base.metrics };
				const m = mergeInk(base, local, cloneInk(base));
				expect(m.ink.strokes.map((s) => s.id).sort()).toEqual(local.strokes.map((s) => s.id).sort());
				for (const lsp of local.spaces) {
					const msp = m.ink.spaces.find((x) => x.id === lsp.id);
					expect(msp).toEqual(lsp);
				}
				expect(m.ink.review).toEqual(local.review);
				expect(m.ink.extra).toEqual(local.extra);
			}),
			{ numRuns: 1000 },
		);
	});

	it("preserves all concurrent additions, erasures, space resizes, unknown keys, and space integrity (1,000 runs)", () => {
		fc.assert(
			fc.property(
				arbInkFile,
				fc.integer({ min: 1, max: 500 }),
				fc.integer({ min: 1, max: 20 }),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				arbSafeKey,
				arbSafeKey,
				(rawBase, resizeDelta, lineShift, eraseFirstLocal, deleteFirstSpaceRemote, addStrokeInFirstSpaceLocal, localExtraKey, remoteExtraKey) => {
					const base = cloneInk(rawBase);
					const local = cloneInk(base);
					const remote = cloneInk(base);

					// Local mutations: optionally erase first stroke, add a new local stroke, resize spaces, bump review, add unknown keys
					const erasedLocalId = eraseFirstLocal && local.strokes.length > 0 ? local.strokes.shift()!.id : null;
					const newLocalStroke: Stroke = {
						id: "loc_new",
						tool: "pen",
						color: "#0072B2",
						size: 2.4,
						style: "notes",
						anchor: { line: 0, hash: "abc" },
						points: [
							[1, 2, 0.5],
							[10, 12, 0.6],
						],
						round: 2,
						extra: { [localExtraKey]: "from-local" },
					};
					if (addStrokeInFirstSpaceLocal && local.spaces.length > 0) {
						newLocalStroke.space = local.spaces[0].id;
					}
					local.strokes.push(newLocalStroke);
					for (const sp of local.spaces) sp.height += resizeDelta;
					local.review = {
						round: (base.review?.round ?? 0) + 1,
						submittedAt: "2026-11-30T12:00:00.000Z",
						...(base.review?.extra ? { extra: { ...base.review.extra } } : {}),
					};
					local.extra = { ...(local.extra ?? {}), [localExtraKey]: "file-local" };

					// Remote mutations: re-anchor strokes, add a remote stroke, optionally delete first space, add review.extra & file extra
					for (const st of remote.strokes) st.anchor = { line: st.anchor.line + lineShift, hash: st.anchor.hash };
					const newRemoteStroke: Stroke = {
						id: "rem_new",
						tool: "pen",
						color: "#D55E00",
						size: 2,
						style: "notes",
						anchor: { line: 1, hash: "def" },
						points: [
							[3, 4, 0.5],
							[20, 22, 0.5],
						],
						round: 1,
					};
					remote.strokes.push(newRemoteStroke);
					const deletedSpaceId = deleteFirstSpaceRemote && remote.spaces.length > 0 ? remote.spaces.shift()!.id : null;
					remote.review = {
						...(remote.review ?? {}),
						extra: { ...(remote.review?.extra ?? {}), [remoteExtraKey]: "review-remote" },
					};
					if (remoteExtraKey !== localExtraKey) {
						remote.extra = { ...(remote.extra ?? {}), [remoteExtraKey]: "file-remote" };
					}

					const m = mergeInk(base, local, remote);
					const ids = new Set(m.ink.strokes.map((s) => s.id));
					const spaceIds = new Set(m.ink.spaces.map((sp) => sp.id));

					// 1. Concurrent additions survive
					expect(ids.has("loc_new")).toBe(true);
					expect(ids.has("rem_new")).toBe(true);
					// 2. Local erasure stays erased
					if (erasedLocalId) expect(ids.has(erasedLocalId)).toBe(false);
					// 3. Space referential integrity: no surviving stroke references a deleted space that existed on either side
					for (const st of m.ink.strokes) {
						if (!st.space) continue;
						const knownOnEitherSide = local.spaces.some((x) => x.id === st.space) || remote.spaces.some((x) => x.id === st.space);
						if (knownOnEitherSide) expect(spaceIds.has(st.space)).toBe(true);
					}
					// 4. Local space resizes survive on every space kept in remote
					for (const rSp of remote.spaces) {
						const mergedSp = m.ink.spaces.find((x) => x.id === rSp.id);
						if (!mergedSp) continue;
						const baseSp = base.spaces.find((x) => x.id === rSp.id);
						if (baseSp) expect(mergedSp.height).toBe(baseSp.height + resizeDelta);
					}
					// 5. Unknown keys from both sides survive
					expect(m.ink.review?.extra?.[remoteExtraKey]).toBe("review-remote");
					expect(m.ink.extra?.[localExtraKey]).toBe("file-local");
					if (remoteExtraKey !== localExtraKey) {
						expect(m.ink.extra?.[remoteExtraKey]).toBe("file-remote");
					}
					// 6. If remote deleted first space and local did NOT draw in it (nor did any surviving stroke use it), space stays deleted
					if (deletedSpaceId && !m.ink.strokes.some((st) => st.space === deletedSpaceId)) {
						expect(spaceIds.has(deletedSpaceId)).toBe(false);
					}
				},
			),
			{ numRuns: 1000 },
		);
	});
});

describe("property-based eraser geometry & CodeMirror ChangeSet tracking", () => {
	it("hitsStroke always detects crossing line segments (1,000 runs)", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: -500, max: 500 }),
				fc.integer({ min: -500, max: 500 }),
				fc.integer({ min: 5, max: 200 }),
				fc.integer({ min: 5, max: 200 }),
				fc.integer({ min: -100, max: 100 }),
				fc.integer({ min: -100, max: 100 }),
				(mx, my, dx1, dy2, ox, oy) => {
					// Horizontal stroke through (mx, my), vertical eraser through (mx, my)
					const p1: Point = [mx - dx1 - ox, my - oy, 0.5];
					const p2: Point = [mx + dx1 - ox, my - oy, 0.5];
					expect(hitsStroke([p1, p2], 2, ox, oy, mx, my - dy2, mx, my + dy2, 4)).toBe(true);
				},
			),
			{ numRuns: 1000 },
		);
	});

	it("preserves strokes and never writes stale anchors back across randomized edit + out-of-order sync sequences (1,000 runs)", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.oneof(
						fc.record({ kind: fc.constant("draw-pen" as const), line: fc.integer({ min: 0, max: 5 }), ch: fc.integer({ min: 0, max: 12 }) }),
						fc.record({ kind: fc.constant("draw-hl" as const), line: fc.integer({ min: 0, max: 5 }), a: fc.integer({ min: 0, max: 8 }), len: fc.integer({ min: 2, max: 8 }) }),
						fc.record({ kind: fc.constant("draw-margin" as const), line: fc.integer({ min: 0, max: 5 }) }),
						fc.record({ kind: fc.constant("edit-prefix" as const), line: fc.integer({ min: 0, max: 5 }), text: fc.stringMatching(/^[a-z]{1,6} $/) }),
						fc.record({ kind: fc.constant("ooo-reply" as const), insertAt: fc.integer({ min: 0, max: 3 }), linesAdded: fc.integer({ min: 1, max: 4 }) }),
					),
					{ minLength: 3, maxLength: 8 },
				),
				async (ops) => {
					const initial = [
						"alpha zero line text here",
						"beta one line text here",
						"gamma two line text here",
						"delta three line text here",
						"epsilon four line text here",
						"zeta five line text here",
					].join("\n");
					const h = await createEditorHarness("Note.md", initial, 500);
					const side = sidecarPath("Note.md", "Attachments/Ink");
					const doc = h.store.get("Note.md");
					let expectedCount = 0;

					try {
						for (const op of ops) {
							const lineCount = h.view.state.doc.lines;
							if (op.kind === "draw-pen") {
								const ln = Math.min(op.line, lineCount - 1);
								const lineObj = h.view.state.doc.line(ln + 1);
								const ch = Math.min(op.ch, Math.max(0, lineObj.length - 3));
								const y = h.lineTop(ln) + 10;
								h.drawStroke(
									[
										[ch * CHAR_W, y],
										[(ch + 2) * CHAR_W, y],
									],
									"pen",
								);
								expectedCount++;
							} else if (op.kind === "draw-hl") {
								const ln = Math.min(op.line, lineCount - 1);
								const lineObj = h.view.state.doc.line(ln + 1);
								if (lineObj.length >= 3) {
									const a = Math.min(op.a, lineObj.length - 2);
									const b = Math.min(a + op.len, lineObj.length);
									const y = h.lineTop(ln) + 10;
									h.drawStroke(
										[
											[a * CHAR_W, y],
											[b * CHAR_W, y],
										],
										"highlighter",
									);
									expectedCount++;
									const latest = doc.ink.strokes[doc.ink.strokes.length - 1];
									expect(latest.text).toBeDefined();
									expect(latest.char).toBeUndefined();
								}
							} else if (op.kind === "draw-margin") {
								const ln = Math.min(op.line, lineCount - 1);
								const y = h.lineTop(ln) + 10;
								h.drawStroke(
									[
										[540, y],
										[580, y],
									],
									"pen",
								);
								expectedCount++;
								const latest = doc.ink.strokes[doc.ink.strokes.length - 1];
								expect(latest.char).toBeUndefined();
							} else if (op.kind === "edit-prefix") {
								const ln = Math.min(op.line, lineCount - 1);
								const lineObj = h.view.state.doc.line(ln + 1);
								// Capture char-anchored strokes on this line before edit
								const before = doc.ink.strokes
									.filter((s) => s.char && s.char.line === ln)
									.map((s) => ({ id: s.id, oldCh: s.char!.ch }));
								h.dispatchUser({ from: lineObj.from, insert: op.text });
								await h.store.flush(doc);
								for (const b of before) {
									const cur = doc.ink.strokes.find((s) => s.id === b.id);
									expect(cur?.char?.ch).toBe(b.oldCh + op.text.length);
								}
							} else if (op.kind === "ooo-reply") {
								await h.store.flush(doc);
								const insertAfter = Math.min(op.insertAt, lineCount - 1);
								const replyLines = Array.from({ length: op.linesAdded }, (_, k) => `> reply ${expectedCount}_${k}`);
								const currentOnDisk = h.vault.files.get(side);
								if (currentOnDisk) {
									const remote = parseInk(currentOnDisk);
									const shiftedIds = new Map<string, number>();
									for (const s of remote.strokes) {
										if (s.anchor.line > insertAfter) {
											s.anchor.line += op.linesAdded;
											if (s.char) s.char.line += op.linesAdded;
											if (s.text) s.text.endLine += op.linesAdded;
											shiftedIds.set(s.id, s.anchor.line);
										}
									}
									// Deliver re-anchored .json FIRST before .md arrives!
									h.vault.files.set(side, serializeInk(remote));
									await h.store.onChange(new TFile(side));
									// Flush before .md arrives (e.g. from timer/tab switch): must NOT revert shifted anchors!
									await h.store.flush(doc);
									const afterEarlyFlush = parseInk(h.vault.files.get(side) ?? "");
									for (const [id, wantLine] of shiftedIds) {
										expect(afterEarlyFlush.strokes.find((s) => s.id === id)?.anchor.line).toBe(wantLine);
									}
								}
								// Now deliver matching .md edit
								const target = h.view.state.doc.line(insertAfter + 1);
								h.dispatchExternal({ from: target.to, insert: "\n" + replyLines.join("\n") });
							}
						}

						await h.store.flush(doc);
						expect(doc.ink.strokes).toHaveLength(expectedCount);
						if (expectedCount > 0) {
							const persisted = parseInk(h.vault.files.get(side) ?? "");
							expect(persisted.malformed).toBeUndefined();
							expect(persisted.strokes).toHaveLength(expectedCount);
							// Verify every stroke's hash matches a real line in the final document
							const finalLines = h.view.state.doc.toString().split("\n");
							for (const s of persisted.strokes) {
								expect(s.anchor.line).toBeGreaterThanOrEqual(0);
								expect(s.anchor.line).toBeLessThan(finalLines.length);
								expect(hashLine(finalLines[s.anchor.line])).toBe(s.anchor.hash);
							}
						}
					} finally {
						h.destroy();
					}
				},
			),
			{ numRuns: 1000 },
		);
	});
});
