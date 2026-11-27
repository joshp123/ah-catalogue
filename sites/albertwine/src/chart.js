/**
 * Interactive log-price SVG band chart with draggable X-axis price handles,
 * deterministic overplot stacking, hover tooltip, aisle-pin target, and
 * two-way synchronization with the price-sorted wine table.
 */

import { BAND_EPS, LOG_MAX_PRICE, LOG_MIN_PRICE, formatReviewsShort } from "./core.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const FONT_SANS = '-apple-system, BlinkMacSystemFont, "Inter", "Helvetica Neue", system-ui, sans-serif';

function el(tag, attrs = {}, text = "") {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text) node.textContent = text;
  return node;
}

export function renderBandChart({
  svg,
  tooltip,
  vm,
  state,
  onWindowChange,
  onHoverSku,
  onSelectSku,
}) {
  const containerWidth = Math.max(310, Math.round(svg.parentElement.clientWidth || 960));
  const isMobile = containerWidth < 560;
  const W = containerWidth;
  const H = isMobile ? 236 : 300;
  const pad = isMobile
    ? { top: 20, right: 14, bottom: 38, left: 32 }
    : { top: 22, right: 20, bottom: 42, left: 40 };

  const minP = LOG_MIN_PRICE;
  const maxP = vm.maxUniversePrice || LOG_MAX_PRICE;
  const minR = 2.9;
  const maxR = 4.4;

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

  // 1. Selected Price Window backdrop (NEUTRAL charcoal tint — distinct from claret value band)
  const wx1 = xOf(state.minPrice);
  const wx2 = xOf(Math.min(state.maxPrice, maxP));
  svg.appendChild(
    el("rect", {
      x: wx1,
      y: pad.top,
      width: Math.max(2, wx2 - wx1),
      height: plotH,
      fill: "rgba(26, 25, 23, 0.04)",
    })
  );
  svg.appendChild(
    el("line", {
      x1: wx1,
      y1: pad.top,
      x2: wx1,
      y2: H - pad.bottom,
      stroke: "#1a1917",
      opacity: "0.22",
      "stroke-width": 1,
      "stroke-dasharray": "3,3",
    })
  );
  svg.appendChild(
    el("line", {
      x1: wx2,
      y1: pad.top,
      x2: wx2,
      y2: H - pad.bottom,
      stroke: "#1a1917",
      opacity: "0.22",
      "stroke-width": 1,
      "stroke-dasharray": "3,3",
    })
  );

  // 2. Horizontal hairlines + uniform Y-axis labels (proportional tabular sans)
  const yTicks = [3.0, 3.2, 3.4, 3.6, 3.8, 4.0, 4.2, 4.4];
  for (const r of yTicks) {
    const y = yOf(r);
    svg.appendChild(
      el("line", {
        x1: pad.left,
        y1: y,
        x2: W - pad.right,
        y2: y,
        stroke: "#eeebe5",
        "stroke-width": 1,
      })
    );
    svg.appendChild(
      el(
        "text",
        {
          x: pad.left - 7,
          y: y + 3.5,
          fill: "#78716c",
          "font-family": FONT_SANS,
          "font-size": isMobile ? 10 : 11,
          "text-anchor": "end",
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
        fill: "#78716c",
        "font-family": FONT_SANS,
        "font-size": isMobile ? 10 : 11,
        "font-weight": 500,
      },
      "Vivino ★"
    )
  );

  // 3. Log price X-axis ticks (suppress gray tick text when a dark handle label sits right over it)
  const allTicks = [3, 5, 8, 10, 15, 25, 40, 65].filter((p) => p <= maxP * 0.98);
  const xTicks = isMobile ? allTicks.filter((p) => [3, 5, 10, 15, 25, 40, 65].includes(p)) : allTicks;
  const minHandleVisible = state.minPrice > minP + 0.1;
  const maxHandleVisible = state.maxPrice < maxP - 0.5;
  svg.appendChild(
    el("line", {
      x1: pad.left,
      y1: H - pad.bottom,
      x2: W - pad.right,
      y2: H - pad.bottom,
      stroke: "#d6d1c8",
      "stroke-width": 1.2,
    })
  );

  for (const p of xTicks) {
    const x = xOf(p);
    svg.appendChild(
      el("line", {
        x1: x,
        y1: H - pad.bottom,
        x2: x,
        y2: H - pad.bottom + 4,
        stroke: "#c9c2b8",
        "stroke-width": 1,
      })
    );
    const nearMin = minHandleVisible && Math.abs(x - wx1) < 22;
    const nearMax = maxHandleVisible && Math.abs(x - wx2) < 22;
    if (!nearMin && !nearMax) {
      svg.appendChild(
        el(
          "text",
          {
            x,
            y: H - pad.bottom + 18,
            fill: "#78716c",
            "font-family": FONT_SANS,
            "font-size": isMobile ? 10 : 11,
            "text-anchor": "middle",
          },
          `€${p}`
        )
      );
    }
  }

  // 4. Shaded 0.15★ Best-Value Band (claret tint — strictly one meaning)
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

    svg.appendChild(el("path", { d: poly, fill: "#7c1d32", opacity: "0.11" }));
    svg.appendChild(
      el("path", {
        d: "M " + ptsTop.map((pt) => `${pt[0].toFixed(1)} ${pt[1].toFixed(1)}`).join(" L "),
        fill: "none",
        stroke: "#7c1d32",
        "stroke-width": 1.6,
        opacity: "0.9",
      })
    );
  }

  // 5. Plot all wines in three visual layers: below-band -> in-band (outside window) -> in-band (selected)
  // Keep every dot on its exact Vivino rating Y-coordinate; spread exact collisions horizontally
  // so no dot ever protrudes above the top frontier line.
  const dotX = (w) => {
    const base = xOf(w.price_eur);
    if (w.stackIndex === 0) return base;
    const step = isMobile ? 3.2 : 4.0;
    const offset = (w.stackIndex % 2 === 1 ? -1 : 1) * Math.ceil(w.stackIndex / 2) * step;
    return Math.max(pad.left + 4, Math.min(W - pad.right - 4, base + offset));
  };
  const dotY = (w) => Math.max(pad.top + 4, Math.min(H - pad.bottom - 4, yOf(w.rating)));

  const dotElements = new Map();
  const layers = [
    vm.universe.filter((w) => !w.inBand),
    vm.universe.filter((w) => w.inBand && !w.inSelection),
    vm.universe.filter((w) => w.inSelection),
  ];

  const showTooltip = (w, cx, cy) => {
    const status = w.inSelection
      ? "In value band (selected)"
      : w.inBand
        ? "In value band (outside range)"
        : `${w.gap.toFixed(1)}★ below best at this price`;
    tooltip.innerHTML = `
      <div class="tt-title">${w.title}</div>
      <div class="tt-meta">€${w.price_eur.toFixed(2)} · ${w.rating.toFixed(1)}★ (${formatReviewsShort(w.ratings_count)})</div>
      <div class="tt-meta">${status}</div>
    `;
    tooltip.hidden = false;
    const left = Math.min(W - 230, Math.max(8, cx + 12));
    const top = cy < 80 ? cy + 14 : Math.max(4, cy - 68);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  };

  for (const group of layers) {
    for (const w of group) {
      const cx = dotX(w);
      const cy = dotY(w);
      const isSelected = state.selectedSku === w.sku || state.pinnedSku === w.sku;
      const isHovered = state.hoveredSku === w.sku;

      let r = isMobile ? 3.0 : 3.4;
      let fill = "#d1cbc2";
      let stroke = "#ffffff";
      let strokeW = 0.7;
      let opacity = 0.85;

      if (w.inSelection) {
        r = isMobile ? 4.4 : 5.0;
        fill = "#7c1d32";
        stroke = "#ffffff";
        strokeW = 1.3;
        opacity = 1;
      } else if (w.inBand) {
        r = isMobile ? 3.7 : 4.2;
        fill = "#ffffff";
        stroke = "#7c1d32";
        strokeW = 1.4;
        opacity = 0.9;
      }

      if (isHovered || isSelected) {
        r += 2.2;
        stroke = "#1a1917";
        strokeW = 2;
        opacity = 1;
      }

      const circle = el("circle", {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r,
        fill,
        stroke,
        "stroke-width": strokeW,
        opacity,
        class: "chart-dot",
        "data-sku": w.sku,
      });

      circle.addEventListener("pointerenter", () => {
        showTooltip(w, cx, cy);
        onHoverSku(w.sku);
      });
      circle.addEventListener("pointerleave", () => {
        tooltip.hidden = true;
        onHoverSku(null);
      });
      circle.addEventListener("click", (e) => {
        e.stopPropagation();
        onSelectSku(w.sku);
      });

      svg.appendChild(circle);
      dotElements.set(w.sku, { circle, cx, cy, w });
    }
  }

  // Highlight pinned aisle-search bottle clearly on top with an outer charcoal target ring
  if (state.pinnedSku && dotElements.has(state.pinnedSku)) {
    const { cx, cy } = dotElements.get(state.pinnedSku);
    svg.appendChild(
      el("circle", {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: 10.5,
        fill: "none",
        stroke: "#1a1917",
        "stroke-width": 1.6,
        "stroke-dasharray": "3,2",
        "pointer-events": "none",
      })
    );
  }

  // 6. Interactive X-axis selected range bar + draggable handles (neutral charcoal)
  const axisY = H - pad.bottom;
  svg.appendChild(
    el("line", {
      x1: wx1,
      y1: axisY,
      x2: wx2,
      y2: axisY,
      stroke: "#1a1917",
      "stroke-width": 3,
      "stroke-linecap": "round",
    })
  );

  const makeHandle = (which, xPos, priceVal) => {
    const g = el("g", { class: "axis-handle", "data-handle": which });
    // Invisible wider hit area for easy touch/mouse dragging
    g.appendChild(el("circle", { cx: xPos, cy: axisY, r: 16, fill: "transparent" }));
    g.appendChild(
      el("rect", {
        x: xPos - 5,
        y: axisY - 8,
        width: 10,
        height: 16,
        rx: 3,
        fill: "#1a1917",
        stroke: "#ffffff",
        "stroke-width": 1.5,
      })
    );
    // Live price pill tag below handle only when actively dragging or outside full-width bounds
    const isAtEdge =
      (which === "min" && state.minPrice <= minP + 0.1) ||
      (which === "max" && state.maxPrice >= maxP - 0.5);
    if (!isAtEdge) {
      const label = `€${priceVal % 1 === 0 ? priceVal : priceVal.toFixed(1)}`;
      g.appendChild(
        el(
          "text",
          {
            x: xPos,
            y: axisY + 20,
            fill: "#1a1917",
            "font-family": FONT_SANS,
            "font-size": 11,
            "font-weight": 650,
            "text-anchor": "middle",
          },
          label
        )
      );
    }

    g.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      g.setPointerCapture(ev.pointerId);
      const rect = svg.getBoundingClientRect();
      const onMove = (mEv) => {
        const xLocal = ((mEv.clientX - rect.left) / rect.width) * W;
        const nextP = pOfX(xLocal);
        if (which === "min") {
          const clamped = Math.min(nextP, Math.max(minP, state.maxPrice - 1));
          if (clamped !== state.minPrice) onWindowChange(clamped, state.maxPrice);
        } else {
          const clamped = Math.max(nextP, Math.min(maxP, state.minPrice + 1));
          if (clamped !== state.maxPrice) onWindowChange(state.minPrice, clamped);
        }
      };
      const onUp = () => {
        g.removeEventListener("pointermove", onMove);
        g.removeEventListener("pointerup", onUp);
        g.removeEventListener("pointercancel", onUp);
      };
      g.addEventListener("pointermove", onMove);
      g.addEventListener("pointerup", onUp);
      g.addEventListener("pointercancel", onUp);
    });

    svg.appendChild(g);
  };

  makeHandle("min", wx1, state.minPrice);
  makeHandle("max", wx2, Math.min(state.maxPrice, maxP));

  return { dotElements };
}
