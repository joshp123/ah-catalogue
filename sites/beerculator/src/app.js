/**
 * UI controller for Beerculator (NL + UK) wired to sites/shared/base.css and sites/shared/chart.js.
 * Keeps additive drink tabs, multi-select styles, €/unit & £/unit mode, and ?uk=1 country switch,
 * while sharing Albert Wine's chart, handle pills, mobile search overlay, and token contract.
 */

import {
  BEER_TABS,
  DEFAULT_TAB_IDS,
  STORE_GROUPS,
  STYLE_DEFS,
  computeViewModel,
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
import { createBandChart } from "../shared/chart.js";

const STORES_STORAGE_PREFIX = "beerculator.stores.v1";
const UK_FLAG_STORAGE_KEY = "beerculator.uk_flag.v1";

const BOTTLE_SILHOUETTE_SVG =
  '<svg class="bottle-silhouette" viewBox="0 0 28 48" aria-hidden="true">' +
  '<path d="M12 2h4v8l4 6v28a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V16l4-6V2z" fill="currentColor" />' +
  "</svg>";

let bottlePlaceholderUri = null;
function getBottlePlaceholder() {
  if (bottlePlaceholderUri) return bottlePlaceholderUri;
  const fill =
    getComputedStyle(document.documentElement).getPropertyValue("--bottle-placeholder").trim() ||
    "currentColor";
  bottlePlaceholderUri =
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 48"><path d="M12 2h4v8l4 6v28a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V16l4-6V2z" fill="${fill}"/></svg>`
    );
  return bottlePlaceholderUri;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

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
    // Ignore storage quota / private-mode errors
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
  bonusFilter: "all",
  minPrice: initMeta.defaultMin,
  maxPrice: initMeta.defaultMax,
  sortBy: "rating",
  hoveredBid: null,
  selectedBid: null,
  clusterItems: null,
  mobileSearchOpen: false,
};

let allBeers = [];
let countryNotice = "";
let lastVm = null;
let chart = null;
let editingHandleWhich = null;

const $ = (id) => document.getElementById(id);

function isMobileViewport() {
  return window.matchMedia("(max-width: 720px)").matches;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function makeMetaRow(parts, extraClass = "") {
  const row = el("div", `meta-row${extraClass ? ` ${extraClass}` : ""}`);
  for (const part of parts) {
    if (!part) continue;
    row.appendChild(el("span", "", part));
  }
  return row;
}

function makeBottleThumb(url, altText = "") {
  const wrap = el("span", "bottle-thumb");
  const safe = safeHttpUrl(url);
  if (!safe) {
    wrap.innerHTML = BOTTLE_SILHOUETTE_SVG;
    return wrap;
  }
  wrap.innerHTML = BOTTLE_SILHOUETTE_SVG;
  const img = document.createElement("img");
  img.className = "bottle-img";
  img.loading = "lazy";
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.alt = altText;
  img.src = safe;
  img.addEventListener("load", () => {
    if (img.naturalWidth > 1) {
      img.classList.add("is-loaded");
      const sil = wrap.querySelector(".bottle-silhouette");
      if (sil) sil.hidden = true;
    }
  });
  img.addEventListener("error", () => img.remove());
  wrap.appendChild(img);
  return wrap;
}

function formatShortDate(isoDate) {
  if (!isoDate) return "";
  const d = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

function formatRangePhrase(vm) {
  const curMax = Math.min(state.maxPrice, vm.maxDom);
  const unboundedMin = state.minPrice <= vm.minDom + 0.02;
  const unboundedMax = curMax >= vm.maxDom - 0.08 || state.maxPrice >= 90;
  if (unboundedMin && unboundedMax) return "all prices";
  if (unboundedMin) return `under ${vm.meta.fmt(curMax)}${vm.meta.suffix}`;
  if (unboundedMax) return `${vm.meta.fmt(state.minPrice)}+`;
  return `${vm.meta.fmt(state.minPrice)}–${vm.meta.fmt(curMax)}${vm.meta.suffix}`;
}

function syncScrim() {
  const anySheet =
    !$("detail-drawer").hidden ||
    !$("cluster-sheet-panel").hidden ||
    (isMobileViewport() && (!$("style-dropdown-panel").hidden || !$("store-dropdown-panel").hidden));
  $("sheet-scrim").hidden = !anySheet;
  document.body.classList.toggle("is-sheet-open", anySheet || state.mobileSearchOpen);
}

function setDropdownOpen(which, open) {
  const isStyle = which === "style";
  const panel = $(isStyle ? "style-dropdown-panel" : "store-dropdown-panel");
  const btn = $(isStyle ? "style-dropdown-btn" : "store-dropdown-btn");
  const otherPanel = $(isStyle ? "store-dropdown-panel" : "style-dropdown-panel");
  const otherBtn = $(isStyle ? "store-dropdown-btn" : "style-dropdown-btn");

  if (open) {
    otherPanel.hidden = true;
    otherBtn.setAttribute("aria-expanded", "false");
  }
  panel.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
  syncScrim();
}

function closeAllOverlays({ restoreFocus = false } = {}) {
  const styleWasOpen = !$("style-dropdown-panel").hidden;
  const storeWasOpen = !$("store-dropdown-panel").hidden;
  $("style-dropdown-panel").hidden = true;
  $("store-dropdown-panel").hidden = true;
  $("style-dropdown-btn").setAttribute("aria-expanded", "false");
  $("store-dropdown-btn").setAttribute("aria-expanded", "false");
  $("cluster-sheet-panel").hidden = true;
  state.clusterItems = null;
  if (!$("detail-drawer").hidden) {
    $("detail-drawer").hidden = true;
    state.selectedBid = null;
    if (lastVm) chart?.updateVisuals(state, lastVm);
  }
  cancelInlineHandleEdit();
  syncScrim();
  if (restoreFocus) {
    if (styleWasOpen) $("style-dropdown-btn").focus();
    else if (storeWasOpen) $("store-dropdown-btn").focus();
  }
}

function ensureAtLeastOneActiveStyle() {
  const activeKeys = getAllStyleKeysForTabs(state.tabs);
  if (!activeKeys.some((k) => state.selectedStyles.has(k))) {
    for (const k of getDefaultStyleKeysForTabs(state.tabs)) {
      state.selectedStyles.add(k);
    }
  }
}

/* ============================================================
   Option 1: Inline handle pill editor on chart X-axis
   ============================================================ */
function openInlineHandleEdit(which, box) {
  const input = $("handle-inline-input");
  if (!input || !lastVm) return;
  editingHandleWhich = which;
  const curVal = which === "min" ? state.minPrice : Math.min(state.maxPrice, lastVm.maxDom);
  input.step = lastVm.meta.step;
  input.value = lastVm.ax === "ppu" ? curVal.toFixed(2) : String(Math.round(curVal * 2) / 2);
  input.style.left = `${Math.max(4, Math.round(box.left - 4))}px`;
  input.style.top = `${Math.round(box.top - 2)}px`;
  input.style.width = `${Math.max(58, Math.round(box.width + 6))}px`;
  input.hidden = false;
  input.focus();
  input.select();
}

function commitInlineHandleEdit() {
  const input = $("handle-inline-input");
  if (!editingHandleWhich || !input || input.hidden || !lastVm) return;
  const which = editingHandleWhich;
  editingHandleWhich = null;
  const str = input.value.trim();
  input.hidden = true;
  const num = str === "" ? null : Number(str);
  if (num !== null && !Number.isFinite(num)) return;

  if (which === "min") {
    state.minPrice =
      num === null || num <= lastVm.minDom
        ? lastVm.minDom
        : Math.min(state.maxPrice - lastVm.meta.minGap, num);
  } else {
    state.maxPrice =
      num === null || num >= lastVm.maxDom
        ? lastVm.maxDom
        : Math.max(state.minPrice + lastVm.meta.minGap, num);
  }
  render({ rebuildChart: false });
}

function cancelInlineHandleEdit() {
  const input = $("handle-inline-input");
  editingHandleWhich = null;
  if (input) input.hidden = true;
}

/* ============================================================
   Header: Country switch + Drink tabs
   ============================================================ */
function renderCountrySwitch() {
  for (const id of ["country-switch", "country-switch-mobile"]) {
    const wrap = $(id);
    if (!wrap) continue;
    wrap.hidden = !state.ukEnabled;
    for (const btn of wrap.querySelectorAll(".country-btn")) {
      const active = btn.dataset.country === state.country;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  }
  document.title =
    state.country === "gb"
      ? "Beerculator UK: UK supermarket beers rated on Untappd"
      : "Beerculator: Dutch supermarket beers rated on Untappd";
}

function renderTypeNav(vm) {
  const nav = $("type-nav");
  if (!nav.children.length) {
    for (const t of BEER_TABS) {
      const btn = el("button", "type-btn");
      btn.type = "button";
      btn.dataset.beerTab = t.id;
      const labelRow = el("span", "tab-label-row");
      labelRow.append(el("span", `tab-dot ${t.dotClass}`), el("span", "", t.label));
      btn.append(labelRow, el("span", "type-count", "0"));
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

  for (const btn of nav.querySelectorAll(".type-btn")) {
    const id = btn.dataset.beerTab;
    const active = state.tabs.has(id);
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
    const cntEl = btn.querySelector(".type-count");
    if (cntEl) cntEl.textContent = (vm.tabCounts[id] || 0).toLocaleString("en-US");
  }
}

/* ============================================================
   Style & Shop dropdowns
   ============================================================ */
function formatStyleTriggerLabel() {
  const activeAll = getAllStyleKeysForTabs(state.tabs);
  const activeDef = getDefaultStyleKeysForTabs(state.tabs);
  const checked = activeAll.filter((k) => state.selectedStyles.has(k));
  const isExactDefault =
    checked.length === activeDef.length && activeDef.every((k) => state.selectedStyles.has(k));
  const isAll = checked.length === activeAll.length && activeAll.length > 0;

  if (isExactDefault && state.tabs.has("beer") && !state.selectedStyles.has("beer:fruit_pastry")) {
    return "Classic styles";
  }
  if (isAll) return "All styles";
  if (checked.length <= 2) {
    return (
      checked
        .map((k) => {
          const [tid, sid] = k.split(":");
          const def = (STYLE_DEFS[tid] || []).find((d) => d.id === sid);
          return def ? def.label : sid;
        })
        .join(", ") || "Choose styles"
    );
  }
  return `${checked.length} of ${activeAll.length} styles`;
}

function renderStyleDropdown(vm) {
  $("style-dropdown-label").textContent = formatStyleTriggerLabel();
  const panel = $("style-dropdown-panel");
  const prevScroll = panel.querySelector(".store-dd-body")?.scrollTop || 0;
  panel.textContent = "";

  const sheetHead = el("div", "store-dd-sheet-head");
  sheetHead.appendChild(el("span", "store-dd-sheet-title", "Choose styles"));
  const doneBtn = el("button", "sheet-done-btn", "Done");
  doneBtn.type = "button";
  doneBtn.addEventListener("click", () => closeAllOverlays({ restoreFocus: true }));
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
  const allBtn = el("button", "store-dd-preset-btn", "All styles");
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
        if (def.description) left.appendChild(el("div", "style-dd-desc", def.description));
        row.append(cb, left, el("span", "store-dd-count", count));
        list.appendChild(row);
      }
      section.appendChild(list);
      body.appendChild(section);
    };

    appendSection(multiTab ? t.label : "Classic beer styles", classicDefs, multiTab || hypeDefs.length > 0);
    if (hypeDefs.length) appendSection("Fruit & pastry", hypeDefs, true);
  }

  panel.appendChild(body);
  body.scrollTop = prevScroll;
}

function formatShopTriggerLabel(availableStores) {
  const availableIds = availableStores.map((s) => s.id);
  const activeAvail = availableIds.filter((id) => state.stores.has(id));
  if (!activeAvail.length) return "Choose shops";
  if (activeAvail.length === availableIds.length && availableIds.length > 0) return "All shops";

  const groupIds = (gid) => availableStores.filter((s) => s.group === gid).map((s) => s.id);
  const superIds = groupIds("supermarket");
  const wholesaleIds = groupIds("wholesale");
  const specialistIds = groupIds("specialist");
  const full = (ids) => ids.length > 0 && ids.every((id) => state.stores.has(id));
  const any = (ids) => ids.some((id) => state.stores.has(id));

  const hasSuper = full(superIds);
  const hasWholesale = full(wholesaleIds);
  const hasSpecialists = full(specialistIds);
  const onlyFullGroups =
    (!any(superIds) || hasSuper) &&
    (!any(wholesaleIds) || hasWholesale) &&
    (!any(specialistIds) || hasSpecialists);

  if (onlyFullGroups) {
    if (hasSuper && !hasWholesale && !hasSpecialists) return "Supermarkets";
    if (!hasSuper && hasWholesale && !hasSpecialists) return "Wholesale";
    if (!hasSuper && !hasWholesale && hasSpecialists) return "Specialists";
    if (hasSuper && hasWholesale && !hasSpecialists) return "Supermarkets + wholesale";
    if (hasSuper && !hasWholesale && hasSpecialists) return "Supermarkets + specialists";
    if (!hasSuper && hasWholesale && hasSpecialists) return "Wholesale + specialists";
  }

  if (activeAvail.length === 1) return getStoreMeta(activeAvail[0]).label;
  return `${activeAvail.length} shops`;
}

function renderStoreDropdown(vm) {
  const panel = $("store-dropdown-panel");
  const availableStores = vm.availableStores;
  const availableIds = availableStores.map((s) => s.id);
  const prevScroll = panel.querySelector(".store-dd-body")?.scrollTop || 0;

  $("store-dropdown-label").textContent = formatShopTriggerLabel(availableStores);
  panel.textContent = "";

  const sheetHead = el("div", "store-dd-sheet-head");
  sheetHead.appendChild(el("span", "store-dd-sheet-title", "Choose shops"));
  const doneBtn = el("button", "sheet-done-btn", "Done");
  doneBtn.type = "button";
  doneBtn.addEventListener("click", () => closeAllOverlays({ restoreFocus: true }));
  sheetHead.appendChild(doneBtn);
  panel.appendChild(sheetHead);

  const superIds = availableStores.filter((s) => s.group === "supermarket").map((s) => s.id);
  if (superIds.length !== availableIds.length) {
    const presetsRow = el("div", "store-dd-presets");
    const superBtn = el("button", "store-dd-preset-btn", "Supermarkets");
    superBtn.type = "button";
    superBtn.addEventListener("click", () => {
      state.stores = new Set(superIds);
      saveStores(state.country, state.stores);
      render({ rebuildChart: true });
    });
    const allBtn = el("button", "store-dd-preset-btn", "All shops");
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
        if (!remaining.length) return;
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

      checkLabel.append(cb, el("span", "store-dd-name", s.label));

      const onlyBtn = el("button", "store-dd-only", "Only");
      onlyBtn.type = "button";
      onlyBtn.setAttribute("aria-label", `Select only ${s.label}`);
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
  body.scrollTop = prevScroll;
}

/* ============================================================
   Legend, Summary, Presets & Bonus Controls
   ============================================================ */
function renderLegendAndSummary(vm) {
  const legend = $("chart-legend");
  legend.textContent = "";
  const offerWord = state.country === "gb" ? "Offers" : "Bonus";

  const topCnt = vm.tableRows.length;
  const offerCnt = vm.tableRows.filter((p) => p.bp.is_bonus || p.bp.is_next_week_offer).length;
  const outCnt = Math.max(0, vm.bandPoints.length - topCnt);
  const lowCnt = Math.max(0, vm.points.length - vm.bandPoints.length);

  const addItem = (swatchClass, labelTxt, countNum = null) => {
    const item = el("span", "lg-item");
    item.appendChild(el("span", swatchClass));
    const lbl = el("span", "", labelTxt);
    if (countNum !== null) {
      lbl.append(document.createTextNode(" "), el("strong", "lg-num", countNum.toLocaleString("en-US")));
    }
    item.appendChild(lbl);
    legend.appendChild(item);
  };

  addItem("lg-band", "Best value");
  addItem("lg-dot-solid", "Top pick", topCnt);
  addItem("lg-dot-bonus", offerWord, offerCnt);
  addItem("lg-dot-hollow", "Outside range", outCnt);
  addItem("lg-dot-below", "Lower rated", lowCnt);

  const summaryEl = $("chart-summary");
  summaryEl.textContent = "";
  const inRangeTotal = vm.points.filter((p) => p.inPriceWindow).length;
  const rangeTxt = formatRangePhrase(vm);

  const topStat = el("span", "summary-stat");
  topStat.append(el("strong", "", topCnt.toLocaleString("en-US")), document.createTextNode(" top picks"));
  summaryEl.appendChild(topStat);

  if (rangeTxt !== "all prices") {
    const rangeStat = el("span", "summary-stat");
    rangeStat.append(
      el("strong", "", inRangeTotal.toLocaleString("en-US")),
      document.createTextNode(` ${rangeTxt}`)
    );
    summaryEl.appendChild(rangeStat);
  }

  const mc = $("mobile-list-count");
  if (mc) {
    mc.textContent = "";
    const s1 = el("span", "m-count-stat");
    s1.append(el("strong", "", topCnt.toLocaleString("en-US")), document.createTextNode(" top picks"));
    mc.appendChild(s1);
    if (rangeTxt !== "all prices") {
      const s2 = el("span", "m-count-stat");
      s2.append(el("strong", "", inRangeTotal.toLocaleString("en-US")), document.createTextNode(` ${rangeTxt}`));
      mc.appendChild(s2);
    }
  }
}

function renderPresetsAndOfferControls(vm) {
  const wrap = $("preset-group");
  wrap.textContent = "";
  const curMax = Math.min(state.maxPrice, vm.maxDom);
  for (const p of vm.meta.presets) {
    const pMax = p.max >= 90 ? vm.maxDom : p.max;
    const isAct = Math.abs(state.minPrice - p.min) < 0.04 && Math.abs(curMax - pMax) < 0.08;
    const btn = el("button", `seg-btn${isAct ? " active" : ""}`, p.label);
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(isAct));
    btn.addEventListener("click", () => {
      state.minPrice = p.min;
      state.maxPrice = pMax;
      render({ rebuildChart: false });
    });
    wrap.appendChild(btn);
  }

  $("bonus-this-week-label").textContent = state.country === "gb" ? "Offers" : "Bonus (this week)";
  for (const btn of document.querySelectorAll("#bonus-group .seg-btn")) {
    const active = btn.dataset.bonus === state.bonusFilter;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
  const nwBtn = $("bonus-next-week");
  if (nwBtn) nwBtn.hidden = vm.nextWeekCount === 0 && state.bonusFilter !== "next_week";

  const nwBanner = $("next-week-banner");
  if (state.bonusFilter === "next_week") {
    const fromTxt = vm.nextWeekStart ? ` starting ${formatShortDate(vm.nextWeekStart)}` : "";
    $("next-week-banner-text").textContent =
      `Previewing next week's offers${fromTxt}. These prices are not active yet.`;
    nwBanner.hidden = false;
  } else {
    nwBanner.hidden = true;
  }
}

/* ============================================================
   Table & Mobile Cards
   ============================================================ */
function dealPillInfo(bp) {
  const pct = Math.round((1 - bp.price_eur / bp.price_was_eur) * 100);
  if (bp.is_next_week_offer) {
    return { cls: "bonus-pill", txt: `Next week −${pct}%`, extra: "" };
  }
  if (bp.store === "ah") {
    return {
      cls: "bonus-pill",
      txt: `Bonus −${pct}%`,
      extra: bp.is_online_only ? "Online only" : "",
    };
  }
  if (bp.discount_desc && /clubcard|nectar|lidl plus/i.test(bp.discount_desc)) {
    const tag = /clubcard/i.test(bp.discount_desc)
      ? "Clubcard"
      : /nectar/i.test(bp.discount_desc)
        ? "Nectar"
        : "Lidl Plus";
    return { cls: "bonus-pill", txt: pct >= 5 ? `${tag} −${pct}%` : tag, extra: "" };
  }
  return { cls: "bonus-pill", txt: pct >= 5 ? `Offer −${pct}%` : "Offer", extra: "" };
}

function appendPackBlock(td, bp, sym) {
  const line = el("div", "price-line");
  if (bp.price_was_eur) line.appendChild(el("span", "price-was", `${sym}${bp.price_was_eur.toFixed(2)}`));
  line.appendChild(el("span", "price-main", `${sym}${bp.price_eur.toFixed(2)}`));

  const sub = el("div", "price-sub");
  sub.appendChild(el("span", "price-note", bp.pack_label));
  if (bp.price_was_eur) {
    const pill = dealPillInfo(bp);
    sub.appendChild(el("span", pill.cls, pill.txt));
    if (pill.extra) sub.appendChild(el("span", "price-note", pill.extra));
  } else if (bp.upcoming_bonus) {
    sub.appendChild(
      el("span", "price-note", `${sym}${bp.upcoming_bonus.price_eur.toFixed(2)} from ${formatShortWeekday(bp.upcoming_bonus.start_date)}`)
    );
  } else if (bp.multibuy) {
    sub.appendChild(el("span", "neutral-tag", bp.multibuy.discount_desc));
  }
  td.append(line, sub);
}

function appendMobilePack(wrap, bp, sym) {
  wrap.appendChild(el("span", "m-card-note", bp.pack_label));
  if (bp.price_was_eur) {
    const pill = dealPillInfo(bp);
    wrap.append(
      el("span", "price-was", `${sym}${bp.price_was_eur.toFixed(2)}`),
      el("span", "price-main", `${sym}${bp.price_eur.toFixed(2)}`),
      el("span", pill.cls, pill.txt)
    );
    if (pill.extra) wrap.appendChild(el("span", "m-card-note", pill.extra));
  } else {
    wrap.appendChild(el("span", "price-main", `${sym}${bp.price_eur.toFixed(2)}`));
    if (bp.upcoming_bonus) {
      wrap.appendChild(
        el("span", "m-card-note", `${sym}${bp.upcoming_bonus.price_eur.toFixed(2)} from ${formatShortWeekday(bp.upcoming_bonus.start_date)}`)
      );
    } else if (bp.multibuy) {
      wrap.appendChild(el("span", "neutral-tag", bp.multibuy.discount_desc));
    }
  }
}

function renderTableAndMobile(vm) {
  const tbody = $("beer-tbody");
  const mlist = $("mobile-list");
  const tableEl = $("beer-table");
  const empty = $("empty-state");
  const sym = vm.symbol;
  const metricKey = vm.ax === "ppu" ? "eur_per_unit" : "eur_per_litre";
  const previewNextWeek = state.bonusFilter === "next_week";

  tbody.textContent = "";
  mlist.textContent = "";

  for (const id of ["sort-rating", "mobile-sort-rating"]) {
    const btn = $(id);
    if (!btn) continue;
    btn.classList.toggle("is-active", state.sortBy === "rating");
    btn.textContent = state.sortBy === "rating" ? "Untappd ↓" : "Untappd";
  }
  for (const id of ["sort-price", "mobile-sort-price"]) {
    const btn = $(id);
    if (!btn) continue;
    btn.classList.toggle("is-active", state.sortBy === "price");
    btn.textContent = state.sortBy === "price" ? `${vm.meta.colLabel} ↑` : vm.meta.colLabel;
  }

  if (!vm.tableRows.length) {
    tableEl.hidden = true;
    mlist.hidden = true;
    empty.hidden = false;
    const rangeTxt = formatRangePhrase(vm);
    $("empty-msg").textContent =
      countryNotice ||
      (state.bonusFilter === "this_week"
        ? `No top picks on offer in this range (${rangeTxt}).`
        : state.bonusFilter === "next_week"
          ? `No next-week offers in this range (${rangeTxt}).`
          : `No top picks in this price range (${rangeTxt}).`);
    return;
  }

  tableEl.hidden = false;
  mlist.hidden = false;
  empty.hidden = true;

  for (const p of vm.tableRows) {
    const { b, bp, storeCount } = p;
    const sm = getStoreMeta(bp.store);
    const hlClass = state.selectedBid === b.bid ? "is-selected" : state.hoveredBid === b.bid ? "is-highlighted" : "";
    const abvStr = b.abv != null ? `${b.abv.toFixed(1)}%` : "";

    const otherShopBest = new Map();
    for (const pk of b.packs || []) {
      if (pk.store === bp.store || !state.stores.has(pk.store)) continue;
      const rpk = resolvePackPricing(pk, b.abv, vm.todayNl, { previewNextWeek });
      const val = rpk[metricKey];
      if (val == null || val <= 0) continue;
      if (!otherShopBest.has(pk.store) || val < otherShopBest.get(pk.store)) {
        otherShopBest.set(pk.store, val);
      }
    }
    const otherSorted = [...otherShopBest.entries()].sort((a, c) => a[1] - c[1]);
    const alsoTxt =
      otherSorted.length > 0
        ? `also at ${otherSorted
            .slice(0, 2)
            .map(([sid, v]) => `${getStoreMeta(sid).shortLabel} ${vm.meta.fmt(v)}`)
            .join(", ")}${otherSorted.length > 2 ? ` +${otherSorted.length - 2}` : ""}`
        : "";

    const tr = el("tr", hlClass);
    tr.dataset.bid = String(b.bid);

    const tdBeer = document.createElement("td");
    const beerId = el("div", "wine-id");
    const info = el("div", "wine-id-text");
    info.append(el("div", "wine-name", b.display_name), makeMetaRow([b.style, abvStr], "wine-origin"));
    beerId.append(makeBottleThumb(b.image_url, b.display_name), info);
    tdBeer.appendChild(beerId);

    const tdStore = document.createElement("td");
    tdStore.appendChild(el("div", "store-cell-main", sm.shortLabel));
    if (alsoTxt) tdStore.appendChild(el("div", "store-also", alsoTxt));

    const tdRating = el("td", "num");
    const rMain = el("div", "rating-main", b.rating.toFixed(2));
    rMain.appendChild(el("span", "rating-star", "★"));
    tdRating.append(rMain, el("div", "rating-sub", formatReviews(b.ratings_count)));

    const tdMetric = el("td", "num");
    tdMetric.appendChild(el("div", "price-main", `${vm.meta.fmt(p.x)}${vm.meta.suffix}`));

    const tdPack = el("td", "num");
    appendPackBlock(tdPack, bp, sym);

    const tdBuy = el("td", "num");
    if (bp.url) {
      const a = el("a", "buy-link", `${sm.shortLabel} ↗`);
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

    const headCol = document.createElement("div");
    headCol.append(el("div", "wine-name", b.display_name), makeMetaRow([b.style, abvStr], "wine-origin"));

    const right = el("div", "m-right");
    const mrRating = el("div", "rating-main", b.rating.toFixed(2));
    mrRating.appendChild(el("span", "rating-star", "★"));
    right.append(mrRating, el("div", "rating-sub", `${vm.meta.fmt(p.x)}${vm.meta.suffix}`));

    const metaRow = el("div", "m-meta");
    metaRow.appendChild(el("span", "m-meta-shop", sm.shortLabel));
    if (alsoTxt) metaRow.appendChild(el("span", "m-meta-also", alsoTxt));
    metaRow.appendChild(el("span", "", `${formatReviewsShort(b.ratings_count)} reviews`));

    const foot = el("div", "m-foot");
    const priceWrap = el("div", "m-price-wrap");
    appendMobilePack(priceWrap, bp, sym);
    foot.appendChild(priceWrap);
    if (bp.url) {
      const ma = el("a", "buy-link", `${sm.shortLabel} ↗`);
      ma.href = bp.url;
      ma.target = "_blank";
      ma.rel = "noopener noreferrer";
      ma.addEventListener("click", (e) => e.stopPropagation());
      foot.appendChild(ma);
    }

    mr.append(makeBottleThumb(b.image_url, b.display_name), headCol, right, metaRow, foot);
    mr.addEventListener("click", () => openDrawer(b, vm));
    mlist.appendChild(mr);
  }
}

/* ============================================================
   Cluster sheet & Beer detail drawer
   ============================================================ */
function openClusterSheet(items) {
  if (!items || !items.length || !lastVm) return;
  if (items.length === 1) {
    openDrawer(items[0].b, lastVm);
    return;
  }
  state.clusterItems = items;
  const lead = items[0];
  $("cluster-sheet-title").textContent =
    `${items.length} beers at ${lastVm.meta.fmt(lead.x)}${lastVm.meta.suffix} (${lead.y.toFixed(2)}★)`;
  const list = $("cluster-sheet-list");
  list.textContent = "";
  for (const pt of items) {
    const sm = getStoreMeta(pt.bp.store);
    const btn = el("button", "cluster-item");
    btn.type = "button";
    const info = el("div", "cluster-item-main");
    info.append(
      el("div", "search-item-title", pt.b.display_name),
      makeMetaRow(
        [sm.shortLabel, pt.bp.pack_label, `${pt.y.toFixed(2)}★ (${formatReviewsShort(pt.b.ratings_count)})`],
        "search-item-sub"
      )
    );
    const right = el("div", "search-item-right");
    right.appendChild(el("div", "", `${lastVm.meta.fmt(pt.x)}${lastVm.meta.suffix}`));
    if (pt.bp.price_was_eur) {
      const pill = dealPillInfo(pt.bp);
      const pillWrap = document.createElement("div");
      pillWrap.appendChild(el("span", pill.cls, pill.txt));
      right.appendChild(pillWrap);
    }
    btn.append(makeBottleThumb(pt.b.image_url, pt.b.display_name), info, right);
    btn.addEventListener("click", () => {
      $("cluster-sheet-panel").hidden = true;
      state.clusterItems = null;
      openDrawer(pt.b, lastVm);
    });
    list.appendChild(btn);
  }
  $("cluster-sheet-panel").hidden = false;
  syncScrim();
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
  img.src = safeHttpUrl(b.image_url) || getBottlePlaceholder();
  img.alt = b.display_name;
  $("drawer-title").textContent = b.display_name;

  const subEl = $("drawer-sub");
  subEl.textContent = "";
  for (const part of [b.brewery, b.style]) {
    if (part) subEl.appendChild(el("span", "", part));
  }

  const kvWrap = $("drawer-kv");
  kvWrap.textContent = "";
  const abvVal = b.abv != null ? `${b.abv.toFixed(1)}%${b.ibu ? `, ${b.ibu} IBU` : ""}` : "—";
  const kvRows = [
    ["Untappd", `${b.rating.toFixed(2)}★ (${formatReviews(b.ratings_count)})`],
    ["ABV", abvVal],
    [vm.meta.title, best[metricKey] != null ? `${vm.meta.fmt(best[metricKey])}${vm.meta.suffix} (${bestStore.shortLabel})` : "—"],
    [
      "Value",
      pt
        ? pt.inBand
          ? "Top pick for this price"
          : `${pt.gap.toFixed(2)}★ below best beer at ${vm.meta.fmt(pt.x)}${vm.meta.suffix}`
        : "—",
    ],
  ];
  for (const [k, v] of kvRows) {
    const row = el("div", "kv-row");
    row.append(el("span", "kv-label", k), el("span", "kv-val", v));
    kvWrap.appendChild(row);
  }

  $("drawer-packs-heading").textContent =
    otherResolved.length > 0 && activeResolved.length > 0
      ? "Packs in your shops (and other shops below)"
      : "All packs across shops";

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
    const packText = `${sm.shortLabel}, ${pk.pack_label}`;
    if (pk.url) {
      const a = el("a", "buy-link", packText);
      a.href = pk.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      tdStore.appendChild(a);
    } else {
      tdStore.appendChild(el("span", "", packText));
    }
    if (diff >= 5) tdStore.append(document.createTextNode(" "), el("span", "pack-diff", `+${diff}%`));
    if (isUnselected) tdStore.append(document.createTextNode(" "), el("span", "pack-diff", "not in your shops"));

    tr.append(
      tdStore,
      el("td", "num", `${sym}${pk.price_eur.toFixed(2)}${note}`),
      el("td", "num", `${vm.meta.fmt(pk[metricKey])}${vm.meta.suffix}`)
    );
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

  $("detail-drawer").hidden = false;
  syncScrim();
  chart?.updateVisuals(state, vm);
}

/* ============================================================
   Desktop & Mobile Search
   ============================================================ */
function renderSearchList(container, query, { onPick, metaEl = null }) {
  const q = query.trim();
  container.textContent = "";
  if (q.length < 2) {
    if (metaEl) metaEl.textContent = "";
    return false;
  }
  const hits = searchAllBeers(allBeers, q, state.stores, lastVm?.todayNl);
  if (metaEl) metaEl.textContent = hits.length ? `${hits.length} matches` : `No beers matched "${q}".`;
  if (!hits.length) {
    container.appendChild(el("div", "search-empty", `No beers matched "${q}".`));
    return true;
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
    const abvStr = b.abv != null ? `${b.abv.toFixed(1)}%` : "";

    const btn = el("button", "search-item");
    btn.type = "button";
    const left = document.createElement("div");
    left.append(
      el("div", "search-item-title", b.display_name),
      makeMetaRow([b.style, abvStr, sm.shortLabel, inActive ? "" : "not in your shops"], "search-item-sub")
    );
    const right = el("div", "search-item-right");
    right.append(
      el("div", "", val != null ? `${sym}${val.toFixed(2)}${suf}` : "—"),
      el("div", "search-item-sub", `${b.rating.toFixed(2)}★ (${formatReviewsShort(b.ratings_count)})`)
    );
    btn.append(left, right);
    btn.addEventListener("click", () => onPick(b));
    container.appendChild(btn);
  }
  return true;
}

function setMobileSearchOpen(open) {
  state.mobileSearchOpen = open;
  $("search-overlay").hidden = !open;
  $("mobile-search-btn").setAttribute("aria-expanded", String(open));
  if (open) {
    $("mobile-search-input").focus();
  }
  syncScrim();
}

/* ============================================================
   Render & Events
   ============================================================ */
function setHoveredBid(bid) {
  const normalized = bid ? Number(bid) : null;
  if (state.hoveredBid === normalized) return;
  state.hoveredBid = normalized;
  for (const row of document.querySelectorAll("#beer-tbody tr")) {
    row.classList.toggle("is-highlighted", Number(row.dataset.bid) === normalized);
  }
  chart?.setHoveredKey(normalized ? String(normalized) : null);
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
  renderLegendAndSummary(vm);
  renderPresetsAndOfferControls(vm);

  $("axis-title").textContent = vm.meta.title;
  const sw = $("axis-switch-btn");
  sw.hidden = !vm.canUsePpu;
  sw.textContent = vm.meta.switchLabel;
  const defEl = $("axis-def");
  defEl.textContent = vm.meta.definition;
  defEl.hidden = !vm.meta.definition;

  if (rebuildChart) chart.renderFull(vm, state);
  else chart.updateVisuals(state, vm);

  renderTableAndMobile(vm);
}

async function loadCountryData(country) {
  state.country = country;
  state.stores = loadSavedStores(country);
  state.bonusFilter = "all";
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
    countryNotice = country === "gb" ? "Could not load UK beers." : "Could not load beer catalogue.";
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

  $("sheet-scrim").addEventListener("click", () => closeAllOverlays({ restoreFocus: true }));
  $("drawer-close").addEventListener("click", () => closeAllOverlays());
  $("cluster-sheet-close").addEventListener("click", () => closeAllOverlays());

  for (const btn of document.querySelectorAll(".country-switch .country-btn")) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.country;
      if (next !== state.country) loadCountryData(next);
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

  for (const id of ["sort-rating", "mobile-sort-rating"]) {
    $(id)?.addEventListener("click", () => {
      state.sortBy = "rating";
      render({ rebuildChart: false });
    });
  }
  for (const id of ["sort-price", "mobile-sort-price"]) {
    $(id)?.addEventListener("click", () => {
      state.sortBy = "price";
      render({ rebuildChart: false });
    });
  }

  $("reset-range-btn").addEventListener("click", () => {
    if (!lastVm) return;
    state.minPrice = lastVm.minDom;
    state.maxPrice = lastVm.maxDom;
    state.bonusFilter = "all";
    render({ rebuildChart: true });
  });

  const handleInput = $("handle-inline-input");
  handleInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitInlineHandleEdit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelInlineHandleEdit();
    }
  });
  handleInput.addEventListener("blur", commitInlineHandleEdit);

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (state.mobileSearchOpen) setMobileSearchOpen(false);
      else closeAllOverlays({ restoreFocus: true });
    }
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest("#desktop-search-wrap")) $("desktop-search-results").hidden = true;
    if (!e.target.closest("#style-picker") && !e.target.closest("#store-picker")) {
      if (!$("style-dropdown-panel").hidden || !$("store-dropdown-panel").hidden) {
        $("style-dropdown-panel").hidden = true;
        $("store-dropdown-panel").hidden = true;
        $("style-dropdown-btn").setAttribute("aria-expanded", "false");
        $("store-dropdown-btn").setAttribute("aria-expanded", "false");
        syncScrim();
      }
    }
  });

  const dInput = $("desktop-search");
  const dClear = $("desktop-search-clear");
  const dBox = $("desktop-search-results");
  dInput.addEventListener("input", () => {
    dClear.hidden = !dInput.value;
    dBox.hidden = !renderSearchList(dBox, dInput.value, {
      onPick: (b) => {
        dBox.hidden = true;
        if (lastVm) openDrawer(b, lastVm);
      },
    });
  });
  dClear.addEventListener("click", () => {
    dInput.value = "";
    dClear.hidden = true;
    dBox.hidden = true;
    dInput.focus();
  });

  const mInput = $("mobile-search-input");
  const mClear = $("mobile-search-clear");
  const mBox = $("mobile-search-results");
  const mMeta = $("mobile-search-meta");
  $("mobile-search-btn").addEventListener("click", () => setMobileSearchOpen(true));
  $("mobile-search-cancel").addEventListener("click", () => setMobileSearchOpen(false));
  mInput.addEventListener("input", () => {
    mClear.hidden = !mInput.value;
    renderSearchList(mBox, mInput.value, {
      metaEl: mMeta,
      onPick: (b) => {
        setMobileSearchOpen(false);
        if (lastVm) openDrawer(b, lastVm);
      },
    });
  });
  mClear.addEventListener("click", () => {
    mInput.value = "";
    mClear.hidden = true;
    mBox.textContent = "";
    mMeta.textContent = "";
    mInput.focus();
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
    canvas: $("band-canvas"),
    tooltip: $("chart-tooltip"),
    onWindowLive: (nextMin, nextMax) => {
      if (!lastVm) return;
      state.minPrice = nextMin == null ? lastVm.minDom : nextMin;
      state.maxPrice = nextMax == null ? lastVm.maxDom : nextMax;
      render({ rebuildChart: false });
    },
    onHoverKey: (key) => setHoveredBid(key ? Number(key) : null),
    onSelectKey: (key) => {
      const b = allBeers.find((x) => String(x.bid) === String(key));
      if (b && lastVm) openDrawer(b, lastVm);
    },
    onSelectCluster: openClusterSheet,
    onEditHandlePill: openInlineHandleEdit,
    options: {
      yAxisLabel: "Untappd rating ★",
      itemNoun: { singular: "beer", plural: "beers" },
      getPrice: (p) => p.x,
      getRating: (p) => p.y,
      getKey: (p) => String(p.b.bid),
      getFrontierPrice: (f) => f.x,
      getFrontierRating: (f) => f.y,
      getDetailKey: (st) => (st?.selectedBid ? String(st.selectedBid) : null),
      getPriceWindow: (st) => {
        const minUnbounded = lastVm && st.minPrice <= lastVm.minDom + 0.02;
        const maxUnbounded = lastVm && (st.maxPrice >= lastVm.maxDom - 0.08 || st.maxPrice >= 90);
        return {
          min: minUnbounded ? null : st.minPrice,
          max: maxUnbounded ? null : st.maxPrice,
        };
      },
      getBonusMode: (st) => st?.bonusFilter || "all",
      isOffer: (p) => Boolean(p.bp.is_bonus || p.bp.is_next_week_offer),
      formatPrice: (val, _cur, vm) => `${vm.meta.fmt(val)}${vm.meta.suffix}`,
      formatHandleLabel: (val, _cur, vm) => vm.meta.fmtHandle(val),
      formatMinUnboundedLabel: (_cur, minP, vm) => vm.meta.fmtHandle(minP),
      formatTickLabel: (val, cur, { isEdgeCap, vm }) => {
        const txt = vm.ax === "ppu" ? `${cur}${val.toFixed(2)}` : `${cur}${val % 1 === 0 ? val : val.toFixed(1)}`;
        return isEdgeCap ? `${txt}+` : txt;
      },
      snapPrice: (raw, vm) => vm.meta.snap(raw),
      minGap: (vm) => vm.meta.minGap,
      getCandidateTicks: (vm) => vm.meta.ticks,
      formatStoreShort: (p) => getStoreMeta(p.bp.store).shortLabel,
      getStoreShortLabel: (id) => getStoreMeta(id).shortLabel,
      formatClusterTooltip: (cluster, { vm }) => {
        const { items, isListed } = cluster;
        if (items.length === 1) {
          const p = items[0].w;
          const sm = getStoreMeta(p.bp.store);
          const status = isListed
            ? p.bp.is_next_week_offer && p.bp.price_was_eur
              ? `Next week's offer (regular ${vm.symbol}${p.bp.price_was_eur.toFixed(2)})`
              : p.bp.is_bonus && p.bp.price_was_eur
                ? `${p.bp.store === "ah" ? "Bonus deal" : "Offer"} (was ${vm.symbol}${p.bp.price_was_eur.toFixed(2)})`
                : "Top pick for this price"
            : "Top pick (outside range)";
          const abv = p.b.abv != null ? `<span>${p.b.abv.toFixed(1)}%</span>` : "";
          return `
            <div class="tt-title">${escapeHtml(p.b.display_name)}</div>
            <div class="tt-meta meta-row">
              <span>${escapeHtml(sm.shortLabel)}</span>
              <span>${escapeHtml(vm.meta.fmt(p.x))}${escapeHtml(vm.meta.suffix)}</span>
              <span>${p.y.toFixed(2)}★ (${escapeHtml(formatReviewsShort(p.b.ratings_count))})</span>
              ${abv}
            </div>
            <div class="tt-meta">${escapeHtml(p.bp.pack_label)} ${escapeHtml(vm.symbol)}${p.bp.price_eur.toFixed(2)}</div>
            <div class="tt-meta">${escapeHtml(status)}</div>
          `;
        }
        const lead = items[0].w;
        const lines = items
          .slice(0, 4)
          .map((it) => {
            const p = it.w;
            const sm = getStoreMeta(p.bp.store);
            const tag = it.isBonus ? `<span class="tt-bonus">${state.country === "gb" ? "Offer" : "Bonus"}</span>` : "";
            return `<div class="tt-meta meta-row"><span>${escapeHtml(p.b.display_name)}</span><span>${escapeHtml(sm.shortLabel)}</span><span>${escapeHtml(vm.meta.fmt(p.x))}${escapeHtml(vm.meta.suffix)}</span>${tag}</div>`;
          })
          .join("");
        const more = items.length > 4 ? `<div class="tt-meta">+${items.length - 4} more</div>` : "";
        return `
          <div class="tt-title meta-row"><span>${items.length} beers</span><span>${escapeHtml(vm.meta.fmt(lead.x))}${escapeHtml(vm.meta.suffix)}</span><span>${lead.y.toFixed(2)}★</span></div>
          ${lines}
          ${more}
        `;
      },
      formatLowerTooltip: (pt, { vm }) => {
        const p = pt.w;
        const sm = getStoreMeta(p.bp.store);
        return `
          <div class="tt-title">${escapeHtml(p.b.display_name)}</div>
          <div class="tt-meta meta-row">
            <span>${escapeHtml(sm.shortLabel)}</span>
            <span>${escapeHtml(vm.meta.fmt(p.x))}${escapeHtml(vm.meta.suffix)}</span>
            <span>${p.y.toFixed(2)}★ (${escapeHtml(formatReviewsShort(p.b.ratings_count))})</span>
          </div>
          <div class="tt-meta">${p.gap.toFixed(2)}★ below best beer at ${escapeHtml(vm.meta.fmt(p.x))}${escapeHtml(vm.meta.suffix)} (${p.top.toFixed(2)}★)</div>
        `;
      },
    },
  });
  wireEvents();
  await loadCountryData(state.country);
}

init().catch((err) => {
  console.error(err);
  $("empty-state").hidden = false;
  $("empty-msg").textContent = `Could not load beer catalogue: ${err.message}`;
});
