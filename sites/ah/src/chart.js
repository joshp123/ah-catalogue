// Clean SVG charts: signed-% hero curve, fixed-scale sparklines, honest gap-breaking detail chart
import {
  displayUnitInfo,
  fmtCents,
  fmtDateShort,
  fmtEur,
  fmtMonthYear,
  fmtPct,
  fmtUnitForItem,
  qtyAtDay,
} from "./core.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) node.setAttribute(k, String(v));
  }
  if (text != null) node.textContent = text;
  return node;
}

// Compute 3-4 clean human-rounded Y-axis ticks (e.g. €10, €11, €12, €13 — never €13.30 / €11.79 / €10.28!)
function niceTicks(minV, maxV, targetCount = 3) {
  const span = Math.max(1e-6, maxV - minV);
  const rawStep = span / Math.max(1, targetCount - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let step = mag;
  if (norm > 5) step = 10 * mag;
  else if (norm > 2.5) step = 5 * mag;
  else if (norm > 1.5) step = 2 * mag;
  else if (norm > 1.1) step = 1.5 * mag;

  const lo = Math.floor(minV / step) * step;
  const hi = Math.ceil(maxV / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 0.01; v += step) {
    ticks.push(Math.round(v * 10000) / 10000);
  }
  if (ticks.length > 5) {
    return [ticks[0], ticks[Math.floor(ticks.length / 2)], ticks[ticks.length - 1]];
  }
  return ticks;
}

export function renderHeroCurve(svg, periodData, tipEl) {
  svg.replaceChildren();
  const { basketPts, cpiPts, pd } = periodData;
  if (!basketPts.length) return;

  const containerW = svg.parentElement ? Math.round(svg.parentElement.clientWidth) : 680;
  const W = Math.max(300, containerW || 680);
  const compact = W < 480;
  const H = compact ? 96 : 126;
  const padL = 42;
  const padR = compact ? 10 : 140;
  const padT = compact ? 20 : 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  const minDay = pd.startDay;
  const maxDay = pd.endDay;
  const spanDay = Math.max(1, maxDay - minDay);

  let minP = 0, maxP = 0;
  for (const p of basketPts) {
    if (p.pct < minP) minP = p.pct;
    if (p.pct > maxP) maxP = p.pct;
  }
  for (const p of cpiPts) {
    if (p.pct < minP) minP = p.pct;
    if (p.pct > maxP) maxP = p.pct;
  }
  const margin = Math.max(2, (maxP - minP) * 0.2);
  const ticks = niceTicks(minP - margin, maxP + margin, 3);
  const loY = ticks[0];
  const hiY = ticks[ticks.length - 1];
  const spanY = Math.max(1, hiY - loY);

  const sx = (d) => padL + ((d - minDay) / spanDay) * plotW;
  const sy = (v) => padT + (1 - (v - loY) / spanY) * plotH;

  // Clean horizontal grid + signed % ticks (never struck through by curve!)
  for (const val of ticks) {
    const yy = sy(val);
    const isZero = Math.abs(val) < 0.01;
    svg.appendChild(el("line", {
      x1: padL, x2: padL + plotW, y1: yy, y2: yy,
      stroke: isZero ? "#b8cada" : "#e5eef6",
      "stroke-width": 1,
      "stroke-dasharray": isZero ? "3 3" : null,
    }));
    const lbl = isZero ? "0%" : (val > 0 ? `+${Math.round(val)}%` : `−${Math.abs(Math.round(val))}%`);
    svg.appendChild(el("text", {
      x: padL - 8, y: yy + 3.5, "text-anchor": "end",
      fill: isZero ? "#3b5568" : "#6f8799", "font-size": 10.5, "font-weight": isZero ? 700 : 500,
    }, lbl));
  }

  // X-axis unambiguous Month 'YY ticks
  const tickCount = compact ? 3 : 4;
  for (let i = 0; i <= tickCount; i++) {
    const d = Math.round(minDay + (spanDay * i) / tickCount);
    svg.appendChild(el("text", {
      x: sx(d), y: H - 4,
      "text-anchor": i === 0 ? "start" : i === tickCount ? "end" : "middle",
      fill: "#5e788b", "font-size": 10.5, "font-weight": 600,
    }, fmtMonthYear(d)));
  }

  // Dutch food avg (CBS) dashed slate line ending cleanly at its own latest month
  let cpiEndY = null;
  let cpiLastPct = 0;
  if (cpiPts.length >= 2) {
    const dStr = cpiPts.map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.day).toFixed(1)},${sy(p.pct).toFixed(1)}`).join(" ");
    svg.appendChild(el("path", {
      d: dStr, fill: "none", stroke: "#758b9c", "stroke-width": 1.6, "stroke-dasharray": "4 3",
    }));
    const last = cpiPts[cpiPts.length - 1];
    cpiEndY = sy(last.pct);
    cpiLastPct = last.pct;
    svg.appendChild(el("circle", { cx: sx(last.day), cy: cpiEndY, r: 2.8, fill: "#758b9c" }));
  }

  // Basket line (solid AH blue, dashed only for 2-point receipt-only years 2021/2022)
  if (basketPts.length >= 2) {
    const dStr = basketPts.map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.day).toFixed(1)},${sy(p.pct).toFixed(1)}`).join(" ");
    svg.appendChild(el("path", {
      d: dStr, fill: "none", stroke: "#0077b6", "stroke-width": 2.5,
      "stroke-linejoin": "round", "stroke-linecap": "round",
      "stroke-dasharray": pd.kind === "receipt_year" ? "5 4" : null,
    }));
  }

  const bLast = basketPts[basketPts.length - 1];
  let bLabelY = sy(bLast.pct);
  svg.appendChild(el("circle", { cx: sx(bLast.day), cy: bLabelY, r: 3.6, fill: "#0077b6" }));

  let cLabelY = cpiEndY;
  if (cLabelY != null && Math.abs(bLabelY - cLabelY) < 15) {
    if (bLabelY <= cLabelY) {
      bLabelY = Math.max(padT + 8, bLabelY - 6);
      cLabelY = Math.min(padT + plotH - 4, bLabelY + 15);
    } else {
      cLabelY = Math.max(padT + 8, cLabelY - 6);
      bLabelY = Math.min(padT + plotH - 4, cLabelY + 15);
    }
  }

  if (compact) {
    svg.appendChild(el("line", { x1: padL, x2: padL + 12, y1: 9, y2: 9, stroke: "#0077b6", "stroke-width": 2.2 }));
    svg.appendChild(el("text", { x: padL + 16, y: 12.5, fill: "#006499", "font-size": 10.5, "font-weight": 700 }, "My basket"));
    if (cLabelY != null) {
      svg.appendChild(el("line", { x1: padL + 84, x2: padL + 96, y1: 9, y2: 9, stroke: "#758b9c", "stroke-width": 1.6, "stroke-dasharray": "4 3" }));
      svg.appendChild(el("text", { x: padL + 100, y: 12.5, fill: "#5e788b", "font-size": 10.5, "font-weight": 600 }, `Dutch food avg ${fmtPct(cpiLastPct)}`));
    }
  } else {
    svg.appendChild(el("text", {
      x: padL + plotW + 10, y: bLabelY + 3.5,
      fill: "#006499", "font-size": 11.5, "font-weight": 700,
    }, "My basket"));
    if (cLabelY != null) {
      svg.appendChild(el("text", {
        x: padL + plotW + 10, y: cLabelY + 3.5,
        fill: "#5e788b", "font-size": 11, "font-weight": 600,
      }, `Dutch food avg ${fmtPct(cpiLastPct)}`));
    }
  }

  // Hover scrub
  const hoverLine = el("line", {
    x1: 0, x2: 0, y1: padT, y2: padT + plotH,
    stroke: "#0c1f2e", "stroke-width": 1, "stroke-dasharray": "2 2", visibility: "hidden",
  });
  const hoverDot = el("circle", { r: 4, fill: "#0077b6", stroke: "#ffffff", "stroke-width": 1.5, visibility: "hidden" });
  svg.appendChild(hoverLine);
  svg.appendChild(hoverDot);

  const hit = el("rect", { x: padL, y: padT, width: plotW, height: plotH, fill: "transparent", style: "cursor:crosshair" });
  hit.addEventListener("mousemove", (ev) => {
    const rect = svg.getBoundingClientRect();
    const mx = ((ev.clientX - rect.left) / rect.width) * W;
    const targetDay = minDay + ((mx - padL) / plotW) * spanDay;
    let nearest = basketPts[0], best = Infinity;
    for (const p of basketPts) {
      const d = Math.abs(p.day - targetDay);
      if (d < best) { best = d; nearest = p; }
    }
    const xx = sx(nearest.day);
    const yy = sy(nearest.pct);
    hoverLine.setAttribute("x1", xx);
    hoverLine.setAttribute("x2", xx);
    hoverLine.setAttribute("visibility", "visible");
    hoverDot.setAttribute("cx", xx);
    hoverDot.setAttribute("cy", yy);
    hoverDot.setAttribute("visibility", "visible");

    if (tipEl) {
      tipEl.textContent = `${fmtMonthYear(nearest.day)}: ${fmtEur(nearest.eur, 0)} (${fmtPct(nearest.pct)})`;
      tipEl.hidden = false;
      tipEl.style.left = `${Math.max(6, Math.min(64, (xx / W) * 100))}%`;
      tipEl.style.top = "2px";
    }
  });
  hit.addEventListener("mouseleave", () => {
    hoverLine.setAttribute("visibility", "hidden");
    hoverDot.setAttribute("visibility", "hidden");
    if (tipEl) tipEl.hidden = true;
  });
  svg.appendChild(hit);
}

function priceValAtDay(item, zList, day, rawCents, useUnit) {
  if (!rawCents || rawCents <= 0) return 0;
  if (!useUnit) return rawCents / 100;
  const q = qtyAtDay(item, zList, day);
  return q > 0 ? (rawCents / 100) / q : rawCents / 100;
}

// Row sparkline on a CONSISTENT relative scale (min ±15% span so tiny 1.6% wiggles look flat, not cliffs!)
export function renderSparklineSVG(item, entry, unitMode, minDay, maxDay) {
  const W = 80;
  const H = 24;
  const padY = 3;
  const intervals = (entry && entry.r && entry.r.length) ? entry.r : (item?.r || []);
  const purchases = (entry && entry.p) ? entry.p : [];
  const zList = (entry && entry.z && entry.z.length) ? entry.z : (item?.z || []);
  const useUnit = unitMode === "unit" && item && item.gq > 0 && Boolean(item.ub);

  const ivs = intervals.filter((iv) => iv[1] >= minDay && iv[0] <= maxDay);
  const segs = [];
  for (const iv of ivs) {
    const d0 = Math.max(minDay, iv[0]);
    const d1 = Math.min(maxDay, iv[1]);
    const v = priceValAtDay(item, zList, d0, iv[2], useUnit);
    if (v > 0) segs.push([d0, d1, v]);
  }
  const dots = purchases
    .filter((d) => d.d >= minDay && d.d <= maxDay && d.c > 0)
    .map((d) => ({ d: d.d, v: priceValAtDay(item, zList, d.d, d.c, useUnit) }))
    .filter((d) => d.v > 0);

  if (!segs.length && !dots.length) {
    return `<svg class="spark-svg" viewBox="0 0 ${W} ${H}"><line x1="2" y1="${H / 2}" x2="${W - 2}" y2="${H / 2}" stroke="#d5e1eb" stroke-width="1" stroke-dasharray="2 2"/></svg>`;
  }

  let minV = Infinity, maxV = -Infinity;
  for (const s of segs) { if (s[2] < minV) minV = s[2]; if (s[2] > maxV) maxV = s[2]; }
  for (const d of dots) { if (d.v < minV) minV = d.v; if (d.v > maxV) maxV = d.v; }

  // Enforce at least ±15% visual scale around midpoint so minor 1-2% changes don't fill the full box
  const mid = (minV + maxV) / 2;
  const minSpan = mid * 0.30;
  if (maxV - minV < minSpan) {
    minV = mid - minSpan / 2;
    maxV = mid + minSpan / 2;
  }

  const spanD = Math.max(1, maxDay - minDay);
  const spanV = Math.max(1e-6, maxV - minV);
  const sx = (d) => 2 + ((d - minDay) / spanD) * (W - 4);
  const sy = (v) => padY + (1 - (v - minV) / spanV) * (H - padY * 2);

  let path = "";
  for (let i = 0; i < segs.length; i++) {
    const [d0, d1, v] = segs[i];
    const x0 = sx(d0).toFixed(1);
    const x1 = sx(d1).toFixed(1);
    const y = sy(v).toFixed(1);
    // Break line on gaps > 75 days
    const gap = i > 0 && (d0 - segs[i - 1][1] > 75);
    path += (i === 0 || gap) ? ` M${x0},${y} L${x1},${y}` : ` L${x0},${y} L${x1},${y}`;
  }

  let dotMarks = "";
  for (const d of dots) {
    dotMarks += `<circle cx="${sx(d.d).toFixed(1)}" cy="${sy(d.v).toFixed(1)}" r="1.8" fill="#0c1f2e"/>`;
  }

  return `<svg class="spark-svg" viewBox="0 0 ${W} ${H}" aria-hidden="true">${path ? `<path d="${path.trim()}" fill="none" stroke="#0077b6" stroke-width="1.6"/>` : ""}${dotMarks}</svg>`;
}

// Detail chart: breaks on gaps > 90d, isolated archive rings, comparison-date marker, clean rounded ticks
export function renderDetailChart(svg, item, entry, unitMode, todayDay, periodDesc, tipEl) {
  svg.replaceChildren();
  const ivs = (entry && entry.r && entry.r.length) ? entry.r : (item.r || []);
  const arch = (entry && entry.a && entry.a.length) ? entry.a : (item.a || []);
  const offers = (entry && entry.o && entry.o.length) ? entry.o : (item.o || []);
  const dots = (entry && entry.p) ? entry.p : [];
  const zList = (entry && entry.z && entry.z.length) ? entry.z : (item.z || []);

  const W = 440;
  const H = 164;
  const padL = 50;
  const padR = 12;
  const padT = 14;
  const padB = 24;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

  const useUnit = unitMode === "unit" && item.gq > 0 && Boolean(item.ub);
  const toVal = (day, rawCents) => priceValAtDay(item, zList, day, rawCents, useUnit);
  const { scale: uScale } = useUnit ? displayUnitInfo(item, item.gu) : { scale: 1 };
  const fmtTick = (v) => `€${(v * uScale + 1e-9).toFixed(v * uScale >= 10 ? 0 : 2)}`;
  const fmtTip = (v) => useUnit ? fmtUnitForItem(item, v) : fmtEur(v, 2);

  // Split weekly intervals around genuine size changes (skip 1-week artefacts where price drops right after)
  const stepSegs = [];
  for (const iv of ivs) {
    let curStart = iv[0];
    const end = Math.min(todayDay, iv[1]);
    for (const ev of zList) {
      if (ev.day > curStart && ev.day <= end) {
        stepSegs.push([curStart, ev.day - 1, iv[2], toVal(curStart, iv[2])]);
        curStart = ev.day;
      }
    }
    if (curStart <= end) {
      stepSegs.push([curStart, end, iv[2], toVal(curStart, iv[2])]);
    }
  }

  let minDay = Math.min(todayDay - 365, periodDesc.startDay);
  let maxDay = todayDay;
  let minV = Infinity, maxV = -Infinity;

  const touch = (d, v) => {
    if (!v || v <= 0) return;
    if (d < minDay) minDay = d;
    if (d > maxDay) maxDay = d;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  };

  for (const seg of stepSegs) { touch(seg[0], seg[3]); touch(seg[1], seg[3]); }
  for (const a of arch) touch(a[0], toVal(a[0], a[1]));
  for (const d of dots) touch(d.d, toVal(d.d, d.c));
  if (item.now > 0) touch(todayDay, toVal(todayDay, item.now));

  if (!Number.isFinite(minV)) return;
  const padV = Math.max((maxV - minV) * 0.14, minV * 0.06);
  const ticks = niceTicks(Math.max(0, (minV - padV) * uScale), (maxV + padV) * uScale, 4).map((t) => t / uScale);
  const tickStepScaled = ticks.length > 1 ? (ticks[1] - ticks[0]) * uScale : 1;
  const tickDec = tickStepScaled < 1 ? 2 : 0;
  const fmtTickClean = (v) => `€${(v * uScale + 1e-9).toFixed(tickDec)}`;
  const loV = ticks[0];
  const hiV = ticks[ticks.length - 1];
  const spanD = Math.max(30, maxDay - minDay);
  const spanV = Math.max(1e-5, hiV - loV);

  const sx = (d) => padL + ((d - minDay) / spanD) * plotW;
  const sy = (v) => padT + (1 - (v - loV) / spanV) * plotH;

  // Horizontal grid + clean rounded Y ticks
  for (const val of ticks) {
    const yy = sy(val);
    svg.appendChild(el("line", { x1: padL, x2: padL + plotW, y1: yy, y2: yy, stroke: "#e4edf5", "stroke-width": 1 }));
    svg.appendChild(el("text", {
      x: padL - 7, y: yy + 3.5, "text-anchor": "end",
      fill: "#5e788b", "font-size": 10.5, "font-weight": 600,
    }, fmtTickClean(val)));
  }

  // Year ticks on X-axis
  const startYr = Number(fmtDateShort(minDay).slice(-4));
  const endYr = Number(fmtDateShort(maxDay).slice(-4));
  const stepYr = (endYr - startYr) > 6 ? 2 : 1;
  for (let yr = startYr; yr <= endYr; yr += stepYr) {
    const d = Math.round((Date.UTC(yr, 0, 1) - Date.UTC(2014, 0, 1)) / 86400000);
    if (d < minDay || d > maxDay) continue;
    const xx = sx(d);
    svg.appendChild(el("line", { x1: xx, x2: xx, y1: padT, y2: padT + plotH, stroke: "#eef4f9", "stroke-width": 1 }));
    svg.appendChild(el("text", {
      x: xx, y: H - 6, "text-anchor": "middle",
      fill: "#5e788b", "font-size": 10.5, "font-weight": 600,
    }, String(yr)));
  }

  // Subtle shaded band highlighting the active selected period!
  const pX0 = sx(Math.max(minDay, periodDesc.startDay));
  const pX1 = sx(Math.min(maxDay, periodDesc.endDay));
  if (pX1 > pX0 + 4) {
    svg.appendChild(el("rect", {
      x: pX0, y: padT, width: pX1 - pX0, height: plotH,
      fill: "rgba(0, 119, 182, 0.055)",
    }));
    svg.appendChild(el("line", {
      x1: pX0, x2: pX0, y1: padT, y2: padT + plotH,
      stroke: "#90bbd6", "stroke-width": 1, "stroke-dasharray": "3 3",
    }));
  }

  // Bonus shading strips along bottom
  for (const off of offers) {
    if (off[1] < minDay) continue;
    const x0 = sx(Math.max(minDay, off[0]));
    const x1 = Math.max(x0 + 2, sx(Math.min(maxDay, off[1])));
    svg.appendChild(el("rect", {
      x: x0, y: padT + plotH - 7, width: x1 - x0, height: 7,
      fill: "rgba(255, 121, 0, 0.38)", rx: 1,
    }));
  }

  // Isolated pre-2022 Archive observations (open rings ONLY — never joined with fake lines across gaps!)
  for (const a of arch) {
    const v = toVal(a[0], a[1]);
    const c = el("circle", {
      cx: sx(a[0]), cy: sy(v), r: 3.3,
      fill: "#f7fafd", stroke: "#6e8596", "stroke-width": 1.6, style: "cursor:pointer",
    });
    c.addEventListener("mouseenter", () => {
      if (!tipEl) return;
      tipEl.textContent = `Archive ${fmtDateShort(a[0])}: ${fmtTip(v)} (${fmtCents(a[1])})`;
      tipEl.hidden = false;
      tipEl.style.left = `${Math.max(4, Math.min(55, (sx(a[0]) / W) * 100))}%`;
      tipEl.style.top = "2px";
    });
    c.addEventListener("mouseleave", () => { if (tipEl) tipEl.hidden = true; });
    svg.appendChild(c);
  }

  // Solid weekly regular shelf step-line — BREAKS cleanly across gaps > 90 days!
  if (stepSegs.length) {
    let path = "";
    for (let i = 0; i < stepSegs.length; i++) {
      const [d0, d1, , v] = stepSegs[i];
      const x0 = sx(d0).toFixed(1);
      const x1 = sx(d1).toFixed(1);
      const y = sy(v).toFixed(1);
      const gap = i > 0 && (d0 - stepSegs[i - 1][1] > 90);
      path += (i === 0 || gap) ? ` M${x0},${y} L${x1},${y}` : ` L${x0},${y} L${x1},${y}`;
    }
    svg.appendChild(el("path", {
      d: path.trim(), fill: "none", stroke: "#0077b6", "stroke-width": 2.2, "stroke-linejoin": "round",
    }));
  }

  // Shrinkflation vertical marker (only genuine unit-price hikes > +1% in red, neutral grey otherwise)
  for (const z of zList) {
    if (z.new_qty < z.old_qty && z.day >= minDay && z.day <= maxDay) {
      const xx = sx(z.day);
      svg.appendChild(el("line", {
        x1: xx, x2: xx, y1: padT, y2: padT + plotH,
        stroke: z.unit_delta_pct > 1.0 ? "#c42828" : "#8fa6b8",
        "stroke-width": 1.2, "stroke-dasharray": "3 2",
      }));
    }
  }

  // Bought receipt dots
  for (const d of dots) {
    const v = toVal(d.d, d.c);
    const c = el("circle", {
      cx: sx(d.d), cy: sy(v), r: 3.1,
      fill: "#0c1f2e", stroke: "#f7fafd", "stroke-width": 1, style: "cursor:pointer",
    });
    c.addEventListener("mouseenter", () => {
      if (!tipEl) return;
      tipEl.textContent = `Bought ${d.q}× at ${fmtTip(v)} (${fmtCents(d.c)}) on ${fmtDateShort(d.d)}`;
      tipEl.hidden = false;
      tipEl.style.left = `${Math.max(4, Math.min(52, (sx(d.d) / W) * 100))}%`;
      tipEl.style.top = "2px";
    });
    c.addEventListener("mouseleave", () => { if (tipEl) tipEl.hidden = true; });
    svg.appendChild(c);
  }

  // Hover scrub along shelf line
  const hit = el("rect", { x: padL, y: padT, width: plotW, height: plotH, fill: "transparent", style: "cursor:crosshair" });
  hit.addEventListener("mousemove", (ev) => {
    if (!tipEl || !stepSegs.length) return;
    const rect = svg.getBoundingClientRect();
    const mx = ((ev.clientX - rect.left) / rect.width) * W;
    const targetDay = Math.round(minDay + ((mx - padL) / plotW) * spanD);
    let hitSeg = null;
    for (const seg of stepSegs) {
      if (targetDay >= seg[0] && targetDay <= seg[1]) { hitSeg = seg; break; }
    }
    if (!hitSeg) return;
    tipEl.textContent = `${fmtMonthYear(targetDay)}: ${fmtTip(hitSeg[3])} (${fmtCents(hitSeg[2])})`;
    tipEl.hidden = false;
    tipEl.style.left = `${Math.max(4, Math.min(55, (mx / W) * 100))}%`;
    tipEl.style.top = "2px";
  });
  hit.addEventListener("mouseleave", () => { if (tipEl) tipEl.hidden = true; });
  svg.insertBefore(hit, svg.firstChild);
}
