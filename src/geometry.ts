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
		const r = Math.max(1, s.size * (0.55 + 0.45 * Math.max(...s.points.map((p) => p[2]))));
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

/** True when the segment from (ax, ay) to (bx, by), widened by `radius`, touches the stroke. */
export function hitsStroke(points: readonly Point[], size: number, ox: number, oy: number, ax: number, ay: number, bx: number, by: number, radius: number): boolean {
	const r = radius + size / 2;
	const r2 = r * r;
	const b = bbox(points, r);
	const minX = Math.min(ax, bx);
	const maxX = Math.max(ax, bx);
	const minY = Math.min(ay, by);
	const maxY = Math.max(ay, by);
	if (maxX < b.x + ox || minX > b.x + ox + b.w || maxY < b.y + oy || minY > b.y + oy + b.h) return false;
	for (let i = 0; i < points.length; i++) {
		const px = points[i][0] + ox;
		const py = points[i][1] + oy;
		if (segDist2(px, py, ax, ay, bx, by) <= r2) return true;
		if (i > 0) {
			const qx = points[i - 1][0] + ox;
			const qy = points[i - 1][1] + oy;
			// eraser endpoints against the stroke segment
			if (segDist2(ax, ay, qx, qy, px, py) <= r2 || segDist2(bx, by, qx, qy, px, py) <= r2) return true;
		}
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
