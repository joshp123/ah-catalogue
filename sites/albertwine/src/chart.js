/**
 * Interactive log-price SVG band chart with smooth in-place dragging & plot brushing.
 *
 * Uses one consistent, legend-matched 4-mark visual language at every store count:
 * - Solid wine colour: top-value pick in selected price range (listed below)
 * - Solid orange: on offer in selected price range
 * - Hollow wine ring: top-value pick outside selected price range
 * - Muted grey: lower rated for the price
 * - Dashed dark ring: searched bottle
 */

import {
  LOG_MIN_PRICE,
  BAND_EPS,
  formatReviewsShort,
  formatStoreShort,
  getStoreMeta,
  getWineTypeMeta,
} from "./core.js";
import { escapeHtml } from "./state.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const FONT_SANS = '"Karla", -apple-system, BlinkMacSystemFont, system-ui, sans-serif';
const OFFER_COLOR = "#ff7900";
const CARD_BG = "#f6efe2";
const HANDLE_COLOR = "#2b0610";
const BELOW_COLOR = "#c2b3b7";
const GRID_COLOR = "#e5dbc9";
const AXIS_LINE = "#c5b5a2";
const AXIS_TXT = "#6f5058";

function el(tag, attrs = {}, text = "") {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text) node.textContent = text;
  return node;
}

export function createBandChart({ svg, tooltip, onWindowLive, onHoverSku, onSelectSku }) {
  let ctx = null;

  function formatHandleLabel(priceVal) {
    return `€${priceVal % 1 === 0 ? priceVal : priceVal.toFixed(1)}`;
  }

  function hideTooltip() {
    tooltip.hidden = true;
  }

  function applyWindowAndDots(state, vm) {
    if (!ctx) return;
    const {
      minP,
      maxP,
      xOf,
      wxMinEl,
      wxMaxEl,
      winRect,
      rangeBar,
      handleMin,
      handleMax,
      tickNodes,
      dotEntries,
      wineColor,
      isMobile,
    } = ctx;

    const rawMin = state.priceRange.min == null ? minP : state.priceRange.min;
    const rawMax = state.priceRange.max == null ? maxP : state.priceRange.max;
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
    const showMinLbl = state.priceRange.min != null && minClamped > minP + 0.1;
    handleMin.label.textContent = showMinLbl ? formatHandleLabel(minClamped) : "";

    handleMax.hit.setAttribute("cx", wx2.toFixed(1));
    handleMax.rect.setAttribute("x", (wx2 - 5).toFixed(1));
    const showMaxLbl = state.priceRange.max != null && maxClamped < maxP - 0.5;
    handleMax.label.textContent = showMaxLbl ? formatHandleLabel(maxClamped) : "";

    const isCloseHandles = showMinLbl && showMaxLbl && wx2 - wx1 < 44;
    if (isCloseHandles) {
      handleMin.label.setAttribute("text-anchor", "end");
      handleMin.label.setAttribute("x", (wx1 - 5).toFixed(1));
      handleMax.label.setAttribute("text-anchor", "start");
      handleMax.label.setAttribute("x", (wx2 + 5).toFixed(1));
    } else {
      handleMin.label.setAttribute("text-anchor", "middle");
      handleMin.label.setAttribute("x", wx1.toFixed(1));
      handleMax.label.setAttribute("text-anchor", "middle");
      handleMax.label.setAttribute("x", wx2.toFixed(1));
    }

    const tickClearLeft = isCloseHandles ? 40 : 24;
    const tickClearRight = isCloseHandles ? 40 : 24;
    for (const tk of tickNodes) {
      const nearMin = showMinLbl && (isCloseHandles ? (tk.x <= wx1 + 6 && tk.x >= wx1 - tickClearLeft) : Math.abs(tk.x - wx1) < tickClearLeft);
      const nearMax = showMaxLbl && (isCloseHandles ? (tk.x >= wx2 - 6 && tk.x <= wx2 + tickClearRight) : Math.abs(tk.x - wx2) < tickClearRight);
      tk.textNode.setAttribute("opacity", nearMin || nearMax ? "0" : "1");
    }

    const dealView = state.dealView || "all";
    const isUnboundedMin = state.priceRange.min == null;
    const isUnboundedMax = state.priceRange.max == null || rawMax >= maxP - 0.5;

    for (const entry of dotEntries) {
      const { circle, w } = entry;
      const upperBudgetPrice = Math.max(w.price_eur, w.checkout_price_eur ?? w.price_eur);
      const inPriceWindow =
        (isUnboundedMin || w.price_eur >= rawMin - 1e-9) &&
        (isUnboundedMax || upperBudgetPrice <= rawMax + 1e-9);
      const matchesDeal =
        dealView === "all"
          ? true
          : dealView === "on_offer"
            ? w.has_this_week_deal
            : w.is_next_week_preview;
      const inSelection =
        dealView === "next_week"
          ? matchesDeal && inPriceWindow
          : w.inBand && inPriceWindow && matchesDeal;

      const skuStr = String(w.sku);
      const isSelected = state.drawerSku === skuStr || state.searchedSku === skuStr;
      const isHovered = state.hoveredSku === skuStr;
      const isOffer = Boolean(w.price_was_eur || w.is_multibuy);

      let r = isMobile ? 2.8 : 3.1;
      let fill = BELOW_COLOR;
      let stroke = CARD_BG;
      let strokeW = 0.7;
      let opacity = 0.82;

      if (inSelection) {
        if (dealView === "next_week" || w.is_next_week_preview) {
          r = isMobile ? 4.8 : 5.4;
          fill = HANDLE_COLOR;
          stroke = OFFER_COLOR;
          strokeW = 1.8;
          opacity = 1;
        } else {
          r = isOffer ? (isMobile ? 4.8 : 5.4) : isMobile ? 4.3 : 4.9;
          fill = isOffer ? OFFER_COLOR : wineColor;
          stroke = CARD_BG;
          strokeW = 1.5;
          opacity = 1;
        }
      } else if (w.inBand) {
        r = isMobile ? 3.5 : 4.0;
        fill = CARD_BG;
        stroke = wineColor;
        strokeW = 1.5;
        opacity = 0.88;
      }

      if (isHovered || isSelected) {
        r += 2.1;
        stroke = HANDLE_COLOR;
        strokeW = 2;
        opacity = 1;
      }

      circle.setAttribute("r", String(r));
      circle.setAttribute("fill", fill);
      circle.setAttribute("stroke", stroke);
      circle.setAttribute("stroke-width", String(strokeW));
      circle.setAttribute("opacity", String(opacity));
      circle.dataset.inSelection = String(inSelection);
      entry.inSelection = inSelection;
      entry.inPriceWindow = inPriceWindow;
    }

    if (ctx.pinRing) {
      const target = state.searchedSku ? ctx.dotMap.get(String(state.searchedSku)) : null;
      if (target) {
        ctx.pinRing.setAttribute("cx", target.cx.toFixed(1));
        ctx.pinRing.setAttribute("cy", target.cy.toFixed(1));
        ctx.pinRing.setAttribute("opacity", "1");
      } else {
        ctx.pinRing.setAttribute("opacity", "0");
      }
    }

    ctx.currentState = state;
    if (vm) ctx.currentVm = vm;
  }

  function renderFull(vm, state) {
    const containerWidth = Math.max(310, Math.round(svg.parentElement.clientWidth || 960));
    const isMobile = containerWidth < 560;
    const W = containerWidth;
    const H = isMobile ? 236 : 276;
    const pad = isMobile
      ? { top: 20, right: 14, bottom: 38, left: 32 }
      : { top: 22, right: 20, bottom: 40, left: 40 };

    const minP = LOG_MIN_PRICE;
    const maxP = vm.maxUniversePrice || 100;
    const minR = 2.9;
    const peakR = vm.universe.reduce((m, w) => Math.max(m, w.rating || 0), 4.4);
    const maxR = peakR > 4.4 ? 4.7 : 4.4;
    const wineColor = getWineTypeMeta(state.wineType).color;

    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const logMin = Math.log(minP);
    const logMax = Math.log(maxP);
    const clampP = (p) => Math.max(minP, Math.min(maxP, p));
    const xOf = (p) => pad.left + ((Math.log(clampP(p)) - logMin) / (logMax - logMin)) * plotW;
    const pOfX = (x) => {
      const t = Math.max(0, Math.min(1, (x - pad.left) / plotW));
      const raw = Math.exp(logMin + t * (logMax - logMin));
      return raw < 10 ? Math.round(raw * 2) / 2 : Math.round(raw);
    };
    const yOf = (r) => pad.top + ((maxR - Math.max(minR, Math.min(maxR, r))) / (maxR - minR)) * plotH;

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
        stroke: wineColor,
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
      fill: "rgba(77, 11, 29, 0.065)",
      "pointer-events": "none",
    });
    svg.appendChild(winRect);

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
    svg.appendChild(wxMinEl);
    svg.appendChild(wxMaxEl);

    const yTicks = maxR > 4.4 ? [3.0, 3.2, 3.4, 3.6, 3.8, 4.0, 4.2, 4.4, 4.6] : [3.0, 3.2, 3.4, 3.6, 3.8, 4.0, 4.2, 4.4];
    for (const r of yTicks) {
      const y = yOf(r);
      svg.appendChild(
        el("line", {
          x1: pad.left,
          y1: y,
          x2: W - pad.right,
          y2: y,
          stroke: GRID_COLOR,
          "stroke-width": 1,
          "pointer-events": "none",
        })
      );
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

    svg.appendChild(
      el(
        "text",
        {
          x: pad.left,
          y: pad.top - 8,
          fill: AXIS_TXT,
          "font-family": FONT_SANS,
          "font-size": isMobile ? 10 : 11,
          "font-weight": 600,
          "pointer-events": "none",
        },
        "Vivino ★"
      )
    );

    const allTicks = [3, 5, 8, 10, 15, 25, 40, 65, 100, 150, 250, 500, 1000].filter((p) => p <= maxP * 0.98);
    const xTicks = isMobile
      ? allTicks.filter((p) => [3, 5, 10, 25, 65, 150, 500, 1000].includes(p))
      : allTicks;
    svg.appendChild(
      el("line", {
        x1: pad.left,
        y1: H - pad.bottom,
        x2: W - pad.right,
        y2: H - pad.bottom,
        stroke: AXIS_LINE,
        "stroke-width": 1.2,
      })
    );

    const tickNodes = [];
    for (const p of xTicks) {
      const x = xOf(p);
      svg.appendChild(
        el("line", {
          x1: x,
          y1: H - pad.bottom,
          x2: x,
          y2: H - pad.bottom + 4,
          stroke: AXIS_LINE,
          "stroke-width": 1,
        })
      );
      const textNode = el(
        "text",
        {
          x,
          y: H - pad.bottom + 18,
          fill: AXIS_TXT,
          "font-family": FONT_SANS,
          "font-size": isMobile ? 10 : 11,
          "text-anchor": "middle",
          "pointer-events": "none",
        },
        `€${p}`
      );
      svg.appendChild(textNode);
      tickNodes.push({ p, x, textNode });
    }

    if (vm.frontier.length) {
      const ptsTop = [];
      const ptsBot = [];
      vm.frontier.forEach((f, i) => {
        const x = xOf(f.price_eur);
        if (i > 0) {
          const prevR = vm.frontier[i - 1].rating;
          ptsTop.push([x, yOf(prevR)]);
          ptsBot.push([x, yOf(Math.max(minR, prevR - BAND_EPS))]);
        }
        ptsTop.push([x, yOf(f.rating)]);
        ptsBot.push([x, yOf(Math.max(minR, f.rating - BAND_EPS))]);
      });
      const lastR = vm.frontier[vm.frontier.length - 1].rating;
      ptsTop.push([W - pad.right, yOf(lastR)]);
      ptsBot.push([W - pad.right, yOf(Math.max(minR, lastR - BAND_EPS))]);

      const poly =
        "M " +
        ptsTop.map((pt) => `${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`).join(" L ") +
        " L " +
        [...ptsBot]
          .reverse()
          .map((pt) => `${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`)
          .join(" L ") +
        " Z";

      svg.appendChild(el("path", { d: poly, fill: "url(#bandHatch)", "pointer-events": "none" }));
      svg.appendChild(
        el("path", {
          d: "M " + ptsTop.map((pt) => `${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`).join(" L "),
          fill: "none",
          stroke: wineColor,
          "stroke-width": 2.2,
          "pointer-events": "none",
        })
      );
    }

    const brushArea = el("rect", {
      x: pad.left,
      y: pad.top,
      width: plotW,
      height: plotH,
      fill: "transparent",
      class: "plot-brush",
    });
    brushArea.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      const rect = svg.getBoundingClientRect();
      const xStart = ((ev.clientX - rect.left) / rect.width) * W;
      const pAnchor = pOfX(xStart);
      let moved = false;

      const onMove = (mEv) => {
        const xCurr = ((mEv.clientX - rect.left) / rect.width) * W;
        if (!moved && Math.abs(xCurr - xStart) < 6) return;
        moved = true;
        const pCurr = pOfX(xCurr);
        const nextMin = Math.max(minP, Math.min(pAnchor, pCurr));
        const nextMax = Math.min(maxP, Math.max(nextMin + 1, Math.max(pAnchor, pCurr)));
        onWindowLive(nextMin, nextMax);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    });
    svg.appendChild(brushArea);

    const dotX = (w) => {
      const base = xOf(w.price_eur);
      if (w.stackIndex === 0) return base;
      const step = isMobile ? 3.2 : 4.0;
      const offset = (w.stackIndex % 2 === 1 ? -1 : 1) * Math.ceil(w.stackIndex / 2) * step;
      return Math.max(pad.left + 4, Math.min(W - pad.right - 4, base + offset));
    };
    const dotY = (w) => Math.max(pad.top + 4, Math.min(H - pad.bottom - 4, yOf(w.rating)));

    const showTooltip = (entry) => {
      const { w, cx, cy, inSelection, inPriceWindow } = entry;
      const dealView = ctx?.currentState?.dealView || "all";
      const otherTxt =
        w.otherStores && w.otherStores.length
          ? ` · also at ${w.otherStores.map((o) => `${getStoreMeta(o.store).shortLabel} €${o.price_eur.toFixed(2)}`).join(", ")}`
          : "";
      let status = inSelection
        ? w.is_next_week_preview
          ? `Next week's offer (regular €${w.price_was_eur.toFixed(2)})`
          : w.price_was_eur
            ? `On offer (was €${w.price_was_eur.toFixed(2)})`
            : w.multibuy_desc
              ? `Multi-buy: ${w.multibuy_desc}`
              : "Top pick for this price"
        : w.inBand
          ? !inPriceWindow
            ? "Top pick (outside your price filter)"
            : dealView === "on_offer"
              ? "Top pick (regular price, not on offer)"
              : "Top pick (no next-week offer)"
          : `${w.gap.toFixed(1)}★ below best wine at this price (${w.frontierRating.toFixed(1)}★)`;
      const priceStr = w.is_non_standard_size
        ? `€${w.price_eur.toFixed(2)} per 750 ml (€${w.checkout_price_eur.toFixed(2)} for ${w.size_badge})`
        : `€${w.price_eur.toFixed(2)}`;
      tooltip.innerHTML = `
        <div class="tt-title">${escapeHtml(w.title)}</div>
        <div class="tt-meta">${escapeHtml(formatStoreShort(w))} · ${escapeHtml(priceStr)} · ${w.rating.toFixed(1)}★ (${escapeHtml(formatReviewsShort(w.ratings_count))})${escapeHtml(otherTxt)}</div>
        <div class="tt-meta">${escapeHtml(status)}</div>
      `;
      tooltip.hidden = false;
      const left = Math.min(W - 255, Math.max(8, cx + 12));
      const top = cy < 80 ? cy + 14 : Math.max(4, cy - 72);
      tooltip.style.left = `${left}px`;
      tooltip.style.top = `${top}px`;
    };

    const dotEntries = [];
    const dotMap = new Map();
    const ordered = [
      ...vm.universe.filter((w) => !w.inBand),
      ...vm.universe.filter((w) => w.inBand),
    ];

    for (const w of ordered) {
      const cx = dotX(w);
      const cy = dotY(w);
      const circle = el("circle", {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: 3.1,
        class: "chart-dot",
        "data-sku": String(w.sku),
      });
      const entry = { circle, cx, cy, w, inSelection: false };
      circle.addEventListener("pointerenter", (e) => {
        if (e.pointerType === "touch") return;
        showTooltip(entry);
        onHoverSku(w.sku);
      });
      circle.addEventListener("pointerleave", () => {
        tooltip.hidden = true;
        onHoverSku(null);
      });
      circle.addEventListener("click", (e) => {
        e.stopPropagation();
        tooltip.hidden = true;
        onSelectSku(w.sku);
      });
      svg.appendChild(circle);
      dotEntries.push(entry);
      dotMap.set(String(w.sku), entry);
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

    const axisY = H - pad.bottom;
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
      const hit = el("circle", { cx: pad.left, cy: axisY, r: 18, fill: "transparent" });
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
      g.appendChild(hit);
      g.appendChild(rect);
      g.appendChild(label);

      g.addEventListener("pointerdown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const svgRect = svg.getBoundingClientRect();
        const onMove = (mEv) => {
          const xLocal = ((mEv.clientX - svgRect.left) / svgRect.width) * W;
          const nextP = pOfX(xLocal);
          const curMin = ctx.currentState.priceRange.min == null ? minP : ctx.currentState.priceRange.min;
          const curMax = ctx.currentState.priceRange.max == null ? maxP : ctx.currentState.priceRange.max;
          if (which === "min") {
            const clamped = Math.max(minP, Math.min(nextP, Math.max(minP, curMax - 1)));
            if (clamped !== curMin) {
              onWindowLive(clamped <= minP + 0.1 ? null : clamped, ctx.currentState.priceRange.max);
            }
          } else {
            const clamped = Math.min(maxP, Math.max(nextP, Math.min(maxP, curMin + 1)));
            if (clamped !== curMax) {
              onWindowLive(ctx.currentState.priceRange.min, clamped >= maxP - 0.5 ? null : clamped);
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
      });

      svg.appendChild(g);
      return { g, hit, rect, label };
    };

    const handleMin = makeHandle("min");
    const handleMax = makeHandle("max");

    ctx = {
      minP,
      maxP,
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
      wineColor,
      isMobile,
      currentState: state,
      currentVm: vm,
    };

    applyWindowAndDots(state, vm);
  }

  function updateVisuals(state, vm) {
    if (!ctx) return;
    applyWindowAndDots(state, vm);
  }

  return { renderFull, updateVisuals, hideTooltip };
}
