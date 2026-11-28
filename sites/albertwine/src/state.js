/**
 * Explicit single finite state store and pure reducer for Albert Wine.
 *
 * Every UI invariant is enforced here so the view layer stays a pure, thin
 * projection of state with zero implicit state machines:
 * - `selectedStores` is ALWAYS a non-empty subset of `catalog.availableStores`.
 * - `priceRange.min` / `priceRange.max` use `null` for unbounded ends (never
 *   mutated inside render).
 * - `dealView` is an explicit 3-way mode: `"all" | "on_offer" | "next_week"`.
 * - `getStructureKey(state)` deterministically signals when the SVG chart
 *   requires a full rebuild vs fast in-place visual update.
 */

import { PRICE_PRESETS, STORES, getStoreMeta } from "./core.js";

const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value) {
  if (value == null) return "";
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function safeHttpUrl(url) {
  if (!url || typeof url !== "string") return null;
  try {
    const parsed = new URL(url, window.location.origin);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

export function createInitialState() {
  return {
    catalog: {
      wines: [],
      bySku: new Map(),
      summary: null,
      superLoaded: false,
      extraLoaded: false,
      availableStores: [],
    },
    wineType: "red",
    styleFilter: "all",
    selectedStores: new Set(),
    priceRange: {
      min: null,
      max: 20,
      presetId: "under20",
    },
    dealView: "all", // "all" | "on_offer" | "next_week"
    sortBy: "rating", // "rating" | "price"
    dropdownOpen: false,
    hoveredSku: null,
    drawerSku: null,
    searchedSku: null,
    ahBasket: new Map(), // ah_sku (number) -> { sku, title, price_eur, qty }
  };
}

function computeAvailableStores(wines, summary) {
  const present = new Set();
  for (const w of wines) {
    if (w.store) present.add(w.store);
  }
  if (summary && summary.by_store) {
    for (const [sid, count] of Object.entries(summary.by_store)) {
      if (count > 0) present.add(sid);
    }
  }
  return STORES.filter((s) => present.has(s.id)).map((s) => s.id);
}

function defaultSelectedStores(availableStores) {
  const supers = availableStores.filter((id) => getStoreMeta(id).group === "supermarket");
  return new Set(supers.length ? supers : availableStores);
}

function enforceStoreInvariant(nextSelected, availableStores) {
  if (!availableStores.length) return new Set();
  const availSet = new Set(availableStores);
  const valid = [...nextSelected].filter((id) => availSet.has(id));
  if (valid.length > 0) return new Set(valid);
  return defaultSelectedStores(availableStores);
}

export function reduce(state, action) {
  switch (action.type) {
    case "CATALOG_MERGED": {
      const incoming = action.wines || [];
      const nextBySku = new Map(state.catalog.bySku);
      const nextWines = [...state.catalog.wines];
      for (const w of incoming) {
        const key = String(w.sku);
        if (nextBySku.has(key)) continue;
        nextBySku.set(key, w);
        nextWines.push(w);
      }
      const nextSummary = action.summary !== undefined ? action.summary : state.catalog.summary;
      const nextSuperLoaded = action.superLoaded !== undefined ? action.superLoaded : state.catalog.superLoaded;
      const nextExtraLoaded = action.extraLoaded !== undefined ? action.extraLoaded : state.catalog.extraLoaded;
      const availableStores = computeAvailableStores(nextWines, nextSummary);

      const wasEmpty = state.selectedStores.size === 0;
      const nextSelected = wasEmpty
        ? defaultSelectedStores(availableStores)
        : enforceStoreInvariant(state.selectedStores, availableStores);

      return {
        ...state,
        catalog: {
          wines: nextWines,
          bySku: nextBySku,
          summary: nextSummary,
          superLoaded: nextSuperLoaded,
          extraLoaded: nextExtraLoaded,
          availableStores,
        },
        selectedStores: nextSelected,
      };
    }

    case "SET_WINE_TYPE": {
      if (state.wineType === action.wineType) return state;
      return {
        ...state,
        wineType: action.wineType,
        styleFilter: "all",
        hoveredSku: null,
        searchedSku: null,
      };
    }

    case "SET_STYLE": {
      if (state.styleFilter === action.styleFilter) return state;
      return {
        ...state,
        styleFilter: action.styleFilter,
        hoveredSku: null,
      };
    }

    case "TOGGLE_STORE": {
      const sid = action.storeId;
      if (!state.catalog.availableStores.includes(sid)) return state;
      const next = new Set(state.selectedStores);
      if (action.checked) {
        next.add(sid);
      } else {
        if (next.size <= 1 && next.has(sid)) return state;
        next.delete(sid);
      }
      return {
        ...state,
        selectedStores: enforceStoreInvariant(next, state.catalog.availableStores),
      };
    }

    case "TOGGLE_STORE_GROUP": {
      const grpIds = state.catalog.availableStores.filter((id) => getStoreMeta(id).group === action.groupId);
      if (!grpIds.length) return state;
      const allOn = grpIds.every((id) => state.selectedStores.has(id));
      const next = new Set(state.selectedStores);
      if (allOn) {
        const remaining = [...next].filter((id) => !grpIds.includes(id));
        if (remaining.length === 0) return state;
        return { ...state, selectedStores: new Set(remaining) };
      }
      for (const id of grpIds) next.add(id);
      return { ...state, selectedStores: next };
    }

    case "SELECT_SUPERMARKETS": {
      return {
        ...state,
        selectedStores: defaultSelectedStores(state.catalog.availableStores),
      };
    }

    case "SELECT_ALL_STORES": {
      return {
        ...state,
        selectedStores: new Set(state.catalog.availableStores),
      };
    }

    case "SET_PRICE_PRESET": {
      const preset = PRICE_PRESETS.find((p) => p.id === action.presetId);
      if (!preset) return state;
      return {
        ...state,
        priceRange: { min: preset.min, max: preset.max, presetId: preset.id },
      };
    }

    case "SET_PRICE_CUSTOM": {
      let min = action.min;
      let max = action.max;
      if (min != null && max != null && min >= max) {
        if (action.changedWhich === "max") {
          min = Math.max(0, Math.floor(max - 1));
        } else {
          max = Math.ceil(min + 1);
        }
      }
      return {
        ...state,
        priceRange: { min, max, presetId: "custom" },
      };
    }

    case "SET_DEAL_VIEW": {
      const nextView = action.dealView;
      if (!["all", "on_offer", "next_week"].includes(nextView)) return state;
      return {
        ...state,
        dealView: nextView,
      };
    }

    case "SET_SORT": {
      if (state.sortBy === action.sortBy) return state;
      return { ...state, sortBy: action.sortBy };
    }

    case "SET_DROPDOWN_OPEN": {
      if (state.dropdownOpen === action.open) return state;
      return { ...state, dropdownOpen: action.open };
    }

    case "SET_HOVERED_SKU": {
      const nextSku = action.sku != null ? String(action.sku) : null;
      if (state.hoveredSku === nextSku) return state;
      return { ...state, hoveredSku: nextSku };
    }

    case "OPEN_DRAWER": {
      return {
        ...state,
        drawerSku: action.sku != null ? String(action.sku) : null,
        hoveredSku: null,
      };
    }

    case "CLOSE_DRAWER": {
      if (state.drawerSku === null) return state;
      return { ...state, drawerSku: null };
    }

    case "SELECT_SEARCH_BOTTLE": {
      const bottle = action.bottle;
      if (!bottle) return state;
      const nextStores = new Set(state.selectedStores);
      if (bottle.store && state.catalog.availableStores.includes(bottle.store)) {
        nextStores.add(bottle.store);
      }
      const validType = ["red", "white", "rose", "sparkling"].includes(bottle.wine_type);
      return {
        ...state,
        selectedStores: nextStores,
        wineType: validType ? bottle.wine_type : state.wineType,
        styleFilter: validType ? "all" : state.styleFilter,
        searchedSku: String(bottle.sku),
      };
    }

    case "CLEAR_SEARCH_BOTTLE": {
      if (state.searchedSku === null) return state;
      return { ...state, searchedSku: null };
    }

    case "RESET_PRICE_AND_DEAL": {
      return {
        ...state,
        priceRange: { min: null, max: null, presetId: "all" },
        dealView: "all",
      };
    }

    case "TOGGLE_AH_BASKET": {
      const w = action.wine;
      if (!w || !w.ah_sku || w.is_next_week_preview) return state;
      const nextBasket = new Map(state.ahBasket);
      if (nextBasket.has(w.ah_sku)) {
        nextBasket.delete(w.ah_sku);
      } else {
        nextBasket.set(w.ah_sku, {
          sku: w.ah_sku,
          title: w.title,
          price_eur: w.checkout_price_eur ?? w.price_eur,
          qty: 1,
        });
      }
      return { ...state, ahBasket: nextBasket };
    }

    case "CLEAR_AH_BASKET": {
      if (state.ahBasket.size === 0) return state;
      return { ...state, ahBasket: new Map() };
    }

    default:
      return state;
  }
}

export function getStructureKey(state) {
  const storesKey = [...state.selectedStores].sort().join(",");
  const pricePhase = state.dealView === "next_week" ? "next" : "now";
  return `${state.wineType}|${state.styleFilter}|${pricePhase}|${storesKey}|${state.catalog.wines.length}`;
}

export function needsExtraStores(storeSet) {
  for (const id of storeSet) {
    if (getStoreMeta(id).group !== "supermarket") return true;
  }
  return false;
}
