/**
 * Pure domain core for Albert Wine (multi-supermarket).
 * Zero DOM dependencies: computes the active wine universe across AH, Gall & Gall,
 * Jumbo, Picnic, and Dirk; deduplicates exact cross-store bottle matches by
 * vivino_wine_id at the cheapest selected store; handles this-week vs next-week
 * bonus pricing and multi-buy highlights; computes the 0.15★ best-value band.
 */

export const BAND_EPS = 0.15;
export const MIN_REVIEWS = 100;
export const LOG_MIN_PRICE = 2.5;
export const LOG_MAX_PRICE = 250;
export const SUPERMARKET_MAX_PRICE = 75;

export const STORE_GROUPS = [
  { id: "supermarket", label: "Supermarkets", defaultOn: true },
  { id: "wholesale", label: "Wholesale", defaultOn: false },
  { id: "specialist", label: "Specialists", defaultOn: false },
];

export const STORES = [
  // Supermarkets (default ON)
  { id: "ah", group: "supermarket", shortLabel: "AH", label: "Albert Heijn", color: "#0088d6", buyLabel: "AH ↗", priority: 1 },
  { id: "gall", group: "supermarket", shortLabel: "Gall", label: "Gall & Gall", color: "#8a0e28", buyLabel: "AH ↗", priority: 2 },
  { id: "jumbo", group: "supermarket", shortLabel: "Jumbo", label: "Jumbo", color: "#c98800", buyLabel: "Jumbo ↗", priority: 3 },
  { id: "picnic", group: "supermarket", shortLabel: "Picnic", label: "Picnic", color: "#15803d", buyLabel: "Picnic app ↗", priority: 4 },
  { id: "dirk", group: "supermarket", shortLabel: "Dirk", label: "Dirk", color: "#d1232a", buyLabel: "Dirk ↗", priority: 5 },
  { id: "lidl", group: "supermarket", shortLabel: "Lidl", label: "Lidl", color: "#1d4ed8", buyLabel: "Lidl ↗", priority: 6 },
  { id: "aldi", group: "supermarket", shortLabel: "Aldi", label: "Aldi", color: "#0284c7", buyLabel: "Aldi ↗", priority: 7 },
  { id: "plus", group: "supermarket", shortLabel: "PLUS", label: "PLUS", color: "#16a34a", buyLabel: "PLUS ↗", priority: 8 },
  { id: "hoogvliet", group: "supermarket", shortLabel: "Hoogvliet", label: "Hoogvliet", color: "#0369a1", buyLabel: "Hoogvliet ↗", priority: 9 },
  { id: "dekamarkt", group: "supermarket", shortLabel: "Deka", label: "DekaMarkt", color: "#b91c1c", buyLabel: "Deka ↗", priority: 10 },
  { id: "vomar", group: "supermarket", shortLabel: "Vomar", label: "Vomar", color: "#c2410c", buyLabel: "Vomar ↗", priority: 11 },
  // Wine shops & liquor chains (opt-in, hidden by default)
  { id: "valkwijn", group: "specialist", shortLabel: "Valk Wijn", label: "Valk Wijn", color: "#6d28d9", buyLabel: "Valk Wijn ↗", priority: 10 },
  { id: "colaris", group: "specialist", shortLabel: "Colaris", label: "Colaris", color: "#4c1d95", buyLabel: "Colaris ↗", priority: 11 },
  { id: "okhuysen", group: "specialist", shortLabel: "Okhuysen", label: "Okhuysen", color: "#0f766e", buyLabel: "Okhuysen ↗", priority: 12 },
  { id: "mitra", group: "specialist", shortLabel: "Mitra", label: "Mitra", color: "#a16207", buyLabel: "Mitra ↗", priority: 13 },
  { id: "dirckiii", group: "specialist", shortLabel: "DirckIII", label: "DirckIII", color: "#991b1b", buyLabel: "DirckIII ↗", priority: 14 },
  { id: "wijnbeurs", group: "specialist", shortLabel: "Wijnbeurs", label: "Wijnbeurs", color: "#7e22ce", buyLabel: "Wijnbeurs ↗", priority: 15 },
  { id: "wijnvoordeel", group: "specialist", shortLabel: "Wijnvoordeel", label: "Wijnvoordeel", color: "#be185d", buyLabel: "Wijnvoordeel ↗", priority: 16 },
  // Wholesale (opt-in, hidden by default)
  { id: "hanos", group: "wholesale", shortLabel: "HANOS", label: "HANOS", color: "#334155", buyLabel: "HANOS ↗", priority: 17 },
];

export const STORE_MAP = Object.fromEntries(STORES.map((s) => [s.id, s]));
export const ALL_STORE_IDS = STORES.map((s) => s.id);
export const DEFAULT_STORE_IDS = STORES.filter((s) => s.group === "supermarket").map((s) => s.id);

export const WINE_TYPES = [
  { id: "red", label: "Red", color: "#8a0e28", dotColor: "#c92444" },
  { id: "white", label: "White", color: "#946100", dotColor: "#e0ac2b" },
  { id: "rose", label: "Rosé", color: "#b8224e", dotColor: "#e34f77" },
  { id: "sparkling", label: "Sparkling", color: "#7a5916", dotColor: "#cfb16e" },
];

export const PRICE_PRESETS = [
  { id: "all", label: "All €", min: LOG_MIN_PRICE, max: LOG_MAX_PRICE },
  { id: "under8", label: "Under €8", min: LOG_MIN_PRICE, max: 8 },
  { id: "sweet", label: "€8 to €15", min: 8, max: 15 },
  { id: "over15", label: "€15+", min: 15, max: LOG_MAX_PRICE },
];

export const STYLE_FILTERS = {
  red: [
    {
      id: "all",
      label: "All reds",
      description: "Every matched red wine across all taste styles.",
      match: () => true,
    },
    {
      id: "smooth",
      label: "Smooth & easy",
      description: "Rich red wine without mouth-drying bitterness (Merlot, Malbec, Carménère).",
      match: (w) => w.taste?.is_dry !== false && (w.taste?.tannin ?? 3.0) < 3.1,
    },
    {
      id: "bold",
      label: "Bold & dry",
      description: "Heavier and drier with noticeable mouth grip; built for steak or rich food (Cabernet, Bordeaux).",
      match: (w) => w.taste?.is_dry !== false && (w.taste?.tannin ?? 3.0) >= 3.1,
    },
    {
      id: "sweet",
      label: "Sweet & jammy",
      description: "Noticeably fruity and sweet with zero bitterness (Primitivo, Appassimento, 19 Crimes).",
      match: (w) => w.taste?.is_dry === false,
    },
  ],
  white: [
    {
      id: "all",
      label: "All whites",
      description: "Every matched white wine across all taste styles.",
      match: () => true,
    },
    {
      id: "crisp",
      label: "Crisp & fresh",
      description: "Cold, light, and zippy like a crisp lager (Pinot Grigio, Sauvignon Blanc).",
      match: (w) => w.taste?.is_dry !== false && (w.taste?.intensity ?? 3.0) < 3.2,
    },
    {
      id: "rich",
      label: "Rich & buttery",
      description: "Fuller, rounder, often oaky white (wooded Chardonnay, Chenin Blanc).",
      match: (w) => w.taste?.is_dry !== false && (w.taste?.intensity ?? 3.0) >= 3.2,
    },
    {
      id: "sweet",
      label: "Fruity & sweet",
      description: "Noticeably sweeter, fruit-forward white (Pecorino, sweeter Chardonnay, Viognier).",
      match: (w) => w.taste?.is_dry === false,
    },
  ],
  rose: [
    {
      id: "all",
      label: "All rosés",
      description: "Every matched rosé bottle.",
      match: () => true,
    },
    {
      id: "dry",
      label: "Dry & crisp",
      description: "Light, cold, and refreshing with no noticeable sweetness.",
      match: (w) => w.taste?.is_dry !== false,
    },
    {
      id: "sweet",
      label: "Fruity & sweet",
      description: "Softer and noticeably sweeter berry rosé.",
      match: (w) => w.taste?.is_dry === false,
    },
  ],
  sparkling: [
    {
      id: "all",
      label: "All sparkling",
      description: "Every matched bottle of Champagne, Cava, Prosecco, Crémant, and Moscato.",
      match: () => true,
    },
    {
      id: "dry",
      label: "Dry (Brut)",
      description: "Crisp, dry bubbles like Cava, Crémant, Prosecco Brut, or Champagne.",
      match: (w) => w.taste?.is_dry !== false,
    },
    {
      id: "sweet",
      label: "Sweet",
      description: "Fruity, noticeably sweet sparkling wines like Moscato d'Asti.",
      match: (w) => w.taste?.is_dry === false,
    },
  ],
};

export function isCocktail(w) {
  return /\b(bellini|hugo|spritz|sangria|glühwein|gluhwein|kookwijn|fust|keykeg)\b/i.test(w.title || "");
}

export function isBoxContainer(w) {
  return /\b(box|bib|tap|pak)\b/i.test(`${w.title || ""} ${w.size || ""}`);
}

export function isValidVolume(w) {
  if (w.is_standard_75cl) return true;
  const ml = w.volume_ml;
  if (typeof ml !== "number") return false;
  if (ml >= 375 && ml <= 1500) return true;
  if (ml > 1500 && ml <= 3000 && isBoxContainer(w)) return true;
  return false;
}

export function formatSizeBadge(w) {
  if (w.is_standard_75cl) return "";
  const ml = w.volume_ml;
  if (!ml) return w.size ? String(w.size) : "";
  const isBox = isBoxContainer(w);
  if (ml >= 1000) {
    const l = ml / 1000;
    const lStr = Number.isInteger(l) ? `${l}L` : `${Number(l.toFixed(2))}L`;
    return isBox || ml >= 2000 ? `${lStr} box` : ml === 1500 ? "1.5L magnum" : lStr;
  }
  return `${ml}ml`;
}

export function isChartEligible(w) {
  return (
    w.match_status === "matched" &&
    !w.is_multipack &&
    isValidVolume(w) &&
    w.rating !== null &&
    (w.ratings_count || 0) >= MIN_REVIEWS &&
    !isCocktail(w)
  );
}

export function getBottleStyle(w) {
  const defs = STYLE_FILTERS[w.wine_type] || STYLE_FILTERS.red;
  for (const def of defs) {
    if (def.id !== "all" && def.match(w)) {
      return { id: def.id, label: def.label, description: def.description };
    }
  }
  return { id: "other", label: "Standard", description: "Matched Vivino bottle." };
}

export function formatOrigin(w) {
  const loc = [w.region, w.country].filter(Boolean);
  const uniqueLoc = loc.filter((v, i) => i === 0 || v !== loc[i - 1]);
  const grape = Array.isArray(w.grapes) && w.grapes.length ? w.grapes[0] : null;
  if (uniqueLoc.length && grape) return `${uniqueLoc.join(", ")} · ${grape}`;
  if (uniqueLoc.length) return uniqueLoc.join(", ");
  return grape || "";
}

export function getStoreMeta(storeId) {
  return STORE_MAP[storeId] || STORE_MAP.ah;
}

export function formatStore(w) {
  return getStoreMeta(w.store).label;
}

export function formatStoreShort(w) {
  return getStoreMeta(w.store).shortLabel;
}

export function formatReviews(n) {
  if (n == null) return "";
  if (n >= 10000) return `${Math.round(n / 1000)}k reviews`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k reviews`;
  return `${n} reviews`;
}

export function formatReviewsShort(n) {
  if (n == null) return "";
  if (n >= 10000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return `${n}`;
}

export function getWineTypeMeta(id) {
  return WINE_TYPES.find((t) => t.id === id) || WINE_TYPES[0];
}

export function getAmsterdamToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Amsterdam",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/**
 * Re-evaluate bonus start/end dates dynamically in Europe/Amsterdam time.
 * In `bonusMode === "next_week"`, bottles with an upcoming promo are evaluated at
 * their upcoming promo price so users can preview next week's value band directly.
 */
export function resolveActivePricing(w, todayNl = getAmsterdamToday(), bonusMode = "all") {
  const regular = w.regular_price_eur ?? (w.price_was_eur && w.price_was_eur > w.price_eur ? w.price_was_eur : w.price_eur);
  const promo = w.promo_price_eur ?? (w.price_was_eur && w.price_was_eur > w.price_eur ? w.price_eur : w.card_price_eur ?? null);
  const start = w.bonus_start_date || null;
  const end = w.bonus_end_date || null;
  const elig = (w.promo_eligibility || "").toUpperCase();
  const minQty = w.min_qualifying_qty || 1;
  const isCardOnly = elig === "GALL_CARD" || elig === "CARD_ONLY" || (w.card_price_eur != null && !w.is_offer);
  const isOnlineOnly = elig === "ONLINE_ONLY" || Boolean(w.is_online_only_offer);

  const isFuture = Boolean(start && start > todayNl);
  const isExpired = Boolean(end && end < todayNl);
  const isActive = !isFuture && !isExpired;
  const hasDrop = promo != null && regular != null && promo < regular - 0.001;

  let price_eur = regular;
  let price_was_eur = null;
  let card_price_eur = null;
  let is_offer = false;
  let is_online_only_offer = false;
  let upcoming_bonus = w.upcoming_bonus || null;
  let is_next_week_preview = false;
  let multibuy_desc = null;
  let multibuy_effective_unit_eur = null;

  if (isFuture) {
    if (hasDrop && !isCardOnly && minQty <= 1) {
      upcoming_bonus = {
        price_eur: promo,
        start_date: start,
        end_date: end,
        online_only: isOnlineOnly,
        discount_desc: w.discount_desc || null,
      };
    }
  } else if (isActive) {
    if (isCardOnly) {
      if (hasDrop) card_price_eur = promo;
    } else if (minQty > 1 || w.is_multibuy || w.multibuy_desc) {
      multibuy_desc = w.multibuy_desc || w.discount_desc || null;
      multibuy_effective_unit_eur = w.multibuy_effective_unit_eur ?? null;
    } else if (hasDrop) {
      price_eur = promo;
      price_was_eur = regular;
      is_offer = true;
      is_online_only_offer = isOnlineOnly;
    }
  }

  // Filter out stale upcoming_bonus whose start_date has already arrived
  if (upcoming_bonus && upcoming_bonus.start_date && upcoming_bonus.start_date <= todayNl) {
    // If today reached its start date and no active promo took over, promote it automatically
    if (!is_offer && upcoming_bonus.price_eur < regular - 0.001) {
      price_eur = upcoming_bonus.price_eur;
      price_was_eur = regular;
      is_offer = true;
      is_online_only_offer = Boolean(upcoming_bonus.online_only);
    }
    upcoming_bonus = null;
  }

  // Next week preview mode: plot upcoming bonus bottles at their upcoming price
  if (bonusMode === "next_week" && upcoming_bonus && upcoming_bonus.price_eur < regular - 0.001) {
    price_eur = upcoming_bonus.price_eur;
    price_was_eur = regular;
    is_next_week_preview = true;
    is_online_only_offer = Boolean(upcoming_bonus.online_only);
  }

  const is_multibuy = Boolean(multibuy_desc);
  const has_this_week_deal = is_offer || is_multibuy;

  // Normalize non-standard containers (375ml, 1.5L, 3L box) onto € per 750ml bottle equivalent
  const volMl = w.volume_ml;
  const isNonStd = !w.is_standard_75cl && typeof volMl === "number" && volMl > 0;
  const normFactor = isNonStd ? 750 / volMl : 1;
  const norm = (v) => (v == null ? null : Math.round(v * normFactor * 100) / 100);

  const checkout_price_eur = price_eur;
  const checkout_price_was_eur = price_was_eur;
  const normalized_price_eur = norm(price_eur);
  const normalized_was_eur = norm(price_was_eur);
  const normalized_card_eur = norm(card_price_eur);
  const normalized_upcoming = upcoming_bonus
    ? {
        ...upcoming_bonus,
        checkout_price_eur: upcoming_bonus.price_eur,
        price_eur: norm(upcoming_bonus.price_eur),
      }
    : null;

  return {
    ...w,
    price_eur: normalized_price_eur,
    checkout_price_eur,
    regular_price_eur: norm(regular),
    checkout_regular_price_eur: regular,
    price_was_eur: normalized_was_eur,
    checkout_price_was_eur,
    card_price_eur: normalized_card_eur,
    is_non_standard_size: isNonStd,
    size_badge: formatSizeBadge(w),
    is_offer,
    is_online_only_offer,
    is_multibuy,
    multibuy_desc,
    multibuy_effective_unit_eur: norm(multibuy_effective_unit_eur),
    upcoming_bonus: normalized_upcoming,
    is_next_week_preview,
    has_this_week_deal,
    buy_url: w.product_url || w.ah_url || null,
  };
}

/**
 * Collapse duplicate bottles across selected stores by vivino_wine_id, keeping
 * the cheapest store listing as the primary point and attaching `otherStores`
 * so overlapping bottles never duplicate chart dots or table rows.
 */
function deduplicateByVivino(rows) {
  const byWid = new Map();
  const passthrough = [];

  for (const w of rows) {
    if (!w.vivino_wine_id) {
      passthrough.push({ ...w, otherStores: [] });
      continue;
    }
    // Keep standard 75cl bottles separate from boxes/magnums/half-bottles so a 3L box never erases a 75cl bottle
    const key = `${w.wine_type}:${w.vivino_wine_id}:${w.is_standard_75cl ? "75cl" : "alt"}`;
    if (!byWid.has(key)) byWid.set(key, []);
    byWid.get(key).push(w);
  }

  const out = [...passthrough];
  for (const group of byWid.values()) {
    if (group.length === 1) {
      out.push({ ...group[0], otherStores: [] });
      continue;
    }
    // Keep best listing per distinct store first (avoid same-store duplicate SKUs)
    const perStore = new Map();
    for (const item of group) {
      const prev = perStore.get(item.store);
      if (
        !prev ||
        item.price_eur < prev.price_eur - 0.001 ||
        (Math.abs(item.price_eur - prev.price_eur) <= 0.001 && item.is_offer && !prev.is_offer)
      ) {
        perStore.set(item.store, item);
      }
    }
    const sorted = [...perStore.values()].sort(
      (a, b) =>
        a.price_eur - b.price_eur ||
        (a.is_online_only_offer ? 1 : 0) - (b.is_online_only_offer ? 1 : 0) ||
        getStoreMeta(a.store).priority - getStoreMeta(b.store).priority
    );
    const winner = sorted[0];
    const others = sorted.slice(1).map((o) => ({
      sku: o.sku,
      ah_sku: o.ah_sku,
      store: o.store,
      price_eur: o.price_eur,
      is_offer: o.is_offer,
      is_multibuy: o.is_multibuy,
      multibuy_desc: o.multibuy_desc,
      buy_url: o.buy_url,
      app_only: o.app_only,
    }));
    out.push({ ...winner, otherStores: others });
  }
  return out;
}

/**
 * Compute the complete derived view model from raw wines + UI filter state.
 */
export function computeViewModel(allWines, state) {
  const todayNl = getAmsterdamToday();
  const bonusMode = state.bonusMode || "all";
  const selectedStores = state.stores instanceof Set && state.stores.size > 0
    ? state.stores
    : new Set(DEFAULT_STORE_IDS);

  const hasHighEndStores = [...selectedStores].some((id) => getStoreMeta(id).group !== "supermarket");
  const axisCap = hasHighEndStores ? LOG_MAX_PRICE : SUPERMARKET_MAX_PRICE;

  const resolvedAll = allWines.map((w) => resolveActivePricing(w, todayNl, bonusMode));

  // Count eligible wines per store (in active wineType) for the store toggle pills
  const storeCounts = Object.fromEntries(ALL_STORE_IDS.map((id) => [id, 0]));
  for (const w of resolvedAll) {
    if (!isChartEligible(w)) continue;
    if (w.wine_type !== state.wineType) continue;
    if (storeCounts[w.store] !== undefined) storeCounts[w.store] += 1;
  }

  // Filter to selected stores and deduplicate overlaps per wineType
  const storeScoped = resolvedAll.filter((w) => isChartEligible(w) && selectedStores.has(w.store));
  const dedupedAllTypes = deduplicateByVivino(storeScoped);

  const countsByType = { red: 0, white: 0, rose: 0, sparkling: 0 };
  for (const w of dedupedAllTypes) {
    if (countsByType[w.wine_type] !== undefined) countsByType[w.wine_type] += 1;
  }

  const typePool = dedupedAllTypes.filter((w) => w.wine_type === state.wineType);

  const styleDefs = STYLE_FILTERS[state.wineType] || STYLE_FILTERS.red;
  const styleCounts = {};
  for (const def of styleDefs) {
    styleCounts[def.id] = typePool.filter((w) => def.match(w)).length;
  }

  const activeStyleDef = styleDefs.find((d) => d.id === state.styleFilter) || styleDefs[0];

  const universe = typePool
    .filter((w) => activeStyleDef.match(w))
    .sort((a, b) => a.price_eur - b.price_eur || b.rating - a.rating || (b.ratings_count || 0) - (a.ratings_count || 0));

  // Upper Pareto envelope F(p) = max rating among universe wines with price <= p
  const frontier = [];
  let maxR = -Infinity;
  for (const w of universe) {
    if (w.rating > maxR) {
      frontier.push(w);
      maxR = w.rating;
    }
  }

  const frontierAt = (p) => {
    let best = 0;
    for (const f of frontier) {
      if (f.price_eur <= p) best = f.rating;
      else break;
    }
    return best;
  };

  const maxUniversePrice = universe.length
    ? Math.max(40, Math.min(axisCap, Math.ceil(universe[universe.length - 1].price_eur * 1.08)))
    : 50;
  const isUnboundedMax = state.maxPrice >= maxUniversePrice - 0.5 || state.maxPrice >= LOG_MAX_PRICE - 0.5;

  const bonusCounts = { this_week: 0, next_week: 0 };

  const stackSeen = new Map();
  const points = universe.map((w) => {
    const top = frontierAt(w.price_eur);
    const gap = +(top - w.rating).toFixed(2);
    const inBand = gap <= BAND_EPS + 1e-9;
    const inPriceWindow = w.price_eur >= state.minPrice - 1e-9 && (isUnboundedMax || w.price_eur <= state.maxPrice + 1e-9);

    if (w.has_this_week_deal && inBand && inPriceWindow) bonusCounts.this_week += 1;
    if (w.upcoming_bonus) bonusCounts.next_week += 1;

    const matchesBonus =
      bonusMode === "all"
        ? true
        : bonusMode === "this_week"
          ? w.has_this_week_deal
          : w.is_next_week_preview;

    // In next_week mode, show all upcoming deals in price window (even if slightly below frontier)
    // when none sit inside the 0.15★ band, or keep band consistency:
    const inSelection = (bonusMode === "next_week" ? matchesBonus && inPriceWindow : inBand && inPriceWindow && matchesBonus);

    const bucketKey = `${Math.round(w.price_eur * 4)}_${w.rating.toFixed(1)}`;
    const stackIndex = stackSeen.get(bucketKey) || 0;
    stackSeen.set(bucketKey, stackIndex + 1);

    return {
      ...w,
      frontierRating: top,
      gap,
      inBand,
      inPriceWindow,
      matchesBonus,
      inSelection,
      stackIndex,
      styleInfo: getBottleStyle(w),
    };
  });

  const sortBy = state.sortBy || "rating";
  const tableRows = points
    .filter((p) => p.inSelection)
    .sort((a, b) => {
      if (sortBy === "price") {
        return a.price_eur - b.price_eur || b.rating - a.rating || (b.ratings_count || 0) - (a.ratings_count || 0);
      }
      return b.rating - a.rating || a.price_eur - b.price_eur || (b.ratings_count || 0) - (a.ratings_count || 0);
    });

  const bandPoints = points.filter((p) => p.inBand);

  // Per-store best bottle & count in current selection (answers "which supermarket wins for the money")
  const storeSelectionCounts = Object.fromEntries(ALL_STORE_IDS.map((id) => [id, 0]));
  const storeBestInWindow = new Map();
  for (const p of points) {
    if (p.inSelection) {
      storeSelectionCounts[p.store] = (storeSelectionCounts[p.store] || 0) + 1;
      const prev = storeBestInWindow.get(p.store);
      if (
        !prev ||
        p.rating > prev.rating ||
        (p.rating === prev.rating && p.price_eur < prev.price_eur)
      ) {
        storeBestInWindow.set(p.store, p);
      }
    }
  }

  return {
    countsByType,
    storeCounts,
    storeSelectionCounts,
    storeBestInWindow,
    bonusCounts,
    styleDefs,
    styleCounts,
    activeStyleDef,
    universe: points,
    frontier,
    frontierAt,
    bandPoints,
    tableRows,
    maxUniversePrice,
  };
}

export function findBetterAlternative(bottle, vm) {
  if (!bottle || !vm.bandPoints.length) return null;
  const cheaperBetter = vm.bandPoints
    .filter((b) => String(b.sku) !== String(bottle.sku) && b.price_eur <= bottle.price_eur + 0.01 && b.rating > bottle.rating)
    .sort((a, b) => b.rating - a.rating || a.price_eur - b.price_eur);
  if (cheaperBetter.length) return cheaperBetter[0];

  const cheaperSame = vm.bandPoints
    .filter((b) => String(b.sku) !== String(bottle.sku) && b.price_eur < bottle.price_eur && b.rating >= bottle.rating)
    .sort((a, b) => a.price_eur - b.price_eur || b.rating - a.rating);
  return cheaperSame[0] || null;
}

export function searchAllWines(allWines, query) {
  const q = (query || "").trim().toLowerCase();
  if (q.length < 2) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const w of allWines) {
    const hay = `${w.title} ${w.vivino_name || ""} ${w.winery || ""} ${w.region || ""} ${w.country || ""} ${w.store || ""} ${(w.grapes || []).join(" ")}`.toLowerCase();
    if (!terms.every((t) => hay.includes(t))) continue;
    const titleHit = (w.title || "").toLowerCase().includes(q) ? 2 : 0;
    const matchedBonus = w.match_status === "matched" ? 1 : 0;
    scored.push({ w, score: titleHit + matchedBonus, votes: w.ratings_count || 0 });
  }
  scored.sort((a, b) => b.score - a.score || b.votes - a.votes || a.w.price_eur - b.w.price_eur);
  return scored.slice(0, 12).map((s) => s.w);
}
