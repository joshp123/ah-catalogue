/**
 * Main UI controller for Beerculator (multi-store, NL + UK).
 * Built on Albert Wine's clean layout and interaction model:
 * - Additive top tabs (Beer, Cider & radler, 0.0)
 * - Multi-select Style checkboxes (classic beer styles ON by default; Fruit & pastry opt-in)
 * - Country-aware grouped Stores dropdown, persisted per country in localStorage
 * - Unified control bar matching Albert Wine (presets, inner-well €/£ range picker, Bonus this/next week)
 * - ?uk=1 flag unlocks NL/UK switch and opens directly in UK when ?uk=1 is in the URL
 * - Safe DOM node construction (no raw retailer HTML interpolation)
 */

import {
  BEER_TABS,
  DEFAULT_TAB_IDS,
  STORE_GROUPS,
  STYLE_DEFS,
  computeViewModel,
  findBetterAlternative,
  formatReviews,
  formatReviewsShort,
  formatShortWeekday,
  getAllStyleKeysForTabs,
  getAxisMeta,
  getCurrencySymbol,
  getDefaultStoreIds,
  getDefaultStyleKeys,
  getDefaultStyleKeysForTabs,
  getStoreMeta,
  getStoresForCountry,
  resolvePackPricing,
  safeHttpUrl,
  searchAllBeers,
  styleKey,
} from "./core.js";
import { createBandChart } from "./chart.js";

const STORES_STORAGE_PREFIX = "beerculator.stores.v1";
const UK_FLAG_STORAGE_KEY = "beerculator.uk_flag.v1";

const BOTTLE_PLACEHOLDER =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 48"><path d="M12 2h4v8l4 6v28a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V16l4-6V2z" fill="#cbbba8"/></svg>'
  );

function storageKeyForCountry(country) {
  return country === "nl" ? STORES_STORAGE_PREFIX : `${STORES_STORAGE_PREFIX}.${country}`;
}

function loadSavedStores(country = "nl") {
  const countryStoreIds = getStoresForCountry(country).map((s) => s.id);
  const defaults = getDefaultStoreIds(country);
  try {
    const raw = window.localStorage.getItem(storageKeyForCountry(country));
    if (!raw) return new Set(defaults);
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set(defaults);
    const valid = parsed.filter((id) => countryStoreIds.includes(id));
    return valid.length ? new Set(valid) : new Set(defaults);
  } catch {
    return new Set(defaults);
  }
}

function saveStores(country, storeSet) {
  try {
    window.localStorage.setItem(storageKeyForCountry(country), JSON.stringify([...storeSet]));
  } catch {
    // Ignore private-mode storage errors
  }
}

function resolveInitialCountryAndFlag() {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("uk") === "1") {
      window.localStorage.setItem(UK_FLAG_STORAGE_KEY, "1");
      return { ukEnabled: true, country: "gb" };
    }
    if (params.get("uk") === "0") {
      window.localStorage.removeItem(UK_FLAG_STORAGE_KEY);
      return { ukEnabled: false, country: "nl" };
    }
    const ukEnabled = window.localStorage.getItem(UK_FLAG_STORAGE_KEY) === "1";
    const cParam = params.get("country");
    const country = ukEnabled && cParam === "gb" ? "gb" : "nl";
    return { ukEnabled, country };
  } catch {
    return { ukEnabled: false, country: "nl" };
  }
}

const initCfg = resolveInitialCountryAndFlag();
const initMeta = getAxisMeta("ppl", initCfg.country);
const state = {
  country: initCfg.country,
  ukEnabled: initCfg.ukEnabled,
  tabs: new Set(DEFAULT_TAB_IDS),
  axis: "ppl",
  selectedStyles: getDefaultStyleKeys(),
  stores: loadSavedStores(initCfg.country),
  bonusFilter: "all", // "all" | "this_week" | "next_week"
  minPrice: initMeta.defaultMin,
  maxPrice: initMeta.defaultMax,
  sortBy: "rating",
  hoveredBid: null,
  selectedBid: null,
  pinnedBid: null,
};

let allBeers = [];
let countryNotice = "";
let lastVm = null;
let chart = null;

const $ = (id) => document.getElementById(id);

function isMobileViewport() {
  return window.innerWidth <= 700;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function makeBottleImg(url, altText = "") {
  const img = document.createElement("img");
  img.className = "bottle-img";
  img.width = 28;
  img.height = 46;
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.alt = altText;
  const safe = safeHttpUrl(url);
  img.src = safe || BOTTLE_PLACEHOLDER;
  img.addEventListener("error", () => {
    if (img.src !== BOTTLE_PLACEHOLDER) img.src = BOTTLE_PLACEHOLDER;
  });
  return img;
}

function makeStoreDot(color) {
  const dot = el("span", "store-dot");
  dot.style.background = color;
  return dot;
}

function setDropdownOpen(which, open) {
  const isStyle = which === "style";
  const panel = $(isStyle ? "style-dropdown-panel" : "store-dropdown-panel");
  const btn = $(isStyle ? "style-dropdown-btn" : "store-dropdown-btn");
  const other = isStyle ? "store" : "style";

  if (open) {
    const otherPanel = $(other === "style" ? "style-dropdown-panel" : "store-dropdown-panel");
    const otherBtn = $(other === "style" ? "style-dropdown-btn" : "store-dropdown-btn");
    otherPanel.hidden = true;
    otherBtn.setAttribute("aria-expanded", "false");
  }

  panel.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));

  const anyOpen = !$("style-dropdown-panel").hidden || !$("store-dropdown-panel").hidden;
  $("sheet-scrim").hidden = !(anyOpen && isMobileViewport());
}

function closeAllDropdowns({ restoreFocus = false } = {}) {
  const styleWasOpen = !$("style-dropdown-panel").hidden;
  const storeWasOpen = !$("store-dropdown-panel").hidden;
  $("style-dropdown-panel").hidden = true;
  $("store-dropdown-panel").hidden = true;
  $("style-dropdown-btn").setAttribute("aria-expanded", "false");
  $("store-dropdown-btn").setAttribute("aria-expanded", "false");
  $("sheet-scrim").hidden = true;
  if (restoreFocus) {
    if (styleWasOpen) $("style-dropdown-btn").focus();
    else if (storeWasOpen) $("store-dropdown-btn").focus();
  }
}

function ensureAtLeastOneActiveStyle() {
  const activeKeys = getAllStyleKeysForTabs(state.tabs);
  const hasAny = activeKeys.some((k) => state.selectedStyles.has(k));
  if (!hasAny) {
    for (const k of getDefaultStyleKeysForTabs(state.tabs)) {
      state.selectedStyles.add(k);
    }
  }
}

function renderCountrySwitch() {
  const wrap = $("country-switch");
  if (!wrap) return;
  wrap.hidden = !state.ukEnabled;
  for (const btn of wrap.querySelectorAll(".country-btn")) {
    const active = btn.dataset.country === state.country;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
  document.title =
    state.country === "gb"
      ? "Beerculator UK | Best-Value UK Supermarket Beers on Untappd"
      : "Beerculator | Best-Value Dutch Beers on Untappd";
}

function renderTypeNav(vm) {
  const nav = $("type-nav");
  nav.textContent = "";
  for (const t of BEER_TABS) {
    const active = state.tabs.has(t.id);
    const btn = el("button", `type-btn${active ? " active" : ""}`);
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(active));
    const dot = el("span", "tab-dot");
    dot.style.background = t.dotColor;
    btn.append(dot, el("span", "", t.label), el("span", "type-count", vm.tabCounts[t.id] || 0));
    btn.addEventListener("click", () => {
      if (state.tabs.has(t.id)) {
        if (state.tabs.size <= 1) return;
        state.tabs.delete(t.id);
      } else {
        state.tabs.add(t.id);
        const tabKeys = (STYLE_DEFS[t.id] || []).map((d) => styleKey(t.id, d.id));
        if (!tabKeys.some((k) => state.selectedStyles.has(k))) {
          for (const d of STYLE_DEFS[t.id] || []) {
            if (d.defaultOn) state.selectedStyles.add(styleKey(t.id, d.id));
          }
        }
      }
      ensureAtLeastOneActiveStyle();
      state.pinnedBid = null;
      if (state.tabs.has("na") && state.axis === "ppu") {
        state.axis = "ppl";
        const nm = getAxisMeta("ppl", state.country);
        state.minPrice = nm.defaultMin;
        state.maxPrice = nm.defaultMax;
      }
      render({ rebuildChart: true });
    });
    nav.appendChild(btn);
  }
}

function formatStyleTriggerLabel() {
  const activeAll = getAllStyleKeysForTabs(state.tabs);
  const activeDef = getDefaultStyleKeysForTabs(state.tabs);
  const checked = activeAll.filter((k) => state.selectedStyles.has(k));

  const isExactDefault =
    checked.length === activeDef.length && activeDef.every((k) => state.selectedStyles.has(k));
  const isAll = checked.length === activeAll.length && activeAll.length > 0;

  if (isExactDefault && state.tabs.has("beer") && !state.selectedStyles.has("beer:fruit_pastry")) {
    return { label: "Classic styles", filtered: false };
  }
  if (isAll) {
    return { label: "All styles", filtered: !isExactDefault };
  }
  if (checked.length <= 2) {
    const names = checked.map((k) => {
      const [tid, sid] = k.split(":");
      const def = (STYLE_DEFS[tid] || []).find((d) => d.id === sid);
      return def ? def.label : sid;
    });
    return { label: names.join(", ") || "Select styles", filtered: true };
  }
  return { label: `${checked.length} of ${activeAll.length} styles`, filtered: !isExactDefault };
}

function renderStyleDropdown(vm) {
  const labelEl = $("style-dropdown-label");
  const panel = $("style-dropdown-panel");
  const { label, filtered } = formatStyleTriggerLabel();
  labelEl.textContent = label;
  $("style-dropdown-btn").classList.toggle("is-filtered", filtered);

  const focusedStyleKey =
    document.activeElement?.closest?.(".style-dd-opt")?.dataset?.styleKey || null;

  panel.textContent = "";

  const sheetHead = el("div", "store-dd-sheet-head");
  sheetHead.appendChild(el("span", "store-dd-sheet-title", "Choose styles"));
  const doneBtn = el("button", "store-dd-done-btn", "Done");
  doneBtn.type = "button";
  doneBtn.addEventListener("click", () => closeAllDropdowns({ restoreFocus: true }));
  sheetHead.appendChild(doneBtn);
  panel.appendChild(sheetHead);

  const presetsRow = el("div", "store-dd-presets");
  const classicBtn = el("button", "store-dd-preset-btn", "Classic styles");
  classicBtn.type = "button";
  classicBtn.addEventListener("click", () => {
    for (const k of getAllStyleKeysForTabs(state.tabs)) state.selectedStyles.delete(k);
    for (const k of getDefaultStyleKeysForTabs(state.tabs)) state.selectedStyles.add(k);
    render({ rebuildChart: true });
  });
  const allBtn = el("button", "store-dd-preset-btn", "Select all");
  allBtn.type = "button";
  allBtn.addEventListener("click", () => {
    for (const k of getAllStyleKeysForTabs(state.tabs)) state.selectedStyles.add(k);
    render({ rebuildChart: true });
  });
  presetsRow.append(classicBtn, allBtn);
  panel.appendChild(presetsRow);

  const body = el("div", "store-dd-body");
  const activeTabList = BEER_TABS.filter((t) => state.tabs.has(t.id));
  const multiTab = activeTabList.length > 1;
  const activeAllKeys = getAllStyleKeysForTabs(state.tabs);

  for (const t of activeTabList) {
    const defs = STYLE_DEFS[t.id] || [];
    const classicDefs = defs.filter((d) => d.group !== "hype");
    const hypeDefs = defs.filter((d) => d.group === "hype");

    const appendSection = (title, sectionDefs, showHeader) => {
      if (!sectionDefs.length) return;
      const section = el("div", "store-dd-group");
      if (showHeader) {
        const head = el("div", "store-dd-group-head");
        const secKeys = sectionDefs.map((d) => styleKey(t.id, d.id));
        const allOn = secKeys.every((k) => state.selectedStyles.has(k));
        head.appendChild(el("span", "store-dd-group-title", title));
        const toggleBtn = el("button", "store-dd-group-toggle", allOn ? "None" : "All");
        toggleBtn.type = "button";
        toggleBtn.addEventListener("click", () => {
          if (allOn) {
            const remaining = activeAllKeys.filter(
              (k) => state.selectedStyles.has(k) && !secKeys.includes(k)
            );
            if (!remaining.length) return;
            for (const k of secKeys) state.selectedStyles.delete(k);
          } else {
            for (const k of secKeys) state.selectedStyles.add(k);
          }
          render({ rebuildChart: true });
        });
        head.appendChild(toggleBtn);
        section.appendChild(head);
      }

      const list = el("div", "store-dd-list");
      for (const def of sectionDefs) {
        const key = styleKey(t.id, def.id);
        const checked = state.selectedStyles.has(key);
        const count = vm.styleCounts[key] || 0;
        const row = el("label", `style-dd-opt${checked ? " is-checked" : ""}`);
        row.dataset.styleKey = key;

        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = checked;
        cb.addEventListener("change", () => {
          if (cb.checked) {
            state.selectedStyles.add(key);
          } else {
            const checkedActive = activeAllKeys.filter((k) => state.selectedStyles.has(k));
            if (checkedActive.length <= 1) {
              cb.checked = true;
              return;
            }
            state.selectedStyles.delete(key);
          }
          render({ rebuildChart: true });
        });

        const left = el("div", "style-dd-text");
        left.appendChild(el("div", "style-dd-name", def.label));
        if (def.description) {
          left.appendChild(el("div", "style-dd-desc", def.description));
        }

        row.append(cb, left, el("span", "store-dd-count", count));
        list.appendChild(row);
      }
      section.appendChild(list);
      body.appendChild(section);
    };

    appendSection(multiTab ? t.label : "Classic beer styles", classicDefs, multiTab || hypeDefs.length > 0);
    if (hypeDefs.length) {
      appendSection("Fruit & pastry (opt-in)", hypeDefs, true);
    }
  }

  panel.appendChild(body);

  if (focusedStyleKey) {
    panel.querySelector(`.style-dd-opt[data-style-key="${focusedStyleKey}"] input`)?.focus();
  }
}

function formatStoreTriggerLabel(availableStores) {
  const availableIds = availableStores.map((s) => s.id);
  const activeAvail = availableIds.filter((id) => state.stores.has(id));
  const superAvail = availableStores.filter((s) => s.group === "supermarket").map((s) => s.id);
  const allSuperOn = superAvail.length > 0 && superAvail.every((id) => state.stores.has(id));
  const extras = activeAvail.filter((id) => getStoreMeta(id).group !== "supermarket");

  if (allSuperOn && extras.length === 0) {
    return `Supermarkets (${superAvail.length})`;
  }
  if (activeAvail.length === availableIds.length && availableIds.length > 0) {
    return `All stores (${activeAvail.length})`;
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
  const availableStores = vm.availableStores;
  const availableIds = availableStores.map((s) => s.id);

  labelEl.textContent = formatStoreTriggerLabel(availableStores);
  const superIds = availableStores.filter((s) => s.group === "supermarket").map((s) => s.id);
  const isDefaultSet =
    state.stores.size === superIds.length && superIds.every((id) => state.stores.has(id));
  $("store-dropdown-btn").classList.toggle("is-filtered", !isDefaultSet);

  const focusedStoreId =
    document.activeElement?.closest?.(".store-dd-opt")?.dataset?.storeId || null;

  panel.textContent = "";

  const sheetHead = el("div", "store-dd-sheet-head");
  sheetHead.appendChild(el("span", "store-dd-sheet-title", "Choose stores"));
  const doneBtn = el("button", "store-dd-done-btn", "Done");
  doneBtn.type = "button";
  doneBtn.addEventListener("click", () => closeAllDropdowns({ restoreFocus: true }));
  sheetHead.appendChild(doneBtn);
  panel.appendChild(sheetHead);

  if (superIds.length !== availableIds.length) {
    const presetsRow = el("div", "store-dd-presets");
    const superBtn = el("button", "store-dd-preset-btn", "Supermarkets only");
    superBtn.type = "button";
    superBtn.addEventListener("click", () => {
      state.stores = new Set(superIds);
      saveStores(state.country, state.stores);
      render({ rebuildChart: true });
    });
    const allBtn = el("button", "store-dd-preset-btn", "Select all");
    allBtn.type = "button";
    allBtn.addEventListener("click", () => {
      state.stores = new Set(availableIds);
      saveStores(state.country, state.stores);
      render({ rebuildChart: true });
    });
    presetsRow.append(superBtn, allBtn);
    panel.appendChild(presetsRow);
  }

  const body = el("div", "store-dd-body");

  for (const grp of STORE_GROUPS) {
    const grpStores = availableStores.filter((s) => s.group === grp.id);
    if (!grpStores.length) continue;

    const section = el("div", "store-dd-group");
    const head = el("div", "store-dd-group-head");
    const grpAllOn = grpStores.every((s) => state.stores.has(s.id));
    head.appendChild(el("span", "store-dd-group-title", grp.label));

    const toggleBtn = el("button", "store-dd-group-toggle", grpAllOn ? "None" : "All");
    toggleBtn.type = "button";
    toggleBtn.addEventListener("click", () => {
      if (grpAllOn) {
        const remaining = [...state.stores].filter((id) => !grpStores.some((s) => s.id === id));
        if (remaining.length === 0) return;
        state.stores = new Set(remaining);
      } else {
        for (const s of grpStores) state.stores.add(s.id);
      }
      saveStores(state.country, state.stores);
      render({ rebuildChart: true });
    });
    head.appendChild(toggleBtn);
    section.appendChild(head);

    const list = el("div", "store-dd-list");
    for (const s of grpStores) {
      const checked = state.stores.has(s.id);
      const cnt = vm.storeCounts[s.id] || 0;
      const row = el("div", `store-dd-opt${checked ? " is-checked" : ""}`);
      row.dataset.storeId = s.id;

      const checkLabel = el("label", "store-dd-check");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.addEventListener("change", () => {
        if (cb.checked) {
          state.stores.add(s.id);
        } else {
          if (state.stores.size <= 1) {
            cb.checked = true;
            return;
          }
          state.stores.delete(s.id);
        }
        saveStores(state.country, state.stores);
        render({ rebuildChart: true });
      });

      checkLabel.append(cb, makeStoreDot(s.color), el("span", "store-dd-name", s.label));

      const onlyBtn = el("button", "store-dd-only", "Only");
      onlyBtn.type = "button";
      onlyBtn.setAttribute("aria-label", `Show only ${s.label}`);
      onlyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.stores = new Set([s.id]);
        saveStores(state.country, state.stores);
        render({ rebuildChart: true });
      });

      row.append(checkLabel, onlyBtn, el("span", "store-dd-count", cnt));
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

function renderLegendAndTakeaway(vm) {
  const legend = $("chart-legend");
  legend.textContent = "";
  const multiStore = state.stores.size > 1;
  const offerWord = state.country === "gb" ? "Offers" : "Bonus";

  const addItem = (swatchEl, labelTxt, extraClass = "") => {
    const item = el("span", `lg-item${extraClass ? ` ${extraClass}` : ""}`);
    if (swatchEl) item.appendChild(swatchEl);
    item.appendChild(el("span", "", labelTxt));
    legend.appendChild(item);
  };

  addItem(el("span", "lg-band"), "Best-value band");

  if (multiStore) {
    const activeEntries = vm.countryStores
      .filter((s) => state.stores.has(s.id) && (vm.storeSelectionCounts[s.id] || 0) > 0)
      .sort((a, b) => (vm.storeSelectionCounts[b.id] || 0) - (vm.storeSelectionCounts[a.id] || 0));
    const shown = activeEntries.slice(0, 8);
    for (const s of shown) {
      const dot = el("span", "lg-store-dot");
      dot.style.background = s.color;
      addItem(dot, `${s.shortLabel} (${vm.storeSelectionCounts[s.id]})`);
    }
    if (activeEntries.length > shown.length) {
      addItem(null, `+${activeEntries.length - shown.length} more`);
    }
    addItem(el("span", "lg-dot-bonus-ring"), offerWord);
  } else {
    addItem(el("span", "lg-dot-solid"), `In range (${vm.tableRows.length})`);
    addItem(el("span", "lg-dot-bonus"), offerWord);
    addItem(el("span", "lg-dot-hollow"), "Other prices", "lg-item-secondary");
    addItem(el("span", "lg-dot-below"), "Below band", "lg-item-secondary");
  }

  if (state.pinnedBid && vm.points.some((p) => p.b.bid === state.pinnedBid)) {
    addItem(el("span", "lg-dot-pinned"), "Searched beer");
  }

  const takeaway = $("chart-takeaway");
  if (multiStore && vm.storeBestInWindow.size > 0) {
    const winners = [...vm.storeBestInWindow.entries()]
      .sort((a, b) => b[1].y - a[1].y || a[1].x - b[1].x)
      .slice(0, 3)
      .map(([sid, p]) => `${getStoreMeta(sid).shortLabel} ${p.y.toFixed(2)}★ (${vm.meta.fmt(p.x)}${vm.meta.suffix})`);
    takeaway.textContent = `Best: ${winners.join(" · ")}`;
  } else if (vm.frontier.length >= 2) {
    const top = vm.frontier[vm.frontier.length - 1];
    const knee = vm.frontier.find((f) => f.y >= top.y - 0.15) || top;
    takeaway.textContent = `${vm.points.length} matched · hits ${knee.y.toFixed(2)}★ at ${vm.meta.fmt(knee.x)}${vm.meta.suffix}`;
  } else {
    takeaway.textContent = `${vm.points.length} matched`;
  }
}

function renderPresetsAndInputs(vm) {
  const wrap = $("preset-group");
  wrap.textContent = "";
  const curMax = Math.min(state.maxPrice, vm.maxDom);
  for (const p of vm.meta.presets) {
    const pMax = p.max >= 90 ? vm.maxDom : p.max;
    const isAct = Math.abs(state.minPrice - p.min) < 0.04 && Math.abs(curMax - pMax) < 0.08;
    const btn = el("button", `preset-btn${isAct ? " active" : ""}`, p.label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      state.minPrice = p.min;
      state.maxPrice = pMax;
      render({ rebuildChart: false });
    });
    wrap.appendChild(btn);
  }

  $("min-currency-prefix").textContent = vm.symbol;
  $("max-currency-prefix").textContent = vm.symbol;
  $("bonus-this-week-label").textContent = state.country === "gb" ? "Offers" : "Bonus (this week)";

  const minIn = $("min-price-input");
  const maxIn = $("max-price-input");
  minIn.step = vm.meta.step;
  maxIn.step = vm.meta.step;
  if (document.activeElement !== minIn) minIn.value = vm.ax === "ppu" ? state.minPrice.toFixed(2) : state.minPrice.toFixed(1);
  if (document.activeElement !== maxIn) maxIn.value = vm.ax === "ppu" ? curMax.toFixed(2) : curMax.toFixed(1);

  for (const btn of document.querySelectorAll("#bonus-group .seg-btn")) {
    const active = btn.dataset.bonus === state.bonusFilter;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
  const nwBtn = $("bonus-next-week");
  if (nwBtn) {
    nwBtn.hidden = vm.nextWeekCount === 0 && state.bonusFilter !== "next_week";
  }

  const nwBanner = $("next-week-banner");
  if (state.bonusFilter === "next_week") {
    const fromTxt = vm.nextWeekStart ? ` starting ${formatShortWeekday(vm.nextWeekStart)} (${vm.nextWeekStart})` : "";
    $("next-week-banner-text").textContent = `Previewing next week's offers${fromTxt}. Prices shown are upcoming bonus prices.`;
    nwBanner.hidden = false;
  } else {
    nwBanner.hidden = true;
  }
}

function dealPillInfo(bp) {
  const pct = Math.round((1 - bp.price_eur / bp.price_was_eur) * 100);
  if (bp.is_next_week_offer) {
    return { cls: "bonus-pill bonus-pill-online", txt: `NEXT WK −${pct}%` };
  }
  if (bp.store === "ah") {
    return {
      cls: bp.is_online_only ? "bonus-pill bonus-pill-online" : "bonus-pill",
      txt: bp.is_online_only ? `ONLINE −${pct}%` : `BONUS −${pct}%`,
    };
  }
  if (bp.discount_desc && /clubcard|nectar|lidl plus/i.test(bp.discount_desc)) {
    const tag = /clubcard/i.test(bp.discount_desc) ? "CLUBCARD" : /nectar/i.test(bp.discount_desc) ? "NECTAR" : "LIDL+";
    return { cls: "bonus-pill", txt: pct >= 5 ? `${tag} −${pct}%` : tag };
  }
  return {
    cls: "bonus-pill",
    txt: pct >= 5 ? `DEAL −${pct}%` : "OFFER",
  };
}

function appendPackBlock(td, bp, sym) {
  const line = el("div", "price-line");
  if (bp.price_was_eur) {
    line.appendChild(el("span", "price-was", `${sym}${bp.price_was_eur.toFixed(2)}`));
  }
  line.appendChild(el("span", "price-main", `${sym}${bp.price_eur.toFixed(2)}`));

  const sub = el("div", "price-sub");
  sub.appendChild(el("span", "pack-size", bp.pack_label));
  if (bp.price_was_eur) {
    const pill = dealPillInfo(bp);
    sub.appendChild(el("span", pill.cls, pill.txt));
  } else if (bp.upcoming_bonus) {
    sub.appendChild(
      el("span", "", `· ${sym}${bp.upcoming_bonus.price_eur.toFixed(2)} from ${formatShortWeekday(bp.upcoming_bonus.start_date)}`)
    );
  } else if (bp.multibuy) {
    sub.appendChild(el("span", "", `· ${bp.multibuy.discount_desc}`));
  }
  td.append(line, sub);
}

function appendMobilePack(wrap, bp, sym) {
  wrap.appendChild(el("span", "pack-size", bp.pack_label));
  if (bp.price_was_eur) {
    const pill = dealPillInfo(bp);
    wrap.append(
      el("span", "price-was", `${sym}${bp.price_was_eur.toFixed(2)}`),
      el("span", "price-main", `${sym}${bp.price_eur.toFixed(2)}`),
      el("span", pill.cls, pill.txt)
    );
  } else {
    wrap.appendChild(el("span", "price-main", `${sym}${bp.price_eur.toFixed(2)}`));
    if (bp.upcoming_bonus) {
      wrap.appendChild(
        el("span", "pack-size", `· ${sym}${bp.upcoming_bonus.price_eur.toFixed(2)} from ${formatShortWeekday(bp.upcoming_bonus.start_date)}`)
      );
    } else if (bp.multibuy) {
      wrap.appendChild(el("span", "pack-size", `· ${bp.multibuy.discount_desc}`));
    }
  }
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
  subEl.textContent = "";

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
      subEl.append(document.createTextNode("In the band instead: "));
      const btn = el("button", "inline-link-btn", better.b.display_name);
      btn.type = "button";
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
  const sym = vm.symbol;

  tbody.textContent = "";
  mlist.textContent = "";

  const rBtn = $("sort-rating");
  const pBtn = $("sort-price");
  const mrBtn = $("mobile-sort-rating");
  const mpBtn = $("mobile-sort-price");
  for (const btn of [rBtn, mrBtn]) {
    if (!btn) continue;
    btn.classList.toggle("is-active", state.sortBy === "rating");
    btn.textContent = state.sortBy === "rating" ? "Untappd ↓" : "Untappd";
  }
  for (const btn of [pBtn, mpBtn]) {
    if (!btn) continue;
    btn.classList.toggle("is-active", state.sortBy === "price");
    btn.textContent = state.sortBy === "price" ? `${vm.meta.colLabel} ↑` : vm.meta.colLabel;
  }

  const mc = $("mobile-list-count");
  if (mc) {
    const curMax = Math.min(state.maxPrice, vm.maxDom);
    mc.textContent = "";
    mc.append(
      el("strong", "", vm.tableRows.length),
      document.createTextNode(` in band · ${vm.meta.fmt(state.minPrice)}–${vm.meta.fmt(curMax)}`)
    );
  }

  if (!vm.tableRows.length) {
    tableEl.hidden = true;
    mlist.hidden = true;
    empty.hidden = false;
    $("empty-msg").textContent =
      countryNotice ||
      (state.bonusFilter === "this_week"
        ? "No best-value beers in this price range are on offer today."
        : state.bonusFilter === "next_week"
          ? "No best-value beers in this price range have next week's offers yet."
          : "No best-value beers sit in this price range.");
    return;
  }

  tableEl.hidden = false;
  mlist.hidden = false;
  empty.hidden = true;

  for (const p of vm.tableRows) {
    const { b, bp, storeCount } = p;
    const sm = getStoreMeta(bp.store);
    const hlClass = state.selectedBid === b.bid ? "is-selected" : state.hoveredBid === b.bid ? "is-highlighted" : "";
    const abvTxt = b.abv != null ? ` · ${b.abv.toFixed(1)}%` : "";

    const tr = el("tr", hlClass);
    tr.dataset.bid = String(b.bid);

    const tdBeer = document.createElement("td");
    const beerId = el("div", "beer-id");
    const info = document.createElement("div");
    info.style.minWidth = "0";
    info.append(el("div", "beer-name", b.display_name), el("div", "beer-sub", `${b.style}${abvTxt}`));
    beerId.append(makeBottleImg(b.image_url, b.display_name), info);
    tdBeer.appendChild(beerId);

    const tdStore = document.createElement("td");
    const storeCell = el("div", "store-cell");
    storeCell.append(makeStoreDot(sm.color), el("span", "", sm.shortLabel));
    tdStore.appendChild(storeCell);
    if (storeCount > 1) {
      tdStore.appendChild(el("div", "store-more", `+${storeCount - 1} more`));
    }

    const tdRating = el("td", "num");
    const rMain = el("div", "rating-main", b.rating.toFixed(2));
    rMain.appendChild(el("span", "rating-star", "★"));
    tdRating.append(rMain, el("div", "rating-sub", formatReviews(b.ratings_count)));

    const tdMetric = el("td", "num");
    tdMetric.appendChild(el("div", "metric-main", `${vm.meta.fmt(p.x)}${vm.meta.suffix}`));

    const tdPack = el("td", "num");
    appendPackBlock(tdPack, bp, sym);

    const tdBuy = el("td", "num");
    if (bp.url) {
      const a = el("a", "buy-link", `Open ${sm.shortLabel} ↗`);
      a.href = bp.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.addEventListener("click", (e) => e.stopPropagation());
      tdBuy.appendChild(a);
    }

    tr.append(tdBeer, tdStore, tdRating, tdMetric, tdPack, tdBuy);
    tr.addEventListener("pointerenter", (ev) => { if (ev.pointerType === "mouse") setHoveredBid(b.bid); });
    tr.addEventListener("pointerleave", (ev) => { if (ev.pointerType === "mouse") setHoveredBid(null); });
    tr.addEventListener("click", () => openDrawer(b, vm));
    tbody.appendChild(tr);

    const mr = el("article", `m-row${hlClass ? ` ${hlClass}` : ""}`);
    mr.dataset.bid = String(b.bid);

    const mImg = makeBottleImg(b.image_url, b.display_name);
    const mTitleWrap = document.createElement("div");
    mTitleWrap.style.minWidth = "0";
    mTitleWrap.append(
      el("div", "beer-name", b.display_name),
      el("div", "beer-sub", `${b.style}${abvTxt}`)
    );

    const mRight = el("div", "m-right");
    const mrRating = el("div", "rating-main", b.rating.toFixed(2));
    mrRating.appendChild(el("span", "rating-star", "★"));
    mRight.append(mrRating, el("div", "rating-sub", `${vm.meta.fmt(p.x)}${vm.meta.suffix}`));

    const mMeta = el("div", "m-meta");
    const mStore = el("span", "m-store");
    mStore.append(makeStoreDot(sm.color), el("span", "", `${sm.shortLabel}${storeCount > 1 ? ` +${storeCount - 1}` : ""}`));
    mMeta.append(mStore, el("span", "m-reviews", `· ${formatReviewsShort(b.ratings_count)}`));

    const mFoot = el("div", "m-foot");
    const mPriceWrap = el("div", "m-price-wrap");
    appendMobilePack(mPriceWrap, bp, sym);
    mFoot.appendChild(mPriceWrap);
    if (bp.url) {
      const ma = el("a", "buy-link", `${sm.shortLabel} ↗`);
      ma.href = bp.url;
      ma.target = "_blank";
      ma.rel = "noopener noreferrer";
      ma.addEventListener("click", (e) => e.stopPropagation());
      mFoot.appendChild(ma);
    }

    mr.append(mImg, mTitleWrap, mRight, mMeta, mFoot);
    mr.addEventListener("click", () => openDrawer(b, vm));
    mlist.appendChild(mr);
  }
}

function openDrawer(b, vm) {
  state.selectedBid = b.bid;
  const pt = vm.points.find((x) => x.b.bid === b.bid);
  const metricKey = vm.ax === "ppu" ? "eur_per_unit" : "eur_per_litre";
  const previewNextWeek = state.bonusFilter === "next_week";
  const sym = vm.symbol;

  const allResolved = (b.packs || [])
    .map((pk) => resolvePackPricing(pk, b.abv, vm.todayNl, { previewNextWeek }))
    .filter((pk) => pk[metricKey] != null && pk[metricKey] > 0)
    .sort((a, c) => a[metricKey] - c[metricKey] || a.price_eur - c.price_eur);

  const activeResolved = allResolved.filter((pk) => state.stores.has(pk.store));
  const otherResolved = allResolved.filter((pk) => !state.stores.has(pk.store));
  const displayPacks = [...activeResolved, ...otherResolved];
  const best = activeResolved[0] || allResolved[0] || resolvePackPricing(b.packs[0], b.abv, vm.todayNl);
  const bestStore = getStoreMeta(best.store);

  const img = $("drawer-img");
  img.src = safeHttpUrl(b.image_url) || BOTTLE_PLACEHOLDER;
  img.alt = b.display_name;
  $("drawer-title").textContent = b.display_name;
  $("drawer-sub").textContent = `${b.brewery} · ${b.style}`;

  const kvWrap = $("drawer-kv");
  kvWrap.textContent = "";
  const abvVal = b.abv != null ? `${b.abv.toFixed(1)}%${b.ibu ? ` · ${b.ibu} IBU` : ""}` : "—";
  const kvRows = [
    ["Untappd", `${b.rating.toFixed(2)}★ (${formatReviews(b.ratings_count)})`],
    ["ABV", abvVal],
    [vm.meta.title, best[metricKey] != null ? `${vm.meta.fmt(best[metricKey])}${vm.meta.suffix} (${bestStore.shortLabel})` : "—"],
    ["Value band", pt ? (pt.inBand ? "Inside best-value band" : `${pt.gap.toFixed(2)}★ below frontier`) : "—"],
  ];
  for (const [k, v] of kvRows) {
    const row = el("div", "kv-row");
    row.append(el("span", "kv-label", k), el("span", "kv-val", v));
    kvWrap.appendChild(row);
  }

  $("drawer-packs-heading").textContent =
    otherResolved.length > 0 && activeResolved.length > 0
      ? "Packs in your stores (and other stores below)"
      : "All packs across stores";

  $("drawer-col-metric").textContent = vm.meta.colLabel;
  const tbody = $("drawer-packs");
  tbody.textContent = "";
  const baseVal = best[metricKey] || 1;

  for (const [idx, pk] of displayPacks.entries()) {
    const sm = getStoreMeta(pk.store);
    const isUnselected = !state.stores.has(pk.store);
    const diff = idx > 0 ? Math.round((pk[metricKey] / baseVal - 1) * 100) : 0;
    const note = pk.price_was_eur
      ? ` (was ${sym}${pk.price_was_eur.toFixed(2)})`
      : pk.upcoming_bonus
        ? ` (${sym}${pk.upcoming_bonus.price_eur.toFixed(2)} ${formatShortWeekday(pk.upcoming_bonus.start_date)})`
        : pk.multibuy
          ? ` (${pk.multibuy.discount_desc})`
          : "";

    const tr = el("tr", `${idx === 0 ? "is-best" : ""}${isUnselected ? " is-other-store" : ""}`.trim());
    const tdStore = document.createElement("td");
    const dot = makeStoreDot(sm.color);
    dot.style.marginRight = "5px";
    dot.style.verticalAlign = "middle";
    tdStore.appendChild(dot);

    if (pk.url) {
      const a = el("a", "buy-link", `${sm.shortLabel} · ${pk.pack_label}`);
      a.href = pk.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      tdStore.appendChild(a);
    } else {
      tdStore.appendChild(el("span", "", `${sm.shortLabel} · ${pk.pack_label}`));
    }
    if (diff >= 5) {
      tdStore.append(document.createTextNode(" "), el("span", "pack-diff", `+${diff}%`));
    }
    if (isUnselected) {
      tdStore.append(document.createTextNode(" "), el("span", "pack-diff", "(off)"));
    }

    const tdShelf = el("td", "num", `${sym}${pk.price_eur.toFixed(2)}${note}`);
    const tdMet = el("td", "num", `${vm.meta.fmt(pk[metricKey])}${vm.meta.suffix}`);
    tr.append(tdStore, tdShelf, tdMet);
    tbody.appendChild(tr);
  }

  const buyLink = $("drawer-ah-link");
  buyLink.href = best.url || "#";
  buyLink.textContent = `Open on ${bestStore.label} ↗`;
  buyLink.hidden = !best.url;

  const utLink = $("drawer-ut-link");
  const safeUt = safeHttpUrl(b.untappd_url);
  utLink.href = safeUt || "#";
  utLink.hidden = !safeUt;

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
  const vm = computeViewModel(allBeers, state);
  lastVm = vm;
  document.body.dataset.beerTab = vm.primaryTab;

  renderCountrySwitch();
  if (rebuildChart) {
    renderTypeNav(vm);
    renderStyleDropdown(vm);
    renderStoreDropdown(vm);
  }
  renderLegendAndTakeaway(vm);
  renderPresetsAndInputs(vm);

  $("axis-title").textContent = vm.meta.title;
  const sw = $("axis-switch-btn");
  sw.hidden = !vm.canUsePpu;
  sw.textContent = vm.meta.switchLabel;
  const defEl = $("axis-def");
  defEl.textContent = vm.meta.definition;
  defEl.hidden = !vm.meta.definition;

  const curMax = Math.min(state.maxPrice, vm.maxDom);
  const wc = $("window-count");
  wc.textContent = "";
  wc.append(
    el("strong", "", vm.tableRows.length),
    document.createTextNode(" in band · "),
    el("strong", "", `${vm.meta.fmt(state.minPrice)}–${vm.meta.fmt(curMax)}${vm.meta.suffix}`)
  );

  if (rebuildChart) chart.renderFull(vm, state);
  else chart.updateVisuals(state);

  renderAisleBanner(vm);
  renderTableAndMobile(vm);
}

async function loadCountryData(country) {
  state.country = country;
  state.stores = loadSavedStores(country);
  state.bonusFilter = "all";
  state.pinnedBid = null;
  countryNotice = "";
  const nm = getAxisMeta(state.tabs.has("na") ? "ppl" : state.axis, country);
  state.minPrice = nm.defaultMin;
  state.maxPrice = nm.defaultMax;

  const url = country === "gb" ? "./data/gb/beers.json" : "./data/beers.json";
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    allBeers = json.beers || [];
    // Ensure selected stores intersect available stores
    const present = new Set();
    for (const b of allBeers) {
      for (const pk of b.packs || []) present.add(pk.store);
    }
    const valid = [...state.stores].filter((id) => present.has(id));
    if (!valid.length && present.size > 0) {
      state.stores = new Set(getDefaultStoreIds(country).filter((id) => present.has(id)));
      if (!state.stores.size) state.stores = new Set(present);
    }
  } catch {
    allBeers = [];
    countryNotice =
      country === "gb"
        ? "UK supermarket feeds are loading — switch back to 🇳🇱 NL anytime."
        : "Failed to load beer catalogue.";
  }
  render({ rebuildChart: true });
}

function wireEvents() {
  $("style-dropdown-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    setDropdownOpen("style", $("style-dropdown-panel").hidden);
  });

  $("store-dropdown-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    setDropdownOpen("store", $("store-dropdown-panel").hidden);
  });

  $("sheet-scrim").addEventListener("click", () => closeAllDropdowns({ restoreFocus: true }));

  for (const btn of document.querySelectorAll("#country-switch .country-btn")) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.country;
      if (next === state.country) return;
      loadCountryData(next);
    });
  }

  $("axis-switch-btn").addEventListener("click", () => {
    if (state.tabs.has("na")) return;
    state.axis = state.axis === "ppl" ? "ppu" : "ppl";
    const nm = getAxisMeta(state.axis, state.country);
    state.minPrice = nm.defaultMin;
    state.maxPrice = nm.defaultMax;
    render({ rebuildChart: true });
  });

  for (const btn of document.querySelectorAll("#bonus-group .seg-btn")) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.bonus;
      if (next === state.bonusFilter) return;
      state.bonusFilter = next;
      render({ rebuildChart: true });
    });
  }

  $("next-week-exit-btn").addEventListener("click", () => {
    state.bonusFilter = "all";
    render({ rebuildChart: true });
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

  for (const id of ["sort-rating", "mobile-sort-rating"]) {
    $(id)?.addEventListener("click", () => { state.sortBy = "rating"; render({ rebuildChart: false }); });
  }
  for (const id of ["sort-price", "mobile-sort-price"]) {
    $(id)?.addEventListener("click", () => { state.sortBy = "price"; render({ rebuildChart: false }); });
  }

  $("reset-range-btn").addEventListener("click", () => {
    if (!lastVm) return;
    state.minPrice = lastVm.minDom;
    state.maxPrice = lastVm.maxDom;
    state.bonusFilter = "all";
    render({ rebuildChart: true });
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
      closeAllDropdowns({ restoreFocus: true });
      if (!$("drawer-backdrop").hidden) closeDrawer();
    }
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search-wrap")) $("search-results").hidden = true;
    if (!e.target.closest("#style-picker") && !e.target.closest("#store-picker")) {
      closeAllDropdowns();
    }
  });

  const input = $("aisle-search");
  const resultsBox = $("search-results");
  input.addEventListener("input", () => {
    const hits = searchAllBeers(allBeers, input.value, state.stores, lastVm?.todayNl);
    resultsBox.textContent = "";
    if (!hits.length) {
      resultsBox.hidden = true;
      return;
    }
    const ax = state.tabs.has("na") ? "ppl" : state.axis;
    const meta = getAxisMeta(ax, state.country);
    const sym = getCurrencySymbol(state.country);
    for (const hit of hits) {
      const { b, bp, inActive } = hit;
      const sm = getStoreMeta(bp?.store || "ah");
      const useAx = b.tab === "na" ? "eur_per_litre" : ax === "ppu" ? "eur_per_unit" : "eur_per_litre";
      const suf = b.tab === "na" ? "/L" : meta.suffix;
      const val = bp?.[useAx];
      const abvTxt = b.abv != null ? ` · ${b.abv.toFixed(1)}%` : "";

      const btn = el("button", "search-item");
      btn.type = "button";

      const left = document.createElement("div");
      left.append(
        el("div", "search-item-title", b.display_name),
        el("div", "search-item-sub", `${b.style}${abvTxt} · ${sm.shortLabel}${inActive ? "" : " (off)"}`)
      );

      const right = el("div", "search-item-right");
      right.append(
        el("div", "", val != null ? `${sym}${val.toFixed(2)}${suf}` : "—"),
        el("div", "search-item-sub", `${b.rating.toFixed(2)}★ (${formatReviewsShort(b.ratings_count)})`)
      );

      btn.append(left, right);
      btn.addEventListener("click", () => {
        resultsBox.hidden = true;
        input.value = b.display_name;
        state.tabs.add(b.tab);
        state.selectedStyles.add(styleKey(b.tab, b.style_group));
        if (!inActive && bp?.store) {
          state.stores.add(bp.store);
          saveStores(state.country, state.stores);
        }
        state.pinnedBid = b.bid;
        const nextAx = state.tabs.has("na") ? "ppl" : state.axis;
        state.axis = nextAx;
        const nm = getAxisMeta(nextAx, state.country);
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
  await loadCountryData(state.country);
}

init().catch((err) => {
  console.error(err);
  $("empty-state").hidden = false;
  $("empty-msg").textContent = `Failed to load beer catalogue: ${err.message}`;
});
