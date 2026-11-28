/**
 * Main UI controller for Beerculator (multi-store).
 * Defaults strictly to Price per litre (€/L) with a quiet optional €/unit lens on Beer,
 * multi-store toggle chips, intact Bonus/Offer filter button, horizontal mobile rails,
 * 1-fact table columns, and cross-store pack comparison drawer.
 */

import {
  ALL_STORE_IDS,
  BEER_TABS,
  computeViewModel,
  findBetterAlternative,
  formatReviews,
  formatReviewsShort,
  formatShortWeekday,
  getAxisMeta,
  getStoreMeta,
  resolvePackPricing,
  searchAllBeers,
} from "./core.js";
import { createBandChart } from "./chart.js";

const initMeta = getAxisMeta("ppl");
const state = {
  tab: "beer",
  axis: "ppl",
  styleFilter: "all",
  stores: new Set(ALL_STORE_IDS),
  offerOnly: false,
  minPrice: initMeta.defaultMin,
  maxPrice: initMeta.defaultMax,
  sortBy: "rating",
  hoveredBid: null,
  selectedBid: null,
  pinnedBid: null,
};

let allBeers = [];
let lastVm = null;
let chart = null;

const $ = (id) => document.getElementById(id);

function showStylePopover(anchorEl, text) {
  if (window.innerWidth <= 700 || !text) return;
  const pop = $("style-popover");
  pop.textContent = text;
  pop.hidden = false;
  const r = anchorEl.getBoundingClientRect();
  const pw = pop.offsetWidth || 280;
  const left = Math.max(12, Math.min(window.innerWidth - pw - 12, r.left));
  const top = r.bottom + 8 + pop.offsetHeight > window.innerHeight ? r.top - pop.offsetHeight - 8 : r.bottom + 8;
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

function hideStylePopover() {
  $("style-popover").hidden = true;
}

function renderTypeNav(vm) {
  const nav = $("type-nav");
  nav.innerHTML = "";
  for (const t of BEER_TABS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `type-btn${state.tab === t.id ? " active" : ""}`;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(state.tab === t.id));
    btn.innerHTML = `<span class="tab-dot" style="background:${t.dotColor}"></span><span>${t.label}</span><span class="type-count">${vm.tabCounts[t.id] || 0}</span>`;
    btn.addEventListener("click", () => {
      if (state.tab === t.id) return;
      state.tab = t.id;
      state.styleFilter = "all";
      state.pinnedBid = null;
      const ax = state.tab === "na" ? "ppl" : state.axis;
      const nm = getAxisMeta(ax);
      state.minPrice = nm.defaultMin;
      state.maxPrice = nm.defaultMax;
      render({ rebuildChart: true });
    });
    nav.appendChild(btn);
  }
}

function renderStyleChips(vm) {
  const wrap = $("style-chips");
  wrap.innerHTML = "";
  for (const def of vm.styleDefs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `style-chip${state.styleFilter === def.id ? " active" : ""}`;
    btn.setAttribute("aria-pressed", String(state.styleFilter === def.id));
    btn.innerHTML = `${def.label} <span class="chip-count">${vm.styleCounts[def.id] || 0}</span>`;
    btn.addEventListener("click", () => {
      state.styleFilter = def.id;
      hideStylePopover();
      render({ rebuildChart: true });
      btn.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "center" });
    });
    if (def.id !== "all") {
      btn.addEventListener("pointerenter", () => showStylePopover(btn, def.description));
      btn.addEventListener("pointerleave", hideStylePopover);
      btn.addEventListener("focus", () => showStylePopover(btn, def.description));
      btn.addEventListener("blur", hideStylePopover);
    }
    wrap.appendChild(btn);
  }
}

function renderStoreChips(vm) {
  const row = $("store-bar");
  const wrap = $("store-chips");
  if (!vm.availableStores || vm.availableStores.length <= 1) {
    row.hidden = true;
    return;
  }
  row.hidden = false;
  wrap.innerHTML = "";
  const availIds = vm.availableStores.map((s) => s.id);

  for (const s of vm.availableStores) {
    const active = state.stores.has(s.id);
    const count = vm.storeCounts[s.id] || 0;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `store-chip${active ? " active" : ""}`;
    btn.setAttribute("aria-pressed", String(active));
    btn.title = `${s.label} (${count} matched)`;
    btn.innerHTML = `<span class="store-dot" style="background:${s.color}"></span><span>${s.shortLabel}</span><span class="chip-count">${count}</span>`;
    btn.addEventListener("click", () => {
      const currentlyActive = availIds.filter((id) => state.stores.has(id));
      if (state.stores.has(s.id)) {
        if (currentlyActive.length === 1) {
          state.stores = new Set(availIds);
        } else {
          state.stores.delete(s.id);
        }
      } else {
        state.stores.add(s.id);
      }
      render({ rebuildChart: true });
    });
    wrap.appendChild(btn);
  }
}

function renderPresetsAndInputs(vm) {
  const wrap = $("preset-group");
  wrap.innerHTML = "";
  const curMax = Math.min(state.maxPrice, vm.maxDom);
  for (const p of vm.meta.presets) {
    const pMax = p.max >= 90 ? vm.maxDom : p.max;
    const isAct = Math.abs(state.minPrice - p.min) < 0.04 && Math.abs(curMax - pMax) < 0.08;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `preset-btn${isAct ? " active" : ""}`;
    btn.textContent = p.label;
    btn.addEventListener("click", () => {
      state.minPrice = p.min;
      state.maxPrice = pMax;
      render({ rebuildChart: false });
    });
    wrap.appendChild(btn);
  }

  const minIn = $("min-price-input");
  const maxIn = $("max-price-input");
  minIn.step = vm.meta.step;
  maxIn.step = vm.meta.step;
  if (document.activeElement !== minIn) minIn.value = vm.ax === "ppu" ? state.minPrice.toFixed(2) : state.minPrice.toFixed(1);
  if (document.activeElement !== maxIn) maxIn.value = vm.ax === "ppu" ? curMax.toFixed(2) : curMax.toFixed(1);

  const bonusBtn = $("offer-only");
  bonusBtn.classList.toggle("active", state.offerOnly);
  bonusBtn.setAttribute("aria-pressed", String(state.offerOnly));
}

function dealPillText(bp) {
  const pct = Math.round((1 - bp.price_eur / bp.price_was_eur) * 100);
  if (bp.store === "ah") {
    return {
      cls: bp.is_online_only ? "bonus-pill bonus-pill-online" : "bonus-pill",
      txt: bp.is_online_only ? `ONLINE −${pct}%` : `BONUS −${pct}%`,
    };
  }
  return {
    cls: "bonus-pill",
    txt: pct >= 5 ? `DEAL −${pct}%` : "OFFER",
  };
}

function packBlockHtml(bp) {
  let priceLine = `<span class="price-main">€${bp.price_eur.toFixed(2)}</span>`;
  let tag = "";
  if (bp.price_was_eur) {
    const pill = dealPillText(bp);
    priceLine = `<span class="price-was">€${bp.price_was_eur.toFixed(2)}</span><span class="price-main">€${bp.price_eur.toFixed(2)}</span>`;
    tag = `<span class="${pill.cls}">${pill.txt}</span>`;
  } else if (bp.upcoming_bonus) {
    tag = `<span>· €${bp.upcoming_bonus.price_eur.toFixed(2)} from ${formatShortWeekday(bp.upcoming_bonus.start_date)}</span>`;
  } else if (bp.multibuy) {
    tag = `<span>· ${bp.multibuy.discount_desc}</span>`;
  }
  return `<div class="price-line">${priceLine}</div><div class="price-sub"><span class="pack-size">${bp.pack_label}</span>${tag}</div>`;
}

function mobilePackHtml(bp) {
  if (bp.price_was_eur) {
    const pill = dealPillText(bp);
    return `<span class="pack-size">${bp.pack_label}</span> <span class="price-was">€${bp.price_was_eur.toFixed(2)}</span> <span class="price-main">€${bp.price_eur.toFixed(2)}</span> <span class="${pill.cls}">${pill.txt}</span>`;
  }
  if (bp.upcoming_bonus) {
    return `<span class="pack-size">${bp.pack_label}</span> <span class="price-main">€${bp.price_eur.toFixed(2)}</span> <span class="pack-size">· €${bp.upcoming_bonus.price_eur.toFixed(2)} from ${formatShortWeekday(bp.upcoming_bonus.start_date)}</span>`;
  }
  if (bp.multibuy) {
    return `<span class="pack-size">${bp.pack_label}</span> <span class="price-main">€${bp.price_eur.toFixed(2)}</span> <span class="pack-size">· ${bp.multibuy.discount_desc}</span>`;
  }
  return `<span class="pack-size">${bp.pack_label}</span> <span class="price-main">€${bp.price_eur.toFixed(2)}</span>`;
}

function renderAisleBanner(vm) {
  const banner = $("aisle-banner");
  if (!state.pinnedBid) {
    banner.hidden = true;
    return;
  }
  const pt = vm.points.find((p) => p.b.bid === state.pinnedBid);
  if (!pt) {
    banner.hidden = true;
    return;
  }
  const priceTxt = `${vm.meta.fmt(pt.x)}${vm.meta.suffix}`;
  const sm = getStoreMeta(pt.bp.store);
  const subEl = $("aisle-banner-sub");

  if (pt.inBand) {
    $("aisle-banner-body").textContent = `${pt.b.display_name} (${priceTxt} at ${sm.shortLabel}, ${pt.y.toFixed(2)}★) is inside the best-value band.`;
    subEl.textContent = pt.inPriceWindow
      ? "Highlighted in the chart and table below."
      : "Outside your current price range. Widen the range to see it in the table.";
  } else {
    const better = findBetterAlternative(pt, vm);
    $("aisle-banner-body").textContent = `${pt.b.display_name} (${priceTxt} at ${sm.shortLabel}, ${pt.y.toFixed(2)}★) sits ${pt.gap.toFixed(2)}★ below the best at this price (${pt.top.toFixed(2)}★).`;
    if (better) {
      const bsm = getStoreMeta(better.bp.store);
      subEl.innerHTML = "";
      subEl.append(document.createTextNode("In the band instead: "));
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "inline-link-btn";
      btn.textContent = better.b.display_name;
      btn.addEventListener("click", () => openDrawer(better.b, vm));
      subEl.append(btn, document.createTextNode(` (${vm.meta.fmt(better.x)}${vm.meta.suffix} at ${bsm.shortLabel}, ${better.y.toFixed(2)}★).`));
    } else {
      subEl.textContent = "Pinned with a dashed ring on the chart.";
    }
  }
  banner.hidden = false;
}

function renderTableAndMobile(vm) {
  const tbody = $("beer-tbody");
  const mlist = $("mobile-list");
  const tableEl = $("beer-table");
  const empty = $("empty-state");

  tbody.innerHTML = "";
  mlist.innerHTML = "";

  const rBtn = $("sort-rating");
  const pBtn = $("sort-price");
  rBtn.classList.toggle("is-active", state.sortBy === "rating");
  pBtn.classList.toggle("is-active", state.sortBy === "price");
  rBtn.textContent = state.sortBy === "rating" ? "Untappd ↓" : "Untappd";
  pBtn.textContent = state.sortBy === "price" ? `${vm.meta.colLabel} ↑` : vm.meta.colLabel;

  if (!vm.tableRows.length) {
    tableEl.hidden = true;
    mlist.hidden = true;
    empty.hidden = false;
    $("empty-msg").textContent = state.offerOnly
      ? "No best-value beers in this price range are on offer today."
      : "No best-value beers sit in this price range.";
    return;
  }

  tableEl.hidden = false;
  mlist.hidden = false;
  empty.hidden = true;

  for (const p of vm.tableRows) {
    const { b, bp, storeCount } = p;
    const sm = getStoreMeta(bp.store);
    const moreStores = storeCount > 1 ? `<div class="store-more">+${storeCount - 1} more</div>` : "";
    const hlClass = state.selectedBid === b.bid ? " is-selected" : state.hoveredBid === b.bid ? " is-highlighted" : "";

    const tr = document.createElement("tr");
    tr.className = hlClass.trim();
    tr.dataset.bid = String(b.bid);
    tr.innerHTML = `
      <td>
        <div class="beer-id">
          <img class="bottle-img" src="${b.image_url || ""}" alt="${b.display_name}" onerror="this.style.visibility='hidden'" />
          <div style="min-width:0;">
            <div class="beer-name">${b.display_name}</div>
            <div class="beer-sub">${b.style} · ${b.abv.toFixed(1)}%</div>
          </div>
        </div>
      </td>
      <td>
        <div class="store-cell"><span class="store-dot" style="background:${sm.color}"></span><span>${sm.shortLabel}</span></div>
        ${moreStores}
      </td>
      <td class="num">
        <div class="rating-main">${b.rating.toFixed(2)}<span class="rating-star">★</span></div>
        <div class="rating-sub">${formatReviews(b.ratings_count)}</div>
      </td>
      <td class="num"><div class="metric-main">${vm.meta.fmt(p.x)}${vm.meta.suffix}</div></td>
      <td class="num">${packBlockHtml(bp)}</td>
      <td class="num">
        <a class="buy-link" href="${bp.url || "#"}" target="_blank" rel="noopener noreferrer">Open ${sm.shortLabel} ↗</a>
      </td>
    `;
    tr.querySelector(".buy-link").addEventListener("click", (e) => e.stopPropagation());
    tr.addEventListener("pointerenter", () => setHoveredBid(b.bid));
    tr.addEventListener("pointerleave", () => setHoveredBid(null));
    tr.addEventListener("click", () => openDrawer(b, vm));
    tbody.appendChild(tr);

    const mr = document.createElement("article");
    mr.className = `m-row${hlClass}`;
    mr.dataset.bid = String(b.bid);
    mr.innerHTML = `
      <img class="bottle-img" src="${b.image_url || ""}" alt="${b.display_name}" onerror="this.style.visibility='hidden'" />
      <div style="min-width:0;">
        <div class="beer-name">${b.display_name}</div>
        <div class="beer-sub">${b.style} · ${b.abv.toFixed(1)}% · <span class="m-store"><span class="store-dot" style="background:${sm.color}"></span>${sm.shortLabel}${storeCount > 1 ? ` +${storeCount - 1}` : ""}</span></div>
      </div>
      <div class="m-right">
        <div class="rating-main">${b.rating.toFixed(2)}<span class="rating-star">★</span></div>
        <div class="rating-sub">${vm.meta.fmt(p.x)}${vm.meta.suffix}</div>
      </div>
      <div class="m-foot">
        <div class="m-price-wrap">${mobilePackHtml(bp)}</div>
        <a class="buy-link" href="${bp.url || "#"}" target="_blank" rel="noopener noreferrer">${sm.shortLabel} ↗</a>
      </div>
    `;
    mr.querySelector(".buy-link").addEventListener("click", (e) => e.stopPropagation());
    mr.addEventListener("click", () => openDrawer(b, vm));
    mlist.appendChild(mr);
  }
}

function openDrawer(b, vm) {
  state.selectedBid = b.bid;
  const pt = vm.points.find((x) => x.b.bid === b.bid);
  const metricKey = vm.ax === "ppu" ? "eur_per_unit" : "eur_per_litre";
  const sortedPacks = b.packs
    .map((pk) => resolvePackPricing(pk, b.abv))
    .filter((pk) => pk[metricKey] != null)
    .sort((a, c) => a[metricKey] - c[metricKey] || a.price_eur - c.price_eur);
  const best = sortedPacks[0] || resolvePackPricing(b.packs[0], b.abv);
  const bestStore = getStoreMeta(best.store);

  $("drawer-img").src = b.image_url || "";
  $("drawer-img").alt = b.display_name;
  $("drawer-title").textContent = b.display_name;
  $("drawer-sub").textContent = `${b.brewery} · ${b.style}`;

  const kvRows = [
    ["Untappd", `${b.rating.toFixed(2)}★ (${formatReviews(b.ratings_count)})`],
    ["ABV", `${b.abv.toFixed(1)}%${b.ibu ? ` · ${b.ibu} IBU` : ""}`],
    [vm.meta.title, `${vm.meta.fmt(best[metricKey])}${vm.meta.suffix} (${bestStore.shortLabel})`],
    ["Value band", pt ? (pt.inBand ? "Inside best-value band" : `${pt.gap.toFixed(2)}★ below frontier`) : "—"],
  ];
  $("drawer-kv").innerHTML = kvRows
    .map(([k, v]) => `<div class="kv-row"><span class="kv-label">${k}</span><span class="kv-val">${v}</span></div>`)
    .join("");

  $("drawer-col-metric").textContent = vm.meta.colLabel;
  const baseVal = best[metricKey] || 1;
  $("drawer-packs").innerHTML = sortedPacks
    .map((pk, idx) => {
      const sm = getStoreMeta(pk.store);
      const diff = idx > 0 ? Math.round((pk[metricKey] / baseVal - 1) * 100) : 0;
      const note = pk.price_was_eur
        ? ` (was €${pk.price_was_eur.toFixed(2)})`
        : pk.upcoming_bonus
          ? ` (€${pk.upcoming_bonus.price_eur.toFixed(2)} ${formatShortWeekday(pk.upcoming_bonus.start_date)})`
          : pk.multibuy
            ? ` (${pk.multibuy.discount_desc})`
            : "";
      return `<tr class="${idx === 0 ? "is-best" : ""}">
        <td><span class="store-dot" style="background:${sm.color};margin-right:5px;vertical-align:middle;"></span><a class="buy-link" href="${pk.url || "#"}" target="_blank" rel="noopener noreferrer">${sm.shortLabel} · ${pk.pack_label}</a>${diff >= 5 ? ` <span class="pack-diff">+${diff}%</span>` : ""}</td>
        <td class="num">€${pk.price_eur.toFixed(2)}${note}</td>
        <td class="num">${vm.meta.fmt(pk[metricKey])}${vm.meta.suffix}</td>
      </tr>`;
    })
    .join("");

  const buyLink = $("drawer-ah-link");
  buyLink.href = best.url || "#";
  buyLink.textContent = `Open on ${bestStore.label} ↗`;
  buyLink.hidden = !best.url;

  const utLink = $("drawer-ut-link");
  utLink.href = b.untappd_url || "#";
  utLink.hidden = !b.untappd_url;

  $("drawer-backdrop").hidden = false;
  chart?.updateVisuals(state);
}

function closeDrawer() {
  $("drawer-backdrop").hidden = true;
  state.selectedBid = null;
  chart?.updateVisuals(state);
}

function setHoveredBid(bid) {
  if (state.hoveredBid === bid) return;
  state.hoveredBid = bid;
  for (const row of document.querySelectorAll("#beer-tbody tr")) {
    row.classList.toggle("is-highlighted", Number(row.dataset.bid) === bid);
  }
  chart?.updateVisuals(state);
}

function handleWindowLive(nextMin, nextMax) {
  state.minPrice = nextMin;
  state.maxPrice = nextMax;
  render({ rebuildChart: false });
}

function handleSelectBid(bid) {
  const b = allBeers.find((x) => x.bid === bid);
  if (!b || !lastVm) return;
  openDrawer(b, lastVm);
}

function render({ rebuildChart = true } = {}) {
  document.body.dataset.beerTab = state.tab;
  const vm = computeViewModel(allBeers, state);
  lastVm = vm;

  if (rebuildChart) {
    renderTypeNav(vm);
    renderStyleChips(vm);
    renderStoreChips(vm);
  }
  renderPresetsAndInputs(vm);

  $("axis-title").textContent = vm.meta.title;
  const sw = $("axis-switch-btn");
  sw.hidden = state.tab === "na";
  sw.textContent = vm.meta.switchLabel;
  const defEl = $("axis-def");
  defEl.textContent = vm.meta.definition;
  defEl.hidden = !vm.meta.definition;

  const curMax = Math.min(state.maxPrice, vm.maxDom);
  $("legend-selected-count").textContent = String(vm.tableRows.length);
  $("legend-pinned").hidden = !(state.pinnedBid && vm.points.some((p) => p.b.bid === state.pinnedBid));
  $("window-count").innerHTML = `<strong>${vm.tableRows.length}</strong> in band · <strong>${vm.meta.fmt(state.minPrice)}–${vm.meta.fmt(curMax)}${vm.meta.suffix}</strong>`;

  if (vm.frontier.length >= 2) {
    const top = vm.frontier[vm.frontier.length - 1];
    const knee = vm.frontier.find((f) => f.y >= top.y - 0.15) || top;
    $("chart-takeaway").textContent = `${vm.points.length} matched · hits ${knee.y.toFixed(2)}★ at ${vm.meta.fmt(knee.x)}${vm.meta.suffix}`;
  } else {
    $("chart-takeaway").textContent = `${vm.points.length} matched`;
  }

  if (rebuildChart) chart.renderFull(vm, state);
  else chart.updateVisuals(state);

  renderAisleBanner(vm);
  renderTableAndMobile(vm);
}

function wireEvents() {
  $("axis-switch-btn").addEventListener("click", () => {
    if (state.tab === "na") return;
    state.axis = state.axis === "ppl" ? "ppu" : "ppl";
    const nm = getAxisMeta(state.axis);
    state.minPrice = nm.defaultMin;
    state.maxPrice = nm.defaultMax;
    render({ rebuildChart: true });
  });

  $("offer-only").addEventListener("click", () => {
    state.offerOnly = !state.offerOnly;
    render({ rebuildChart: false });
  });

  const applyManualInputs = () => {
    if (!lastVm) return;
    const rawMin = Number($("min-price-input").value);
    const rawMax = Number($("max-price-input").value);
    if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax)) return;
    state.minPrice = Math.max(lastVm.minDom, Math.min(lastVm.maxDom - lastVm.meta.minGap, rawMin));
    state.maxPrice = Math.max(state.minPrice + lastVm.meta.minGap, Math.min(lastVm.maxDom, rawMax));
    render({ rebuildChart: false });
  };
  $("min-price-input").addEventListener("change", applyManualInputs);
  $("max-price-input").addEventListener("change", applyManualInputs);

  $("sort-rating").addEventListener("click", () => { state.sortBy = "rating"; render({ rebuildChart: false }); });
  $("sort-price").addEventListener("click", () => { state.sortBy = "price"; render({ rebuildChart: false }); });

  $("reset-range-btn").addEventListener("click", () => {
    if (!lastVm) return;
    state.minPrice = lastVm.minDom;
    state.maxPrice = lastVm.maxDom;
    state.offerOnly = false;
    render({ rebuildChart: false });
  });

  $("clear-pin-btn").addEventListener("click", () => {
    state.pinnedBid = null;
    $("aisle-search").value = "";
    render({ rebuildChart: false });
  });

  $("drawer-close").addEventListener("click", closeDrawer);
  $("drawer-backdrop").addEventListener("click", (e) => {
    if (e.target === $("drawer-backdrop")) closeDrawer();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideStylePopover();
      if (!$("drawer-backdrop").hidden) closeDrawer();
    }
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search-wrap")) $("search-results").hidden = true;
    if (!e.target.closest(".style-chip")) hideStylePopover();
  });

  const input = $("aisle-search");
  const resultsBox = $("search-results");
  input.addEventListener("input", () => {
    const hits = searchAllBeers(allBeers, input.value);
    if (!hits.length) {
      resultsBox.hidden = true;
      resultsBox.innerHTML = "";
      return;
    }
    resultsBox.innerHTML = "";
    const ax = state.tab === "na" ? "ppl" : state.axis;
    const meta = getAxisMeta(ax);
    for (const b of hits) {
      const bp = b.packs[0];
      const sm = getStoreMeta(bp?.store || "ah");
      const useAx = b.tab === "na" ? "eur_per_litre" : ax === "ppu" ? "eur_per_unit" : "eur_per_litre";
      const suf = b.tab === "na" ? "/L" : meta.suffix;
      const val = bp?.[useAx];
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-item";
      btn.innerHTML = `
        <div>
          <div class="search-item-title">${b.display_name}</div>
          <div class="search-item-sub">${b.style} · ${b.abv.toFixed(1)}% · ${sm.shortLabel}</div>
        </div>
        <div class="search-item-right">
          <div>${val != null ? `€${val.toFixed(2)}${suf}` : "—"}</div>
          <div class="search-item-sub">${b.rating.toFixed(2)}★ (${formatReviewsShort(b.ratings_count)})</div>
        </div>
      `;
      btn.addEventListener("click", () => {
        resultsBox.hidden = true;
        input.value = b.display_name;
        state.tab = b.tab;
        state.styleFilter = "all";
        state.stores = new Set(ALL_STORE_IDS);
        state.pinnedBid = b.bid;
        const nm = getAxisMeta(state.tab === "na" ? "ppl" : state.axis);
        state.minPrice = nm.minDom;
        state.maxPrice = nm.maxDomCap;
        render({ rebuildChart: true });
      });
      resultsBox.appendChild(btn);
    }
    resultsBox.hidden = false;
  });

  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => render({ rebuildChart: true }), 120);
  });
}

async function init() {
  chart = createBandChart({
    svg: $("band-svg"),
    tooltip: $("chart-tooltip"),
    onWindowLive: handleWindowLive,
    onHoverBid: setHoveredBid,
    onSelectBid: handleSelectBid,
  });
  wireEvents();

  const res = await fetch("./data/beers.json");
  const json = await res.json();
  allBeers = json.beers || [];
  render({ rebuildChart: true });
}

init().catch((err) => {
  console.error(err);
  $("empty-state").hidden = false;
  $("empty-msg").textContent = `Failed to load beer catalogue: ${err.message}`;
});
