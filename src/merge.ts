/**
 * Three-way merge of a sidecar that changed on disk with the ink held in memory.
 *
 * `base` is the file as this plugin last read or wrote it, `local` is memory, `remote` is the new
 * file (inkback re-anchoring strokes after a reply, or another device syncing). Remote wins for
 * anchors it changed, while local additions, erasures, space resizes, and unknown keys on both
 * sides survive. A space referenced by a surviving stroke is kept alive so no stroke is orphaned.
 */
import { Anchor, CharAnchor, InkFile, Metrics, ReviewMeta, Space, Stroke, TextRange, inkScale, rescaleStroke } from "./model";

export interface MergeResult {
	ink: InkFile;
	/** True when the merged ink differs from `remote`, so it has to be written back. */
	dirty: boolean;
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

function setProp(o: Record<string, unknown>, k: string, v: unknown): void {
	if (k === "__proto__") Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
	else o[k] = v;
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
		return true;
	}
	const oa = a as Record<string, unknown>;
	const ob = b as Record<string, unknown>;
	const ka = Object.keys(oa);
	if (ka.length !== Object.keys(ob).length) return false;
	for (const k of ka) if (!hasOwn(ob, k) || !deepEqual(oa[k], ob[k])) return false;
	return true;
}

function sameAnchor(a: Anchor | "end", b: Anchor | "end"): boolean {
	if (a === "end" || b === "end") return a === b;
	return a.line === b.line && a.hash === b.hash;
}

function sameChar(a?: CharAnchor, b?: CharAnchor): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return a.line === b.line && a.ch === b.ch && a.dx === b.dx && a.dy === b.dy;
}

function sameText(a?: TextRange, b?: TextRange): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return a.ch === b.ch && a.endLine === b.endLine && a.endCh === b.endCh;
}

function mergeExtra(
	base?: Record<string, unknown>,
	local?: Record<string, unknown>,
	remote?: Record<string, unknown>,
): Record<string, unknown> | undefined {
	if (!base && !local && !remote) return undefined;
	const out: Record<string, unknown> = {};
	if (remote) {
		for (const k of Object.keys(remote)) {
			const inBase = base !== undefined && hasOwn(base, k);
			const inLocal = local !== undefined && hasOwn(local, k);
			if (inBase && !inLocal) continue;
			if (inBase && inLocal && deepEqual(remote[k], base[k]) && !deepEqual(local[k], base[k])) {
				setProp(out, k, local[k]);
			} else {
				setProp(out, k, remote[k]);
			}
		}
	}
	if (local) {
		for (const k of Object.keys(local)) {
			if (remote && hasOwn(remote, k)) continue;
			if (base && hasOwn(base, k)) continue;
			setProp(out, k, local[k]);
		}
	}
	return Object.keys(out).length ? out : undefined;
}

function mergeStroke(b: Stroke | undefined, l: Stroke, r: Stroke): { item: Stroke; dirty: boolean } {
	const remoteMoved =
		!b || !sameAnchor(r.anchor, b.anchor) || !sameChar(r.char, b.char) || !sameText(r.text, b.text);
	const localMoved =
		b !== undefined && (!sameAnchor(l.anchor, b.anchor) || !sameChar(l.char, b.char) || !sameText(l.text, b.text));
	const keepLocalPos = !remoteMoved && localMoved;
	const extra = mergeExtra(b?.extra, l.extra, r.extra);
	const item: Stroke = {
		...r,
		anchor: keepLocalPos ? l.anchor : r.anchor,
	};
	if (keepLocalPos) {
		if (l.char) item.char = l.char;
		else delete item.char;
		if (l.text) item.text = l.text;
		else delete item.text;
	}
	if (extra) item.extra = extra;
	else delete item.extra;
	const dirty =
		!sameAnchor(item.anchor, r.anchor) ||
		!sameChar(item.char, r.char) ||
		!sameText(item.text, r.text) ||
		!deepEqual(item.extra, r.extra);
	return { item, dirty };
}

function mergeSpace(b: Space | undefined, l: Space, r: Space): { item: Space; dirty: boolean } {
	const after = b && sameAnchor(r.after, b.after) && !sameAnchor(l.after, b.after) ? l.after : r.after;
	let height = r.height;
	if (b && l.height !== b.height) {
		height = r.height === b.height ? l.height : Math.max(l.height, r.height);
	}
	const extra = mergeExtra(b?.extra, l.extra, r.extra);
	const item: Space = { ...r, after, height };
	if (extra) item.extra = extra;
	else delete item.extra;
	const dirty = !sameAnchor(item.after, r.after) || item.height !== r.height || !deepEqual(item.extra, r.extra);
	return { item, dirty };
}

function mergeItems<T extends { id: string }>(
	base: readonly T[],
	local: readonly T[],
	remote: readonly T[],
	mergeOne: (b: T | undefined, l: T, r: T) => { item: T; dirty: boolean },
): { items: T[]; dirty: boolean } {
	const baseById = new Map(base.map((x) => [x.id, x]));
	const localById = new Map(local.map((x) => [x.id, x]));
	let dirty = false;
	const items: T[] = [];
	for (const r of remote) {
		const b = baseById.get(r.id);
		const l = localById.get(r.id);
		if (!l) {
			if (b) {
				dirty = true; // erased here since the last read
				continue;
			}
			items.push(r);
			continue;
		}
		const m = mergeOne(b, l, r);
		items.push(m.item);
		if (m.dirty) dirty = true;
	}
	const remoteIds = new Set(remote.map((x) => x.id));
	for (const l of local) {
		if (remoteIds.has(l.id) || baseById.has(l.id)) continue;
		items.push(l); // drawn here since the last read
		dirty = true;
	}
	return { items, dirty };
}

function sameReview(a?: ReviewMeta, b?: ReviewMeta): boolean {
	return (
		(a?.round ?? null) === (b?.round ?? null) &&
		(a?.submittedAt ?? null) === (b?.submittedAt ?? null) &&
		deepEqual(a?.extra, b?.extra)
	);
}

function mergeReview(b?: ReviewMeta, l?: ReviewMeta, r?: ReviewMeta): ReviewMeta | undefined {
	const localCoreChanged = (l?.round ?? null) !== (b?.round ?? null) || (l?.submittedAt ?? null) !== (b?.submittedAt ?? null);
	const remoteCoreChanged = (r?.round ?? null) !== (b?.round ?? null) || (r?.submittedAt ?? null) !== (b?.submittedAt ?? null);
	let round = r?.round;
	let submittedAt = r?.submittedAt;
	if (localCoreChanged && !remoteCoreChanged) {
		round = l?.round;
		submittedAt = l?.submittedAt;
	} else if (localCoreChanged && remoteCoreChanged) {
		const lr = l?.round ?? -1;
		const rr = r?.round ?? -1;
		if (lr > rr || (lr === rr && (l?.submittedAt ?? "") >= (r?.submittedAt ?? ""))) {
			round = l?.round;
			submittedAt = l?.submittedAt;
		}
	}
	const extra = mergeExtra(b?.extra, l?.extra, r?.extra);
	if (round === undefined && submittedAt === undefined && extra === undefined) return undefined;
	const out: ReviewMeta = {};
	if (round !== undefined) out.round = round;
	if (submittedAt !== undefined) out.submittedAt = submittedAt;
	if (extra !== undefined) out.extra = extra;
	return out;
}

function sameMetrics(a?: Metrics, b?: Metrics): boolean {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return a.fontSize === b.fontSize && a.lineHeight === b.lineHeight && a.charWidth === b.charWidth;
}

export function mergeInk(base: InkFile, local: InkFile, remote: InkFile): MergeResult {
	const metrics = remote.metrics ?? local.metrics;
	let localAdj = local;
	if (local.metrics && remote.metrics && !sameMetrics(local.metrics, remote.metrics)) {
		const [kx, ky] = inkScale(local.metrics, remote.metrics);
		const baseStrokeIds = new Set(base.strokes.map((x) => x.id));
		const remoteStrokeIds = new Set(remote.strokes.map((x) => x.id));
		const baseSpaceIds = new Set(base.spaces.map((x) => x.id));
		const remoteSpaceIds = new Set(remote.spaces.map((x) => x.id));
		localAdj = {
			...local,
			strokes: local.strokes.map((st) => (!baseStrokeIds.has(st.id) && !remoteStrokeIds.has(st.id) ? rescaleStroke(st, kx, ky) : st)),
			spaces: local.spaces.map((sp) =>
				!baseSpaceIds.has(sp.id) && !remoteSpaceIds.has(sp.id) ? { ...sp, height: Math.ceil(sp.height * ky) } : sp,
			),
		};
	}

	const s = mergeItems<Stroke>(base.strokes, localAdj.strokes, remote.strokes, mergeStroke);
	const sp = mergeItems<Space>(base.spaces, localAdj.spaces, remote.spaces, mergeSpace);

	// Keep any space referenced by a surviving stroke so concurrent delete + draw never orphans ink.
	const spaceIds = new Set(sp.items.map((x) => x.id));
	let spaceRestored = false;
	const localSpaces = new Map(localAdj.spaces.map((x) => [x.id, x]));
	const remoteSpaces = new Map(remote.spaces.map((x) => [x.id, x]));
	for (const st of s.items) {
		if (!st.space || spaceIds.has(st.space)) continue;
		const revived = localSpaces.get(st.space) ?? remoteSpaces.get(st.space);
		if (revived) {
			sp.items.push(revived);
			spaceIds.add(revived.id);
			spaceRestored = true;
		}
	}

	const review = mergeReview(base.review, local.review, remote.review);
	const extra = mergeExtra(base.extra, local.extra, remote.extra);
	const contentWidth = remote.contentWidth || local.contentWidth;
	const ink: InkFile = {
		...remote,
		contentWidth,
		strokes: s.items,
		spaces: sp.items,
	};
	if (metrics) ink.metrics = metrics;
	else delete ink.metrics;
	if (review) ink.review = review;
	else delete ink.review;
	if (extra) ink.extra = extra;
	else delete ink.extra;

	const dirty =
		s.dirty ||
		sp.dirty ||
		spaceRestored ||
		contentWidth !== remote.contentWidth ||
		!sameMetrics(metrics, remote.metrics) ||
		!sameReview(review, remote.review) ||
		!deepEqual(extra, remote.extra);
	return { ink, dirty };
}
