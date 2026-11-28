// AH prices — Grounded period-driven Albert Heijn price history & unit value workbench
import {
  buildPublicBasketEntries,
  computePeriodData,
  computeYearBars,
  dayFromISO,
  displayUnitInfo,
  fmtCents,
  fmtCount,
  fmtDateShort,
  fmtEur,
  fmtPct,
  fmtSignedEur,
  fmtUnitForItem,
  imgUrl,
  periodDescriptor,
  resolvePeriodPrices,
} from "./core.js";
import { renderDetailChart, renderHeroCurve, renderSparklineSVG } from "./chart.js";
import { parseAHFiles } from "./eml-parser.js";

const $ = (id) => document.getElementById(id);

const state = {
  pub: null,
  bySKU: new Map(),
  personal: null,
  mode: "public",      // "personal" | "public"
  customSeeds: null,   // editable public basket seeds (ONLY public writes ?b=!)
  period: "12m",       // "12m" | "4y" | "2021".."2026"
  scope: "basket",     // "basket" | "all" | "new"
  filter: "all",       // "all" | "bonus" | "shrank"
  unit: "unit",        // "unit" (Per kg/L) | "pack" (Per pack)
  aisle: "",
  newMyAisles: true,
  sortBy: "spend",     // "spend" | "qty" | "price" | "pct" | "absdiff" | "new"
  sortDir: "desc",
  pageSize: 40,
  selectedSKU: null,
  todayDay: 0,
  periodCache: null,
};

function esc(s) {
  return String(s || "").replace(/[&<>"']/g, (ch) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]
  ));
}

function fmtOrders(n) {
  return `${n} ${n === 1 ? "order" : "orders"}`;
}

function parseUrlBasket() {
  const raw = new URLSearchParams(location.search).get("b");
  if (!raw) return null;
  const seeds = [];
  for (const tok of raw.split(",")) {
    const [sStr, uStr] = tok.split(":");
    const s = Number(sStr);
    const u = Number(uStr) || 12;
    if (s > 0 && u > 0) seeds.push({ s, u });
  }
  return seeds.length ? seeds : null;
}

function syncPublicUrlBasket() {
  // Never write personal basket SKUs into the browser URL!
  if (state.mode !== "public" || !state.customSeeds) return;
  const params = new URLSearchParams(location.search);
  params.set("b", state.customSeeds.map((x) => `${x.s}:${x.u}`).join(","));
  history.replaceState(null, "", `?${params.toString()}`);
}

function getAllEntries() {
  if (state.mode === "personal" && state.personal) {
    return state.personal.entries || [];
  }
  const seeds = state.customSeeds || state.pub.default_basket || [];
  return buildPublicBasketEntries(seeds, state.bySKU);
}

function getCurrentPeriodData() {
  if (state.periodCache && state.periodCache.key === `${state.mode}:${state.period}`) {
    return state.periodCache.data;
  }
  const data = computePeriodData(
    state.period,
    getAllEntries(),
    state.bySKU,
    state.pub.cpi,
    state.todayDay,
    state.mode === "personal"
  );
  state.periodCache = { key: `${state.mode}:${state.period}`, data };
  return data;
}

function invalidateCache() {
  state.periodCache = null;
}

function getUserAisles() {
  const set = new Set();
  for (const r of getCurrentPeriodData().rows) {
    if (r.it && r.it.ai) set.add(r.it.ai);
  }
  return set;
}

function renderTopbarMenu() {
  const btn = $("basket-menu-btn");
  const switchItem = $("menu-switch-basket");
  if (state.mode === "personal") {
    btn.textContent = "My basket ▾";
    switchItem.textContent = "Example basket";
    switchItem.hidden = false;
  } else {
    btn.textContent = "Example basket ▾";
    switchItem.textContent = "My basket";
    switchItem.hidden = !state.personal;
  }
}

function renderHeroAndYears() {
  const data = getCurrentPeriodData();
  const { pd, sumStartEur, sumEndEur, diffEur, diffPct } = data;

  $("hero-period-label").textContent = pd.title;
  $("hero-total").textContent = sumStartEur > 0
    ? `${fmtEur(sumStartEur, 0)} → ${fmtEur(sumEndEur, 0)}`
    : fmtEur(sumEndEur, 0);

  const deltaEl = $("hero-delta");
  const dir = diffPct > 0.15 ? "is-up" : diffPct < -0.15 ? "is-down" : "is-flat";
  deltaEl.className = `hero-delta ${dir}`;
  deltaEl.textContent = sumStartEur > 0 ? `${fmtSignedEur(diffEur, 0)} (${fmtPct(diffPct)})` : "—";

  // Sync top period pill active state
  document.querySelectorAll("#period-switch .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.period === state.period);
  });

  renderHeroCurve($("hero-curve"), data, $("hero-tip"));

  // Clickable Each-Year bars computed by the exact same period engine
  const bars = computeYearBars(getAllEntries(), state.bySKU, state.pub.cpi, state.todayDay, state.mode === "personal");
  const maxAbs = Math.max(8, ...bars.map((b) => Math.abs(b.pct)));
  const grid = $("yoy-grid");
  grid.style.gridTemplateColumns = `repeat(${bars.length}, minmax(0, 1fr))`;

  const isMobile = window.innerWidth <= 720;
  const maxBarPx = isMobile ? 16 : 36;
  grid.innerHTML = bars.map((b) => {
    const cls = b.pct > 0.1 ? "is-up" : b.pct < -0.1 ? "is-down" : "is-flat";
    const hPx = Math.max(3, Math.round((Math.abs(b.pct) / maxAbs) * maxBarPx));
    const sel = state.period === b.key ? " is-selected" : "";
    const yrLbl = b.isPartial ? `${b.year}*` : String(b.year);
    const tip = `${b.year}${b.isPartial ? " (to 27 Nov)" : ""}: ${fmtPct(b.pct)} (${fmtEur(b.startEur, 0)} → ${fmtEur(b.endEur, 0)} · ${b.count} products)`;
    return `
      <button type="button" class="yoy-col${sel}" data-year="${b.key}" title="${esc(tip)}" aria-pressed="${state.period === b.key}">
        <span class="yoy-pct ${cls}">${fmtPct(b.pct)}</span>
        <div class="yoy-bar-track">
          <div class="yoy-zero"></div>
          <div class="yoy-bar ${cls}" style="height:${hPx}px"></div>
        </div>
        <span class="yoy-yr">${yrLbl}</span>
      </button>
    `;
  }).join("");

  $("yoy-hint").textContent = pd.isYear ? "Click again for 12m" : "Click a year";
}

function populateAisles() {
  const sel = $("aisle-select");
  const prev = state.aisle;
  const counts = new Map();
  const userAisles = getUserAisles();

  const sourceItems = state.scope === "basket"
    ? getCurrentPeriodData().rows.map((r) => r.it)
    : state.scope === "new"
      ? state.pub.items.filter((it) => it.nw && (!state.newMyAisles || !userAisles.size || userAisles.has(it.ai)))
      : state.pub.items;

  for (const it of sourceItems) {
    if (it && it.ai) counts.set(it.ai, (counts.get(it.ai) || 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  sel.innerHTML = `<option value="">All aisles</option>` +
    sorted.map(([ai]) => `<option value="${esc(ai)}">${esc(ai)}</option>`).join("");
  if (counts.has(prev)) sel.value = prev;
  else { sel.value = ""; state.aisle = ""; }
}

function getScopeRows() {
  const periodData = getCurrentPeriodData();
  const pd = periodData.pd;

  if (state.scope === "basket") {
    return periodData.rows;
  }

  const userAisles = getUserAisles();
  const basketMap = new Map(periodData.rows.map((r) => [r.it.s, r]));
  const rows = [];

  for (const it of state.pub.items) {
    if (state.scope === "new") {
      if (!it.nw) continue;
      if (state.newMyAisles && userAisles.size && !userAisles.has(it.ai)) continue;
    }
    const existing = basketMap.get(it.s);
    if (existing) {
      rows.push(existing);
    } else {
      const pr = resolvePeriodPrices(it, null, pd, state.todayDay);
      rows.push({
        it,
        e: null,
        packs: 0,
        shops: 0,
        spendEur: 0,
        lastDay: 0,
        lastPriceC: 0,
        ...pr,
        diffEur: null,
      });
    }
  }
  return rows;
}

function getFilteredRows() {
  const allRows = getScopeRows();

  // Hide "Smaller pack" chip whenever 0 genuine shrinkflation items exist in the active scope & period!
  const shrinkCount = allRows.filter((r) => r.trueShrinkflation.length > 0).length;
  $("chip-shrank").hidden = shrinkCount === 0;
  if (state.filter === "shrank" && shrinkCount === 0) {
    state.filter = "all";
    document.querySelectorAll('#filter-chips .chip-btn[data-filter]').forEach((b) => {
      b.classList.toggle("active", b.dataset.filter === "all");
    });
  }

  let rows = allRows;
  if (state.aisle) rows = rows.filter((r) => r.it.ai === state.aisle);
  if (state.filter === "bonus") rows = rows.filter((r) => Boolean(r.it.bn));
  else if (state.filter === "shrank") rows = rows.filter((r) => r.trueShrinkflation.length > 0);

  const isBasket = state.scope === "basket";
  const dir = state.sortDir === "asc" ? 1 : -1;

  rows = [...rows];
  rows.sort((a, b) => {
    if (state.sortBy === "new") {
      const fa = a.it.fs || "", fb = b.it.fs || "";
      if (fa !== fb) return fa < fb ? 1 : -1;
      return b.it.s - a.it.s;
    }
    if (state.sortBy === "spend") {
      if (a.spendEur !== b.spendEur) return (a.spendEur - b.spendEur) * dir;
      return (a.packs - b.packs) * dir;
    }
    if (state.sortBy === "qty") {
      if (isBasket) return (a.packs - b.packs) * dir;
      const sa = (a.it.sc >= 3 && a.it.sr) ? a.it.sr : 9999;
      const sb = (b.it.sc >= 3 && b.it.sr) ? b.it.sr : 9999;
      if (sa !== sb) return (sa - sb) * (state.sortDir === "asc" ? 1 : -1);
      return (b.it.sc || 0) - (a.it.sc || 0);
    }
    if (state.sortBy === "price") {
      const pa = state.unit === "unit" && a.endUnit > 0 ? a.endUnit : (a.endRawC || a.it.now) / 100;
      const pb = state.unit === "unit" && b.endUnit > 0 ? b.endUnit : (b.endRawC || b.it.now) / 100;
      return (pa - pb) * dir;
    }
    if (state.sortBy === "pct") {
      const pa = (state.unit === "unit" ? a.unitPct : a.packPct);
      const pb = (state.unit === "unit" ? b.unitPct : b.packPct);
      const va = pa == null ? -99999 * dir : pa;
      const vb = pb == null ? -99999 * dir : pb;
      return (va - vb) * dir;
    }
    if (state.sortBy === "absdiff") {
      const da = a.diffEur == null ? -1 : Math.abs(a.diffEur);
      const db = b.diffEur == null ? -1 : Math.abs(b.diffEur);
      return (da - db) * dir;
    }
    return 0;
  });

  return rows;
}

function formatPriceCell(r, pd) {
  const it = r.it;
  const isCurrent = pd.endDay >= state.todayDay - 3;
  const bn = isCurrent ? it.bn : null;
  const showCents = r.endRawC || it.now;
  const showUnit = r.endUnit || it.gu;
  const hasUnit = showUnit > 0 && Boolean(it.ub);

  if (bn) {
    const cleanLbl = bn.label.replace(/\s*\+\s*/g, "+");
    const minTag = bn.min_qty > 1 ? ` (${bn.min_qty}+)` : "";
    if (state.unit === "unit" && hasUnit && bn.eff_unit_eur > 0) {
      return {
        line1: `<span class="price-was">${fmtUnitForItem(it, showUnit)}</span><span class="price-bonus">${fmtUnitForItem(it, bn.eff_unit_eur)}</span>`,
        line2: `Bonus ${esc(cleanLbl)}${minTag} · ${fmtCents(bn.eff_cents)}`,
        isBonus: true,
      };
    }
    return {
      line1: `<span class="price-was">${fmtCents(showCents)}</span><span class="price-bonus">${fmtCents(bn.eff_cents)}</span>`,
      line2: `Bonus ${esc(cleanLbl)}${minTag}`,
      isBonus: true,
    };
  }

  if (state.unit === "unit" && hasUnit) {
    return {
      line1: fmtUnitForItem(it, showUnit),
      line2: fmtCents(showCents), // Never repeat pack size (already under Product name!)
      isBonus: false,
    };
  }
  return {
    line1: fmtCents(showCents),
    line2: hasUnit ? fmtUnitForItem(it, showUnit) : "",
    isBonus: false,
  };
}

function formatChangeCell(r) {
  const it = r.it;
  const useUnit = state.unit === "unit" && it.gq > 0 && Boolean(it.ub) && r.startUnit > 0 && r.endUnit > 0;
  const pct = useUnit ? r.unitPct : r.packPct;
  if (pct == null) return { pct: null, pctTxt: "—", wasTxt: "" };
  const wasTxt = useUnit
    ? `was ${fmtUnitForItem(it, r.startUnit)}`
    : `was ${fmtCents(r.startRawC)}`;
  return { pct, pctTxt: fmtPct(pct), wasTxt };
}

function renderTable() {
  const pd = periodDescriptor(state.period, state.todayDay);
  const isBasket = state.scope === "basket";
  const arrow = state.sortDir === "asc" ? "↑" : "↓";

  $("th-prod-btn").textContent = state.sortBy === "new" ? "Product ↓" : "Product";
  $("th-prod-btn").classList.toggle("is-active", state.sortBy === "new");

  $("th-qty-btn").textContent = isBasket
    ? `Bought${state.sortBy === "spend" || state.sortBy === "qty" ? " " + arrow : ""}`
    : `Shelf rank${state.sortBy === "qty" ? " " + arrow : ""}`;
  $("th-qty-btn").classList.toggle("is-active", state.sortBy === "spend" || state.sortBy === "qty");

  $("th-price-btn").textContent = (pd.isYear && pd.endDay < state.todayDay - 3 ? `End ${pd.year}` : "Price") +
    (state.sortBy === "price" ? " " + arrow : "");
  $("th-price-btn").classList.toggle("is-active", state.sortBy === "price");

  $("th-chg-btn").textContent = `${pd.changeHeader}${state.sortBy === "pct" ? " " + arrow : ""}`;
  $("th-chg-btn").classList.toggle("is-active", state.sortBy === "pct");

  $("th-imp-btn").textContent = isBasket
    ? `Difference${state.sortBy === "absdiff" ? " " + arrow : ""}`
    : "Cheapest";
  $("th-imp-btn").classList.toggle("is-active", state.sortBy === "absdiff");

  $("new-aisle-toggle").hidden = state.scope !== "new";
  $("new-aisle-toggle").classList.toggle("active", state.newMyAisles);

  const rows = getFilteredRows();

  // Keep selected product synced to visible list when filter hides previous selection
  if (rows.length) {
    const stillVisible = rows.some((r) => r.it.s === state.selectedSKU);
    if (!stillVisible) state.selectedSKU = rows[0].it.s;
  } else {
    state.selectedSKU = null;
  }

  const visible = rows.slice(0, state.pageSize);
  const tbody = $("prod-tbody");
  const mList = $("mobile-list");
  const inBasketSet = new Set(getCurrentPeriodData().rows.map((r) => r.it.s));

  if (!visible.length) {
    tbody.innerHTML = `<tr><td colspan="6" style="padding:28px;text-align:center;color:var(--ink-muted)">No products match these filters.</td></tr>`;
    mList.innerHTML = `<div style="padding:20px;text-align:center;color:var(--ink-muted)">No products match these filters.</div>`;
    $("table-more").hidden = true;
    renderInspector(false);
    return;
  }

  tbody.innerHTML = visible.map((r) => {
    const it = r.it;
    const sel = it.s === state.selectedSKU ? " is-selected" : "";
    const priceCell = formatPriceCell(r, pd);
    const chg = formatChangeCell(r);
    const pctCls = chg.pct == null ? "val-flat" : chg.pct > 0.1 ? "val-up" : chg.pct < -0.1 ? "val-down" : "val-flat";
    const diffCls = r.diffEur == null ? "val-flat" : r.diffEur > 0.01 ? "val-up" : r.diffEur < -0.01 ? "val-down" : "val-flat";

    // Genuine shrinkflation tag (red) vs neutral smaller-pack note
    let packTag = "";
    if (r.trueShrinkflation.length) {
      const ev = r.trueShrinkflation[r.trueShrinkflation.length - 1];
      packTag = `<span class="tag-shrink">${esc(ev.old_size)}→${esc(ev.new_size)}</span>`;
    } else if (r.shrankEvents.length) {
      const ev = r.shrankEvents[r.shrankEvents.length - 1];
      packTag = `<span class="tag-pack-chg">${esc(ev.old_size)}→${esc(ev.new_size)}</span>`;
    }

    let qtyHtml = "";
    if (isBasket) {
      qtyHtml = `<div class="cell-main">${fmtCount(r.packs)}${pd.qtySuffix}</div><div class="cell-sub">${fmtEur(r.spendEur, 0)}</div>`;
    } else {
      const rankTxt = it.sr ? `#${it.sr} of ${it.sc}` : "—";
      const inB = inBasketSet.has(it.s);
      qtyHtml = `
        <div class="cell-main">${rankTxt}</div>
        <div class="cell-sub">
          <button type="button" class="add-btn${inB ? " in-basket" : ""}" data-toggle-sku="${it.s}">${inB ? "In basket" : "+ Basket"}</button>
        </div>
      `;
    }

    const chgHtml = chg.pct != null
      ? `<div class="cell-main ${pctCls}">${chg.pctTxt}</div><div class="cell-sub">${chg.wasTxt}</div>`
      : `<div class="cell-main val-flat">—</div>`;

    let impHtml = "";
    if (isBasket) {
      impHtml = r.diffEur != null
        ? `<div class="cell-main ${diffCls}">${fmtSignedEur(r.diffEur)}</div>`
        : `<div class="cell-main val-flat">—</div>`;
    } else {
      impHtml = it.sf > 0 && it.ub
        ? `<div class="cell-main">${fmtUnitForItem(it, it.sf)}</div>`
        : `<div class="cell-main val-flat">—</div>`;
    }

    const spark = renderSparklineSVG(it, r.e, state.unit, pd.startDay, pd.endDay);
    const thumb = it.i ? `<img class="prod-thumb" src="${imgUrl(it.i)}" alt="" loading="lazy" />` : `<div class="prod-thumb"></div>`;

    return `
      <tr class="${sel.trim()}" data-sku="${it.s}">
        <td>
          <div class="prod-cell">
            ${thumb}
            <div class="prod-info">
              <div class="prod-name">${esc(it.t)}</div>
              <div class="prod-sub">
                ${it.pk ? `<span>${esc(it.pk)}</span>` : ""}
                ${packTag}
              </div>
            </div>
          </div>
        </td>
        <td class="num">${qtyHtml}</td>
        <td class="num">
          <div class="cell-main">${priceCell.line1}</div>
          ${priceCell.line2 ? `<div class="cell-sub${priceCell.isBonus ? " is-bonus-label" : ""}">${priceCell.line2}</div>` : ""}
        </td>
        <td class="num">${chgHtml}</td>
        <td class="num">${impHtml}</td>
        <td class="num">${spark}</td>
      </tr>
    `;
  }).join("");

  // Mobile rows: crisp, grounded, zero unlabelled ambiguity
  mList.innerHTML = visible.map((r) => {
    const it = r.it;
    const sel = it.s === state.selectedSKU ? " is-selected" : "";
    const priceCell = formatPriceCell(r, pd);
    const chg = formatChangeCell(r);
    const pctCls = chg.pct == null ? "val-flat" : chg.pct > 0.1 ? "val-up" : chg.pct < -0.1 ? "val-down" : "val-flat";
    const diffCls = r.diffEur == null ? "val-flat" : r.diffEur > 0.01 ? "val-up" : r.diffEur < -0.01 ? "val-down" : "val-flat";
    const spark = renderSparklineSVG(it, r.e, state.unit, pd.startDay, pd.endDay);
    const thumb = it.i ? `<img class="prod-thumb" src="${imgUrl(it.i)}" alt="" loading="lazy" />` : `<div class="prod-thumb"></div>`;
    const inB = inBasketSet.has(it.s);

    const subLeft = isBasket
      ? `${it.pk ? `${esc(it.pk)} · ` : ""}${fmtCount(r.packs)}${pd.qtySuffix} (${fmtEur(r.spendEur, 0)})`
      : `${esc(it.pk || "")}`;

    const bottomLeft = isBasket
      ? (chg.pct != null
          ? `<strong class="${pctCls}">${chg.pctTxt}</strong> <span>${chg.wasTxt}</span>`
          : `<span>No ${pd.changeHeader.toLowerCase()} price</span>`)
      : `<button type="button" class="add-btn${inB ? " in-basket" : ""}" data-toggle-sku="${it.s}">${inB ? "In basket" : "+ Basket"}</button>`;

    const diffTxt = isBasket && r.diffEur != null
      ? `<strong class="${diffCls}">${fmtSignedEur(r.diffEur)}</strong>`
      : "";

    return `
      <div class="mobile-row${sel}" data-sku="${it.s}">
        <div class="mobile-top">
          <div class="prod-cell">
            ${thumb}
            <div class="prod-info">
              <div class="prod-name">${esc(it.t)}</div>
              <div class="prod-sub"><span>${subLeft}</span></div>
            </div>
          </div>
          <div class="mobile-price-col">
            <div class="cell-main">${priceCell.line1}</div>
            ${priceCell.line2 ? `<div class="cell-sub${priceCell.isBonus ? " is-bonus-label" : ""}">${priceCell.line2}</div>` : ""}
          </div>
        </div>
        <div class="mobile-bottom">
          <div class="mobile-metrics">
            <span>${bottomLeft}</span>
            ${diffTxt}
          </div>
          ${spark}
        </div>
      </div>
    `;
  }).join("");

  // Hide footer completely when all rows already fit on screen!
  const hasMore = visible.length < rows.length;
  $("table-more").hidden = !hasMore;
  if (hasMore) {
    $("table-showing").textContent = `${visible.length} of ${rows.length.toLocaleString("en-US")}`;
    $("show-more-btn").textContent = `Show ${Math.min(40, rows.length - visible.length)} more`;
  }
}

function setMobileInspectorOpen(open) {
  $("inspector").classList.toggle("is-open", open);
  $("insp-scrim").hidden = !open;
}

function renderInspector(openSheet = false) {
  const sku = state.selectedSKU;
  const it = sku ? state.bySKU.get(sku) : null;
  if (!it) {
    $("insp-title").textContent = "No product selected";
    $("insp-meta").innerHTML = "";
    $("insp-buying").textContent = "";
    $("insp-callouts").innerHTML = "";
    $("insp-chart").replaceChildren();
    $("ladder-list").innerHTML = "";
    $("insp-ladder-section").hidden = true;
    return;
  }

  const pd = periodDescriptor(state.period, state.todayDay);
  const periodRow = getCurrentPeriodData().rows.find((r) => r.it.s === sku) || null;
  const entry = periodRow?.e || getAllEntries().find((e) => e.s === sku) || null;

  const img = $("insp-img");
  img.src = imgUrl(it.i);
  img.alt = it.t;
  img.hidden = !it.i;

  $("insp-title").textContent = it.t;
  const drainedNote = it.du > 0 && it.ub ? ` · ${fmtUnitForItem(it, it.du)} drained` : "";
  $("insp-meta").innerHTML = `
    ${it.pk ? `<span>${esc(it.pk)}${drainedNote}</span><span>·</span>` : ""}
    <a class="insp-link" href="https://www.ah.nl/producten/product/wi${it.s}" target="_blank" rel="noopener noreferrer">Open on AH ↗</a>
  `;

  // Concise buying summary right in the header (replaces the 3 duplicate stat tiles!)
  if (periodRow && periodRow.packs > 0) {
    const orderPart = periodRow.shops > 0 ? ` in ${fmtOrders(periodRow.shops)}` : "";
    const lastPart = periodRow.lastDay > 0 ? ` · last ${fmtCents(periodRow.lastPriceC)} (${fmtDateShort(periodRow.lastDay)})` : "";
    $("insp-buying").textContent = `${fmtCount(periodRow.packs)} packs${orderPart}${lastPart}`;
  } else {
    $("insp-buying").textContent = it.now > 0
      ? `${fmtCents(it.now)}${it.gu > 0 ? ` (${fmtUnitForItem(it, it.gu)})` : ""}`
      : "";
  }

  // Exception-only callouts (Bonus, Shrinkflation / pack change, SKU switch)
  let callouts = "";
  if (it.bn) {
    const minNote = it.bn.min_qty > 1 ? ` · min ${it.bn.min_qty}` : "";
    callouts += `
      <div class="callout-box callout-bonus">
        On Bonus: ${esc(it.bn.label)} — ${fmtCents(it.bn.eff_cents)}${it.bn.eff_unit_eur ? ` (${fmtUnitForItem(it, it.bn.eff_unit_eur)})` : ""}${minNote}
      </div>
    `;
  }

  const zList = (entry && entry.z && entry.z.length) ? entry.z : (it.z || []);
  const smaller = zList.filter((ev) => ev.new_qty < ev.old_qty);
  if (smaller.length) {
    const ev = smaller[smaller.length - 1];
    const pNote = ev.before_cents && ev.after_cents ? ` · ${fmtCents(ev.before_cents)} → ${fmtCents(ev.after_cents)}` : "";
    if (ev.unit_delta_pct > 1.0) {
      callouts += `
        <div class="callout-box callout-shrink">
          ${fmtDateShort(ev.date)} · ${esc(ev.old_size)} → ${esc(ev.new_size)}${pNote} (${fmtPct(ev.unit_delta_pct)} per ${esc(ev.ub)})
        </div>
      `;
    } else {
      callouts += `
        <div class="callout-box callout-neutral">
          ${fmtDateShort(ev.date)} · ${esc(ev.old_size)} → ${esc(ev.new_size)}${pNote} · ${Math.abs(ev.unit_delta_pct) < 1 ? "same unit price" : `${fmtPct(ev.unit_delta_pct)} per ${esc(ev.ub)}`}
        </div>
      `;
    }
  }

  if (state.mode === "personal" && state.personal && state.personal.switches) {
    const sw = state.personal.switches.find((x) => x.to_sku === it.s || x.from_sku === it.s);
    if (sw) {
      callouts += `
        <div class="callout-box callout-switch">
          Switched from <strong>${esc(sw.from_name)}</strong> (€${sw.from_unit.toFixed(2)}/${esc(sw.ub)}) → <strong>${esc(sw.to_name)}</strong> (€${sw.to_unit.toFixed(2)}/${esc(sw.ub)}, <strong>${fmtPct(sw.delta_pct)}</strong>)
        </div>
      `;
    }
  }
  $("insp-callouts").innerHTML = callouts;

  // Detail price history chart
  const archData = (entry && entry.a && entry.a.length) ? entry.a : (it.a || []);
  const offData = (entry && entry.o && entry.o.length) ? entry.o : (it.o || []);
  $("insp-lg-arch").hidden = !archData.length;
  $("insp-lg-paid").hidden = !(entry && entry.p && entry.p.length);
  $("insp-lg-bon").hidden = !offData.length;

  const useUnit = state.unit === "unit" && it.gq > 0 && Boolean(it.ub);
  const { label: uLbl } = useUnit ? displayUnitInfo(it, it.gu) : { label: "" };
  $("insp-chart-title").textContent = useUnit ? `Price (${uLbl.replace(/^\//, "per ")})` : "Price per pack";
  renderDetailChart($("insp-chart"), it, entry, state.unit, state.todayDay, pd, $("insp-tip"));

  // Unit-strict Same-Shelf Comparison (category|unit_basis)
  const shelfKey = `${it.c}|${it.ub}`;
  const allPeerSKUs = (state.pub.shelves && (state.pub.shelves[shelfKey] || state.pub.shelves[it.c])) || [];
  const allPeers = allPeerSKUs.map((id) => state.bySKU.get(id)).filter((p) => p && p.ub === it.ub);

  $("insp-ladder-section").hidden = allPeers.length < 2;
  if (allPeers.length >= 2) {
    const { label: ladLbl } = displayUnitInfo(it, it.gu);
    $("ladder-title").textContent = `Compare ${it.sh ? it.sh.toLowerCase() : "on shelf"}`;
    $("ladder-unit").textContent = `€${ladLbl}`;

    const shownIdx = new Set();
    for (let i = 0; i < Math.min(8, allPeers.length); i++) shownIdx.add(i);
    const curIdx = allPeers.findIndex((p) => p.s === it.s);
    if (curIdx >= 0) {
      if (curIdx > 0) shownIdx.add(curIdx - 1);
      shownIdx.add(curIdx);
      if (curIdx + 1 < allPeers.length) shownIdx.add(curIdx + 1);
    }
    shownIdx.add(allPeers.length - 1);
    const ordered = [...shownIdx].sort((a, b) => a - b);

    const maxGu = Math.max(...ordered.map((i) => allPeers[i].gu || 0), 1e-6);
    let html = "";
    let prevI = -1;
    for (const i of ordered) {
      if (prevI >= 0 && i > prevI + 1) {
        html += `<div class="cell-sub" style="text-align:center;padding:2px 0">··· ${i - prevI - 1} more ···</div>`;
      }
      prevI = i;
      const p = allPeers[i];
      const isCur = p.s === it.s;
      const isCheap = i === 0;
      const barPct = Math.max(2, Math.round((p.gu / maxGu) * 100));
      const bonNote = p.bn
        ? ` · <span class="is-bon">Bonus ${p.bn.eff_unit_eur ? fmtUnitForItem(p, p.bn.eff_unit_eur) : fmtCents(p.bn.eff_cents)}</span>`
        : "";
      html += `
        <div class="ladder-row${isCur ? " is-current" : ""}${isCheap ? " is-cheapest" : ""}" data-peer-sku="${p.s}">
          <div class="ladder-info">
            <div class="ladder-name">${esc(p.t)}${p.pk ? ` · ${esc(p.pk)}` : ""}</div>
            <div class="ladder-meta">${fmtCents(p.now)}${bonNote}</div>
          </div>
          <div class="ladder-track"><div class="ladder-fill" style="width:${barPct}%"></div></div>
          <div class="ladder-price">${fmtUnitForItem(p, p.gu)}</div>
        </div>
      `;
    }
    $("ladder-list").innerHTML = html;
  }

  if (openSheet && window.innerWidth <= 1024) {
    setMobileInspectorOpen(true);
  }
}

function toggleBasketSKU(sku) {
  if (state.mode === "personal") {
    // Keep personal edits strictly in memory — NEVER write personal SKUs into browser URL!
    const existing = state.personal.entries.find((e) => e.s === sku);
    if (existing) {
      state.personal.entries = state.personal.entries.filter((e) => e.s !== sku);
    } else {
      const it = state.bySKU.get(sku);
      if (it) {
        state.personal.entries.push({
          s: it.s, t: it.t, active: true, u1: 12,
          p: [{ d: state.todayDay, q: 12, c: it.now, ch: "del", o: 99999 }],
          r: it.r || [], a: it.a || [], o: it.o || [], z: it.z || [],
        });
      }
    }
    invalidateCache();
    renderAll();
    return;
  }
  if (!state.customSeeds) state.customSeeds = [...(state.pub.default_basket || [])];
  const idx = state.customSeeds.findIndex((x) => x.s === sku);
  if (idx >= 0) state.customSeeds.splice(idx, 1);
  else state.customSeeds.push({ s: sku, u: 12 });
  syncPublicUrlBasket();
  invalidateCache();
  renderAll();
}

function renderAll() {
  renderTopbarMenu();
  renderHeroAndYears();
  populateAisles();
  renderTable();
  renderInspector(false);
}

function selectPeriod(periodKey) {
  state.period = periodKey;
  state.pageSize = 40;
  invalidateCache();
  renderHeroAndYears();
  populateAisles();
  renderTable();
  renderInspector(false);
}

function wireEvents() {
  // Period presets (Last 12m | 4 years)
  $("period-switch").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".seg-btn");
    if (!btn) return;
    selectPeriod(btn.dataset.period);
  });

  // Clickable Each-Year bars! Click year to inspect that year; click again to return to Last 12m
  $("yoy-grid").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".yoy-col[data-year]");
    if (!btn) return;
    const yr = btn.dataset.year;
    selectPeriod(state.period === yr ? "12m" : yr);
  });

  // Scope tabs (My basket | All products | New)
  $("scope-tabs").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".scope-btn");
    if (!btn) return;
    state.scope = btn.dataset.scope;
    state.pageSize = 40;
    if (state.scope === "basket") { state.sortBy = "spend"; state.sortDir = "desc"; }
    else if (state.scope === "new") { state.sortBy = "new"; state.sortDir = "desc"; }
    else { state.sortBy = "qty"; state.sortDir = "asc"; }
    document.querySelectorAll("#scope-tabs .scope-btn").forEach((b) => b.classList.toggle("active", b === btn));
    populateAisles();
    renderTable();
    renderInspector(false);
  });

  // Filter chips
  $("filter-chips").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".chip-btn");
    if (!btn) return;
    if (btn.id === "new-aisle-toggle") {
      state.newMyAisles = !state.newMyAisles;
      populateAisles();
      renderTable();
      renderInspector(false);
      return;
    }
    state.filter = btn.dataset.filter;
    state.pageSize = 40;
    document.querySelectorAll('#filter-chips .chip-btn[data-filter]').forEach((b) => b.classList.toggle("active", b === btn));
    renderTable();
    renderInspector(false);
  });

  $("aisle-select").addEventListener("change", (ev) => {
    state.aisle = ev.target.value;
    state.pageSize = 40;
    renderTable();
    renderInspector(false);
  });

  $("mobile-sort-select").addEventListener("change", (ev) => {
    const [by, dir] = ev.target.value.split(":");
    state.sortBy = by;
    state.sortDir = dir;
    renderTable();
  });

  $("unit-switch").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".seg-btn");
    if (!btn) return;
    state.unit = btn.dataset.unit;
    document.querySelectorAll("#unit-switch .seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
    renderTable();
    renderInspector(false);
  });

  document.querySelector(".prod-table thead").addEventListener("click", (ev) => {
    const btn = ev.target.closest(".sort-btn");
    if (!btn) return;
    const key = btn.dataset.sort;
    if (state.sortBy === key) {
      state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
    } else {
      state.sortBy = key;
      state.sortDir = key === "price" ? "asc" : "desc";
    }
    renderTable();
  });

  // Row selection (works on desktop, tablet <=1024px, AND mobile!)
  const handleRowClick = (ev) => {
    const addBtn = ev.target.closest("[data-toggle-sku]");
    if (addBtn) {
      ev.stopPropagation();
      toggleBasketSKU(Number(addBtn.dataset.toggleSku));
      return;
    }
    const row = ev.target.closest("[data-sku]");
    if (!row) return;
    state.selectedSKU = Number(row.dataset.sku);
    document.querySelectorAll("[data-sku].is-selected").forEach((el) => el.classList.remove("is-selected"));
    document.querySelectorAll(`[data-sku="${state.selectedSKU}"]`).forEach((el) => el.classList.add("is-selected"));
    renderInspector(true);
  };
  $("prod-tbody").addEventListener("click", handleRowClick);
  $("mobile-list").addEventListener("click", handleRowClick);

  $("ladder-list").addEventListener("click", (ev) => {
    const row = ev.target.closest("[data-peer-sku]");
    if (!row) return;
    state.selectedSKU = Number(row.dataset.peerSku);
    document.querySelectorAll("[data-sku].is-selected").forEach((el) => el.classList.remove("is-selected"));
    document.querySelectorAll(`[data-sku="${state.selectedSKU}"]`).forEach((el) => el.classList.add("is-selected"));
    renderInspector(true);
  });

  $("insp-close").addEventListener("click", () => setMobileInspectorOpen(false));
  $("insp-scrim").addEventListener("click", () => setMobileInspectorOpen(false));
  $("show-more-btn").addEventListener("click", () => {
    state.pageSize += 40;
    renderTable();
  });

  // Topbar basket menu
  const menuBtn = $("basket-menu-btn");
  const menuPop = $("basket-menu");
  menuBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const open = menuPop.hidden;
    menuPop.hidden = !open;
    menuBtn.setAttribute("aria-expanded", String(open));
  });
  $("menu-switch-basket").addEventListener("click", () => {
    menuPop.hidden = true;
    state.mode = state.mode === "personal" ? "public" : "personal";
    state.period = "12m";
    state.scope = "basket";
    state.selectedSKU = null;
    invalidateCache();
    document.querySelectorAll("#scope-tabs .scope-btn").forEach((b) => b.classList.toggle("active", b.dataset.scope === "basket"));
    renderAll();
  });
  $("menu-import-emails").addEventListener("click", () => {
    menuPop.hidden = true;
    $("import-modal").hidden = false;
    $("drop-status").textContent = "";
  });

  // Search
  const input = $("global-search");
  const results = $("search-results");
  input.addEventListener("input", () => {
    const q = input.value.trim().toLowerCase();
    if (q.length < 2) { results.hidden = true; return; }
    const tokens = q.split(/\s+/);
    const inBasket = new Set(getCurrentPeriodData().rows.map((r) => r.it.s));
    const hits = [];
    for (const it of state.pub.items) {
      const hay = `${it.t} ${it.b || ""} ${it.sh || ""}`.toLowerCase();
      if (tokens.every((tok) => hay.includes(tok))) {
        hits.push(it);
        if (hits.length >= 40) break;
      }
    }
    hits.sort((a, b) => (inBasket.has(b.s) ? 1 : 0) - (inBasket.has(a.s) ? 1 : 0));
    const top = hits.slice(0, 12);
    if (!top.length) {
      results.innerHTML = `<div style="padding:12px;font-size:13px;color:var(--ink-muted)">No products found</div>`;
      results.hidden = false;
      return;
    }
    results.innerHTML = top.map((it) => {
      const uTxt = it.gu > 0 ? fmtUnitForItem(it, it.gu) : "";
      return `
        <button type="button" class="search-item" data-search-sku="${it.s}">
          <div class="search-item-left">
            ${it.i ? `<img class="search-thumb" src="${imgUrl(it.i)}" alt="" />` : `<div class="search-thumb"></div>`}
            <div style="min-width:0">
              <div class="search-item-title">${esc(it.t)}</div>
              <div class="search-item-sub">${esc(it.pk)}${inBasket.has(it.s) ? " · In basket" : ""}</div>
            </div>
          </div>
          <div class="search-item-right">
            <div class="search-item-price">${it.bn ? `<span class="price-bonus">${fmtCents(it.bn.eff_cents)}</span>` : fmtCents(it.now)}</div>
            <div class="search-item-sub">${uTxt}</div>
          </div>
        </button>
      `;
    }).join("");
    results.hidden = false;
  });

  results.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-search-sku]");
    if (!btn) return;
    state.selectedSKU = Number(btn.dataset.searchSku);
    results.hidden = true;
    input.value = "";
    document.querySelectorAll("[data-sku].is-selected").forEach((el) => el.classList.remove("is-selected"));
    document.querySelectorAll(`[data-sku="${state.selectedSKU}"]`).forEach((el) => el.classList.add("is-selected"));
    renderInspector(true);
  });

  document.addEventListener("click", (ev) => {
    if (!ev.target.closest(".search-wrap")) results.hidden = true;
    if (!ev.target.closest(".menu-wrap")) menuPop.hidden = true;
  });

  // Import modal
  const modal = $("import-modal");
  const status = $("drop-status");
  const fileInput = $("eml-file-input");
  const dropZone = $("drop-zone");
  $("close-import-btn").addEventListener("click", () => { modal.hidden = true; });
  modal.addEventListener("click", (ev) => { if (ev.target === modal) modal.hidden = true; });

  const handleFiles = async (files) => {
    if (!files || !files.length) return;
    status.textContent = `Reading ${files.length} file(s)...`;
    const bundle = await parseAHFiles(files, state.pub);
    if (!bundle || !bundle.entries.length) {
      status.textContent = "No Albert Heijn order emails found in those files.";
      return;
    }
    state.personal = bundle;
    state.mode = "personal";
    state.period = "12m";
    state.scope = "basket";
    state.selectedSKU = null;
    invalidateCache();
    status.textContent = `Loaded ${bundle.delivery_shops} orders.`;
    renderAll();
    setTimeout(() => { modal.hidden = true; }, 500);
  };

  fileInput.addEventListener("change", () => handleFiles(fileInput.files));
  dropZone.addEventListener("dragover", (ev) => { ev.preventDefault(); dropZone.classList.add("is-drag"); });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("is-drag"));
  dropZone.addEventListener("drop", (ev) => {
    ev.preventDefault();
    dropZone.classList.remove("is-drag");
    handleFiles(ev.dataTransfer.files);
  });

  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { renderHeroAndYears(); }, 150);
  });
}

async function init() {
  const pubResp = await fetch("./data/ah-public.json");
  if (!pubResp.ok) throw new Error(`Failed to load ah-public.json (${pubResp.status})`);
  state.pub = await pubResp.json();
  state.todayDay = dayFromISO(state.pub.today);
  for (const it of state.pub.items) state.bySKU.set(it.s, it);

  state.customSeeds = parseUrlBasket();
  const initialSKU = Number(new URLSearchParams(location.search).get("sku")) || null;

  const isLocalHost = /^(localhost|127\.0\.0\.1|.*\.ts\.net|ah\.jjpcodes\.com)$/.test(location.hostname) ||
    new URLSearchParams(location.search).get("local") === "1";
  if (isLocalHost && !state.customSeeds) {
    try {
      const pResp = await fetch("./local/personal-basket.json");
      if (pResp.ok) {
        state.personal = await pResp.json();
        for (const ex of state.personal.extra_items || []) {
          if (!state.bySKU.has(ex.s)) state.bySKU.set(ex.s, ex);
        }
        state.mode = "personal";
      }
    } catch {
      // Fall back cleanly to public Dutch staples basket
    }
  }

  if (initialSKU && state.bySKU.has(initialSKU)) {
    state.selectedSKU = initialSKU;
  }

  wireEvents();
  renderAll();
  if (initialSKU && state.bySKU.has(initialSKU)) {
    renderInspector(true);
  }
}

init().catch((err) => {
  console.error(err);
  $("hero-total").textContent = "Load error";
});
