/**
 * Three-way merge of a sidecar that changed on disk with the ink held in memory.
 *
 * `base` is the file as this plugin last read or wrote it, `local` is memory, `remote` is the new
 * file (inkback re-anchoring strokes after a reply, or another device syncing). Remote wins for
 * every stroke and space it has, because its anchors match the note text it was written against.
 * Local additions since `base` are kept; local erasures since `base` stay erased; items the remote
 * removed since `base` are removed.
 */
import { InkFile, ReviewMeta, Space, Stroke } from "./model";

export interface MergeResult {
	ink: InkFile;
	/** True when the merged ink differs from `remote`, so it has to be written back. */
	dirty: boolean;
}

function mergeItems<T extends { id: string }>(base: readonly T[], local: readonly T[], remote: readonly T[]): { items: T[]; dirty: boolean } {
	const baseIds = new Set(base.map((x) => x.id));
	const localIds = new Set(local.map((x) => x.id));
	let dirty = false;
	const items: T[] = [];
	for (const r of remote) {
		if (baseIds.has(r.id) && !localIds.has(r.id)) {
			dirty = true; // erased here since the last read
			continue;
		}
		items.push(r);
	}
	const remoteIds = new Set(remote.map((x) => x.id));
	for (const l of local) {
		if (remoteIds.has(l.id) || baseIds.has(l.id)) continue;
		items.push(l); // drawn here since the last read
		dirty = true;
	}
	return { items, dirty };
}

function sameReview(a?: ReviewMeta, b?: ReviewMeta): boolean {
	return (a?.round ?? null) === (b?.round ?? null) && (a?.submittedAt ?? null) === (b?.submittedAt ?? null);
}

export function mergeInk(base: InkFile, local: InkFile, remote: InkFile): MergeResult {
	const s = mergeItems<Stroke>(base.strokes, local.strokes, remote.strokes);
	const sp = mergeItems<Space>(base.spaces, local.spaces, remote.spaces);
	const localReviewChanged = !sameReview(base.review, local.review);
	const review = localReviewChanged ? local.review : remote.review;
	const ink: InkFile = {
		...remote,
		contentWidth: remote.contentWidth || local.contentWidth,
		strokes: s.items,
		spaces: sp.items,
		review,
	};
	return { ink, dirty: s.dirty || sp.dirty || (localReviewChanged && !sameReview(local.review, remote.review)) };
}
