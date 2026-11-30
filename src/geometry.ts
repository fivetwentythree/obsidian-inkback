/**
 * Stroke geometry: SVG paths and hit testing. Pure functions over points in px.
 *
 * - Notes pens (pressure) and highlighters: filled perfect-freehand outlines.
 * - Ballpoint and dashed pens from other editors: a stroked centerline with round caps.
 * - Snapped shapes: straight segments.
 */
import { getStroke } from "perfect-freehand";
import type { Point, Stroke } from "./model";

const fmt = (n: number): string => (Math.round(n * 100) / 100).toString();

export interface PathSpec {
	d: string;
	/** Filled outline (true) or stroked centerline (false). */
	filled: boolean;
	dash?: string;
}

function outline(pts: number[][]): string {
	if (pts.length < 2) return "";
	let d = `M${fmt(pts[0][0])},${fmt(pts[0][1])}Q`;
	for (let i = 0; i < pts.length; i++) {
		const a = pts[i];
		const b = pts[(i + 1) % pts.length];
		d += `${fmt(a[0])},${fmt(a[1])} ${fmt((a[0] + b[0]) / 2)},${fmt((a[1] + b[1]) / 2)} `;
	}
	return d.trimEnd() + "Z";
}

const constantPressure = (points: readonly Point[]): boolean => points.every((p) => Math.abs(p[2] - points[0][2]) < 0.01);

export function polylinePath(points: readonly Point[], ox: number, oy: number): string {
	return points.map((p, i) => `${i ? "L" : "M"}${fmt(p[0] + ox)},${fmt(p[1] + oy)}`).join("");
}

export function curvePath(points: readonly Point[], ox: number, oy: number): string {
	if (points.length === 0) return "";
	const x = (i: number): number => points[i][0] + ox;
	const y = (i: number): number => points[i][1] + oy;
	if (points.length === 1) return `M${fmt(x(0))},${fmt(y(0))}L${fmt(x(0) + 0.01)},${fmt(y(0))}`;
	if (points.length === 2) return `M${fmt(x(0))},${fmt(y(0))}L${fmt(x(1))},${fmt(y(1))}`;
	let d = `M${fmt(x(0))},${fmt(y(0))}`;
	for (let i = 1; i < points.length - 1; i++) {
		d += `Q${fmt(x(i))},${fmt(y(i))} ${fmt((x(i) + x(i + 1)) / 2)},${fmt((y(i) + y(i + 1)) / 2)}`;
	}
	const n = points.length - 1;
	return d + `L${fmt(x(n))},${fmt(y(n))}`;
}

export function dashArray(size: number): string {
	const k = Math.max(1, size / 1.6);
	return `${fmt(Math.max(0.5, 7 * k - size))} ${fmt(5 * k + size)}`;
}

/** Path for a stroke whose local origin is at (ox, oy) in overlay coordinates. */
export function strokePath(s: Pick<Stroke, "tool" | "style" | "shape" | "size" | "points">, ox: number, oy: number, last = true): PathSpec {
	if (s.points.length === 0) return { d: "", filled: false };
	if (s.shape) return { d: polylinePath(s.points, ox, oy), filled: false };
	const box = bbox(s.points);
	if (s.tool === "pen" && Math.max(box.w, box.h) < s.size * 1.5) {
		// A tap or a tiny flick (the dot of a question mark): tapers would erase it, so draw a dot.
		let maxP = 0;
		for (const p of s.points) if (p[2] > maxP) maxP = p[2];
		const r = Math.max(1, s.size * (0.55 + 0.45 * maxP));
		const cx = box.x + box.w / 2 + ox;
		const cy = box.y + box.h / 2 + oy;
		return { d: `M${fmt(cx - r)},${fmt(cy)}a${fmt(r)},${fmt(r)} 0 1,0 ${fmt(2 * r)},0a${fmt(r)},${fmt(r)} 0 1,0 ${fmt(-2 * r)},0Z`, filled: true };
	}
	if (s.tool === "pen" && s.style !== "notes") {
		return { d: curvePath(s.points, ox, oy), filled: false, dash: s.style === "dashed" || s.style === "dotted" ? dashArray(s.size) : undefined };
	}
	const pts = s.points.map((p) => [p[0] + ox, p[1] + oy, p[2]]);
	if (s.tool === "highlighter") {
		return {
			d: outline(getStroke(pts, { size: s.size, thinning: 0, smoothing: 0.5, streamline: 0.3, simulatePressure: false, last })),
			filled: true,
		};
	}
	return {
		d: outline(
			getStroke(pts, {
				size: s.size,
				thinning: 0.6,
				smoothing: 0.5,
				streamline: 0.35,
				simulatePressure: constantPressure(s.points),
				last,
				start: { cap: true, taper: s.size * 4 },
				end: { cap: true, taper: s.size * 4 },
			}),
		),
		filled: true,
	};
}

export interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

export function bbox(points: readonly Point[], pad = 0): Box {
	let x0 = Infinity;
	let y0 = Infinity;
	let x1 = -Infinity;
	let y1 = -Infinity;
	for (const [x, y] of points) {
		x0 = Math.min(x0, x);
		y0 = Math.min(y0, y);
		x1 = Math.max(x1, x);
		y1 = Math.max(y1, y);
	}
	return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + 2 * pad, h: y1 - y0 + 2 * pad };
}

function segDist2(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax;
	const dy = by - ay;
	const len = dx * dx + dy * dy;
	const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len));
	const qx = ax + t * dx - px;
	const qy = ay + t * dy - py;
	return qx * qx + qy * qy;
}

function cross(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
	return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function onSeg(ax: number, ay: number, bx: number, by: number, px: number, py: number): boolean {
	return (
		px >= Math.min(ax, bx) - 1e-9 &&
		px <= Math.max(ax, bx) + 1e-9 &&
		py >= Math.min(ay, by) - 1e-9 &&
		py <= Math.max(ay, by) + 1e-9
	);
}

function segsIntersect(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
	const d1 = cross(cx, cy, dx, dy, ax, ay);
	const d2 = cross(cx, cy, dx, dy, bx, by);
	const d3 = cross(ax, ay, bx, by, cx, cy);
	const d4 = cross(ax, ay, bx, by, dx, dy);
	if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
	if (d1 === 0 && onSeg(cx, cy, dx, dy, ax, ay)) return true;
	if (d2 === 0 && onSeg(cx, cy, dx, dy, bx, by)) return true;
	if (d3 === 0 && onSeg(ax, ay, bx, by, cx, cy)) return true;
	return d4 === 0 && onSeg(ax, ay, bx, by, dx, dy);
}

function segSegWithin(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number, r2: number): boolean {
	if (segsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return true;
	return (
		segDist2(ax, ay, cx, cy, dx, dy) <= r2 ||
		segDist2(bx, by, cx, cy, dx, dy) <= r2 ||
		segDist2(cx, cy, ax, ay, bx, by) <= r2 ||
		segDist2(dx, dy, ax, ay, bx, by) <= r2
	);
}

/** True when the segment from (ax, ay) to (bx, by), widened by `radius`, touches the scaled stroke. */
export function hitsStroke(
	points: readonly Point[],
	size: number,
	ox: number,
	oy: number,
	ax: number,
	ay: number,
	bx: number,
	by: number,
	radius: number,
	kx = 1,
	ky = 1,
): boolean {
	const r = radius + (size * ((kx + ky) / 2)) / 2;
	const r2 = r * r;
	const b = bbox(points);
	const x0 = b.x * kx + ox - r;
	const y0 = b.y * ky + oy - r;
	const x1 = (b.x + b.w) * kx + ox + r;
	const y1 = (b.y + b.h) * ky + oy + r;
	const minX = Math.min(ax, bx);
	const maxX = Math.max(ax, bx);
	const minY = Math.min(ay, by);
	const maxY = Math.max(ay, by);
	if (maxX < x0 || minX > x1 || maxY < y0 || minY > y1) return false;
	for (let i = 0; i < points.length; i++) {
		const px = points[i][0] * kx + ox;
		const py = points[i][1] * ky + oy;
		if (segDist2(px, py, ax, ay, bx, by) <= r2) return true;
		if (i > 0) {
			const qx = points[i - 1][0] * kx + ox;
			const qy = points[i - 1][1] * ky + oy;
			if (segSegWithin(ax, ay, bx, by, qx, qy, px, py, r2)) return true;
		}
	}
	return false;
}

/** True when any point or segment of stroke `a` comes within `dist` px of scaled stroke `b`. */
export function strokesTouch(
	a: readonly Point[],
	aox: number,
	aoy: number,
	b: readonly Point[],
	box: number,
	boy: number,
	dist: number,
	bkx = 1,
	bky = 1,
): boolean {
	if (a.length === 0 || b.length === 0) return false;
	const ba = bbox(a, dist);
	const bb = bbox(b, 0);
	const bx0 = bb.x * bkx + box;
	const by0 = bb.y * bky + boy;
	const bx1 = (bb.x + bb.w) * bkx + box;
	const by1 = (bb.y + bb.h) * bky + boy;
	if (ba.x + aox + ba.w < bx0 || bx1 < ba.x + aox || ba.y + aoy + ba.h < by0 || by1 < ba.y + aoy) {
		return false;
	}
	const r2 = dist * dist;
	const stepA = Math.max(1, Math.floor(a.length / 64));
	const stepB = Math.max(1, Math.floor(b.length / 64));
	for (let i = 0; i < a.length; i += stepA) {
		const iNext = Math.min(a.length - 1, i + stepA);
		const ax = a[i][0] + aox;
		const ay = a[i][1] + aoy;
		const bx = a[iNext][0] + aox;
		const by = a[iNext][1] + aoy;
		for (let j = 0; j < b.length; j += stepB) {
			const jNext = Math.min(b.length - 1, j + stepB);
			const cx = b[j][0] * bkx + box;
			const cy = b[j][1] * bky + boy;
			const dx = b[jNext][0] * bkx + box;
			const dy = b[jNext][1] * bky + boy;
			if (segSegWithin(ax, ay, bx, by, cx, cy, dx, dy, r2)) return true;
			if (jNext === b.length - 1) break;
		}
		if (iNext === a.length - 1) break;
	}
	return false;
}

/** Drop points closer than `minDist` to the previous kept point (keeps the last point). */
export function thin(points: Point[], minDist: number): Point[] {
	if (points.length < 3) return points;
	const out: Point[] = [points[0]];
	const m2 = minDist * minDist;
	for (let i = 1; i < points.length - 1; i++) {
		const a = out[out.length - 1];
		const p = points[i];
		if ((p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2 >= m2) out.push(p);
	}
	out.push(points[points.length - 1]);
	return out;
}
