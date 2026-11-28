/**
 * Main UI controller for Albert Wine (multi-supermarket).
 * Connects core.js and smooth-drag chart.js with:
 * - Multi-select supermarket toggles (AH, Gall, Jumbo, Picnic, Dirk)
 * - Cross-store deduplication showing cheapest store + "also at ..." comparison
 * - Store value-for-money breakdown above the chart
 * - Bonus filter: All | This week | Next week
 * - Highlighted multi-buy badges + single-bottle / online-only bonus pills
 * - Quiet optional AH basket picker & floating dock (hidden when 0 picked)
 */

import {
  ALL_STORE_IDS,
  DEFAULT_STORE_IDS,
  LOG_MAX_PRICE,
  LOG_MIN_PRICE,
  PRICE_PRESETS,
  STORE_GROUPS,
  STORES,
  WINE_TYPES,
  computeViewModel,
  findBetterAlternative,
  formatOrigin,
  formatReviews,
  formatReviewsShort,
  formatStore,
  getStoreMeta,
  isValidVolume,
  resolveActivePricing,
  searchAllWines,
} from "./core.js";
import { createBandChart } from "./chart.js";

const state = {
  wineType: "red",
  styleFilter: "all",
  stores: new Set(DEFAULT_STORE_IDS),
  bonusMode: "all", // "all" | "this_week" | "next_week"
  minPrice: 8,
  maxPrice: 15,
  sortBy: "rating",
  hoveredSku: null,
  selectedSku: null,
  pinnedSku: null,
  pinnedRawBottle: null,
  ahBasket: new Map(), // ah_sku (number) -> { sku, title, price_eur, qty }
};

let allWines = [];
let extraWinesLoaded = false;
let extraWinesPromise = null;
let summaryMeta = null;
let lastVm = null;
let chart = null;

async function ensureExtraWinesLoaded() {
  if (extraWinesLoaded) return;
  if (!extraWinesPromise) {
    extraWinesPromise = fetch("./data/wines-extra.json")
      .then((res) => (res.ok ? res.json() : { wines: [] }))
      .then((data) => {
        const extra = data.wines || [];
        if (extra.length) {
          allWines = [...allWines, ...extra];
        }
        extraWinesLoaded = true;
      })
      .catch(() => {
        extraWinesPromise = null;
      });
  }
  await extraWinesPromise;
}

function needsExtraStores(storeSet) {
  for (const id of storeSet) {
    if (getStoreMeta(id).group !== "supermarket") return true;
  }
  return false;
}

const $ = (id) => document.getElementById(id);

function formatPriceRange(minP, maxP, maxUniverse) {
  if (minP <= LOG_MIN_PRICE + 0.1 && maxP >= maxUniverse - 0.5) return "all prices";
  if (minP <= LOG_MIN_PRICE + 0.1) return `under €${maxP}`;
  if (maxP >= maxUniverse - 0.5) return `€${minP}+`;
  return `€${minP} to €${maxP}`;
}

function matchingPresetId(minP, maxP, maxUniverse) {
  if (minP <= LOG_MIN_PRICE + 0.1 && maxP >= maxUniverse - 0.5) return "all";
  if (minP <= LOG_MIN_PRICE + 0.1 && Math.abs(maxP - 8) < 0.2) return "under8";
  if (Math.abs(minP - 8) < 0.2 && Math.abs(maxP - 15) < 0.2) return "sweet";
  if (Math.abs(minP - 15) < 0.2 && maxP >= maxUniverse - 0.5) return "over15";
  return null;
}

function formatShortWeekday(isoDate) {
  if (!isoDate) return "";
  const d = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString("en-GB", { weekday: "short" });
}

function showStylePopover(anchorEl, text) {
  const pop = $("style-popover");
  if (!text) return;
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
  for (const t of WINE_TYPES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `type-btn${state.wineType === t.id ? " active" : ""}`;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(state.wineType === t.id));
    btn.innerHTML = `<span class="tab-dot" style="background:${t.dotColor}"></span><span>${t.label}</span><span class="type-count">${vm.countsByType[t.id] || 0}</span>`;
    btn.addEventListener("click", () => {
      if (state.wineType === t.id) return;
      state.wineType = t.id;
      state.styleFilter = "all";
      state.pinnedSku = null;
      state.pinnedRawBottle = null;
      render({ rebuildChart: true });
    });
    nav.appendChild(btn);
  }
}

function renderStyleChips(vm) {
  const wrap = $("style-chips");
  wrap.innerHTML = "";
  for (const def of vm.styleDefs) {
    const count = vm.styleCounts[def.id] || 0;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `style-chip${state.styleFilter === def.id ? " active" : ""}`;
    btn.setAttribute("aria-pressed", String(state.styleFilter === def.id));
    btn.innerHTML = `${def.label} <span class="chip-count">${count}</span>`;
    btn.addEventListener("click", () => {
      state.styleFilter = def.id;
      hideStylePopover();
      render({ rebuildChart: true });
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

function formatStoreTriggerLabel(availableIds) {
  const activeAvail = availableIds.filter((id) => state.stores.has(id));
  const superAvail = STORES.filter((s) => s.group === "supermarket" && availableIds.includes(s.id)).map((s) => s.id);
  const allSuperOn = superAvail.length > 0 && superAvail.every((id) => state.stores.has(id));
  const extras = activeAvail.filter((id) => getStoreMeta(id).group !== "supermarket");

  if (activeAvail.length === availableIds.length && availableIds.length > 0) {
    return `All stores (${activeAvail.length})`;
  }
  if (allSuperOn && extras.length === 0) {
    return `Supermarkets (${superAvail.length})`;
  }
  if (allSuperOn && extras.length === 1) {
    return `Supermarkets + ${getStoreMeta(extras[0]).shortLabel}`;
  }
  if (allSuperOn && extras.length > 1) {
    return `Supermarkets + ${extras.length} more`;
  }
  if (activeAvail.length <= 2) {
    return activeAvail.map((id) => getStoreMeta(id).shortLabel).join(", ") || "Select stores";
  }
  return `${activeAvail.length} stores`;
}

function renderStoreDropdown(vm) {
  const panel = $("store-dropdown-panel");
  const labelEl = $("store-dropdown-label");
  const summaryByStore = summaryMeta?.by_store || {};
  const extraCountsForType = summaryMeta?.extra_store_counts?.[state.wineType] || {};
  const presentStores = new Set([...allWines.map((w) => w.store), ...Object.keys(summaryByStore)]);
  const availableStores = STORES.filter((s) => presentStores.has(s.id));
  const availableIds = availableStores.map((s) => s.id);

  labelEl.textContent = formatStoreTriggerLabel(availableIds);

  // Preserve keyboard focus if user is currently toggling a checkbox inside the panel
  const focusedStoreId =
    document.activeElement?.closest?.(".store-dd-opt")?.dataset?.storeId || null;

  panel.innerHTML = "";

  // Mobile sheet header (hidden on desktop)
  const sheetHead = document.createElement("div");
  sheetHead.className = "store-dd-sheet-head";
  sheetHead.innerHTML = `<span class="store-dd-sheet-title">Choose stores</span>`;
  const doneBtn = document.createElement("button");
  doneBtn.type = "button";
  doneBtn.className = "store-dd-done-btn";
  doneBtn.textContent = "Done";
  doneBtn.addEventListener("click", () => setStoreDropdownOpen(false));
  sheetHead.appendChild(doneBtn);
  panel.appendChild(sheetHead);

  // Quick presets row
  const presetsRow = document.createElement("div");
  presetsRow.className = "store-dd-presets";
  const superBtn = document.createElement("button");
  superBtn.type = "button";
  superBtn.className = "store-dd-preset-btn";
  superBtn.textContent = "Supermarkets only";
  superBtn.addEventListener("click", () => {
    state.stores = new Set(availableStores.filter((s) => s.group === "supermarket").map((s) => s.id));
    render({ rebuildChart: true });
  });
  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = "store-dd-preset-btn";
  allBtn.textContent = "Select all";
  allBtn.addEventListener("click", async () => {
    state.stores = new Set(availableIds);
    await ensureExtraWinesLoaded();
    render({ rebuildChart: true });
  });
  presetsRow.append(superBtn, allBtn);
  panel.appendChild(presetsRow);

  const body = document.createElement("div");
  body.className = "store-dd-body";

  for (const grp of STORE_GROUPS) {
    const grpStores = availableStores.filter((s) => s.group === grp.id);
    if (!grpStores.length) continue;

    const section = document.createElement("div");
    section.className = "store-dd-group";

    const head = document.createElement("div");
    head.className = "store-dd-group-head";
    const grpAllOn = grpStores.every((s) => state.stores.has(s.id));
    head.innerHTML = `<span class="store-dd-group-title">${grp.label}</span>`;
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "store-dd-group-toggle";
    toggleBtn.textContent = grpAllOn ? "None" : "All";
    toggleBtn.addEventListener("click", async () => {
      if (grpAllOn) {
        const remaining = [...state.stores].filter((id) => !grpStores.some((s) => s.id === id));
        if (remaining.length === 0) return;
        state.stores = new Set(remaining);
      } else {
        for (const s of grpStores) state.stores.add(s.id);
        if (needsExtraStores(state.stores)) await ensureExtraWinesLoaded();
      }
      render({ rebuildChart: true });
    });
    head.appendChild(toggleBtn);
    section.appendChild(head);

    const list = document.createElement("div");
    list.className = "store-dd-list";
    for (const s of grpStores) {
      const checked = state.stores.has(s.id);
      const cnt = extraWinesLoaded || s.group === "supermarket"
        ? (vm.storeCounts[s.id] || 0)
        : (extraCountsForType[s.id] ?? vm.storeCounts[s.id] ?? 0);
      const row = document.createElement("label");
      row.className = `store-dd-opt${checked ? " is-checked" : ""}`;
      row.dataset.storeId = s.id;
      row.innerHTML = `
        <input type="checkbox" ${checked ? "checked" : ""} />
        <span class="store-dot" style="background:${s.color}"></span>
        <span class="store-dd-name">${s.label}</span>
        <span class="store-dd-count">${cnt}</span>
      `;
      const cb = row.querySelector("input");
      cb.addEventListener("change", async () => {
        if (cb.checked) {
          state.stores.add(s.id);
          if (s.group !== "supermarket") await ensureExtraWinesLoaded();
        } else {
          if (state.stores.size <= 1) {
            cb.checked = true;
            return;
          }
          state.stores.delete(s.id);
        }
        render({ rebuildChart: true });
      });
      list.appendChild(row);
    }
    section.appendChild(list);
    body.appendChild(section);
  }
  panel.appendChild(body);

  if (focusedStoreId) {
    panel.querySelector(`.store-dd-opt[data-store-id="${focusedStoreId}"] input`)?.focus();
  }
}

const BOTTLE_PLACEHOLDER =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 48"><path d="M12 2h4v8l4 6v28a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V16l4-6V2z" fill="#cbbba8"/></svg>'
  );

function bottleImgHtml(url) {
  const src = url || BOTTLE_PLACEHOLDER;
  return `<img class="bottle-img" src="${src}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${BOTTLE_PLACEHOLDER}'" />`;
}

function renderLegendAndTakeaway(vm) {
  const legend = $("chart-legend");
  const multiStore = state.stores.size > 1;
  const parts = [
    `<span class="lg-item"><span class="lg-band"></span><span>Best-value band</span></span>`,
  ];

  if (multiStore) {
    const activeEntries = STORES
      .filter((s) => state.stores.has(s.id) && (vm.storeSelectionCounts[s.id] || 0) > 0)
      .sort((a, b) => (vm.storeSelectionCounts[b.id] || 0) - (vm.storeSelectionCounts[a.id] || 0));
    const shown = activeEntries.slice(0, 7);
    for (const s of shown) {
      const cnt = vm.storeSelectionCounts[s.id] || 0;
      parts.push(
        `<span class="lg-item"><span class="lg-store-dot" style="background:${s.color}"></span><span>${s.shortLabel} (${cnt})</span></span>`
      );
    }
    if (activeEntries.length > shown.length) {
      parts.push(`<span class="lg-item"><span>+${activeEntries.length - shown.length} more</span></span>`);
    }
    parts.push(`<span class="lg-item"><span class="lg-dot-bonus-ring"></span><span>Bonus</span></span>`);
  } else {
    parts.push(
      `<span class="lg-item"><span class="lg-dot-solid"></span><span>In range (${vm.tableRows.length})</span></span>`,
      `<span class="lg-item"><span class="lg-dot-bonus"></span><span>Bonus</span></span>`,
      `<span class="lg-item"><span class="lg-dot-hollow"></span><span>Other prices</span></span>`,
      `<span class="lg-item"><span class="lg-dot-below"></span><span>Below band</span></span>`
    );
  }

  if (state.pinnedSku && vm.universe.some((u) => String(u.sku) === String(state.pinnedSku))) {
    parts.push(`<span class="lg-item"><span class="lg-dot-pinned"></span><span>Searched bottle</span></span>`);
  }
  legend.innerHTML = parts.join("");

  // Concise value-for-money headline across stores in the current price window
  const takeaway = $("chart-takeaway");
  if (multiStore && vm.storeBestInWindow.size > 0) {
    const winners = [...vm.storeBestInWindow.entries()]
      .sort((a, b) => b[1].rating - a[1].rating || a[1].price_eur - b[1].price_eur)
      .slice(0, 3)
      .map(([sid, w]) => `${getStoreMeta(sid).shortLabel} ${w.rating.toFixed(1)}★ (€${w.price_eur.toFixed(2)})`);
    takeaway.textContent = `Best: ${winners.join(" · ")}`;
  } else if (vm.frontier.length >= 2) {
    const topR = vm.frontier[vm.frontier.length - 1].rating.toFixed(1);
    const knee = vm.frontier.find((f) => f.rating >= vm.frontier[vm.frontier.length - 1].rating - 0.25);
    takeaway.textContent = knee
      ? `${vm.universe.length} matched · hits ${knee.rating.toFixed(1)}★ at €${knee.price_eur.toFixed(2)} (top ${topR}★)`
      : `${vm.universe.length} matched`;
  } else {
    takeaway.textContent = `${vm.universe.length} matched`;
  }
}

function renderPresetsAndInputs(vm) {
  const wrap = $("preset-group");
  const activeId = matchingPresetId(state.minPrice, state.maxPrice, vm.maxUniversePrice);
  wrap.innerHTML = "";
  for (const p of PRICE_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `preset-btn${activeId === p.id ? " active" : ""}`;
    btn.textContent = p.label;
    btn.addEventListener("click", () => {
      state.minPrice = p.min;
      state.maxPrice = p.max;
      render({ rebuildChart: false });
    });
    wrap.appendChild(btn);
  }

  const minIn = $("min-price-input");
  const maxIn = $("max-price-input");
  const displayMin = Math.round(state.minPrice <= LOG_MIN_PRICE + 0.1 ? 3 : state.minPrice);
  const displayMax = Math.round(Math.min(state.maxPrice, vm.maxUniversePrice));
  if (document.activeElement !== minIn) minIn.value = String(displayMin);
  if (document.activeElement !== maxIn) maxIn.value = String(displayMax);

  for (const btn of document.querySelectorAll("#bonus-group .bonus-toggle")) {
    const isAct = btn.dataset.bonus === state.bonusMode;
    btn.classList.toggle("active", isAct);
    btn.setAttribute("aria-pressed", String(isAct));
  }
}

function renderSortHeaders() {
  const rBtn = $("sort-rating");
  const pBtn = $("sort-price");
  rBtn.classList.toggle("is-active", state.sortBy === "rating");
  pBtn.classList.toggle("is-active", state.sortBy === "price");
  rBtn.textContent = state.sortBy === "rating" ? "Vivino ↓" : "Vivino";
  pBtn.textContent = state.sortBy === "price" ? "Price ↑" : "Price";
}

function renderBasketDock() {
  const dock = $("basket-dock");
  let totalQty = 0;
  let totalEur = 0;
  const params = [];
  for (const item of state.ahBasket.values()) {
    totalQty += item.qty;
    totalEur += item.price_eur * item.qty;
    params.push(`p=${item.sku}:${item.qty}`);
  }
  if (totalQty === 0) {
    dock.hidden = true;
    document.body.classList.remove("has-basket-dock");
    return;
  }
  dock.hidden = false;
  document.body.classList.add("has-basket-dock");
  $("basket-count-label").textContent = `${totalQty} AH ${totalQty === 1 ? "bottle" : "bottles"}`;
  $("basket-total-label").textContent = `€${totalEur.toFixed(2)}`;
  const goLink = $("basket-go-link");
  goLink.href = `https://www.ah.nl/mijnlijst/add-multiple?${params.join("&")}`;
  goLink.textContent = `Add ${totalQty === 1 ? "to" : `all ${totalQty} to`} AH basket ↗`;
}

function toggleAhBasket(w) {
  const ahSku = w.ah_sku;
  if (!ahSku) return;
  if (state.ahBasket.has(ahSku)) {
    state.ahBasket.delete(ahSku);
  } else {
    state.ahBasket.set(ahSku, { sku: ahSku, title: w.title, price_eur: w.price_eur, qty: 1 });
  }
  renderBasketDock();
  if (lastVm) renderTableAndMobile(lastVm);
}

function renderAisleBanner(vm) {
  const banner = $("aisle-banner");
  const raw = state.pinnedRawBottle;
  if (!raw) {
    banner.hidden = true;
    return;
  }

  const inUniverse = vm.universe.find(
    (u) => String(u.sku) === String(raw.sku) || (raw.vivino_wine_id && u.vivino_wine_id === raw.vivino_wine_id)
  );
  let headline = "";
  let sub = "";
  let altBottle = null;

  if (inUniverse) {
    if (inUniverse.inBand) {
      headline = `${inUniverse.title} (${formatStore(inUniverse)}, €${inUniverse.price_eur.toFixed(2)}, ${inUniverse.rating.toFixed(1)}★) is inside the best-value band.`;
      sub = inUniverse.inPriceWindow
        ? "Highlighted in the chart and table below."
        : "Outside your current price range. Widen the range to see it in the table.";
    } else {
      altBottle = findBetterAlternative(inUniverse, vm);
      headline = `${inUniverse.title} (${formatStore(inUniverse)}, €${inUniverse.price_eur.toFixed(2)}, ${inUniverse.rating.toFixed(1)}★) sits ${inUniverse.gap.toFixed(1)}★ below the best at this price (${inUniverse.frontierRating.toFixed(1)}★).`;
      if (!altBottle) sub = "Pinned with a dashed ring on the chart.";
    }
  } else if (raw.match_status === "private_label") {
    headline = `${raw.title} (€${raw.price_eur.toFixed(2)}) is a supermarket private-label bottling with no Vivino match.`;
    sub = "Private-label bottles are excluded rather than guessed.";
  } else if (!isValidVolume(raw)) {
    headline = `${raw.title} (${raw.size || "special size"}, €${raw.price_eur.toFixed(2)}) is outside the chart container sizes.`;
    sub = raw.rating
      ? `Vivino rating: ${raw.rating.toFixed(1)}★ (${formatReviews(raw.ratings_count)}). Excluded from the chart.`
      : "Excluded from the chart.";
  } else {
    headline = `${raw.title} (€${raw.price_eur.toFixed(2)}) has no verified Vivino match with 100+ reviews yet.`;
    sub = raw.rating
      ? `Matched on Vivino at ${raw.rating.toFixed(1)}★ (${formatReviews(raw.ratings_count)}), below the 100-review floor.`
      : "Unmatched bottles are omitted from the chart.";
  }

  $("aisle-banner-body").textContent = headline;
  const subEl = $("aisle-banner-sub");
  if (altBottle) {
    subEl.innerHTML = "";
    subEl.append(
      document.createTextNode(
        altBottle.price_eur < inUniverse.price_eur ? "In the band instead: " : "In the band at the same price: "
      )
    );
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "inline-link-btn";
    btn.textContent = `${altBottle.title} (${getStoreMeta(altBottle.store).shortLabel})`;
    btn.addEventListener("click", () => openDrawer(altBottle));
    subEl.append(btn);
    const tail =
      altBottle.price_eur < inUniverse.price_eur
        ? ` (€${altBottle.price_eur.toFixed(2)}, ${altBottle.rating.toFixed(1)}★), +${(altBottle.rating - inUniverse.rating).toFixed(1)}★ higher for €${(inUniverse.price_eur - altBottle.price_eur).toFixed(2)} less.`
        : ` (€${altBottle.price_eur.toFixed(2)}, ${altBottle.rating.toFixed(1)}★).`;
    subEl.append(document.createTextNode(tail));
  } else {
    subEl.textContent = sub;
  }
  banner.hidden = false;
}

function sizeNoteHtml(w) {
  if (!w.is_non_standard_size) return "";
  return `<div class="price-size-note">€${w.checkout_price_eur.toFixed(2)} · ${w.size_badge}</div>`;
}

function priceBlockHtml(w) {
  const unitSuffix = w.is_non_standard_size ? `<span class="per-unit">/75cl</span>` : "";
  const sizeNote = sizeNoteHtml(w);
  if (w.is_next_week_preview && w.price_was_eur && w.upcoming_bonus) {
    const pct = Math.round((1 - w.price_eur / w.price_was_eur) * 100);
    const day = formatShortWeekday(w.upcoming_bonus.start_date);
    return `
      <div class="price-line">
        <span class="price-was">€${w.price_was_eur.toFixed(2)}</span>
        <span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span>
      </div>
      <div class="price-sub"><span class="bonus-pill bonus-pill-next">FROM ${day.toUpperCase()} −${pct}%</span></div>
      ${sizeNote}
    `;
  }
  if (w.price_was_eur) {
    const pct = Math.round((1 - w.price_eur / w.price_was_eur) * 100);
    const pillClass = w.is_online_only_offer ? "bonus-pill bonus-pill-online" : "bonus-pill";
    const pillText = w.is_online_only_offer ? `ONLINE −${pct}%` : `BONUS −${pct}%`;
    return `
      <div class="price-line">
        <span class="price-was">€${w.price_was_eur.toFixed(2)}</span>
        <span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span>
      </div>
      <div class="price-sub"><span class="${pillClass}">${pillText}</span></div>
      ${sizeNote}
    `;
  }
  if (w.is_multibuy && w.multibuy_desc) {
    const unitNote = w.multibuy_effective_unit_eur ? ` (€${w.multibuy_effective_unit_eur.toFixed(2)}/btl)` : "";
    return `
      <div class="price-line"><span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span></div>
      <div class="price-sub"><span class="bonus-pill bonus-pill-multi">MULTI-BUY · ${w.multibuy_desc}</span></div>
      ${unitNote ? `<div class="price-sub-note">${unitNote.trim()}</div>` : ""}
      ${sizeNote}
    `;
  }
  if (w.card_price_eur) {
    return `
      <div class="price-line"><span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span></div>
      <div class="price-sub">€${w.card_price_eur.toFixed(2)} Gall card</div>
      ${sizeNote}
    `;
  }
  if (w.upcoming_bonus) {
    const day = formatShortWeekday(w.upcoming_bonus.start_date);
    return `
      <div class="price-line"><span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span></div>
      <div class="price-sub">€${w.upcoming_bonus.price_eur.toFixed(2)} from ${day}</div>
      ${sizeNote}
    `;
  }
  return `<div class="price-line"><span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span></div>${sizeNote}`;
}

function storeCellHtml(w) {
  const sm = getStoreMeta(w.store);
  const also =
    w.otherStores && w.otherStores.length
      ? `<div class="store-also">also ${w.otherStores
          .map((o) => `${getStoreMeta(o.store).shortLabel} €${o.price_eur.toFixed(2)}`)
          .join(", ")}</div>`
      : "";
  return `
    <div class="store-cell-main"><span class="store-dot" style="background:${sm.color}"></span><span>${sm.label}</span></div>
    ${also}
  `;
}

function buyCellHtml(w) {
  const sm = getStoreMeta(w.store);
  const label = w.store === "gall" && !w.ah_sku ? "Gall ↗" : sm.buyLabel;
  const link = w.buy_url
    ? `<a class="buy-link" href="${w.buy_url}" target="_blank" rel="noopener noreferrer">${label}</a>`
    : `<span class="cell-muted">${sm.shortLabel}</span>`;
  if (!w.ah_sku) return `<div class="buy-cell">${link}</div>`;
  const inBasket = state.ahBasket.has(w.ah_sku);
  const btn = `<button type="button" class="basket-add-btn${inBasket ? " in-basket" : ""}" data-ah-sku="${w.ah_sku}" title="${inBasket ? "Remove from AH basket" : "Add to AH basket"}">${inBasket ? "✓ 1" : "+"}</button>`;
  return `<div class="buy-cell">${link}${btn}</div>`;
}

function renderTableAndMobile(vm) {
  const tbody = $("wine-tbody");
  const mlist = $("mobile-list");
  const empty = $("empty-state");
  const tableEl = $("wine-table");

  tbody.innerHTML = "";
  mlist.innerHTML = "";

  if (!vm.tableRows.length) {
    tableEl.hidden = true;
    mlist.hidden = true;
    empty.hidden = false;
    const minLbl = Math.round(state.minPrice);
    const maxLbl = Math.round(Math.min(state.maxPrice, vm.maxUniversePrice));
    if (state.bonusMode === "this_week") {
      $("empty-msg").textContent = `No best-value bottles between €${minLbl} and €${maxLbl} are on bonus this week.`;
    } else if (state.bonusMode === "next_week") {
      $("empty-msg").textContent = `No upcoming next-week bonus bottles sit between €${minLbl} and €${maxLbl} for your selected stores.`;
    } else {
      $("empty-msg").textContent = `No bottles in the value band sit between €${minLbl} and €${maxLbl}.`;
    }
    return;
  }

  tableEl.hidden = false;
  mlist.hidden = false;
  empty.hidden = true;

  for (const w of vm.tableRows) {
    const origin = formatOrigin(w);
    const sm = getStoreMeta(w.store);
    const skuStr = String(w.sku);
    const hlClass =
      String(state.selectedSku) === skuStr
        ? " is-selected"
        : String(state.hoveredSku) === skuStr
          ? " is-highlighted"
          : "";

    const tr = document.createElement("tr");
    tr.className = hlClass.trim();
    tr.dataset.sku = skuStr;
    tr.innerHTML = `
      <td>
        <div class="wine-id">
          ${bottleImgHtml(w.image_url)}
          <div>
            <div class="wine-name">${w.title}</div>
            <div class="wine-origin">${origin}</div>
          </div>
        </div>
      </td>
      <td><span class="style-hint" tabindex="0">${w.styleInfo.label}</span></td>
      <td>${storeCellHtml(w)}</td>
      <td class="num">
        <div class="rating-main">${w.rating.toFixed(1)}<span class="rating-star">★</span></div>
        <div class="rating-sub">${formatReviews(w.ratings_count)}</div>
      </td>
      <td class="num">${priceBlockHtml(w)}</td>
      <td class="num">${buyCellHtml(w)}</td>
    `;
    const styleEl = tr.querySelector(".style-hint");
    styleEl.addEventListener("pointerenter", () => showStylePopover(styleEl, w.styleInfo.description));
    styleEl.addEventListener("pointerleave", hideStylePopover);
    styleEl.addEventListener("focus", () => showStylePopover(styleEl, w.styleInfo.description));
    styleEl.addEventListener("blur", hideStylePopover);
    styleEl.addEventListener("click", (e) => {
      e.stopPropagation();
      showStylePopover(styleEl, w.styleInfo.description);
    });

    tr.querySelector(".buy-link")?.addEventListener("click", (e) => e.stopPropagation());
    tr.querySelector(".basket-add-btn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleAhBasket(w);
    });
    tr.addEventListener("pointerenter", () => setHoveredSku(w.sku));
    tr.addEventListener("pointerleave", () => setHoveredSku(null));
    tr.addEventListener("click", () => openDrawer(w));
    tbody.appendChild(tr);

    // Mobile card
    const mr = document.createElement("article");
    mr.className = `m-row${hlClass}`;
    mr.dataset.sku = skuStr;
    const alsoMobile =
      w.otherStores && w.otherStores.length
        ? ` · also ${w.otherStores.map((o) => `${getStoreMeta(o.store).shortLabel} €${o.price_eur.toFixed(2)}`).join(", ")}`
        : "";
    const mUnit = w.is_non_standard_size ? `<span class="per-unit">/75cl</span>` : "";
    const mSizeTag = w.is_non_standard_size
      ? ` <span class="m-card-note">€${w.checkout_price_eur.toFixed(2)} · ${w.size_badge}</span>`
      : "";
    let mobilePrice = `<span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span>${mSizeTag}`;
    if (w.is_next_week_preview && w.price_was_eur && w.upcoming_bonus) {
      const pct = Math.round((1 - w.price_eur / w.price_was_eur) * 100);
      const day = formatShortWeekday(w.upcoming_bonus.start_date);
      mobilePrice = `<span class="price-was">€${w.price_was_eur.toFixed(2)}</span> <span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="bonus-pill bonus-pill-next">FROM ${day.toUpperCase()} −${pct}%</span>${mSizeTag}`;
    } else if (w.price_was_eur) {
      const pct = Math.round((1 - w.price_eur / w.price_was_eur) * 100);
      const pillClass = w.is_online_only_offer ? "bonus-pill bonus-pill-online" : "bonus-pill";
      const pillText = w.is_online_only_offer ? `ONLINE −${pct}%` : `BONUS −${pct}%`;
      mobilePrice = `<span class="price-was">€${w.price_was_eur.toFixed(2)}</span> <span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="${pillClass}">${pillText}</span>${mSizeTag}`;
    } else if (w.is_multibuy && w.multibuy_desc) {
      mobilePrice = `<span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="bonus-pill bonus-pill-multi">MULTI-BUY · ${w.multibuy_desc}</span>${mSizeTag}`;
    } else if (w.card_price_eur) {
      mobilePrice = `<span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="m-card-note">€${w.card_price_eur.toFixed(2)} Gall card</span>${mSizeTag}`;
    } else if (w.upcoming_bonus) {
      mobilePrice = `<span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="m-card-note">€${w.upcoming_bonus.price_eur.toFixed(2)} from ${formatShortWeekday(w.upcoming_bonus.start_date)}</span>${mSizeTag}`;
    }
    mr.innerHTML = `
      ${bottleImgHtml(w.image_url)}
      <div>
        <div class="wine-name">${w.title}</div>
        <div class="wine-origin">${origin}</div>
      </div>
      <div class="m-right">
        <div class="rating-main">${w.rating.toFixed(1)}<span class="rating-star">★</span></div>
        <div class="rating-sub">${formatReviewsShort(w.ratings_count)} reviews</div>
      </div>
      <div class="m-meta"><span class="style-hint" tabindex="0">${w.styleInfo.label}</span> · <span class="store-dot" style="background:${sm.color}"></span> ${sm.label}${alsoMobile}</div>
      <div class="m-foot">
        <div class="m-price-wrap">${mobilePrice}</div>
        ${buyCellHtml(w)}
      </div>
    `;
    const mStyleEl = mr.querySelector(".style-hint");
    mStyleEl.addEventListener("click", (e) => {
      e.stopPropagation();
      showStylePopover(mStyleEl, w.styleInfo.description);
    });
    mr.querySelector(".buy-link")?.addEventListener("click", (e) => e.stopPropagation());
    mr.querySelector(".basket-add-btn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleAhBasket(w);
    });
    mr.addEventListener("click", () => openDrawer(w));
    mlist.appendChild(mr);
  }
}

function setHoveredSku(sku) {
  if (String(state.hoveredSku) === String(sku)) return;
  state.hoveredSku = sku;
  for (const row of document.querySelectorAll("#wine-tbody tr")) {
    row.classList.toggle("is-highlighted", sku != null && row.dataset.sku === String(sku));
  }
  chart?.updateVisuals(state);
}

function handleWindowLive(nextMin, nextMax) {
  state.minPrice = nextMin;
  state.maxPrice = nextMax;
  render({ rebuildChart: false });
}

function handleSelectSku(sku) {
  const bottle =
    lastVm?.universe.find((w) => String(w.sku) === String(sku)) ||
    allWines.find((w) => String(w.sku) === String(sku));
  if (!bottle) return;
  state.selectedSku = bottle.sku;
  openDrawer(bottle.styleInfo ? bottle : resolveActivePricing(bottle, undefined, state.bonusMode));
  chart?.updateVisuals(state);
}

function openDrawer(w) {
  state.selectedSku = w.sku;
  const backdrop = $("drawer-backdrop");
  const t = w.taste || {};
  const vmPoint = lastVm?.universe.find((u) => String(u.sku) === String(w.sku));

  const dImg = $("drawer-img");
  dImg.referrerPolicy = "no-referrer";
  dImg.onerror = () => {
    dImg.onerror = null;
    dImg.src = BOTTLE_PLACEHOLDER;
  };
  dImg.src = w.image_url || BOTTLE_PLACEHOLDER;
  dImg.alt = "";
  $("drawer-title").textContent = w.title;
  $("drawer-sub").textContent = formatOrigin(w) || w.vivino_name || "";

  const bandNote = vmPoint
    ? vmPoint.inBand
      ? "Inside best-value band"
      : `${vmPoint.gap.toFixed(1)}★ below best at €${w.price_eur.toFixed(2)}`
    : w.match_status === "private_label"
      ? "Private label (no Vivino rating)"
      : "Outside standard 75 cl band";

  const sizeEquiv = w.is_non_standard_size
    ? ` (actual €${w.checkout_price_eur.toFixed(2)} for ${w.size_badge})`
    : "";
  const priceNote = (w.is_next_week_preview && w.price_was_eur && w.upcoming_bonus
    ? `€${w.price_eur.toFixed(2)} from ${formatShortWeekday(w.upcoming_bonus.start_date)} (regular €${w.price_was_eur.toFixed(2)})`
    : w.price_was_eur
      ? w.is_online_only_offer
        ? `€${w.price_eur.toFixed(2)} (was €${w.price_was_eur.toFixed(2)}, online only)`
        : `€${w.price_eur.toFixed(2)} (was €${w.price_was_eur.toFixed(2)}, Bonus)`
      : w.is_multibuy && w.multibuy_desc
        ? `€${w.price_eur.toFixed(2)} single · Multi-buy: ${w.multibuy_desc}${w.multibuy_effective_unit_eur ? ` (€${w.multibuy_effective_unit_eur.toFixed(2)}/btl)` : ""}`
        : w.card_price_eur
          ? `€${w.price_eur.toFixed(2)} (€${w.card_price_eur.toFixed(2)} with Gall & Gall card)`
          : w.upcoming_bonus
            ? `€${w.price_eur.toFixed(2)} (€${w.upcoming_bonus.price_eur.toFixed(2)} from ${formatShortWeekday(w.upcoming_bonus.start_date)})`
            : `€${w.price_eur.toFixed(2)}`) + (w.is_non_standard_size ? `/75cl${sizeEquiv}` : "");

  const cleanSize = w.size ? String(w.size).replace(/(\d),(\d)/g, "$1.$2").replace(/\bl\b/, "L") : "0.75 L";

  const storeLine =
    w.otherStores && w.otherStores.length
      ? `${formatStore(w)} €${w.price_eur.toFixed(2)} · Also at ${w.otherStores
          .map((o) => `${getStoreMeta(o.store).label} €${o.price_eur.toFixed(2)}`)
          .join(", ")}`
      : formatStore(w);

  const kvRows = [
    ["Vivino", w.rating ? `${w.rating.toFixed(1)}★ (${formatReviews(w.ratings_count)})` : "Unmatched"],
    ["Shelf price", priceNote],
    ["Value band", bandNote],
    ["Store", storeLine],
    ["Size", cleanSize],
    ["Vivino bottle", w.vivino_name || "-"],
  ];
  if (Array.isArray(w.grapes) && w.grapes.length) {
    kvRows.push(["Grapes", w.grapes.join(", ")]);
  }

  $("drawer-kv").innerHTML = kvRows
    .map(([k, v]) => `<div class="kv-row"><span class="kv-label">${k}</span><span class="kv-val">${v}</span></div>`)
    .join("");

  const meters = [
    ["Light", "Full", t.intensity],
    ["Dry", "Sweet", t.sweetness],
    ["Smooth", "Tannic", t.tannin],
    ["Soft", "Crisp", t.acidity],
    ["Gentle", "Fizzy", t.fizziness],
  ].filter(([, , val]) => val != null);

  const metersWrap = $("drawer-meters");
  if (meters.length) {
    metersWrap.hidden = false;
    metersWrap.innerHTML =
      `<div class="meters-heading">Taste profile (Vivino)</div>` +
      meters
        .map(([low, high, val]) => {
          const pct = Math.max(8, Math.min(92, Math.round(((val - 1) / 4) * 100)));
          return `<div class="meter-row">
            <span class="meter-pole">${low}</span>
            <div class="meter-track"><span class="meter-marker" style="left:${pct}%"></span></div>
            <span class="meter-pole meter-pole-right">${high}</span>
          </div>`;
        })
        .join("");
  } else {
    metersWrap.hidden = true;
  }

  const buyLink = $("drawer-buy-link");
  const sm = getStoreMeta(w.store);
  buyLink.href = w.buy_url || "#";
  buyLink.textContent = w.app_only ? `Open in ${sm.label} app ↗` : `Open on ${sm.label} ↗`;
  buyLink.hidden = !w.buy_url;

  const vivLink = $("drawer-vivino-link");
  const vivUrl = w.vivino_url || (w.vivino_wine_id ? `https://www.vivino.com/w/${w.vivino_wine_id}` : null);
  vivLink.href = vivUrl || "#";
  vivLink.hidden = !vivUrl;

  backdrop.hidden = false;
}

function closeDrawer() {
  $("drawer-backdrop").hidden = true;
  state.selectedSku = null;
  chart?.updateVisuals(state);
}

function render({ rebuildChart = true } = {}) {
  document.body.dataset.wineType = state.wineType;
  const vm = computeViewModel(allWines, state);
  lastVm = vm;

  if (state.maxPrice > vm.maxUniversePrice && state.maxPrice < LOG_MAX_PRICE) {
    state.maxPrice = vm.maxUniversePrice;
  }

  if (rebuildChart) {
    renderTypeNav(vm);
    renderStyleChips(vm);
    renderStoreDropdown(vm);
  }
  renderPresetsAndInputs(vm);
  renderSortHeaders();
  renderLegendAndTakeaway(vm);

  const rangeTxt = formatPriceRange(state.minPrice, state.maxPrice, vm.maxUniversePrice);
  const countNoun = state.bonusMode === "next_week" ? "next week" : "in band";
  $("window-count").innerHTML = `<strong>${vm.tableRows.length}</strong> ${countNoun} · <strong>${rangeTxt}</strong>`;

  if (rebuildChart) {
    chart.renderFull(vm, state);
  } else {
    chart.updateVisuals(state);
  }

  renderAisleBanner(vm);
  renderTableAndMobile(vm);
  renderBasketDock();
}

function setStoreDropdownOpen(isOpen) {
  const btn = $("store-dropdown-btn");
  const panel = $("store-dropdown-panel");
  panel.hidden = !isOpen;
  btn.setAttribute("aria-expanded", String(isOpen));
}

function wireEvents() {
  $("store-dropdown-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    setStoreDropdownOpen($("store-dropdown-panel").hidden);
  });

  for (const btn of document.querySelectorAll("#bonus-group .bonus-toggle")) {
    btn.addEventListener("click", () => {
      const clicked = btn.dataset.bonus;
      const nextMode = state.bonusMode === clicked ? "all" : clicked;
      const needsRebuild = state.bonusMode === "next_week" || nextMode === "next_week";
      state.bonusMode = nextMode;
      render({ rebuildChart: needsRebuild });
    });
  }

  $("basket-clear-btn").addEventListener("click", () => {
    state.ahBasket.clear();
    renderBasketDock();
    if (lastVm) renderTableAndMobile(lastVm);
  });

  const applyManualInputs = () => {
    const maxCap = lastVm?.maxUniversePrice || LOG_MAX_PRICE;
    const rawMin = Number($("min-price-input").value);
    const rawMax = Number($("max-price-input").value);
    if (!Number.isFinite(rawMin) || !Number.isFinite(rawMax)) return;
    const nextMin = Math.max(LOG_MIN_PRICE, Math.min(maxCap - 1, rawMin));
    const nextMax = Math.max(nextMin + 1, Math.min(maxCap, rawMax));
    state.minPrice = nextMin;
    state.maxPrice = nextMax;
    render({ rebuildChart: false });
  };
  $("min-price-input").addEventListener("change", applyManualInputs);
  $("max-price-input").addEventListener("change", applyManualInputs);

  $("sort-rating").addEventListener("click", () => {
    state.sortBy = "rating";
    render({ rebuildChart: false });
  });
  $("sort-price").addEventListener("click", () => {
    state.sortBy = "price";
    render({ rebuildChart: false });
  });

  $("reset-range-btn").addEventListener("click", () => {
    state.minPrice = LOG_MIN_PRICE;
    state.maxPrice = lastVm?.maxUniversePrice || LOG_MAX_PRICE;
    const rebuild = state.bonusMode === "next_week";
    state.bonusMode = "all";
    render({ rebuildChart: rebuild });
  });

  $("clear-pin-btn").addEventListener("click", () => {
    state.pinnedSku = null;
    state.pinnedRawBottle = null;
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
      setStoreDropdownOpen(false);
      if (!$("drawer-backdrop").hidden) closeDrawer();
    }
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search-wrap")) $("search-results").hidden = true;
    if (!e.target.closest("#store-picker")) setStoreDropdownOpen(false);
    if (!e.target.closest(".style-hint") && !e.target.closest(".style-chip")) hideStylePopover();
  });

  const input = $("aisle-search");
  const resultsBox = $("search-results");

  input.addEventListener("focus", () => {
    ensureExtraWinesLoaded();
  });

  input.addEventListener("input", () => {
    const hits = searchAllWines(allWines, input.value);
    if (!hits.length) {
      resultsBox.hidden = true;
      resultsBox.innerHTML = "";
      return;
    }
    resultsBox.innerHTML = "";
    for (const rawW of hits) {
      const w = resolveActivePricing(rawW, undefined, state.bonusMode);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-item";
      const ratingTxt =
        w.match_status === "matched" && w.rating
          ? `${w.rating.toFixed(1)}★ (${formatReviewsShort(w.ratings_count)})`
          : w.match_status === "private_label"
            ? "Private label"
            : "Unmatched";
      btn.innerHTML = `
        <div>
          <div class="search-item-title">${w.title}</div>
          <div class="search-item-sub">${formatStore(w)} · ${w.size || ""}</div>
        </div>
        <div class="search-item-right">
          <div>€${w.price_eur.toFixed(2)}</div>
          <div class="search-item-sub">${ratingTxt}</div>
        </div>
      `;
      btn.addEventListener("click", () => {
        resultsBox.hidden = true;
        input.value = w.title;
        if (!state.stores.has(w.store)) state.stores.add(w.store);
        if (["red", "white", "rose", "sparkling"].includes(w.wine_type)) {
          state.wineType = w.wine_type;
          state.styleFilter = "all";
        }
        state.pinnedSku = w.sku;
        state.pinnedRawBottle = w;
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
    onHoverSku: setHoveredSku,
    onSelectSku: handleSelectSku,
  });
  wireEvents();

  const [winesRes, summaryRes] = await Promise.all([
    fetch("./data/wines.json"),
    fetch("./data/summary.json").catch(() => null),
  ]);
  const winesJson = await winesRes.json();
  if (summaryRes && summaryRes.ok) {
    summaryMeta = await summaryRes.json();
  }
  allWines = winesJson.wines || [];
  render({ rebuildChart: true });
}

init().catch((err) => {
  console.error(err);
  $("empty-state").hidden = false;
  $("empty-msg").textContent = `Failed to load wine catalogue: ${err.message}`;
});
