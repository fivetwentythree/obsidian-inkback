/**
 * Metrics-calibrated per-cluster HTML+SVG renderer and headless Chrome 2x DPR PNG rasterizer.
 *
 * Uses normal CSS flow for Markdown lines and drawing spaces inside headless Chrome, then a tiny
 * inline layout script reads real DOM `offsetTop` and `Range` character rects to place every
 * stroke with the exact same `charOrigin` / `spaceTop` math as `obsidian-inkback/src/editor.ts`.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { getStroke } from "perfect-freehand";
import type { AnnotationCluster, TurnManifest } from "./cluster.js";
import { resolveAnchor, splitLines, type Space, type Stroke, type SubmissionEnvelope } from "./protocol.js";

const execFileAsync = promisify(execFile);

const MAC_CHROME_CANDIDATES = [
	process.env.CHROME_PATH,
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter((p): p is string => typeof p === "string" && p.length > 0);

export function findChromeBinary(): string | null {
	for (const p of MAC_CHROME_CANDIDATES) {
		if (existsSync(p)) return p;
	}
	return null;
}

function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Render basic Obsidian Live-Preview inline Markdown while tracking source character offsets
 * so `char` anchors can map accurately onto rendered text nodes.
 */
function renderMarkdownLineHtml(raw: string): { html: string; isBullet: boolean; headingLevel: number; visibleOffsetShift: number } {
	const h = /^(#{1,6})\s+(.*)$/.exec(raw);
	if (h) {
		return {
			html: renderInline(h[2]),
			isBullet: false,
			headingLevel: h[1].length,
			visibleOffsetShift: h[1].length + 1,
		};
	}
	const b = /^(\s*[-*+]\s+)(.*)$/.exec(raw);
	if (b) {
		return {
			html: renderInline(b[2]),
			isBullet: true,
			headingLevel: 0,
			visibleOffsetShift: b[1].length,
		};
	}
	return { html: raw ? renderInline(raw) : "&nbsp;", isBullet: false, headingLevel: 0, visibleOffsetShift: 0 };
}

function renderInline(s: string): string {
	let out = escapeHtml(s);
	out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	out = out.replace(/(^|[\s(])_([^_]+)_(?=[\s.,;:!?)]|$)/g, "$1<em>$2</em>");
	out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
	return out;
}

function strokeSvgPath(s: Stroke): { d: string; filled: boolean } {
	if (s.tool === "highlighter" || s.points.length === 1) {
		const d = s.points.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
		return { d, filled: false };
	}
	const outline = getStroke(s.points, {
		size: s.size * 1.4,
		thinning: 0.45,
		smoothing: 0.5,
		streamline: 0.45,
		simulatePressure: false,
		last: true,
	});
	if (outline.length < 2) {
		const d = s.points.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
		return { d, filled: false };
	}
	let d = `M${outline[0][0].toFixed(1)} ${outline[0][1].toFixed(1)}`;
	for (let i = 1; i < outline.length; i++) {
		const [x0, y0] = outline[i - 1];
		const [x1, y1] = outline[i];
		d += ` Q${x0.toFixed(1)} ${y0.toFixed(1)} ${((x0 + x1) / 2).toFixed(1)} ${((y0 + y1) / 2).toFixed(1)}`;
	}
	d += " Z";
	return { d, filled: true };
}

export interface RenderedCluster {
	clusterId: string;
	html: string;
	width: number;
	height: number;
	htmlPath?: string;
	pngPath?: string;
	rasterized: boolean;
}

interface PlacedStrokeMeta {
	id: string;
	layer: "under" | "over";
	d: string;
	filled: boolean;
	color: string;
	size: number;
	opacity: number;
	line?: number;
	space?: string;
	char?: { line: number; ch: number; dx: number; dy: number };
}

export function renderClusterHtml(
	sub: SubmissionEnvelope,
	manifest: TurnManifest,
	cluster: AnnotationCluster,
	contextLines = 3,
): { html: string; width: number; height: number } {
	const lines = splitLines(sub.submittedNoteText);
	const start = Math.max(0, cluster.startLine - contextLines);
	const end = Math.min(Math.max(0, lines.length - 1), cluster.endLine + contextLines);
	const m = manifest.metrics;
	const colW = Math.round(manifest.contentWidth);
	const padLeft = 52;
	const padRight = 220;
	const padTop = 32;
	const activeSet = new Set(cluster.strokeIds);

	const spacesAfter = new Map<number, Space[]>();
	for (const sp of sub.inkSnapshot.spaces) {
		const ln = sp.after === "end" ? Math.max(0, lines.length - 1) : resolveAnchor(lines, sp.after.line, sp.after.hash)[0];
		if (ln >= start && ln <= end && (cluster.spaceIds.includes(sp.id) || sub.roundSpaceIds.includes(sp.id))) {
			const list = spacesAfter.get(ln) ?? [];
			list.push(sp);
			spacesAfter.set(ln, list);
		}
	}

	const rowsHtml: string[] = [];
	const lineShifts: Record<number, number> = {};
	let estHeight = 0;

	for (let l = start; l <= end; l++) {
		const raw = lines[l] ?? "";
		const rendered = renderMarkdownLineHtml(raw);
		lineShifts[l] = rendered.visibleOffsetShift;
		const cls = [
			"line",
			rendered.isBullet ? "is-bullet" : "",
			rendered.headingLevel ? `is-h${rendered.headingLevel}` : "",
		]
			.filter(Boolean)
			.join(" ");
		rowsHtml.push(
			`<div class="${cls}" data-line="${l}" data-shift="${rendered.visibleOffsetShift}"><span class="ln">${l + 1}</span><span class="txt">${rendered.html}</span></div>`,
		);
		const charsPerRow = Math.max(24, Math.floor(colW / Math.max(6, m.fontSize * 0.52)));
		estHeight += Math.max(1, Math.ceil((raw.length || 1) / charsPerRow)) * m.lineHeight;
		const sps = spacesAfter.get(l);
		if (sps) {
			for (const sp of sps) {
				rowsHtml.push(`<div class="space" data-space="${escapeHtml(sp.id)}" style="height:${sp.height}px"></div>`);
				estHeight += sp.height;
			}
		}
	}

	const strokesMeta: PlacedStrokeMeta[] = [];
	let maxRight = colW + padRight;
	let extraBottom = 40;

	for (const s of sub.inkSnapshot.strokes) {
		const isCurrent = activeSet.has(s.id);
		const isEarlier = s.round !== undefined && s.round < sub.round;
		if (!isCurrent && !isEarlier) continue;

		const spec = strokeSvgPath(s);
		if (!spec.d) continue;
		const color = s.color === "ink" ? "#111827" : s.color;
		const opacity = isEarlier ? 0.16 : s.tool === "highlighter" ? 0.42 : 0.96;

		if (s.space) {
			if (!cluster.spaceIds.includes(s.space) && !sub.roundSpaceIds.includes(s.space)) continue;
			for (const [px] of s.points) if (px + 24 > maxRight) maxRight = Math.ceil(px + 24);
			strokesMeta.push({
				id: s.id,
				layer: s.tool === "highlighter" ? "under" : "over",
				d: spec.d,
				filled: spec.filled,
				color,
				size: s.size,
				opacity,
				space: s.space,
			});
			continue;
		}
		const [ln] = resolveAnchor(lines, s.anchor.line, s.anchor.hash);
		if (ln < start || ln > end) continue;
		for (const [px, py] of s.points) {
			if (px + 24 > maxRight) maxRight = Math.ceil(px + 24);
			if (ln === end && py + 24 > extraBottom) extraBottom = Math.ceil(py + 24);
		}
		strokesMeta.push({
			id: s.id,
			layer: s.tool === "highlighter" ? "under" : "over",
			d: spec.d,
			filled: spec.filled,
			color,
			size: s.size,
			opacity,
			line: ln,
			char: s.char,
		});
	}

	const totalW = Math.min(1600, Math.ceil(padLeft + Math.max(colW + 80, maxRight)));
	const totalH = Math.min(2400, Math.max(180, Math.ceil(padTop + estHeight + extraBottom + 48)));

	const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: ${totalW}px; min-height: ${totalH}px; background: #ffffff; color: #111827; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", sans-serif; overflow: hidden; }
  .badge { position: absolute; top: 6px; right: 10px; font: 600 12px/18px ui-monospace, SFMono-Regular, monospace; background: #111827; color: #ffffff; padding: 2px 7px; border-radius: 4px; z-index: 10; }
  .stage { position: relative; margin-left: ${padLeft}px; margin-top: ${padTop}px; width: ${colW}px; }
  .line { position: relative; width: ${colW}px; font-size: ${m.fontSize}px; line-height: ${m.lineHeight}px; min-height: ${m.lineHeight}px; white-space: pre-wrap; word-break: break-word; z-index: 2; }
  .line.is-bullet { padding-left: 20px; }
  .line.is-bullet::before { content: "•"; position: absolute; left: 6px; color: #9ca3af; }
  .line.is-h1 { font-size: ${Math.round(m.fontSize * 1.45)}px; font-weight: 700; }
  .line.is-h2 { font-size: ${Math.round(m.fontSize * 1.25)}px; font-weight: 700; }
  .line.is-h3 { font-size: ${Math.round(m.fontSize * 1.1)}px; font-weight: 600; }
  .line code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.9em; background: #f3f4f6; padding: 0 3px; border-radius: 3px; }
  .ln { position: absolute; left: -44px; top: 0; width: 34px; text-align: right; color: #9ca3af; font: 11px/${m.lineHeight}px ui-monospace, SFMono-Regular, monospace; user-select: none; }
  .space { position: relative; width: ${colW}px; border-top: 1px dashed #d1d5db; border-bottom: 1px dashed #d1d5db; background: repeating-linear-gradient(to bottom, transparent 0, transparent 31px, #f3f4f6 31px, #f3f4f6 32px); z-index: 1; }
  svg.under { position: absolute; left: 0; top: 0; overflow: visible; z-index: 1; pointer-events: none; }
  svg.over { position: absolute; left: 0; top: 0; overflow: visible; z-index: 5; pointer-events: none; }
</style>
</head>
<body>
  <div class="badge">[${escapeHtml(cluster.id)}] round ${sub.round} · lines ${start + 1}–${end + 1}</div>
  <div class="stage" id="stage">
    <svg class="under" id="svg-under" width="${totalW}" height="${totalH}"></svg>
    ${rowsHtml.join("\n    ")}
    <svg class="over" id="svg-over" width="${totalW}" height="${totalH}"></svg>
  </div>
  <script>
  (function() {
    const strokes = ${JSON.stringify(strokesMeta)};
    const savedMetrics = ${JSON.stringify(sub.inkSnapshot.metrics ?? null)};
    const NS = "http://www.w3.org/2000/svg";
    const stage = document.getElementById("stage");
    const under = document.getElementById("svg-under");
    const over = document.getElementById("svg-over");

    // Measure Chrome body typography with the exact same probe sample as obsidian-inkback/src/editor.ts
    const sample = "etaoin shrdlu cmfwyp vbgkqj xz 0123456789";
    const probe = document.createElement("span");
    probe.textContent = sample;
    probe.style.cssText = "position:fixed;visibility:hidden;white-space:pre;font-size:${m.fontSize}px;line-height:${m.lineHeight}px;";
    document.body.appendChild(probe);
    const chromeCharW = probe.getBoundingClientRect().width / sample.length;
    probe.remove();

    const clampScale = (v) => (Number.isFinite(v) && v > 0 ? Math.min(4, Math.max(0.25, v)) : 1);
    const kx = savedMetrics && savedMetrics.charWidth > 0 && chromeCharW > 0 ? clampScale(chromeCharW / savedMetrics.charWidth) : 1;
    const ky = savedMetrics && savedMetrics.lineHeight > 0 ? clampScale(${m.lineHeight} / savedMetrics.lineHeight) : 1;

    // Rescale drawing space heights by ky so space ink aligns with its band
    for (const spEl of stage.querySelectorAll(".space")) {
      const h = parseFloat(spEl.style.height || "0");
      if (h > 0 && ky !== 1) spEl.style.height = Math.ceil(h * ky) + "px";
    }

    const sRect = stage.getBoundingClientRect();

    function charRectInLine(lineEl, rawCh) {
      const txt = lineEl.querySelector(".txt");
      if (!txt) return null;
      const shift = parseInt(lineEl.dataset.shift || "0", 10) || 0;
      let target = Math.max(0, rawCh - shift);
      const walker = document.createTreeWalker(txt, NodeFilter.SHOW_TEXT);
      let node;
      let lastNode = null;
      while ((node = walker.nextNode())) {
        lastNode = node;
        const len = node.nodeValue ? node.nodeValue.length : 0;
        if (target <= len) {
          const r = document.createRange();
          const idx = Math.min(target, Math.max(0, len - 1));
          r.setStart(node, idx);
          r.setEnd(node, Math.min(len, idx + 1));
          const rect = r.getBoundingClientRect();
          if (rect && rect.height > 0) return rect;
        }
        target -= len;
      }
      if (lastNode && lastNode.nodeValue && lastNode.nodeValue.length > 0) {
        const r = document.createRange();
        r.setStart(lastNode, lastNode.nodeValue.length - 1);
        r.setEnd(lastNode, lastNode.nodeValue.length);
        return r.getBoundingClientRect();
      }
      return null;
    }

    for (const st of strokes) {
      let ox = 0;
      let oy = 0;
      if (st.space) {
        const spEl = stage.querySelector('[data-space="' + st.space + '"]');
        if (!spEl) continue;
        oy = spEl.getBoundingClientRect().top - sRect.top;
      } else {
        const lnEl = stage.querySelector('[data-line="' + st.line + '"]');
        if (!lnEl) continue;
        oy = lnEl.getBoundingClientRect().top - sRect.top;
        if (st.char) {
          const cr = charRectInLine(lnEl, st.char.ch);
          if (cr) {
            const cx = cr.left - sRect.left;
            const cy = cr.top - sRect.top;
            ox = cx + kx * st.char.dx;
            oy = cy + ky * st.char.dy;
          }
        }
      }
      const p = document.createElementNS(NS, "path");
      p.setAttribute("d", st.d);
      const tf = kx === 1 && ky === 1
        ? "translate(" + ox.toFixed(1) + " " + oy.toFixed(1) + ")"
        : "translate(" + ox.toFixed(1) + " " + oy.toFixed(1) + ") scale(" + kx.toFixed(4) + " " + ky.toFixed(4) + ")";
      p.setAttribute("transform", tf);
      p.setAttribute("opacity", String(st.opacity));
      if (st.filled) {
        p.setAttribute("fill", st.color);
        p.setAttribute("stroke", "none");
      } else {
        p.setAttribute("fill", "none");
        p.setAttribute("stroke", st.color);
        p.setAttribute("stroke-width", String(st.size));
        p.setAttribute("stroke-linecap", "round");
        p.setAttribute("stroke-linejoin", "round");
      }
      (st.layer === "under" ? under : over).appendChild(p);
    }
  })();
  </script>
</body>
</html>`;

	return { html, width: totalW, height: totalH };
}

export async function renderClustersToDir(
	sub: SubmissionEnvelope,
	manifest: TurnManifest,
	outDir: string,
	opts: { rasterize?: boolean; chromePath?: string | null } = {},
): Promise<RenderedCluster[]> {
	mkdirSync(outDir, { recursive: true });
	const chrome = opts.rasterize === false ? null : (opts.chromePath ?? findChromeBinary());
	const results: RenderedCluster[] = [];

	for (const cluster of manifest.clusters) {
		const { html, width, height } = renderClusterHtml(sub, manifest, cluster);
		const htmlPath = join(outDir, `${cluster.id}.html`);
		writeFileSync(htmlPath, html, "utf8");
		let pngPath: string | undefined;
		let rasterized = false;
		if (chrome) {
			const targetPng = join(outDir, `${cluster.id}.png`);
			try {
				await execFileAsync(
					chrome,
					[
						"--headless=new",
						"--disable-gpu",
						"--hide-scrollbars",
						"--force-device-scale-factor=2",
						"--virtual-time-budget=1500",
						`--window-size=${width},${height}`,
						`--screenshot=${targetPng}`,
						`file://${htmlPath}`,
					],
					{ timeout: 15_000 },
				);
				if (existsSync(targetPng)) {
					pngPath = targetPng;
					rasterized = true;
				}
			} catch {
				// Leave HTML crop available if Chrome fails in a restricted environment.
			}
		}
		results.push({ clusterId: cluster.id, html, width, height, htmlPath, pngPath, rasterized });
	}
	return results;
}
