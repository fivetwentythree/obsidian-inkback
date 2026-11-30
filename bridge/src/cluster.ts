/**
 * Deterministic spatial clustering (union-find) and structured Turn Manifest builder.
 *
 * Groups only the submitted round's strokes and drawing spaces into tight annotated regions,
 * resolving exact target lines, highlighted text substrings, char-anchored words, and typed diffs.
 */
import { hashLine, resolveAnchor, splitLines, type DiffHunk, type Metrics, type Space, type Stroke, type SubmissionEnvelope, type TurnIntent } from "./protocol.js";

export type ClusterKind = "inline_mark" | "margin_note" | "drawing_space" | "mixed";

export interface BBox {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface AnnotationCluster {
	id: string;
	kind: ClusterKind;
	startLine: number;
	endLine: number;
	anchorLine: number;
	anchorHash: string;
	quotedLines: Array<{ line: number; text: string }>;
	highlightedQuotes: string[];
	charAnchoredWords: string[];
	strokeIds: string[];
	spaceIds: string[];
	bbox: BBox;
}

export interface TurnManifest {
	sessionId: string;
	notePath: string;
	round: number;
	submissionId: string;
	intent: TurnIntent;
	contentWidth: number;
	metrics: Metrics;
	typedDiff: DiffHunk[];
	priorOpenDecisions: string[];
	clusters: AnnotationCluster[];
	noteLineCount: number;
}

const DEFAULT_METRICS: Metrics = { fontSize: 16, lineHeight: 24, charWidth: 8.8 };

function strokeLocalBBox(s: Stroke): BBox {
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const [x, y] of s.points) {
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
	}
	if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
	const pad = s.size / 2;
	return { x: minX - pad, y: minY - pad, w: Math.max(1, maxX - minX + s.size), h: Math.max(1, maxY - minY + s.size) };
}

function boxesClose(a: BBox, b: BBox, padX: number, padY: number): boolean {
	return !(a.x + a.w + padX < b.x || b.x + b.w + padX < a.x || a.y + a.h + padY < b.y || b.y + b.h + padY < a.y);
}

function wordAround(lineText: string, ch: number): string {
	if (!lineText) return "";
	const clamped = Math.min(Math.max(0, ch), Math.max(0, lineText.length - 1));
	let l = clamped;
	let r = clamped;
	while (l > 0 && /[\w'-]/.test(lineText[l - 1])) l--;
	while (r < lineText.length && /[\w'-]/.test(lineText[r])) r++;
	const w = lineText.slice(l, r).trim();
	return w || lineText.trim().slice(0, 48);
}

export function buildTurnManifest(sub: SubmissionEnvelope, priorOpenDecisions: readonly string[] = []): TurnManifest {
	const lines = splitLines(sub.submittedNoteText);
	const metrics = sub.inkSnapshot.metrics ?? DEFAULT_METRICS;
	const contentWidth = sub.inkSnapshot.contentWidth > 50 ? sub.inkSnapshot.contentWidth : 700;

	const activeIds = new Set(sub.roundStrokeIds);
	const activeStrokes = sub.inkSnapshot.strokes.filter((s) => activeIds.has(s.id) || s.round === sub.round);
	const spaceById = new Map<string, Space>(sub.inkSnapshot.spaces.map((sp) => [sp.id, sp]));

	// Compute approximate document-space Y for each line (using authoring lineHeight + space heights)
	const spaceAfterLine = new Map<number, Space[]>();
	for (const sp of sub.inkSnapshot.spaces) {
		const ln = sp.after === "end" ? Math.max(0, lines.length - 1) : resolveAnchor(lines, sp.after.line, sp.after.hash)[0];
		const list = spaceAfterLine.get(ln) ?? [];
		list.push(sp);
		spaceAfterLine.set(ln, list);
	}

	const lineTop = new Array<number>(Math.max(1, lines.length)).fill(0);
	const spaceTop = new Map<string, number>();
	let yCursor = 0;
	for (let i = 0; i < lines.length; i++) {
		lineTop[i] = yCursor;
		// Estimate wrapped rows from contentWidth and charWidth
		const charsPerRow = Math.max(20, Math.floor(contentWidth / Math.max(4, metrics.charWidth)));
		const rows = Math.max(1, Math.ceil((lines[i].length || 1) / charsPerRow));
		yCursor += rows * metrics.lineHeight;
		const afterSpaces = spaceAfterLine.get(i);
		if (afterSpaces) {
			for (const sp of afterSpaces) {
				spaceTop.set(sp.id, yCursor);
				yCursor += sp.height;
			}
		}
	}

	interface Item {
		stroke: Stroke;
		resolvedLine: number;
		docBox: BBox;
		isMargin: boolean;
		isSpace: boolean;
	}

	const items: Item[] = activeStrokes.map((s) => {
		const local = strokeLocalBBox(s);
		if (s.space) {
			const sp = spaceById.get(s.space);
			const ln = !sp || sp.after === "end" ? Math.max(0, lines.length - 1) : resolveAnchor(lines, sp.after.line, sp.after.hash)[0];
			const st = spaceTop.get(s.space) ?? lineTop[ln] ?? 0;
			return {
				stroke: s,
				resolvedLine: ln,
				docBox: { x: local.x, y: st + local.y, w: local.w, h: local.h },
				isMargin: false,
				isSpace: true,
			};
		}
		const [ln] = resolveAnchor(lines, s.anchor.line, s.anchor.hash);
		const top = lineTop[ln] ?? 0;
		const docBox = { x: local.x, y: top + local.y, w: local.w, h: local.h };
		const linePixelEnd = Math.min(contentWidth, (lines[ln]?.length ?? 0) * metrics.charWidth);
		const isMargin = docBox.x > linePixelEnd + metrics.charWidth * 1.5 || docBox.x + docBox.w < -metrics.charWidth;
		return { stroke: s, resolvedLine: ln, docBox, isMargin, isSpace: false };
	});

	// Union-Find clustering
	const parent = items.map((_, i) => i);
	const find = (i: number): number => {
		while (parent[i] !== i) {
			parent[i] = parent[parent[i]];
			i = parent[i];
		}
		return i;
	};
	const union = (a: number, b: number): void => {
		const ra = find(a);
		const rb = find(b);
		if (ra !== rb) parent[rb] = ra;
	};

	const padX = Math.max(28, metrics.charWidth * 4);
	const padY = Math.max(20, metrics.lineHeight * 1.15);

	for (let i = 0; i < items.length; i++) {
		for (let j = i + 1; j < items.length; j++) {
			const a = items[i];
			const b = items[j];
			if (a.stroke.space && a.stroke.space === b.stroke.space) {
				union(i, j);
				continue;
			}
			if (a.resolvedLine === b.resolvedLine && boxesClose(a.docBox, b.docBox, padX * 1.8, padY * 1.5)) {
				union(i, j);
				continue;
			}
			if (boxesClose(a.docBox, b.docBox, padX, padY)) {
				union(i, j);
			}
		}
	}

	const groups = new Map<number, Item[]>();
	for (let i = 0; i < items.length; i++) {
		const root = find(i);
		const list = groups.get(root) ?? [];
		list.push(items[i]);
		groups.set(root, list);
	}

	const rawClusters = [...groups.values()].map((members) => {
		let minLine = Infinity;
		let maxLine = -Infinity;
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		const spaceIds = new Set<string>();
		const highlightedQuotes = new Set<string>();
		const charAnchoredWords = new Set<string>();
		let hasSpace = false;
		let hasMargin = false;
		let hasInline = false;

		for (const m of members) {
			if (m.resolvedLine < minLine) minLine = m.resolvedLine;
			if (m.resolvedLine > maxLine) maxLine = m.resolvedLine;
			if (m.docBox.x < minX) minX = m.docBox.x;
			if (m.docBox.y < minY) minY = m.docBox.y;
			if (m.docBox.x + m.docBox.w > maxX) maxX = m.docBox.x + m.docBox.w;
			if (m.docBox.y + m.docBox.h > maxY) maxY = m.docBox.y + m.docBox.h;
			if (m.isSpace && m.stroke.space) {
				hasSpace = true;
				spaceIds.add(m.stroke.space);
			} else if (m.isMargin) {
				hasMargin = true;
			} else {
				hasInline = true;
			}

			if (m.stroke.text) {
				const sl = m.resolvedLine;
				const el = Math.min(lines.length - 1, Math.max(sl, m.stroke.text.endLine));
				const parts: string[] = [];
				for (let l = sl; l <= el; l++) {
					const t = lines[l] ?? "";
					const a = l === sl ? m.stroke.text.ch : 0;
					const b = l === el ? m.stroke.text.endCh : t.length;
					parts.push(t.slice(a, b));
				}
				const q = parts.join(" ").trim();
				if (q) highlightedQuotes.add(q);
			}
			if (m.stroke.char) {
				const word = wordAround(lines[m.resolvedLine] ?? "", m.stroke.char.ch);
				if (word) charAnchoredWords.add(word);
			}
		}

		// Pick the primary non-blank anchor line inside [minLine, maxLine]
		let anchorLine = Math.min(Math.max(0, minLine), Math.max(0, lines.length - 1));
		for (let l = minLine; l <= maxLine; l++) {
			if ((lines[l] ?? "").trim() !== "") {
				anchorLine = l;
				break;
			}
		}

		let kind: ClusterKind = "inline_mark";
		if (hasSpace && (hasInline || hasMargin)) kind = "mixed";
		else if (hasSpace) kind = "drawing_space";
		else if (hasMargin && hasInline) kind = "mixed";
		else if (hasMargin) kind = "margin_note";

		const ctxStart = Math.max(0, minLine - 1);
		const ctxEnd = Math.min(Math.max(0, lines.length - 1), maxLine + 1);
		const quotedLines: Array<{ line: number; text: string }> = [];
		for (let l = ctxStart; l <= ctxEnd; l++) {
			quotedLines.push({ line: l, text: lines[l] ?? "" });
		}

		return {
			kind,
			startLine: minLine,
			endLine: maxLine,
			anchorLine,
			anchorHash: hashLine(lines[anchorLine] ?? ""),
			quotedLines,
			highlightedQuotes: [...highlightedQuotes],
			charAnchoredWords: [...charAnchoredWords],
			strokeIds: members.map((m) => m.stroke.id),
			spaceIds: [...spaceIds],
			bbox: { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) },
		};
	});

	// Deterministic top-to-bottom, left-to-right ordering -> stable cluster IDs c1, c2, ...
	rawClusters.sort((a, b) => a.startLine - b.startLine || a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
	const clusters: AnnotationCluster[] = rawClusters.map((c, idx) => ({ id: `c${idx + 1}`, ...c }));

	return {
		sessionId: sub.sessionId,
		notePath: sub.notePath,
		round: sub.round,
		submissionId: sub.submissionId,
		intent: sub.intent,
		contentWidth,
		metrics,
		typedDiff: sub.typedDiff,
		priorOpenDecisions: [...priorOpenDecisions],
		clusters,
		noteLineCount: lines.length,
	};
}
