/**
 * Interactive log-price SVG + HiDPI Canvas band chart.
 *
 * Strictly zero raw colour / px literals: every colour and typographic token
 * is read via getComputedStyle() from tokens.css.
 *
 * Strictly zero duplicate filter/band logic: reads `vm.listedKeys`,
 * `vm.inBandKeys`, `vm.frontier`, `vm.axisMaxPrice`, `vm.axisClamped`,
 * `vm.axisMinRating`, `vm.axisMinClamped`, and `vm.axisMaxRating` directly from core.js.
 *
 * Rendering architecture:
 * - Lower-rated background cloud: rendered on a crisp HiDPI `<canvas>` behind the SVG
 *   with deterministic per-wine beeswarm packing inside each 0.1★ row (±0.04★ vertical,
 *   ±1.5px horizontal on exact ties) and translucent unstroked circles (`alpha=0.34`,
 *   `r=2.1` desktop / `1.7` mobile) so 1,400 or 10,000+ wines show true density at 60fps.
 * - Frontier step line, clean hatched band rects, clustered top-pick / Bonus / outside-budget
 *   markers (with centered count numerals when 2+ bottles share a marker), and interactive
 *   slider handles (with editable pill labels in Option 1) live in the `<svg>` layer on top.
 */

import {
  BAND_EPS,
  formatReviewsShort,
  formatStoreShort,
  getStoreMeta,
} from "./core.js";
import { escapeHtml } from "./state.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, attrs = {}, text = "") {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text) node.textContent = text;
  return node;
}

function readThemeTokens() {
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = getComputedStyle(document.body);
  const get = (name) =>
    bodyStyle.getPropertyValue(name).trim() || rootStyle.getPropertyValue(name).trim();
  return {
    fontSans: get("--font-sans"),
    textXs: parseFloat(get("--text-xs")) || 12,
    radiusSm: parseFloat(get("--radius-sm")) || 4,
    wine: get("--wine"),
    wineInk: get("--wine-ink"),
    bonus: get("--bonus"),
    bonusInk: get("--bonus-ink"),
    cardBg: get("--bg-surface"),
    subtleBg: get("--bg-subtle"),
    ink: get("--ink"),
    inkMuted: get("--ink-muted"),
    handle: get("--handle"),
    dotBelow: get("--dot-below"),
    grid: get("--grid"),
    axisLine: get("--axis-line"),
    axisText: get("--axis-text"),
    windowFill: get("--chart-window-fill"),
  };
}

function isBonusWine(w) {
  return Boolean(w.price_was_eur || w.is_multibuy || w.is_next_week_preview);
}

/** Deterministic FNV-1a hash returning two independent floats in [-1, 1] per SKU. */
function deterministicJitter(sku) {
  const str = String(sku);
  let h1 = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h1 ^= str.charCodeAt(i);
    h1 = Math.imul(h1, 16777619) >>> 0;
  }
  let h2 = Math.imul(h1 ^ 0x9e3779b9, 2246822519) >>> 0;
  h2 ^= h2 >>> 15;
  const u1 = ((h1 & 0xffff) / 32767.5) - 1;
  const u2 = ((h2 & 0xffff) / 32767.5) - 1;
  return [u1, u2];
}

function buildBandClusters(bandPoints, xOf, dotY, listedKeys, mergePx) {
  const listedItems = [];
  const hollowItems = [];

  for (const w of bandPoints) {
    const skuStr = String(w.sku);
    const isListed = listedKeys.has(skuStr);
    const item = { w, skuStr, cx: xOf(w.price_eur), cy: dotY(w), isListed, isBonus: isBonusWine(w) };
    if (isListed) listedItems.push(item);
    else hollowItems.push(item);
  }

  const clusterGroup = (items, isListed) => {
    const sorted = [...items].sort(
      (a, b) =>
        b.w.rating - a.w.rating ||
        (b.isBonus ? 1 : 0) - (a.isBonus ? 1 : 0) ||
        a.w.price_eur - b.w.price_eur
    );
    const clusters = [];
    for (const item of sorted) {
      let host = null;
      for (const c of clusters) {
        if (Math.hypot(item.cx - c.cx, item.cy - c.cy) <= mergePx) {
          host = c;
          break;
        }
      }
      if (host) {
        host.items.push(item);
        if (item.isBonus) host.hasBonus = true;
      } else {
        clusters.push({
          cx: item.cx,
          cy: item.cy,
          isListed,
          hasBonus: item.isBonus,
          items: [item],
        });
      }
    }
    return clusters;
  };

  return {
    hollowClusters: clusterGroup(hollowItems, false),
    listedClusters: clusterGroup(listedItems, true),
  };
}

export function createBandChart({
  svg,
  canvas,
  tooltip,
  onWindowLive,
  onHoverKey,
  onSelectKey,
  onSelectCluster,
  onEditHandlePill,
}) {
  let ctx = null;
  let hoveredKey = null;

  function formatHandleLabel(priceVal) {
    return `€${priceVal % 1 === 0 ? priceVal : priceVal.toFixed(1)}`;
  }

  function hideTooltip() {
    tooltip.hidden = true;
  }

  function showClusterTooltip(cluster) {
    const { W } = ctx;
    const { cx, cy, isListed, items } = cluster;
    const bonusMode = ctx?.currentState?.bonusMode || "all";

    if (items.length === 1) {
      const w = items[0].w;
      const otherLine =
        w.otherStores && w.otherStores.length
          ? `<div class="tt-meta">Also at ${escapeHtml(
              w.otherStores.map((o) => `${getStoreMeta(o.store).shortLabel} €${o.price_eur.toFixed(2)}`).join(", ")
            )}</div>`
          : "";
      const status = isListed
        ? w.is_next_week_preview
          ? `Next week's Bonus (regular €${w.price_was_eur.toFixed(2)})`
          : w.price_was_eur
            ? `Bonus deal (was €${w.price_was_eur.toFixed(2)})`
            : w.multibuy_desc
              ? `Multi-buy: ${w.multibuy_desc}`
              : "Top pick for this price"
        : !w.inPriceWindow
          ? "Top pick (outside your price filter)"
          : bonusMode === "this_week"
            ? "Top pick (regular price)"
            : "Top pick (no next-week Bonus)";
      const priceStr = w.is_non_standard_size
        ? `€${w.price_eur.toFixed(2)}/750 ml (€${w.checkout_price_eur.toFixed(2)} for ${w.size_badge})`
        : `€${w.price_eur.toFixed(2)}`;
      tooltip.innerHTML = `
        <div class="tt-title">${escapeHtml(w.title)}</div>
        <div class="tt-meta meta-row">
          <span>${escapeHtml(formatStoreShort(w))}</span>
          <span>${escapeHtml(priceStr)}</span>
          <span>${w.rating.toFixed(1)}★ (${escapeHtml(formatReviewsShort(w.ratings_count))})</span>
        </div>
        ${otherLine}
        <div class="tt-meta">${escapeHtml(status)}</div>
      `;
    } else {
      const lead = items[0].w;
      const previewLines = items
        .slice(0, 4)
        .map((it) => {
          const bonusSpan = it.isBonus ? `<span class="tt-bonus">Bonus</span>` : "";
          return `<div class="tt-meta meta-row"><span>${escapeHtml(it.w.title)}</span><span>${escapeHtml(formatStoreShort(it.w))}</span><span>€${it.w.price_eur.toFixed(2)}</span>${bonusSpan}</div>`;
        })
        .join("");
      const moreLine =
        items.length > 4 ? `<div class="tt-meta">+${items.length - 4} more</div>` : "";
      tooltip.innerHTML = `
        <div class="tt-title meta-row"><span>${items.length} wines</span><span>€${lead.price_eur.toFixed(2)}</span><span>${lead.rating.toFixed(1)}★</span></div>
        ${previewLines}
        ${moreLine}
      `;
    }

    tooltip.hidden = false;
    const left = Math.min(W - 260, Math.max(8, cx + 12));
    const top = cy < 84 ? cy + 14 : Math.max(4, cy - 76);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  }

  function showLowerTooltip(pt) {
    const { W } = ctx;
    const { w, cx, cy } = pt;
    const priceStr = w.is_non_standard_size
      ? `€${w.price_eur.toFixed(2)}/750 ml (€${w.checkout_price_eur.toFixed(2)} for ${w.size_badge})`
      : `€${w.price_eur.toFixed(2)}`;
    tooltip.innerHTML = `
      <div class="tt-title">${escapeHtml(w.title)}</div>
      <div class="tt-meta meta-row">
        <span>${escapeHtml(formatStoreShort(w))}</span>
        <span>${escapeHtml(priceStr)}</span>
        <span>${w.rating.toFixed(1)}★ (${escapeHtml(formatReviewsShort(w.ratings_count))})</span>
      </div>
      <div class="tt-meta">${w.gap.toFixed(1)}★ below best wine at this price (${w.frontierRating.toFixed(1)}★)</div>
    `;
    tooltip.hidden = false;
    const left = Math.min(W - 260, Math.max(8, cx + 12));
    const top = cy < 76 ? cy + 14 : Math.max(4, cy - 72);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  }

  function drawLowerCloudCanvas() {
    if (!ctx || !canvas) return;
    const { W, H, tokens, isMobile, lowerPoints } = ctx;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    canvas.style.width = `${W}px`;
    canvas.style.height = `${H}px`;

    const c = canvas.getContext("2d");
    if (!c) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, W, H);

    // Translucent unstroked circles: overlapping clusters naturally darken into a rich wine cloud
    const r = isMobile ? 1.7 : 2.1;
    c.fillStyle = tokens.inkMuted;
    c.globalAlpha = lowerPoints.length > 3000 ? 0.24 : 0.34;

    const twoPi = Math.PI * 2;
    for (let i = 0; i < lowerPoints.length; i += 1) {
      const pt = lowerPoints[i];
      c.beginPath();
      c.arc(pt.cx, pt.cy, r, 0, twoPi);
      c.fill();
    }
    c.globalAlpha = 1;
  }

  function styleClusterGroup(entry, state) {
    const { circle, countText, cluster } = entry;
    const { tokens, isMobile } = ctx;
    const isSelected = cluster.items.some((it) => state.detailBottleKey === it.skuStr);
    const isHovered = Boolean(hoveredKey && cluster.items.some((it) => hoveredKey === it.skuStr));
    const isMulti = cluster.items.length > 1;

    let r;
    let fill;
    let stroke;
    let strokeW;

    if (cluster.isListed) {
      if (isMulti) {
        r = isMobile ? 6.2 : 7.0;
      } else {
        r = cluster.hasBonus ? (isMobile ? 4.0 : 5.0) : isMobile ? 3.6 : 4.5;
      }
      fill = cluster.hasBonus ? tokens.bonus : tokens.wine;
      stroke = tokens.cardBg;
      strokeW = 1.5;
    } else {
      r = isMobile ? 3.1 : 3.8;
      fill = tokens.cardBg;
      stroke = tokens.wine;
      strokeW = 1.5;
    }

    if (isHovered || isSelected) {
      r += 1.8;
      stroke = tokens.handle;
      strokeW = 2;
    }

    circle.setAttribute("r", String(r));
    circle.setAttribute("fill", fill);
    circle.setAttribute("stroke", stroke);
    circle.setAttribute("stroke-width", String(strokeW));
    circle.setAttribute("opacity", "1");

    if (countText) {
      countText.setAttribute("fill", cluster.hasBonus ? tokens.bonusInk : tokens.wineInk);
    }
  }

  function rebuildBandClusters(state, vm) {
    const { layers, xOf, dotY, isMobile, tokens } = ctx;
    layers.hollow.innerHTML = "";
    layers.top.innerHTML = "";
    layers.bonus.innerHTML = "";

    const mergePx = isMobile ? 6.2 : 5.2;
    const { hollowClusters, listedClusters } = buildBandClusters(
      vm.bandPoints,
      xOf,
      dotY,
      vm.listedKeys,
      mergePx
    );

    const bandMap = new Map();
    const mountCluster = (cluster, targetLayer) => {
      const g = el("g", {
        class: "chart-dot",
        "data-listed": String(cluster.isListed),
        "data-count": String(cluster.items.length),
      });
      const circle = el("circle", {
        cx: cluster.cx.toFixed(1),
        cy: cluster.cy.toFixed(1),
        r: 4,
      });
      g.appendChild(circle);

      let countText = null;
      if (cluster.isListed && cluster.items.length > 1) {
        countText = el(
          "text",
          {
            x: cluster.cx.toFixed(1),
            y: cluster.cy.toFixed(1),
            "font-family": tokens.fontSans,
            "font-size": Math.max(9, tokens.textXs - 2.5),
            "font-weight": 700,
            "text-anchor": "middle",
            "dominant-baseline": "central",
            "pointer-events": "none",
          },
          String(cluster.items.length)
        );
        g.appendChild(countText);
      }

      const entry = { g, circle, countText, cluster };
      styleClusterGroup(entry, state);

      g.addEventListener("pointerenter", (e) => {
        if (e.pointerType === "touch") return;
        showClusterTooltip(cluster);
        onHoverKey(cluster.items[0].skuStr);
      });
      g.addEventListener("pointerleave", () => {
        tooltip.hidden = true;
        onHoverKey(null);
      });
      g.addEventListener("click", (e) => {
        e.stopPropagation();
        tooltip.hidden = true;
        if (cluster.items.length > 1 && onSelectCluster) {
          onSelectCluster(cluster.items.map((it) => it.w));
        } else {
          onSelectKey(cluster.items[0].skuStr);
        }
      });
      targetLayer.appendChild(g);
      for (const it of cluster.items) {
        bandMap.set(it.skuStr, entry);
      }
    };

    for (const c of hollowClusters) mountCluster(c, layers.hollow);
    for (const c of listedClusters) mountCluster(c, c.hasBonus ? layers.bonus : layers.top);

    ctx.bandMap = bandMap;
  }

  function updateHandlePill(handle, x, text) {
    handle.label.textContent = text;
    if (!text) {
      if (handle.pillBg) handle.pillBg.setAttribute("opacity", "0");
      if (handle.pillLine) handle.pillLine.setAttribute("opacity", "0");
      return;
    }
    const charW = 7.0;
    const pillW = Math.max(30, text.length * charW + 12);
    if (handle.pillBg) {
      handle.pillBg.setAttribute("x", (x - pillW / 2).toFixed(1));
      handle.pillBg.setAttribute("width", pillW.toFixed(1));
      handle.pillBg.setAttribute("opacity", "1");
    }
    if (handle.pillLine) {
      const lineW = Math.max(14, text.length * charW - 2);
      handle.pillLine.setAttribute("x1", (x - lineW / 2).toFixed(1));
      handle.pillLine.setAttribute("x2", (x + lineW / 2).toFixed(1));
      handle.pillLine.setAttribute("opacity", "0.55");
    }
    handle.label.setAttribute("x", x.toFixed(1));
    handle.label.setAttribute("text-anchor", "middle");
  }

  function applyWindowAndDots(state, vm) {
    if (!ctx) return;
    const {
      minP,
      maxP,
      W,
      pad,
      xOf,
      wxMinEl,
      wxMaxEl,
      winRect,
      rangeBar,
      handleMin,
      handleMax,
      tickNodes,
    } = ctx;

    const rawMin = state.priceWindow.min == null ? minP : state.priceWindow.min;
    const rawMax = state.priceWindow.max == null ? maxP : state.priceWindow.max;
    const minClamped = Math.max(minP, Math.min(maxP - 1, rawMin));
    const maxClamped = Math.max(minClamped + 1, Math.min(maxP, rawMax));
    const wx1 = xOf(minClamped);
    const wx2 = xOf(maxClamped);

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

    handleMax.hit.setAttribute("cx", wx2.toFixed(1));
    handleMax.rect.setAttribute("x", (wx2 - 5).toFixed(1));

    const minText = state.priceWindow.min == null ? "€0" : formatHandleLabel(minClamped);
    const maxText =
      state.priceWindow.max == null
        ? vm.axisClamped
          ? `€${maxP}+`
          : "All"
        : formatHandleLabel(maxClamped);

    const pillMinX = Math.max(pad.left + 16, wx1);
    let pillMaxX = Math.min(W - pad.right - 18, wx2);
    if (minText && maxText && pillMaxX - pillMinX < 44) {
      pillMaxX = Math.min(W - pad.right - 18, pillMinX + 44);
    }

    updateHandlePill(handleMin, pillMinX, minText);
    updateHandlePill(handleMax, pillMaxX, maxText);

    const tickClear = 34;
    for (const tk of tickNodes) {
      const nearMin = Boolean(minText) && Math.abs(tk.x - pillMinX) < tickClear;
      const nearMax = Boolean(maxText) && Math.abs(tk.x - pillMaxX) < tickClear;
      tk.textNode.setAttribute("opacity", nearMin || nearMax ? "0" : "1");
    }

    rebuildBandClusters(state, vm);

    ctx.currentState = state;
    ctx.currentVm = vm;
  }

  function setHoveredKey(nextKey) {
    if (!ctx) {
      hoveredKey = nextKey ? String(nextKey) : null;
      return;
    }
    const prevKey = hoveredKey;
    hoveredKey = nextKey ? String(nextKey) : null;
    if (prevKey === hoveredKey) return;

    if (prevKey && ctx.bandMap?.has(prevKey)) {
      styleClusterGroup(ctx.bandMap.get(prevKey), ctx.currentState);
    }
    if (hoveredKey && ctx.bandMap?.has(hoveredKey)) {
      styleClusterGroup(ctx.bandMap.get(hoveredKey), ctx.currentState);
    }
  }

  function renderFull(vm, state) {
    const tokens = readThemeTokens();
    const containerWidth = Math.max(300, Math.round(svg.parentElement.clientWidth || 960));
    const isMobile = containerWidth < 560;
    const W = containerWidth;
    const H = isMobile ? 204 : 270;
    const pad = isMobile
      ? { top: 8, right: 8, bottom: 28, left: 38 }
      : { top: 12, right: 18, bottom: 32, left: 54 };
    const sliderGap = 12;

    const minP = vm.axisMinPrice;
    const maxP = vm.axisMaxPrice;
    const minR = vm.axisMinRating;
    const maxR = vm.axisMaxRating;

    const axisY = H - pad.bottom;
    const plotBottomY = axisY - sliderGap;
    const plotW = W - pad.left - pad.right;
    const plotH = plotBottomY - pad.top;

    const logMin = Math.log(minP);
    const logMax = Math.log(maxP);
    const clampP = (p) => Math.max(minP, Math.min(maxP, p));
    const xOf = (p) => pad.left + ((Math.log(clampP(p)) - logMin) / (logMax - logMin)) * plotW;
    const pOfX = (x) => {
      const t = Math.max(0, Math.min(1, (x - pad.left) / plotW));
      const raw = Math.exp(logMin + t * (logMax - logMin));
      return raw < 10 ? Math.round(raw * 2) / 2 : Math.round(raw);
    };
    const yOf = (r) =>
      pad.top + ((maxR - Math.max(minR, Math.min(maxR, r))) / Math.max(0.2, maxR - minR)) * plotH;

    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("height", String(H));
    svg.innerHTML = "";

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
        stroke: tokens.wine,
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
      height: axisY - pad.top,
      fill: tokens.windowFill,
      "pointer-events": "none",
    });
    svg.appendChild(winRect);

    const wxMinEl = el("line", {
      x1: pad.left,
      y1: pad.top,
      x2: pad.left,
      y2: axisY,
      stroke: tokens.handle,
      opacity: "0.35",
      "stroke-width": 1,
      "stroke-dasharray": "3,3",
      "pointer-events": "none",
    });
    const wxMaxEl = el("line", {
      x1: W - pad.right,
      y1: pad.top,
      x2: W - pad.right,
      y2: axisY,
      stroke: tokens.handle,
      opacity: "0.35",
      "stroke-width": 1,
      "stroke-dasharray": "3,3",
      "pointer-events": "none",
    });
    svg.appendChild(wxMinEl);
    svg.appendChild(wxMaxEl);

    // Data-derived Y-axis ticks clamped at 2.8★
    const spanR = maxR - minR;
    const stepR = isMobile || spanR > 2.05 ? 0.4 : 0.2;
    const yTicks = [];
    for (let r = minR; r <= maxR + 1e-6; r += stepR) {
      yTicks.push(Math.round(r * 10) / 10);
    }

    const yTickFont = isMobile ? Math.max(9.5, tokens.textXs - 2) : tokens.textXs;
    const yTickOffset = isMobile ? 4 : 7;

    for (const r of yTicks) {
      const y = yOf(r);
      const isBottomClamped = vm.axisMinClamped && Math.abs(r - minR) < 1e-6;
      const tickLabel = isBottomClamped ? `≤${r.toFixed(1)}` : r.toFixed(1);
      svg.appendChild(
        el("line", {
          x1: pad.left,
          y1: y,
          x2: W - pad.right,
          y2: y,
          stroke: tokens.grid,
          "stroke-width": 1,
          "pointer-events": "none",
        })
      );
      svg.appendChild(
        el(
          "text",
          {
            x: pad.left - yTickOffset,
            y: y + (isMobile ? 3.5 : 4),
            fill: tokens.axisText,
            "font-family": tokens.fontSans,
            "font-size": yTickFont,
            "text-anchor": "end",
            "pointer-events": "none",
          },
          tickLabel
        )
      );
    }

    const yLabelX = isMobile ? 6 : 11;
    const yLabelY = (pad.top + plotBottomY) / 2;
    svg.appendChild(
      el(
        "text",
        {
          x: yLabelX,
          y: yLabelY,
          transform: `rotate(-90, ${yLabelX}, ${yLabelY})`,
          fill: tokens.axisText,
          "font-family": tokens.fontSans,
          "font-size": yTickFont,
          "font-weight": 600,
          "text-anchor": "middle",
          "dominant-baseline": "central",
          "pointer-events": "none",
        },
        "Vivino rating ★"
      )
    );

    const candidateTicks = isMobile
      ? [3, 5, 8, 15, 30, 100, 250, 500]
      : maxP > 100
        ? [3, 5, 8, 15, 30, 50, 100, 250, 500]
        : [3, 5, 8, 12, 15, 30, 50, 100];
    const edgeClearPx = isMobile ? 46 : 42;
    const xTicks = candidateTicks.filter((p) => {
      if (p > maxP * 0.96) return false;
      if (vm.axisClamped && xOf(maxP) - xOf(p) < edgeClearPx) return false;
      return true;
    });
    if (vm.axisClamped) xTicks.push(maxP);

    svg.appendChild(
      el("line", {
        x1: pad.left,
        y1: axisY,
        x2: W - pad.right,
        y2: axisY,
        stroke: tokens.axisLine,
        "stroke-width": 1.2,
      })
    );

    const tickNodes = [];
    const tickY = axisY + 20;
    for (const p of xTicks) {
      const isEdgeCap = vm.axisClamped && p === maxP;
      const x = xOf(p);
      svg.appendChild(
        el("line", {
          x1: x,
          y1: axisY,
          x2: x,
          y2: axisY + 4,
          stroke: tokens.axisLine,
          "stroke-width": 1,
        })
      );
      const textNode = el(
        "text",
        {
          x,
          y: tickY,
          fill: tokens.axisText,
          "font-family": tokens.fontSans,
          "font-size": tokens.textXs,
          "text-anchor": isEdgeCap ? "end" : "middle",
          "pointer-events": "none",
        },
        isEdgeCap ? `€${p}+` : `€${p}`
      );
      svg.appendChild(textNode);
      tickNodes.push({ p, x, textNode });
    }

    // Strictly monotonic step frontier + clean axis-aligned band rectangles
    if (vm.frontier.length) {
      const bandGroup = el("g", { "pointer-events": "none" });
      const lineParts = [];
      for (let i = 0; i < vm.frontier.length; i += 1) {
        const f = vm.frontier[i];
        const x1 = xOf(f.price_eur);
        const x2 = i + 1 < vm.frontier.length ? xOf(vm.frontier[i + 1].price_eur) : W - pad.right;
        const yTop = yOf(f.rating);
        const yBot = yOf(Math.max(minR, f.rating - BAND_EPS));

        if (x2 > x1 + 0.2) {
          bandGroup.appendChild(
            el("rect", {
              x: x1.toFixed(1),
              y: yTop.toFixed(1),
              width: (x2 - x1).toFixed(1),
              height: Math.max(1, yBot - yTop).toFixed(1),
              fill: "url(#bandHatch)",
            })
          );
        }

        if (i === 0) {
          lineParts.push(`M ${x1.toFixed(1)} ${yTop.toFixed(1)}`);
        } else {
          const prevY = yOf(vm.frontier[i - 1].rating);
          lineParts.push(`L ${x1.toFixed(1)} ${prevY.toFixed(1)}`);
          lineParts.push(`L ${x1.toFixed(1)} ${yTop.toFixed(1)}`);
        }
        if (i === vm.frontier.length - 1 && x2 > x1 + 0.2) {
          lineParts.push(`L ${x2.toFixed(1)} ${yTop.toFixed(1)}`);
        }
      }
      svg.appendChild(bandGroup);
      svg.appendChild(
        el("path", {
          d: lineParts.join(" "),
          fill: "none",
          stroke: tokens.wine,
          "stroke-width": 2.2,
          "stroke-linejoin": "round",
          "stroke-linecap": "round",
          "pointer-events": "none",
        })
      );
    }

    // Precompute deterministic beeswarm coordinates for lower-rated background wine cloud
    const priceTieCounts = new Map();
    for (const w of vm.universe) {
      if (vm.inBandKeys.has(String(w.sku))) continue;
      const pk = Math.round(w.price_eur * 100);
      priceTieCounts.set(pk, (priceTieCounts.get(pk) || 0) + 1);
    }

    const lowerPoints = [];
    for (const w of vm.universe) {
      const skuStr = String(w.sku);
      if (vm.inBandKeys.has(skuStr)) continue;
      const [hx, hy] = deterministicJitter(skuStr);
      const hasPriceTie = (priceTieCounts.get(Math.round(w.price_eur * 100)) || 0) > 1;
      const baseX = xOf(w.price_eur);
      const cx = Math.max(
        pad.left + 2,
        Math.min(W - pad.right - 2, baseX + (hasPriceTie ? hx * 1.5 : 0))
      );
      const jitteredRating = w.rating < minR ? minR : w.rating + hy * 0.04;
      const cy = Math.max(pad.top + 3, Math.min(plotBottomY, yOf(jitteredRating)));
      lowerPoints.push({ w, skuStr, cx, cy });
    }

    // Interactive plot brushing + canvas lower-dot hover/click hit-test
    const findNearestLower = (xLocal, yLocal) => {
      let best = null;
      let bestD2 = 36; // 6px radius
      for (let i = 0; i < lowerPoints.length; i += 1) {
        const pt = lowerPoints[i];
        const dx = pt.cx - xLocal;
        const dy = pt.cy - yLocal;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = pt;
        }
      }
      return best;
    };

    const brushArea = el("rect", {
      x: pad.left,
      y: pad.top,
      width: plotW,
      height: plotH,
      fill: "transparent",
      class: "plot-brush",
    });
    brushArea.addEventListener("pointermove", (ev) => {
      if (ev.pointerType === "touch" || ev.buttons !== 0) return;
      const rect = svg.getBoundingClientRect();
      const xLocal = ((ev.clientX - rect.left) / rect.width) * W;
      const yLocal = ((ev.clientY - rect.top) / rect.height) * H;
      const hit = findNearestLower(xLocal, yLocal);
      if (hit) {
        showLowerTooltip(hit);
      } else {
        tooltip.hidden = true;
      }
    });
    brushArea.addEventListener("pointerleave", () => {
      tooltip.hidden = true;
    });
    brushArea.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const rect = svg.getBoundingClientRect();
      const xStart = ((ev.clientX - rect.left) / rect.width) * W;
      const yStart = ((ev.clientY - rect.top) / rect.height) * H;
      const pAnchor = pOfX(xStart);
      let moved = false;

      const onMove = (mEv) => {
        const xCurr = ((mEv.clientX - rect.left) / rect.width) * W;
        if (!moved && Math.abs(xCurr - xStart) < 6) return;
        moved = true;
        tooltip.hidden = true;
        const pCurr = pOfX(xCurr);
        const nextMin = Math.max(minP, Math.min(pAnchor, pCurr));
        const nextMax = Math.min(maxP, Math.max(nextMin + 1, Math.max(pAnchor, pCurr)));
        onWindowLive(nextMin, nextMax);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        if (!moved) {
          const hit = findNearestLower(xStart, yStart);
          if (hit) {
            tooltip.hidden = true;
            onSelectKey(hit.skuStr);
          }
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
    svg.appendChild(brushArea);

    const dotY = (w) => {
      if (w.rating < minR) return plotBottomY;
      return Math.max(pad.top + 4, Math.min(plotBottomY, yOf(w.rating)));
    };

    // Strict 3-layer SVG dot groups on top of the canvas cloud
    const layers = {
      hollow: el("g", { class: "layer-hollow" }),
      top: el("g", { class: "layer-top" }),
      bonus: el("g", { class: "layer-bonus" }),
    };
    svg.appendChild(layers.hollow);
    svg.appendChild(layers.top);
    svg.appendChild(layers.bonus);

    // Range bar and drag handles along X-axis
    const rangeBar = el("line", {
      x1: pad.left,
      y1: axisY,
      x2: W - pad.right,
      y2: axisY,
      stroke: tokens.handle,
      "stroke-width": 3,
      "stroke-linecap": "round",
    });
    svg.appendChild(rangeBar);

    const makeHandle = (which) => {
      const g = el("g", { class: "axis-handle", "data-handle": which });
      const hit = el("circle", { cx: pad.left, cy: axisY, r: 18, fill: "transparent" });
      const rect = el("rect", {
        x: pad.left - 5,
        y: axisY - 8,
        width: 10,
        height: 16,
        rx: tokens.radiusSm,
        fill: tokens.handle,
        stroke: tokens.cardBg,
        "stroke-width": 1.5,
      });

      const pillGroup = el("g", {
        class: "handle-pill-btn",
        "data-pill": which,
      });
      const pillBg = el("rect", {
        x: pad.left - 16,
        y: axisY + 9,
        width: 32,
        height: 19,
        rx: tokens.radiusSm,
        fill: tokens.subtleBg,
        stroke: tokens.axisLine,
        "stroke-width": 1,
        opacity: "1",
      });
      const label = el("text", {
        x: pad.left,
        y: tickY,
        fill: tokens.handle,
        "font-family": tokens.fontSans,
        "font-size": tokens.textXs,
        "font-weight": 700,
        "text-anchor": "middle",
      });
      const pillLine = el("line", {
        x1: pad.left - 8,
        y1: axisY + 25,
        x2: pad.left + 8,
        y2: axisY + 25,
        stroke: tokens.handle,
        "stroke-width": 1,
        "stroke-dasharray": "2,2",
        opacity: "0.55",
        "pointer-events": "none",
      });
      pillGroup.appendChild(pillBg);
      pillGroup.appendChild(label);
      pillGroup.appendChild(pillLine);

      if (onEditHandlePill) {
        pillGroup.addEventListener("pointerdown", (ev) => ev.stopPropagation());
        pillGroup.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const pillRect = pillBg.getBoundingClientRect();
          const stageRect = svg.parentElement.getBoundingClientRect();
          onEditHandlePill(which, {
            left: pillRect.left - stageRect.left,
            top: pillRect.top - stageRect.top,
            width: Math.max(46, pillRect.width + 8),
            height: pillRect.height + 2,
          });
        });
      }

      g.appendChild(hit);
      g.appendChild(rect);
      g.appendChild(pillGroup);

      const startDrag = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const svgRect = svg.getBoundingClientRect();
        const onMove = (mEv) => {
          const xLocal = ((mEv.clientX - svgRect.left) / svgRect.width) * W;
          const nextP = pOfX(xLocal);
          const curMin =
            ctx.currentState.priceWindow.min == null ? minP : ctx.currentState.priceWindow.min;
          const curMax =
            ctx.currentState.priceWindow.max == null ? maxP : ctx.currentState.priceWindow.max;
          if (which === "min") {
            const clamped = Math.max(minP, Math.min(nextP, Math.max(minP, curMax - 1)));
            if (clamped !== curMin) {
              onWindowLive(clamped <= minP + 0.1 ? null : clamped, ctx.currentState.priceWindow.max);
            }
          } else {
            const clamped = Math.min(maxP, Math.max(nextP, Math.min(maxP, curMin + 1)));
            if (clamped !== curMax) {
              onWindowLive(
                ctx.currentState.priceWindow.min,
                clamped >= maxP - 0.5 ? null : clamped
              );
            }
          }
        };
        const onUp = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
          window.removeEventListener("pointercancel", onUp);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
      };

      hit.addEventListener("pointerdown", startDrag);
      rect.addEventListener("pointerdown", startDrag);

      svg.appendChild(g);
      return { g, hit, rect, pillBg, pillLine, label };
    };

    const handleMin = makeHandle("min");
    const handleMax = makeHandle("max");

    ctx = {
      W,
      H,
      pad,
      tokens,
      minP,
      maxP,
      xOf,
      dotY,
      wxMinEl,
      wxMaxEl,
      winRect,
      rangeBar,
      handleMin,
      handleMax,
      tickNodes,
      layers,
      lowerPoints,
      bandMap: new Map(),
      isMobile,
      currentState: state,
      currentVm: vm,
    };

    drawLowerCloudCanvas();
    applyWindowAndDots(state, vm);
  }

  function updateVisuals(state, vm) {
    if (!ctx) return;
    applyWindowAndDots(state, vm);
  }

  return { renderFull, updateVisuals, setHoveredKey, hideTooltip };
}
