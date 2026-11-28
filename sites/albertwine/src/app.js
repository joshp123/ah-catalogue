/**
 * Thin UI controller for Albert Wine driven by a single explicit state store
 * (`state.js`) and pure domain model (`core.js`).
 */

import {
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
  formatVolume,
  getStoreMeta,
  isBoxContainer,
  isValidVolume,
  resolveActivePricing,
  searchAllWines,
} from "./core.js";
import {
  createInitialState,
  escapeHtml,
  getStructureKey,
  needsExtraStores,
  reduce,
  safeHttpUrl,
} from "./state.js";
import { createBandChart } from "./chart.js";

let appState = createInitialState();
let lastVm = null;
let lastStructureKey = "";
let extraWinesPromise = null;
let chart = null;

const $ = (id) => document.getElementById(id);

function dispatch(action) {
  const next = reduce(appState, action);
  if (next === appState) return;
  appState = next;
  render();
}

async function ensureExtraWinesLoaded() {
  if (appState.catalog.extraLoaded) return;
  if (appState.catalog.summary && appState.catalog.summary.extra_skus === 0) {
    dispatch({ type: "CATALOG_MERGED", wines: [], extraLoaded: true });
    return;
  }
  if (!extraWinesPromise) {
    extraWinesPromise = fetch("./data/wines-extra.json")
      .then((res) => (res.ok ? res.json() : { wines: [] }))
      .then((data) => {
        dispatch({ type: "CATALOG_MERGED", wines: data.wines || [], extraLoaded: true });
        renderSearchResults();
      })
      .catch(() => {
        extraWinesPromise = null;
      });
  }
  await extraWinesPromise;
}

const BOTTLE_PLACEHOLDER =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 48"><path d="M12 2h4v8l4 6v28a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V16l4-6V2z" fill="#cbbba8"/></svg>'
  );

function bottleImgHtml(url) {
  const safe = safeHttpUrl(url) || BOTTLE_PLACEHOLDER;
  return `<img class="bottle-img" src="${escapeHtml(safe)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='${BOTTLE_PLACEHOLDER}'" />`;
}

function formatPriceRange(vm) {
  if (vm.isUnboundedMin && vm.isUnboundedMax) return "all prices";
  if (vm.isUnboundedMin) return `under €${Math.round(vm.effMax)}`;
  if (vm.isUnboundedMax) return `€${Math.round(vm.effMin)}+`;
  return `€${Math.round(vm.effMin)} to €${Math.round(vm.effMax)}`;
}

function formatShortDate(isoDate) {
  if (!isoDate) return "";
  const d = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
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
  if (!nav.children.length) {
    for (const t of WINE_TYPES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "type-btn";
      btn.dataset.wineType = t.id;
      btn.setAttribute("role", "tab");
      btn.innerHTML = `<span class="tab-dot" style="background:${t.dotColor}"></span><span>${escapeHtml(t.label)}</span><span class="type-count">0</span>`;
      btn.addEventListener("click", () => dispatch({ type: "SET_WINE_TYPE", wineType: t.id }));
      nav.appendChild(btn);
    }
  }
  const summarySuperTotals = appState.catalog.summary?.supermarket_type_totals || null;
  const availableIds = appState.catalog.availableStores;
  const superAvail = STORES.filter((s) => s.group === "supermarket" && availableIds.includes(s.id)).map((s) => s.id);
  const exactDefaultSupers =
    !appState.catalog.superLoaded &&
    summarySuperTotals &&
    superAvail.length > 0 &&
    appState.selectedStores.size === superAvail.length &&
    superAvail.every((id) => appState.selectedStores.has(id));

  for (const btn of nav.querySelectorAll(".type-btn")) {
    const id = btn.dataset.wineType;
    const isAct = appState.wineType === id;
    btn.classList.toggle("active", isAct);
    btn.setAttribute("aria-selected", String(isAct));
    const cntEl = btn.querySelector(".type-count");
    const displayCnt = exactDefaultSupers ? (summarySuperTotals[id] ?? vm.countsByType[id] ?? 0) : (vm.countsByType[id] || 0);
    if (cntEl) cntEl.textContent = displayCnt.toLocaleString("en-US");
  }
}

function renderStyleChips(vm) {
  const wrap = $("style-chips");
  const key = vm.styleDefs.map((d) => d.id).join(",");
  if (wrap.dataset.styleKey !== key) {
    wrap.dataset.styleKey = key;
    wrap.innerHTML = "";
    for (const def of vm.styleDefs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "style-chip";
      btn.dataset.styleId = def.id;
      btn.innerHTML = `${escapeHtml(def.label)} <span class="chip-count">0</span>`;
      btn.addEventListener("click", () => {
        hideStylePopover();
        dispatch({ type: "SET_STYLE", styleFilter: def.id });
      });
      if (def.id !== "all") {
        btn.addEventListener("pointerenter", (e) => {
          if (e.pointerType !== "touch") showStylePopover(btn, def.description);
        });
        btn.addEventListener("pointerleave", hideStylePopover);
        btn.addEventListener("focus", () => showStylePopover(btn, def.description));
        btn.addEventListener("blur", hideStylePopover);
      }
      wrap.appendChild(btn);
    }
  }
  for (const btn of wrap.querySelectorAll(".style-chip")) {
    const id = btn.dataset.styleId;
    const isAct = appState.styleFilter === id;
    btn.classList.toggle("active", isAct);
    btn.setAttribute("aria-pressed", String(isAct));
    const cntEl = btn.querySelector(".chip-count");
    if (cntEl) cntEl.textContent = (vm.styleCounts[id] || 0).toLocaleString("en-US");
  }
}

function formatStoreTriggerLabel(availableIds) {
  const activeAvail = availableIds.filter((id) => appState.selectedStores.has(id));
  const superAvail = STORES.filter((s) => s.group === "supermarket" && availableIds.includes(s.id)).map((s) => s.id);
  const allSuperOn = superAvail.length > 0 && superAvail.every((id) => appState.selectedStores.has(id));
  const extras = activeAvail.filter((id) => getStoreMeta(id).group !== "supermarket");

  if (activeAvail.length === availableIds.length && availableIds.length > 0) {
    return `All ${activeAvail.length} stores`;
  }
  if (allSuperOn && extras.length === 0) {
    return `${superAvail.length} supermarkets`;
  }
  if (allSuperOn && extras.length === 1) {
    return `${superAvail.length} supermarkets + ${getStoreMeta(extras[0]).shortLabel}`;
  }
  if (allSuperOn && extras.length > 1) {
    return `${superAvail.length} supermarkets + ${extras.length} more`;
  }
  if (activeAvail.length <= 2) {
    return activeAvail.map((id) => getStoreMeta(id).shortLabel).join(", ") || "Choose stores";
  }
  return `${activeAvail.length} stores`;
}

function renderStoreDropdown(vm) {
  const panel = $("store-dropdown-panel");
  const btn = $("store-dropdown-btn");
  const labelEl = $("store-dropdown-label");
  const availableIds = appState.catalog.availableStores;
  const availableStores = STORES.filter((s) => availableIds.includes(s.id));
  const summary = appState.catalog.summary;
  const allCountsForType = summary?.store_eligible_counts?.[appState.wineType] || {};
  const extraCountsForType = summary?.extra_store_counts?.[appState.wineType] || {};

  labelEl.textContent = formatStoreTriggerLabel(availableIds);
  panel.hidden = !appState.dropdownOpen;
  btn.setAttribute("aria-expanded", String(appState.dropdownOpen));

  const focusedStoreId =
    document.activeElement?.closest?.(".store-dd-opt")?.dataset?.storeId || null;

  panel.innerHTML = "";

  // Mobile sheet header
  const sheetHead = document.createElement("div");
  sheetHead.className = "store-dd-sheet-head";
  sheetHead.innerHTML = `<span class="store-dd-sheet-title">Choose stores</span>`;
  const doneBtn = document.createElement("button");
  doneBtn.type = "button";
  doneBtn.className = "store-dd-done-btn";
  doneBtn.textContent = "Done";
  doneBtn.addEventListener("click", () => dispatch({ type: "SET_DROPDOWN_OPEN", open: false }));
  sheetHead.appendChild(doneBtn);
  panel.appendChild(sheetHead);

  // Quick presets row
  const presetsRow = document.createElement("div");
  presetsRow.className = "store-dd-presets";
  const superBtn = document.createElement("button");
  superBtn.type = "button";
  superBtn.className = "store-dd-preset-btn";
  superBtn.textContent = "Supermarkets only";
  superBtn.addEventListener("click", () => dispatch({ type: "SELECT_SUPERMARKETS" }));

  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = "store-dd-preset-btn";
  allBtn.textContent = "Select all";
  allBtn.addEventListener("click", async () => {
    dispatch({ type: "SELECT_ALL_STORES" });
    await ensureExtraWinesLoaded();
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
    const grpAllOn = grpStores.every((s) => appState.selectedStores.has(s.id));
    const remainingIfCleared = availableIds.filter(
      (id) => appState.selectedStores.has(id) && !grpStores.some((s) => s.id === id)
    );
    head.innerHTML = `<span class="store-dd-group-title">${escapeHtml(grp.label)}</span>`;
    if (!grpAllOn || remainingIfCleared.length > 0) {
      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "store-dd-group-toggle";
      toggleBtn.textContent = grpAllOn ? "Clear" : "Select all";
      toggleBtn.addEventListener("click", async () => {
        dispatch({ type: "TOGGLE_STORE_GROUP", groupId: grp.id });
        if (needsExtraStores(appState.selectedStores)) {
          await ensureExtraWinesLoaded();
        }
      });
      head.appendChild(toggleBtn);
    }
    section.appendChild(head);

    const list = document.createElement("div");
    list.className = "store-dd-list";
    for (const s of grpStores) {
      const checked = appState.selectedStores.has(s.id);
      const isLastChecked = checked && appState.selectedStores.size <= 1;
      const isLoadedForStore = s.group === "supermarket" ? appState.catalog.superLoaded : appState.catalog.extraLoaded;
      const cnt = isLoadedForStore
        ? (vm.storeCounts[s.id] || 0)
        : (allCountsForType[s.id] ?? extraCountsForType[s.id] ?? vm.storeCounts[s.id] ?? 0);

      const row = document.createElement("label");
      row.className = `store-dd-opt${checked ? " is-checked" : ""}`;
      row.dataset.storeId = s.id;
      row.innerHTML = `
        <input type="checkbox" ${checked ? "checked" : ""} ${isLastChecked ? "disabled" : ""} />
        <span class="store-dd-name">${escapeHtml(s.label)}</span>
        <span class="store-dd-count">${cnt.toLocaleString("en-US")}</span>
      `;
      const cb = row.querySelector("input");
      cb.addEventListener("change", async () => {
        dispatch({ type: "TOGGLE_STORE", storeId: s.id, checked: cb.checked });
        if (cb.checked && s.group !== "supermarket") {
          await ensureExtraWinesLoaded();
        }
      });
      list.appendChild(row);
    }
    section.appendChild(list);
    body.appendChild(section);
  }
  panel.appendChild(body);

  if (summary?.total_matched_eligible) {
    const foot = document.createElement("div");
    foot.className = "store-dd-foot";
    foot.textContent = `${summary.total_matched_eligible.toLocaleString("en-US")} rated wines across ${availableStores.length} stores (${summary.total_active_skus.toLocaleString("en-US")} total bottles)`;
    panel.appendChild(foot);
  }

  if (focusedStoreId && appState.dropdownOpen) {
    panel.querySelector(`.store-dd-opt[data-store-id="${focusedStoreId}"] input`)?.focus();
  }
}

function renderLegendAndTakeaway(vm) {
  const legend = $("chart-legend");
  const n = vm.tableRows.length;
  let parts;
  if (appState.dealView === "on_offer") {
    parts = [
      `<span class="lg-item"><span class="lg-band"></span><span>Top picks (within 0.15★ of best at price)</span></span>`,
      `<span class="lg-item"><span class="lg-dot-bonus"></span><span>On offer below (${n})</span></span>`,
      `<span class="lg-item"><span class="lg-dot-hollow"></span><span>Other top picks</span></span>`,
      `<span class="lg-item"><span class="lg-dot-below"></span><span>Lower rated</span></span>`,
    ];
  } else if (appState.dealView === "next_week") {
    parts = [
      `<span class="lg-item"><span class="lg-band"></span><span>Top picks (within 0.15★ of best at price)</span></span>`,
      `<span class="lg-item"><span class="lg-dot-next-week"></span><span>Next week's offers below (${n})</span></span>`,
      `<span class="lg-item"><span class="lg-dot-hollow"></span><span>Top picks (no next-week offer)</span></span>`,
      `<span class="lg-item"><span class="lg-dot-below"></span><span>Lower rated</span></span>`,
    ];
  } else {
    parts = [
      `<span class="lg-item"><span class="lg-band"></span><span>Top picks (within 0.15★ of best at price)</span></span>`,
      `<span class="lg-item"><span class="lg-dot-solid"></span><span>Listed below (${n})</span></span>`,
      `<span class="lg-item"><span class="lg-dot-bonus"></span><span>On offer</span></span>`,
      `<span class="lg-item"><span class="lg-dot-hollow"></span><span>Other top picks</span></span>`,
      `<span class="lg-item"><span class="lg-dot-below"></span><span>Lower rated</span></span>`,
    ];
  }
  if (appState.searchedSku && vm.universe.some((u) => String(u.sku) === appState.searchedSku)) {
    parts.push(`<span class="lg-item"><span class="lg-dot-pinned"></span><span>Searched bottle</span></span>`);
  }
  legend.innerHTML = parts.join("");

  const takeaway = $("chart-takeaway");
  if (vm.frontier.length >= 2) {
    const everydayPeak = vm.frontier.filter((f) => f.price_eur <= 20).slice(-1)[0];
    const topR = vm.frontier[vm.frontier.length - 1].rating.toFixed(1);
    takeaway.textContent = everydayPeak
      ? `${vm.universe.length.toLocaleString("en-US")} rated wines · reaches ${everydayPeak.rating.toFixed(1)}★ by €${everydayPeak.price_eur.toFixed(2)} (highest ${topR}★)`
      : `${vm.universe.length.toLocaleString("en-US")} rated wines · highest ${topR}★`;
  } else {
    takeaway.textContent = `${vm.universe.length.toLocaleString("en-US")} rated wines`;
  }
}

function renderPresetsAndControls(vm) {
  const wrap = $("preset-group");
  const activeId = appState.priceRange.presetId;
  if (!wrap.children.length) {
    for (const p of PRICE_PRESETS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "preset-btn";
      btn.dataset.presetId = p.id;
      btn.textContent = p.label;
      btn.addEventListener("click", () => dispatch({ type: "SET_PRICE_PRESET", presetId: p.id }));
      wrap.appendChild(btn);
    }
  }
  for (const btn of wrap.querySelectorAll(".preset-btn")) {
    const isAct = btn.dataset.presetId === activeId;
    btn.classList.toggle("active", isAct);
    btn.setAttribute("aria-pressed", String(isAct));
  }

  const minIn = $("min-price-input");
  const maxIn = $("max-price-input");
  const displayMin = Math.round(vm.isUnboundedMin ? 3 : vm.effMin);
  const displayMax = Math.round(Math.min(vm.effMax, vm.maxUniversePrice));
  if (document.activeElement !== minIn) minIn.value = String(displayMin);
  if (document.activeElement !== maxIn) maxIn.value = String(displayMax);

  // Explicit 3-way deal switcher
  const nextWeekBtn = $("deal-next-week");
  const hasNextWeek = vm.dealCounts.next_week > 0 || appState.dealView === "next_week";
  nextWeekBtn.hidden = !hasNextWeek;
  if (hasNextWeek) {
    const dayStr = vm.nextWeekStartDate ? ` (${formatShortWeekday(vm.nextWeekStartDate)})` : "";
    nextWeekBtn.textContent = `Next week${dayStr}`;
  }

  for (const btn of document.querySelectorAll("#deal-group .deal-btn")) {
    const isAct = btn.dataset.deal === appState.dealView;
    btn.classList.toggle("active", isAct);
    btn.setAttribute("aria-pressed", String(isAct));
  }

  // Unmistakable preview notice when viewing next week's offers
  const previewBanner = $("next-week-banner");
  if (appState.dealView === "next_week") {
    const startLabel = vm.nextWeekStartDate ? ` starting ${formatShortDate(vm.nextWeekStartDate)}` : "";
    $("next-week-banner-text").textContent = `Previewing next week's offers${startLabel}. These prices are not active yet.`;
    previewBanner.hidden = false;
  } else {
    previewBanner.hidden = true;
  }
}

function renderSortHeaders() {
  const rBtn = $("sort-rating");
  const pBtn = $("sort-price");
  rBtn.classList.toggle("is-active", appState.sortBy === "rating");
  pBtn.classList.toggle("is-active", appState.sortBy === "price");
  rBtn.textContent = appState.sortBy === "rating" ? "Vivino ↓" : "Vivino";
  pBtn.textContent = appState.sortBy === "price" ? "Price ↑" : "Price";
}

function renderBasketDock() {
  const dock = $("basket-dock");
  let totalQty = 0;
  let totalEur = 0;
  const params = [];
  for (const item of appState.ahBasket.values()) {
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

function renderSearchBanner(vm) {
  const banner = $("aisle-banner");
  const rawBase = appState.searchedSku ? appState.catalog.bySku.get(appState.searchedSku) : null;
  if (!rawBase) {
    banner.hidden = true;
    return;
  }
  const raw = resolveActivePricing(rawBase, undefined, appState.dealView);
  const inUniverse = vm.universe.find(
    (u) => String(u.sku) === String(raw.sku) || (raw.vivino_wine_id && u.vivino_wine_id === raw.vivino_wine_id)
  );
  let headline = "";
  let sub = "";
  let altBottle = null;

  if (inUniverse) {
    if (inUniverse.inBand) {
      headline = `${inUniverse.title} (${formatStore(inUniverse)}, €${inUniverse.price_eur.toFixed(2)}, ${inUniverse.rating.toFixed(1)}★) is a top pick for this price.`;
      sub = inUniverse.inPriceWindow
        ? "Shown on the chart and in the table below."
        : "Outside your current price filter. Choose All prices to show it in the table.";
    } else {
      altBottle = findBetterAlternative(inUniverse, vm);
      headline = `${inUniverse.title} (${formatStore(inUniverse)}, €${inUniverse.price_eur.toFixed(2)}, ${inUniverse.rating.toFixed(1)}★) is rated ${inUniverse.gap.toFixed(1)}★ lower than the best wine at this price (${inUniverse.frontierRating.toFixed(1)}★).`;
      if (!altBottle) sub = "Shown with a dashed ring on the chart.";
    }
  } else if (raw.match_status === "private_label") {
    headline = `${raw.title} (€${raw.price_eur.toFixed(2)}) is a store own-brand wine with no Vivino rating.`;
    sub = "Not shown on the chart.";
  } else if (!isValidVolume(raw)) {
    headline = `${raw.title} (${formatVolume(raw.volume_ml, isBoxContainer(raw), raw.size)}, €${raw.price_eur.toFixed(2)}) is not a standard bottle or box size (375 ml to 3 L).`;
    sub = raw.rating
      ? `Rated ${raw.rating.toFixed(1)}★ on Vivino (${formatReviews(raw.ratings_count)}). Not plotted on the chart.`
      : "Not plotted on the chart.";
  } else {
    headline = raw.rating
      ? `${raw.title} (€${raw.price_eur.toFixed(2)}) does not have 100 Vivino reviews yet.`
      : `${raw.title} (€${raw.price_eur.toFixed(2)}) is not matched on Vivino yet.`;
    sub = raw.rating
      ? `Rated ${raw.rating.toFixed(1)}★ on Vivino (${formatReviews(raw.ratings_count)}).`
      : "Not plotted on the chart.";
  }

  $("aisle-banner-body").textContent = headline;
  const subEl = $("aisle-banner-sub");
  if (altBottle) {
    subEl.innerHTML = "";
    subEl.append(
      document.createTextNode(
        altBottle.price_eur < inUniverse.price_eur ? "Better value instead: " : "Higher rated at the same price: "
      )
    );
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "inline-link-btn";
    btn.textContent = `${altBottle.title} (${getStoreMeta(altBottle.store).shortLabel})`;
    btn.addEventListener("click", () => dispatch({ type: "OPEN_DRAWER", sku: altBottle.sku }));
    subEl.appendChild(btn);
    const tail =
      altBottle.price_eur < inUniverse.price_eur
        ? ` (€${altBottle.price_eur.toFixed(2)}, ${altBottle.rating.toFixed(1)}★) — ${(altBottle.rating - inUniverse.rating).toFixed(1)}★ higher for €${(inUniverse.price_eur - altBottle.price_eur).toFixed(2)} less.`
        : ` (€${altBottle.price_eur.toFixed(2)}, ${altBottle.rating.toFixed(1)}★).`;
    subEl.appendChild(document.createTextNode(tail));
  } else {
    subEl.textContent = sub;
  }
  banner.hidden = false;
}

function sizeNoteHtml(w) {
  if (!w.is_non_standard_size) return "";
  return `<div class="price-size-note">€${w.checkout_price_eur.toFixed(2)} for ${escapeHtml(w.size_badge)}</div>`;
}

function priceBlockHtml(w) {
  const unitSuffix = w.is_non_standard_size ? `<span class="per-unit"> / 750 ml</span>` : "";
  const sizeNote = sizeNoteHtml(w);
  if (w.is_next_week_preview && w.price_was_eur && w.upcoming_bonus) {
    const pct = Math.round((1 - w.price_eur / w.price_was_eur) * 100);
    const day = formatShortWeekday(w.upcoming_bonus.start_date);
    return `
      <div class="price-line">
        <span class="price-was">€${w.price_was_eur.toFixed(2)}</span>
        <span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span>
      </div>
      <div class="price-sub"><span class="bonus-pill bonus-pill-next">From ${escapeHtml(day)} −${pct}%</span></div>
      ${sizeNote}
    `;
  }
  if (w.price_was_eur) {
    const pct = Math.round((1 - w.price_eur / w.price_was_eur) * 100);
    const pillClass = w.is_online_only_offer ? "bonus-pill bonus-pill-online" : "bonus-pill";
    const offerWord = w.store === "ah" ? "Bonus" : "Offer";
    const pillText = w.is_online_only_offer ? `Online −${pct}%` : `${offerWord} −${pct}%`;
    return `
      <div class="price-line">
        <span class="price-was">€${w.price_was_eur.toFixed(2)}</span>
        <span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span>
      </div>
      <div class="price-sub"><span class="${pillClass}">${escapeHtml(pillText)}</span></div>
      ${sizeNote}
    `;
  }
  if (w.is_multibuy && w.multibuy_desc) {
    const unitNote = w.multibuy_effective_unit_eur ? `€${w.multibuy_effective_unit_eur.toFixed(2)} each` : "";
    return `
      <div class="price-line"><span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span></div>
      <div class="price-sub"><span class="bonus-pill bonus-pill-multi">Multi-buy: ${escapeHtml(w.multibuy_desc)}</span></div>
      ${unitNote ? `<div class="price-sub-note">${escapeHtml(unitNote)}</div>` : ""}
      ${sizeNote}
    `;
  }
  if (w.card_price_eur) {
    return `
      <div class="price-line"><span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span></div>
      <div class="price-sub">€${w.card_price_eur.toFixed(2)} with Gall card</div>
      ${sizeNote}
    `;
  }
  if (w.upcoming_bonus) {
    const day = formatShortWeekday(w.upcoming_bonus.start_date);
    return `
      <div class="price-line"><span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span></div>
      <div class="price-sub">€${w.upcoming_bonus.price_eur.toFixed(2)} from ${escapeHtml(day)}</div>
      ${sizeNote}
    `;
  }
  return `<div class="price-line"><span class="price-main">€${w.price_eur.toFixed(2)}${unitSuffix}</span></div>${sizeNote}`;
}

function storeCellHtml(w) {
  const sm = getStoreMeta(w.store);
  const also =
    w.otherStores && w.otherStores.length
      ? `<div class="store-also">also at ${escapeHtml(
          w.otherStores.map((o) => `${getStoreMeta(o.store).shortLabel} €${o.price_eur.toFixed(2)}`).join(", ")
        )}</div>`
      : "";
  return `
    <div class="store-cell-main"><span>${escapeHtml(sm.label)}</span></div>
    ${also}
  `;
}

function buyCellHtml(w) {
  const sm = getStoreMeta(w.store);
  const href = safeHttpUrl(w.buy_url);
  const isHamersma = Boolean(href && href.includes("degrotehamersma.nl"));
  const label = isHamersma
    ? "Review ↗"
    : w.store === "gall" && w.ah_sku
      ? "AH ↗"
      : sm.buyLabel;
  const link = href
    ? `<a class="buy-link${isHamersma ? " buy-link-muted" : ""}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
    : `<span class="cell-muted">${escapeHtml(sm.shortLabel)}</span>`;
  if (!w.ah_sku || w.is_next_week_preview) return `<div class="buy-cell">${link}</div>`;
  const inBasket = appState.ahBasket.has(w.ah_sku);
  const btn = `<button type="button" class="basket-add-btn${inBasket ? " in-basket" : ""}" data-ah-sku="${w.ah_sku}" title="${inBasket ? "Remove from AH basket" : "Add to AH basket"}">${inBasket ? "✓" : "+"}</button>`;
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
    const rangeTxt = formatPriceRange(vm);
    const resetBtn = $("reset-range-btn");
    if (appState.selectedStores.size === 0) {
      $("empty-msg").textContent = "No stores selected. Choose at least one store above.";
      resetBtn.textContent = "Select supermarkets";
      resetBtn.dataset.action = "stores";
    } else if (appState.dealView === "on_offer") {
      $("empty-msg").textContent = `No top-value wines on offer this week (${rangeTxt}).`;
      resetBtn.textContent = "Show all prices";
      resetBtn.dataset.action = "reset";
    } else if (appState.dealView === "next_week") {
      $("empty-msg").textContent = `No next-week offers (${rangeTxt}) at your selected stores.`;
      resetBtn.textContent = "Show this week's wines";
      resetBtn.dataset.action = "reset";
    } else if (vm.dominatedBy) {
      $("empty-msg").textContent = `No bottle (${rangeTxt}) beats ${vm.dominatedBy.title} (${formatStore(vm.dominatedBy)}, ${vm.dominatedBy.rating.toFixed(1)}★ at €${vm.dominatedBy.price_eur.toFixed(2)}).`;
      resetBtn.textContent = "Show all prices";
      resetBtn.dataset.action = "reset";
    } else {
      $("empty-msg").textContent = `No top-value wines in this price range (${rangeTxt}).`;
      resetBtn.textContent = "Show all prices";
      resetBtn.dataset.action = "reset";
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
      appState.drawerSku === skuStr
        ? " is-selected"
        : appState.hoveredSku === skuStr
          ? " is-highlighted"
          : "";

    const tr = document.createElement("tr");
    tr.className = hlClass.trim();
    tr.dataset.sku = skuStr;
    const styleCellHtml = w.styleInfo.description
      ? `<span class="style-hint" tabindex="0">${escapeHtml(w.styleInfo.label)}</span>`
      : `<span class="cell-muted">—</span>`;
    tr.innerHTML = `
      <td>
        <div class="wine-id">
          ${bottleImgHtml(w.image_url)}
          <div>
            <div class="wine-name">${escapeHtml(w.title)}</div>
            <div class="wine-origin">${escapeHtml(origin)}</div>
          </div>
        </div>
      </td>
      <td>${styleCellHtml}</td>
      <td>${storeCellHtml(w)}</td>
      <td class="num">
        <div class="rating-main">${w.rating.toFixed(1)}<span class="rating-star">★</span></div>
        <div class="rating-sub">${escapeHtml(formatReviews(w.ratings_count))}</div>
      </td>
      <td class="num">${priceBlockHtml(w)}</td>
      <td class="num">${buyCellHtml(w)}</td>
    `;
    const styleEl = tr.querySelector(".style-hint");
    if (styleEl && w.styleInfo.description) {
      styleEl.addEventListener("pointerenter", (e) => {
        if (e.pointerType !== "touch") showStylePopover(styleEl, w.styleInfo.description);
      });
      styleEl.addEventListener("pointerleave", hideStylePopover);
      styleEl.addEventListener("focus", () => showStylePopover(styleEl, w.styleInfo.description));
      styleEl.addEventListener("blur", hideStylePopover);
      styleEl.addEventListener("click", (e) => {
        e.stopPropagation();
        showStylePopover(styleEl, w.styleInfo.description);
      });
    }

    tr.querySelector(".buy-link")?.addEventListener("click", (e) => e.stopPropagation());
    tr.querySelector(".basket-add-btn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      dispatch({ type: "TOGGLE_AH_BASKET", wine: w });
    });
    tr.addEventListener("pointerenter", () => dispatch({ type: "SET_HOVERED_SKU", sku: w.sku }));
    tr.addEventListener("pointerleave", () => dispatch({ type: "SET_HOVERED_SKU", sku: null }));
    tr.addEventListener("click", () => dispatch({ type: "OPEN_DRAWER", sku: w.sku }));
    tbody.appendChild(tr);

    // Mobile card
    const mr = document.createElement("article");
    mr.className = `m-row${hlClass}`;
    mr.dataset.sku = skuStr;
    const alsoMobile =
      w.otherStores && w.otherStores.length
        ? ` · also at ${w.otherStores.map((o) => `${getStoreMeta(o.store).shortLabel} €${o.price_eur.toFixed(2)}`).join(", ")}`
        : "";
    const mUnit = w.is_non_standard_size ? `<span class="per-unit"> / 750 ml</span>` : "";
    const mSizeTag = w.is_non_standard_size
      ? ` <span class="m-card-note">€${w.checkout_price_eur.toFixed(2)} for ${escapeHtml(w.size_badge)}</span>`
      : "";
    let mobilePrice = `<span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span>${mSizeTag}`;
    if (w.is_next_week_preview && w.price_was_eur && w.upcoming_bonus) {
      const pct = Math.round((1 - w.price_eur / w.price_was_eur) * 100);
      const day = formatShortWeekday(w.upcoming_bonus.start_date);
      mobilePrice = `<span class="price-was">€${w.price_was_eur.toFixed(2)}</span> <span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="bonus-pill bonus-pill-next">From ${escapeHtml(day)} −${pct}%</span>${mSizeTag}`;
    } else if (w.price_was_eur) {
      const pct = Math.round((1 - w.price_eur / w.price_was_eur) * 100);
      const pillClass = w.is_online_only_offer ? "bonus-pill bonus-pill-online" : "bonus-pill";
      const offerWord = w.store === "ah" ? "Bonus" : "Offer";
      const pillText = w.is_online_only_offer ? `Online −${pct}%` : `${offerWord} −${pct}%`;
      mobilePrice = `<span class="price-was">€${w.price_was_eur.toFixed(2)}</span> <span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="${pillClass}">${escapeHtml(pillText)}</span>${mSizeTag}`;
    } else if (w.is_multibuy && w.multibuy_desc) {
      mobilePrice = `<span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="bonus-pill bonus-pill-multi">Multi-buy: ${escapeHtml(w.multibuy_desc)}</span>${mSizeTag}`;
    } else if (w.card_price_eur) {
      mobilePrice = `<span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="m-card-note">€${w.card_price_eur.toFixed(2)} with Gall card</span>${mSizeTag}`;
    } else if (w.upcoming_bonus) {
      mobilePrice = `<span class="price-main">€${w.price_eur.toFixed(2)}${mUnit}</span> <span class="m-card-note">€${w.upcoming_bonus.price_eur.toFixed(2)} from ${escapeHtml(formatShortWeekday(w.upcoming_bonus.start_date))}</span>${mSizeTag}`;
    }
    const mStyleHtml = w.styleInfo.description
      ? `<span class="style-hint" tabindex="0">${escapeHtml(w.styleInfo.label)}</span> · `
      : "";
    mr.innerHTML = `
      ${bottleImgHtml(w.image_url)}
      <div>
        <div class="wine-name">${escapeHtml(w.title)}</div>
        <div class="wine-origin">${escapeHtml(origin)}</div>
      </div>
      <div class="m-right">
        <div class="rating-main">${w.rating.toFixed(1)}<span class="rating-star">★</span></div>
        <div class="rating-sub">${escapeHtml(formatReviewsShort(w.ratings_count))} reviews</div>
      </div>
      <div class="m-meta">${mStyleHtml}${escapeHtml(sm.label)}${escapeHtml(alsoMobile)}</div>
      <div class="m-foot">
        <div class="m-price-wrap">${mobilePrice}</div>
        ${buyCellHtml(w)}
      </div>
    `;
    const mStyleEl = mr.querySelector(".style-hint");
    if (mStyleEl && w.styleInfo.description) {
      mStyleEl.addEventListener("click", (e) => {
        e.stopPropagation();
        showStylePopover(mStyleEl, w.styleInfo.description);
      });
    }
    mr.querySelector(".buy-link")?.addEventListener("click", (e) => e.stopPropagation());
    mr.querySelector(".basket-add-btn")?.addEventListener("click", (e) => {
      e.stopPropagation();
      dispatch({ type: "TOGGLE_AH_BASKET", wine: w });
    });
    mr.addEventListener("click", () => dispatch({ type: "OPEN_DRAWER", sku: w.sku }));
    mlist.appendChild(mr);
  }
}

function renderDrawer(vm) {
  const backdrop = $("drawer-backdrop");
  if (!appState.drawerSku) {
    backdrop.hidden = true;
    return;
  }
  chart?.hideTooltip();

  const vmPoint = vm.universe.find((u) => String(u.sku) === appState.drawerSku);
  const rawBase = appState.catalog.bySku.get(appState.drawerSku);
  const w = vmPoint || (rawBase ? resolveActivePricing(rawBase, undefined, appState.dealView) : null);
  if (!w) {
    backdrop.hidden = true;
    return;
  }

  const t = w.taste || {};
  const dImg = $("drawer-img");
  dImg.referrerPolicy = "no-referrer";
  dImg.onerror = () => {
    dImg.onerror = null;
    dImg.src = BOTTLE_PLACEHOLDER;
  };
  dImg.src = safeHttpUrl(w.image_url) || BOTTLE_PLACEHOLDER;
  dImg.alt = "";
  $("drawer-title").textContent = w.title;
  $("drawer-sub").textContent = formatOrigin(w) || "";

  let valueNote = "";
  if (vmPoint) {
    valueNote = vmPoint.inBand
      ? "Top pick for this price"
      : `${vmPoint.gap.toFixed(1)}★ below best wine at €${w.price_eur.toFixed(2)}`;
  } else if (w.match_status === "private_label") {
    valueNote = "Store own-brand (not on Vivino)";
  } else if (!isValidVolume(w)) {
    valueNote = "Not plotted (non-standard bottle size)";
  } else if (w.rating && (w.ratings_count || 0) < 100) {
    valueNote = "Not plotted (under 100 Vivino reviews)";
  } else {
    valueNote = "Not plotted on chart";
  }

  const sizeEquiv = w.is_non_standard_size
    ? ` (€${w.checkout_price_eur.toFixed(2)} for ${w.size_badge})`
    : "";
  const offerWord = w.store === "ah" ? "Bonus" : "offer";
  const priceNote =
    (w.is_next_week_preview && w.price_was_eur && w.upcoming_bonus
      ? `€${w.price_eur.toFixed(2)} from ${formatShortWeekday(w.upcoming_bonus.start_date)} (regular €${w.price_was_eur.toFixed(2)})`
      : w.price_was_eur
        ? w.is_online_only_offer
          ? `€${w.price_eur.toFixed(2)} (was €${w.price_was_eur.toFixed(2)}, online only)`
          : `€${w.price_eur.toFixed(2)} (was €${w.price_was_eur.toFixed(2)}, ${offerWord})`
        : w.is_multibuy && w.multibuy_desc
          ? `€${w.price_eur.toFixed(2)} single bottle · Multi-buy: ${w.multibuy_desc}${w.multibuy_effective_unit_eur ? ` (€${w.multibuy_effective_unit_eur.toFixed(2)} each)` : ""}`
          : w.card_price_eur
            ? `€${w.price_eur.toFixed(2)} (€${w.card_price_eur.toFixed(2)} with Gall card)`
            : w.upcoming_bonus
              ? `€${w.price_eur.toFixed(2)} (€${w.upcoming_bonus.price_eur.toFixed(2)} from ${formatShortWeekday(w.upcoming_bonus.start_date)})`
              : `€${w.price_eur.toFixed(2)}`) + (w.is_non_standard_size ? ` per 750 ml${sizeEquiv}` : "");

  const cleanSize = formatVolume(w.volume_ml, isBoxContainer(w), w.size);
  const storeLine =
    w.otherStores && w.otherStores.length
      ? `${formatStore(w)} €${w.price_eur.toFixed(2)} · Also at ${w.otherStores
          .map((o) => `${getStoreMeta(o.store).label} €${o.price_eur.toFixed(2)}`)
          .join(", ")}`
      : formatStore(w);

  const kvRows = [
    ["Vivino rating", w.rating ? `${w.rating.toFixed(1)}★ (${formatReviews(w.ratings_count)})` : "Not on Vivino"],
    ["Price", priceNote],
    ["Value", valueNote],
    ["Store", storeLine],
    ["Bottle size", cleanSize],
  ];
  if (w.vivino_name && w.vivino_name.toLowerCase() !== (w.title || "").toLowerCase()) {
    kvRows.push(["Vivino name", w.vivino_name]);
  }
  if (Array.isArray(w.grapes) && w.grapes.length) {
    kvRows.push(["Grapes", w.grapes.join(", ")]);
  }

  $("drawer-kv").innerHTML = kvRows
    .map(([k, v]) => `<div class="kv-row"><span class="kv-label">${escapeHtml(k)}</span><span class="kv-val">${escapeHtml(v)}</span></div>`)
    .join("");

  const meters = [
    ["Light", "Full", t.intensity],
    ["Dry", "Sweet", t.sweetness],
    ["Smooth", "Bitter (tannic)", t.tannin],
    ["Soft", "Sharp (acidity)", t.acidity],
    ["Gentle", "Fizzy", t.fizziness],
  ].filter(([, , val]) => val != null);

  const metersWrap = $("drawer-meters");
  if (meters.length) {
    metersWrap.hidden = false;
    metersWrap.innerHTML =
      `<div class="meters-heading">Taste (from Vivino)</div>` +
      meters
        .map(([low, high, val]) => {
          const pct = Math.max(8, Math.min(92, Math.round(((val - 1) / 4) * 100)));
          return `<div class="meter-row">
            <span class="meter-pole">${escapeHtml(low)}</span>
            <div class="meter-track"><span class="meter-marker" style="left:${pct}%"></span></div>
            <span class="meter-pole meter-pole-right">${escapeHtml(high)}</span>
          </div>`;
        })
        .join("");
  } else {
    metersWrap.hidden = true;
  }

  const buyLink = $("drawer-buy-link");
  const sm = getStoreMeta(w.store);
  const safeBuy = safeHttpUrl(w.buy_url);
  const isHamersma = Boolean(safeBuy && safeBuy.includes("degrotehamersma.nl"));
  buyLink.href = safeBuy || "#";
  buyLink.textContent = isHamersma
    ? "Read review on Hamersma ↗"
    : w.app_only
      ? `Open in ${sm.label} app ↗`
      : w.store === "gall" && w.ah_sku
        ? "Open on Albert Heijn ↗"
        : `Open on ${sm.label} ↗`;
  buyLink.hidden = !safeBuy;

  const vivLink = $("drawer-vivino-link");
  const safeViv = safeHttpUrl(w.vivino_url || (w.vivino_wine_id ? `https://www.vivino.com/w/${w.vivino_wine_id}` : null));
  vivLink.href = safeViv || "#";
  vivLink.hidden = !safeViv;

  backdrop.hidden = false;
}

function renderSearchResults() {
  const input = $("aisle-search");
  const resultsBox = $("search-results");
  if (!input || !resultsBox) return;
  const hits = searchAllWines(appState.catalog.wines, input.value);
  if (!hits.length) {
    resultsBox.hidden = true;
    resultsBox.innerHTML = "";
    return;
  }
  resultsBox.innerHTML = "";
  for (const rawW of hits) {
    const w = resolveActivePricing(rawW, undefined, appState.dealView);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "search-item";
    const ratingTxt =
      w.match_status === "matched" && w.rating
        ? `${w.rating.toFixed(1)}★ (${formatReviewsShort(w.ratings_count)})`
        : w.match_status === "private_label"
          ? "Store brand"
          : "Not on Vivino";
    const priceDisplay = w.is_non_standard_size
      ? `€${w.checkout_price_eur.toFixed(2)} (€${w.price_eur.toFixed(2)}/750 ml)`
      : `€${w.price_eur.toFixed(2)}`;
    btn.innerHTML = `
      <div>
        <div class="search-item-title">${escapeHtml(w.title)}</div>
        <div class="search-item-sub">${escapeHtml(formatStore(w))} · ${escapeHtml(formatVolume(w.volume_ml, isBoxContainer(w), w.size))}</div>
      </div>
      <div class="search-item-right">
        <div>${escapeHtml(priceDisplay)}</div>
        <div class="search-item-sub">${escapeHtml(ratingTxt)}</div>
      </div>
    `;
    btn.addEventListener("click", () => {
      resultsBox.hidden = true;
      input.value = w.title;
      dispatch({ type: "SELECT_SEARCH_BOTTLE", bottle: rawW });
    });
    resultsBox.appendChild(btn);
  }
  resultsBox.hidden = false;
}

function render() {
  document.body.dataset.wineType = appState.wineType;
  const vm = computeViewModel(appState);
  lastVm = vm;

  const structureKey = getStructureKey(appState);
  const needsFullChart = structureKey !== lastStructureKey;

  renderTypeNav(vm);
  renderStyleChips(vm);
  renderStoreDropdown(vm);
  renderPresetsAndControls(vm);
  renderSortHeaders();
  renderLegendAndTakeaway(vm);

  const rangeTxt = formatPriceRange(vm);
  const nRows = vm.tableRows.length;
  const countNoun =
    appState.dealView === "next_week"
      ? (nRows === 1 ? "next-week offer" : "next-week offers")
      : appState.dealView === "on_offer"
        ? (nRows === 1 ? "top pick on offer" : "top picks on offer")
        : (nRows === 1 ? "top pick" : "top picks");
  $("window-count").innerHTML = `<strong>${nRows}</strong> ${escapeHtml(countNoun)} · <strong>${escapeHtml(rangeTxt)}</strong>`;

  if (needsFullChart) {
    lastStructureKey = structureKey;
    chart.renderFull(vm, appState);
  } else {
    chart.updateVisuals(appState, vm);
  }

  renderSearchBanner(vm);
  renderTableAndMobile(vm);
  renderBasketDock();
  renderDrawer(vm);
}

function wireEvents() {
  $("store-dropdown-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    dispatch({ type: "SET_DROPDOWN_OPEN", open: !appState.dropdownOpen });
  });

  // Never let clicks inside the dropdown panel bubble up to the outside-click closer
  $("store-dropdown-panel").addEventListener("click", (e) => {
    e.stopPropagation();
  });

  for (const btn of document.querySelectorAll("#deal-group .deal-btn")) {
    btn.addEventListener("click", () => {
      dispatch({ type: "SET_DEAL_VIEW", dealView: btn.dataset.deal });
    });
  }

  $("next-week-exit-btn").addEventListener("click", () => {
    dispatch({ type: "SET_DEAL_VIEW", dealView: "all" });
  });

  $("basket-clear-btn").addEventListener("click", () => dispatch({ type: "CLEAR_AH_BASKET" }));

  const applyManualInputs = (changedWhich) => {
    const maxCap = lastVm?.maxUniversePrice || 100;
    const minStr = $("min-price-input").value.trim();
    const maxStr = $("max-price-input").value.trim();
    const rawMin = minStr === "" ? null : Number(minStr);
    const rawMax = maxStr === "" ? null : Number(maxStr);
    if ((rawMin !== null && !Number.isFinite(rawMin)) || (rawMax !== null && !Number.isFinite(rawMax))) {
      return;
    }
    const nextMin =
      rawMin === null || rawMin <= LOG_MIN_PRICE + 0.6
        ? null
        : Math.min(maxCap - 1, Math.max(LOG_MIN_PRICE, rawMin));
    const nextMax =
      rawMax === null || rawMax >= maxCap - 0.5
        ? null
        : Math.max(LOG_MIN_PRICE + 1, Math.min(maxCap, rawMax));
    dispatch({
      type: "SET_PRICE_CUSTOM",
      min: nextMin,
      max: nextMax,
      changedWhich,
    });
  };
  $("min-price-input").addEventListener("change", () => applyManualInputs("min"));
  $("max-price-input").addEventListener("change", () => applyManualInputs("max"));

  $("sort-rating").addEventListener("click", () => dispatch({ type: "SET_SORT", sortBy: "rating" }));
  $("sort-price").addEventListener("click", () => dispatch({ type: "SET_SORT", sortBy: "price" }));

  $("reset-range-btn").addEventListener("click", () => {
    const action = $("reset-range-btn").dataset.action;
    if (action === "stores") {
      dispatch({ type: "SELECT_SUPERMARKETS" });
    } else {
      dispatch({ type: "RESET_PRICE_AND_DEAL" });
    }
  });

  $("clear-pin-btn").addEventListener("click", () => {
    $("aisle-search").value = "";
    dispatch({ type: "CLEAR_SEARCH_BOTTLE" });
  });

  $("drawer-close").addEventListener("click", () => dispatch({ type: "CLOSE_DRAWER" }));
  $("drawer-backdrop").addEventListener("click", (e) => {
    if (e.target === $("drawer-backdrop")) dispatch({ type: "CLOSE_DRAWER" });
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideStylePopover();
      if (appState.dropdownOpen) dispatch({ type: "SET_DROPDOWN_OPEN", open: false });
      if (appState.drawerSku) dispatch({ type: "CLOSE_DRAWER" });
    }
  });

  window.addEventListener("scroll", () => {
    chart?.hideTooltip();
    hideStylePopover();
  }, { passive: true });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search-wrap")) $("search-results").hidden = true;
    if (appState.dropdownOpen && !e.target.closest("#store-picker")) {
      dispatch({ type: "SET_DROPDOWN_OPEN", open: false });
    }
    if (!e.target.closest(".style-hint") && !e.target.closest(".style-chip")) hideStylePopover();
  });

  const input = $("aisle-search");
  input.addEventListener("focus", () => {
    ensureExtraWinesLoaded();
  });
  input.addEventListener("input", renderSearchResults);

  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      lastStructureKey = "";
      render();
    }, 120);
  });
}

async function init() {
  chart = createBandChart({
    svg: $("band-svg"),
    tooltip: $("chart-tooltip"),
    onWindowLive: (nextMin, nextMax) => {
      dispatch({ type: "SET_PRICE_CUSTOM", min: nextMin, max: nextMax });
    },
    onHoverSku: (sku) => dispatch({ type: "SET_HOVERED_SKU", sku }),
    onSelectSku: (sku) => dispatch({ type: "OPEN_DRAWER", sku }),
  });
  wireEvents();

  const [frontierRes, summaryRes] = await Promise.all([
    fetch("./data/wines-frontier.json").catch(() => null),
    fetch("./data/summary.json").catch(() => null),
  ]);
  const summary = summaryRes && summaryRes.ok ? await summaryRes.json() : null;

  if (frontierRes && frontierRes.ok) {
    const frontierJson = await frontierRes.json();
    dispatch({
      type: "CATALOG_MERGED",
      wines: frontierJson.wines || [],
      summary,
      superLoaded: false,
    });

    // Tier 2: load remaining below-frontier + unmatched supermarket bottles silently after first paint
    fetch("./data/wines-supermarkets.json")
      .then((res) => (res.ok ? res.json() : { wines: [] }))
      .then((data) => {
        dispatch({ type: "CATALOG_MERGED", wines: data.wines || [], superLoaded: true });
      })
      .catch(() => {
        dispatch({ type: "CATALOG_MERGED", wines: [], superLoaded: true });
      });
  } else {
    const winesRes = await fetch("./data/wines.json");
    const winesJson = await winesRes.json();
    dispatch({
      type: "CATALOG_MERGED",
      wines: winesJson.wines || [],
      summary,
      superLoaded: true,
    });
  }
}

init().catch((err) => {
  console.error(err);
  $("empty-state").hidden = false;
  $("empty-msg").textContent = `Could not load wine catalogue: ${err.message}`;
});
