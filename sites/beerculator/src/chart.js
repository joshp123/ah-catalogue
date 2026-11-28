/**
 * Interactive log-price SVG band chart for Beerculator.
 * Mirrors Albert Wine's multi-store coloured dots + orange Bonus ring,
 * diagonal-hatched 0.15★ value band, smooth in-place drag with pointer capture,
 * safe text-node tooltips, and two-way hover/click sync with the beer table.
 */

import { BAND_EPS, formatReviewsShort, getStoreMeta, getTabMeta } from "./core.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const FONT_SANS = '"Karla", -apple-system, BlinkMacSystemFont, system-ui, sans-serif';
const BONUS_COLOR = "#ff7900";
const CARD_BG = "#f6efe2";
const HANDLE_COLOR = "#102418";
const BELOW_COLOR = "#b9c2bc";
const GRID_COLOR = "#e4dbc9";
const AXIS_LINE = "#c3b7a4";
const AXIS_TXT = "#576d5f";

function el(tag, attrs = {}, text = "") {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text) node.textContent = text;
  return node;
}

function setTooltipLines(tooltip, title, metaParts1, metaParts2, statusTxt) {
  tooltip.textContent = "";
  const d1 = document.createElement("div");
  d1.className = "tt-title";
  d1.textContent = title;
  const d2 = document.createElement("div");
  d2.className = "tt-meta meta-row";
  for (const part of metaParts1) {
    if (!part) continue;
    const s = document.createElement("span");
    s.textContent = part;
    d2.appendChild(s);
  }
  const d3 = document.createElement("div");
  d3.className = "tt-meta meta-row";
  for (const part of metaParts2) {
    if (!part) continue;
    const s = document.createElement("span");
    s.textContent = part;
    d3.appendChild(s);
  }
  const d4 = document.createElement("div");
  d4.className = "tt-meta";
  d4.textContent = statusTxt;
  tooltip.append(d1, d2, d3, d4);
}

export function createBandChart({ svg, tooltip, onWindowLive, onHoverBid, onSelectBid }) {
  let ctx = null;

  function applyWindowAndDots(state) {
    if (!ctx) return;
    const {
      vm,
      xOf,
      wxMinEl,
      wxMaxEl,
      winRect,
      rangeBar,
      handleMin,
      handleMax,
      tickNodes,
      dotEntries,
      dotMap,
      pinRing,
      accentColor,
      isMobile,
    } = ctx;

    const minC = Math.max(vm.minDom, Math.min(vm.maxDom - vm.meta.minGap, state.minPrice));
    const maxC = Math.max(minC + vm.meta.minGap, Math.min(vm.maxDom, state.maxPrice));
    const wx1 = xOf(minC);
    const wx2 = xOf(maxC);

    winRect.setAttribute("x", wx1.toFixed(1));
    winRect.setAttribute("width", Math.max(2, wx2 - wx1).toFixed(1));
    wxMinEl.setAttribute("x1", wx1.toFixed(1));
    wxMinEl.setAttribute("x2", wx1.toFixed(1));
    wxMaxEl.setAttribute("x1", wx2.toFixed(1));
    wxMaxEl.setAttribute("x2", wx2.toFixed(1));
    rangeBar.setAttribute("x1", wx1.toFixed(1));
    rangeBar.setAttribute("x2", wx2.toFixed(1));

    handleMin.hit.setAttribute("cx", wx1.toFixed(1));
    handleMin.rect.setAttribute("x", (wx1 - 5).toFixed(1));
    const showMinL = minC > vm.minDom + 0.02;
    handleMin.label.textContent = showMinL ? vm.meta.fmtHandle(minC) : "";
    handleMin.label.setAttribute("x", wx1.toFixed(1));

    handleMax.hit.setAttribute("cx", wx2.toFixed(1));
    handleMax.rect.setAttribute("x", (wx2 - 5).toFixed(1));
    const showMaxL = maxC < vm.maxDom - 0.05;
    handleMax.label.textContent = showMaxL ? vm.meta.fmtHandle(maxC) : "";
    handleMax.label.setAttribute("x", wx2.toFixed(1));

    for (const tk of tickNodes) {
      const collide = (showMinL && Math.abs(tk.x - wx1) < 34) || (showMaxL && Math.abs(tk.x - wx2) < 34);
      tk.textNode.setAttribute("opacity", collide ? "0" : "1");
    }

    const isUnboundedMax = state.maxPrice >= vm.maxDom - 0.1 || state.maxPrice >= 90;

    for (const entry of dotEntries) {
      const { circle, p } = entry;
      const inWin = p.x >= minC - 1e-9 && (isUnboundedMax || p.x <= maxC + 1e-9);
      const okBns =
        state.bonusFilter === "all"
          ? true
          : state.bonusFilter === "this_week"
            ? p.bp.is_bonus
            : p.bp.is_next_week_offer;
      const inSel = p.inBand && inWin && okBns;
      const isSel = state.selectedBid === p.b.bid;
      const isHov = state.hoveredBid === p.b.bid;
      const isOffer = Boolean(p.bp.is_bonus || p.bp.is_next_week_offer);

      let r = isMobile ? 2.4 : 2.8;
      let fill = BELOW_COLOR;
      let stroke = "none";
      let strokeW = 0;
      let opacity = 0.55;

      if (inSel) {
        r = isOffer ? (isMobile ? 4.4 : 5.2) : isMobile ? 4.0 : 4.7;
        fill = isOffer ? BONUS_COLOR : accentColor;
        stroke = CARD_BG;
        strokeW = 1.5;
        opacity = 1;
      } else if (p.inBand) {
        r = isMobile ? 3.2 : 3.8;
        fill = CARD_BG;
        stroke = accentColor;
        strokeW = 1.5;
        opacity = 0.95;
      }

      if (isHov || isSel) {
        r += 1.8;
        stroke = HANDLE_COLOR;
        strokeW = 2;
        opacity = 1;
      }

      circle.setAttribute("r", String(r));
      circle.setAttribute("fill", fill);
      circle.setAttribute("stroke", stroke);
      circle.setAttribute("stroke-width", String(strokeW));
      circle.setAttribute("opacity", String(opacity));
      entry.inSelection = inSel;
    }

    pinRing.setAttribute("opacity", "0");
  }

  function renderFull(vm, state) {
    const containerWidth = Math.max(300, Math.round(svg.parentElement.clientWidth || 960));
    const isMobile = containerWidth < 560;
    const W = containerWidth;
    const H = isMobile ? 210 : 268;
    const pad = isMobile
      ? { top: 12, right: 16, bottom: 36, left: 54 }
      : { top: 14, right: 22, bottom: 38, left: 62 };

    const maxRatingSeen = vm.points.length ? Math.max(...vm.points.map((p) => p.y)) : 4.1;
    const onlyNa = state.tabs && state.tabs.size === 1 && state.tabs.has("na");
    const minR = onlyNa ? 2.2 : 2.65;
    const maxR = Math.max(4.15, Math.ceil((maxRatingSeen + 0.08) * 10) / 10);
    const accentColor = getTabMeta(vm.primaryTab).color;

    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const logMin = Math.log(vm.minDom);
    const logMax = Math.log(vm.maxDom);
    const xOf = (v) => pad.left + ((Math.log(Math.max(vm.minDom, Math.min(vm.maxDom, v))) - logMin) / (logMax - logMin)) * plotW;
    const vOfX = (x) => {
      const t = Math.max(0, Math.min(1, (x - pad.left) / plotW));
      return vm.meta.snap(Math.exp(logMin + t * (logMax - logMin)));
    };
    const yOf = (r) => pad.top + ((maxR - Math.max(minR, Math.min(maxR, r))) / (maxR - minR)) * plotH;

    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("height", String(H));
    svg.textContent = "";

    const defs = el("defs");
    const pat = el("pattern", {
      id: "bandHatch",
      width: 8,
      height: 8,
      patternUnits: "userSpaceOnUse",
      patternTransform: "rotate(45)",
    });
    pat.appendChild(
      el("line", {
        x1: 0,
        y1: 0,
        x2: 0,
        y2: 8,
        stroke: accentColor,
        "stroke-width": 1.6,
        "stroke-opacity": 0.28,
      })
    );
    defs.appendChild(pat);
    svg.appendChild(defs);

    const winRect = el("rect", {
      x: pad.left,
      y: pad.top,
      width: plotW,
      height: plotH,
      fill: "rgba(19, 42, 28, 0.065)",
      "pointer-events": "none",
    });
    const wxMinEl = el("line", {
      x1: pad.left,
      y1: pad.top,
      x2: pad.left,
      y2: H - pad.bottom,
      stroke: HANDLE_COLOR,
      opacity: "0.35",
      "stroke-width": 1,
      "stroke-dasharray": "3,3",
      "pointer-events": "none",
    });
    const wxMaxEl = el("line", {
      x1: W - pad.right,
      y1: pad.top,
      x2: W - pad.right,
      y2: H - pad.bottom,
      stroke: HANDLE_COLOR,
      opacity: "0.35",
      "stroke-width": 1,
      "stroke-dasharray": "3,3",
      "pointer-events": "none",
    });
    svg.append(winRect, wxMinEl, wxMaxEl);

    const yTicks = onlyNa
      ? [2.4, 2.8, 3.2, 3.6, 4.0]
      : maxR > 4.25
        ? [2.8, 3.2, 3.6, 4.0, 4.4]
        : [2.8, 3.1, 3.4, 3.7, 4.0];
    for (const r of yTicks) {
      const y = yOf(r);
      svg.appendChild(el("line", { x1: pad.left, y1: y, x2: W - pad.right, y2: y, stroke: GRID_COLOR, "pointer-events": "none" }));
      svg.appendChild(
        el(
          "text",
          {
            x: pad.left - 7,
            y: y + 3.5,
            fill: AXIS_TXT,
            "font-family": FONT_SANS,
            "font-size": isMobile ? 10 : 11,
            "text-anchor": "end",
            "pointer-events": "none",
          },
          r.toFixed(1)
        )
      );
    }

    const yLabelX = isMobile ? 11 : 13;
    const yLabelY = (pad.top + (H - pad.bottom)) / 2;
    svg.appendChild(
      el(
        "text",
        {
          x: yLabelX,
          y: yLabelY,
          transform: `rotate(-90, ${yLabelX}, ${yLabelY})`,
          fill: AXIS_TXT,
          "font-family": FONT_SANS,
          "font-size": isMobile ? 11 : 12,
          "font-weight": 600,
          "text-anchor": "middle",
          "dominant-baseline": "central",
          "pointer-events": "none",
        },
        "Untappd rating ★"
      )
    );

    const axisY = H - pad.bottom;
    svg.appendChild(el("line", { x1: pad.left, y1: axisY, x2: W - pad.right, y2: axisY, stroke: AXIS_LINE, "stroke-width": 1.2 }));

    const tickNodes = [];
    for (const t of vm.meta.ticks.filter((v) => v <= vm.maxDom * 0.97 && v >= vm.minDom * 1.02)) {
      const x = xOf(t);
      svg.appendChild(el("line", { x1: x, y1: axisY, x2: x, y2: axisY + 4, stroke: AXIS_LINE }));
      const lbl = vm.ax === "ppu" ? `${vm.symbol}${t.toFixed(2)}` : `${vm.symbol}${t % 1 === 0 ? t : t.toFixed(1)}`;
      const textNode = el(
        "text",
        {
          x,
          y: axisY + 18,
          fill: AXIS_TXT,
          "font-family": FONT_SANS,
          "font-size": isMobile ? 10 : 11,
          "text-anchor": "middle",
          "pointer-events": "none",
        },
        lbl
      );
      svg.appendChild(textNode);
      tickNodes.push({ x, textNode });
    }

    if (vm.frontier.length) {
      const ptsTop = [];
      const ptsBot = [];
      vm.frontier.forEach((f, i) => {
        const x = xOf(f.x);
        if (i > 0) {
          const prevR = vm.frontier[i - 1].y;
          ptsTop.push([x, yOf(prevR)]);
          ptsBot.push([x, yOf(Math.max(minR, prevR - BAND_EPS))]);
        }
        ptsTop.push([x, yOf(f.y)]);
        ptsBot.push([x, yOf(Math.max(minR, f.y - BAND_EPS))]);
      });
      const lastR = vm.frontier[vm.frontier.length - 1].y;
      ptsTop.push([W - pad.right, yOf(lastR)]);
      ptsBot.push([W - pad.right, yOf(Math.max(minR, lastR - BAND_EPS))]);

      const poly =
        "M " +
        ptsTop.map((pt) => `${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`).join(" L ") +
        " L " +
        [...ptsBot].reverse().map((pt) => `${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`).join(" L ") +
        " Z";
      svg.appendChild(el("path", { d: poly, fill: "url(#bandHatch)", "pointer-events": "none" }));
      svg.appendChild(
        el("path", {
          d: "M " + ptsTop.map((pt) => `${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`).join(" L "),
          fill: "none",
          stroke: accentColor,
          "stroke-width": 2.2,
          "pointer-events": "none",
        })
      );
    }

    const brushArea = el("rect", { x: pad.left, y: pad.top, width: plotW, height: plotH, fill: "transparent", class: "plot-brush" });
    brushArea.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const pid = ev.pointerId;
      try { brushArea.setPointerCapture(pid); } catch {}
      const rect = svg.getBoundingClientRect();
      const xStart = ((ev.clientX - rect.left) / rect.width) * W;
      const anchor = vOfX(xStart);
      let moved = false;
      const onMove = (mEv) => {
        if (mEv.pointerId !== pid) return;
        const xCurr = ((mEv.clientX - rect.left) / rect.width) * W;
        if (!moved && Math.abs(xCurr - xStart) < 6) return;
        moved = true;
        const curr = vOfX(xCurr);
        const nextMin = Math.max(vm.minDom, Math.min(anchor, curr));
        const nextMax = Math.min(vm.maxDom, Math.max(nextMin + vm.meta.minGap, Math.max(anchor, curr)));
        onWindowLive(nextMin, nextMax);
      };
      const onUp = (uEv) => {
        if (uEv && uEv.pointerId !== undefined && uEv.pointerId !== pid) return;
        try { brushArea.releasePointerCapture(pid); } catch {}
        brushArea.removeEventListener("pointermove", onMove);
        brushArea.removeEventListener("pointerup", onUp);
        brushArea.removeEventListener("pointercancel", onUp);
        brushArea.removeEventListener("lostpointercapture", onUp);
      };
      brushArea.addEventListener("pointermove", onMove);
      brushArea.addEventListener("pointerup", onUp);
      brushArea.addEventListener("pointercancel", onUp);
      brushArea.addEventListener("lostpointercapture", onUp);
    });
    svg.appendChild(brushArea);

    const dotEntries = [];
    const dotMap = new Map();
    const ordered = [...vm.points.filter((p) => !p.inBand), ...vm.points.filter((p) => p.inBand)];

    for (const p of ordered) {
      const step = isMobile ? 2.8 : 3.6;
      const offset = p.stackIndex === 0 ? 0 : (p.stackIndex % 2 === 1 ? -1 : 1) * Math.ceil(p.stackIndex / 2) * step;
      const cx = Math.max(pad.left + 4, Math.min(W - pad.right - 4, xOf(p.x) + offset));
      const cy = Math.max(pad.top + 4, Math.min(H - pad.bottom - 4, yOf(p.y)));
      const circle = el("circle", { cx: cx.toFixed(1), cy: cy.toFixed(1), r: 3.2, class: "chart-dot" });
      const entry = { circle, cx, cy, p, inSelection: false };

      circle.addEventListener("pointerenter", (ev) => {
        if (ev.pointerType !== "mouse") return;
        const sm = getStoreMeta(p.bp.store);
        const dealWord = p.bp.store === "ah" ? "Bonus deal" : "Offer";
        const status = entry.inSelection
          ? p.bp.is_next_week_offer && p.bp.price_was_eur
            ? `Next week's offer (regular ${vm.symbol}${p.bp.price_was_eur.toFixed(2)})`
            : p.bp.is_bonus && p.bp.price_was_eur
              ? `${dealWord} (was ${vm.symbol}${p.bp.price_was_eur.toFixed(2)})`
              : "Top pick for this price"
          : p.inBand
            ? "Top pick (outside range)"
            : `${p.gap.toFixed(2)}★ below best beer at ${vm.meta.fmt(p.x)}${vm.meta.suffix} (${p.top.toFixed(2)}★)`;
        const abvTxt = p.b.abv != null ? `${p.b.abv.toFixed(1)}%` : "";
        setTooltipLines(
          tooltip,
          p.b.display_name,
          [
            `${vm.meta.fmt(p.x)}${vm.meta.suffix}`,
            `${p.y.toFixed(2)}★ (${formatReviewsShort(p.b.ratings_count)})`,
            abvTxt,
          ],
          [sm.shortLabel, p.bp.pack_label, `${vm.symbol}${p.bp.price_eur.toFixed(2)}`],
          status
        );
        tooltip.hidden = false;
        const left = Math.min(W - 245, Math.max(8, cx + 12));
        const top = cy < 80 ? cy + 14 : Math.max(4, cy - 72);
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;
        onHoverBid(p.b.bid);
      });
      circle.addEventListener("pointerleave", (ev) => {
        if (ev.pointerType !== "mouse") return;
        tooltip.hidden = true;
        onHoverBid(null);
      });
      circle.addEventListener("click", (e) => {
        e.stopPropagation();
        tooltip.hidden = true;
        onSelectBid(p.b.bid);
      });

      svg.appendChild(circle);
      dotEntries.push(entry);
      dotMap.set(p.b.bid, entry);
    }

    const pinRing = el("circle", {
      cx: 0,
      cy: 0,
      r: 10.5,
      fill: "none",
      stroke: HANDLE_COLOR,
      "stroke-width": 1.6,
      "stroke-dasharray": "3,2",
      opacity: "0",
      "pointer-events": "none",
    });
    svg.appendChild(pinRing);

    const rangeBar = el("line", {
      x1: pad.left,
      y1: axisY,
      x2: W - pad.right,
      y2: axisY,
      stroke: HANDLE_COLOR,
      "stroke-width": 3,
      "stroke-linecap": "round",
    });
    svg.appendChild(rangeBar);

    const makeHandle = (which) => {
      const g = el("g", { class: "axis-handle", "data-handle": which });
      const hit = el("circle", { cx: pad.left, cy: axisY, r: isMobile ? 22 : 18, fill: "transparent" });
      const rect = el("rect", {
        x: pad.left - 5,
        y: axisY - 8,
        width: 10,
        height: 16,
        rx: 3,
        fill: HANDLE_COLOR,
        stroke: CARD_BG,
        "stroke-width": 1.5,
      });
      const label = el("text", {
        x: pad.left,
        y: axisY + 20,
        fill: HANDLE_COLOR,
        "font-family": FONT_SANS,
        "font-size": 11,
        "font-weight": 700,
        "text-anchor": "middle",
        "pointer-events": "none",
      });
      g.append(hit, rect, label);

      g.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const pid = ev.pointerId;
        try { g.setPointerCapture(pid); } catch {}
        const svgRect = svg.getBoundingClientRect();
        const onMove = (mEv) => {
          if (mEv.pointerId !== pid) return;
          const xLocal = ((mEv.clientX - svgRect.left) / svgRect.width) * W;
          const val = vOfX(xLocal);
          if (which === "min") {
            const nextMin = Math.max(vm.minDom, Math.min(state.maxPrice - vm.meta.minGap, val));
            onWindowLive(nextMin, state.maxPrice);
          } else {
            const nextMax = Math.min(vm.maxDom, Math.max(state.minPrice + vm.meta.minGap, val));
            onWindowLive(state.minPrice, nextMax);
          }
        };
        const onUp = (uEv) => {
          if (uEv && uEv.pointerId !== undefined && uEv.pointerId !== pid) return;
          try { g.releasePointerCapture(pid); } catch {}
          g.removeEventListener("pointermove", onMove);
          g.removeEventListener("pointerup", onUp);
          g.removeEventListener("pointercancel", onUp);
          g.removeEventListener("lostpointercapture", onUp);
        };
        g.addEventListener("pointermove", onMove);
        g.addEventListener("pointerup", onUp);
        g.addEventListener("pointercancel", onUp);
        g.addEventListener("lostpointercapture", onUp);
      });

      svg.appendChild(g);
      return { g, hit, rect, label };
    };

    const handleMin = makeHandle("min");
    const handleMax = makeHandle("max");

    ctx = {
      vm,
      xOf,
      wxMinEl,
      wxMaxEl,
      winRect,
      rangeBar,
      handleMin,
      handleMax,
      tickNodes,
      dotEntries,
      dotMap,
      pinRing,
      accentColor,
      isMobile,
    };

    applyWindowAndDots(state);
  }

  return { renderFull, updateVisuals: applyWindowAndDots };
}
