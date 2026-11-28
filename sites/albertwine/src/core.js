/**
 * Pure domain core for Albert Wine.
 * Zero DOM dependencies: computes the active wine universe, plain-English style
 * buckets, the 0.15★ best-value band, price-window membership, overplot stacking,
 * sorting, and aisle comparisons from one single source of truth.
 */

export const BAND_EPS = 0.15;
export const MIN_REVIEWS = 100;
export const LOG_MIN_PRICE = 2.5;
export const LOG_MAX_PRICE = 75;

export const WINE_TYPES = [
  { id: "red", label: "Red", color: "#8a0e28", dotColor: "#c92444" },
  { id: "white", label: "White", color: "#946100", dotColor: "#e0ac2b" },
  { id: "rose", label: "Rosé", color: "#b8224e", dotColor: "#e34f77" },
  { id: "sparkling", label: "Sparkling", color: "#7a5916", dotColor: "#cfb16e" },
];

export const PRICE_PRESETS = [
  { id: "all", label: "All €", min: LOG_MIN_PRICE, max: LOG_MAX_PRICE },
  { id: "under8", label: "Under €8", min: LOG_MIN_PRICE, max: 8 },
  { id: "sweet", label: "€7 to €15", min: 7, max: 15 },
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
  return /\bbellini\b/i.test(w.title || "");
}

export function isChartEligible(w) {
  return (
    w.match_status === "matched" &&
    w.is_standard_75cl &&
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

export function formatStore(w) {
  return w.store === "gall" ? "Gall & Gall" : "Albert Heijn";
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
 * Re-evaluate bonus start/end dates dynamically in Europe/Amsterdam time so
 * weekend "vanaf maandag" previews never pollute today's shelf prices, and
 * Monday bonuses activate automatically at midnight.
 */
export function resolveActivePricing(w, todayNl = getAmsterdamToday()) {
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
  let upcoming_bonus = null;
  let multibuy_desc = null;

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
    } else if (minQty > 1) {
      multibuy_desc = w.multibuy_desc || w.discount_desc || null;
    } else if (hasDrop) {
      price_eur = promo;
      price_was_eur = regular;
      is_offer = true;
      is_online_only_offer = isOnlineOnly;
    }
  }

  return {
    ...w,
    price_eur,
    regular_price_eur: regular,
    price_was_eur,
    card_price_eur,
    is_offer,
    is_online_only_offer,
    upcoming_bonus,
    multibuy_desc,
  };
}

/**
 * Compute the complete derived view model from raw wines + UI filter state.
 * - Universe filters (wineType, styleFilter, ahOnly) determine which wines exist
 *   and recompute the upper Pareto envelope F(p) and 0.15★ value band.
 * - Window filters (minPrice, maxPrice, offerOnly) select WITHIN the band
 *   without shifting the frontier.
 */
export function computeViewModel(allWines, state) {
  const todayNl = getAmsterdamToday();
  const resolvedWines = allWines.map((w) => resolveActivePricing(w, todayNl));

  const countsByType = { red: 0, white: 0, rose: 0, sparkling: 0 };
  for (const w of resolvedWines) {
    if (!isChartEligible(w)) continue;
    if (state.ahOnly && w.store !== "ah") continue;
    if (countsByType[w.wine_type] !== undefined) countsByType[w.wine_type] += 1;
  }

  const typePool = resolvedWines.filter((w) => {
    if (!isChartEligible(w)) return false;
    if (w.wine_type !== state.wineType) return false;
    if (state.ahOnly && w.store !== "ah") return false;
    return true;
  });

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

  const stackSeen = new Map();
  const points = universe.map((w) => {
    const top = frontierAt(w.price_eur);
    const gap = +(top - w.rating).toFixed(2);
    const inBand = gap <= BAND_EPS + 1e-9;
    const inPriceWindow = w.price_eur >= state.minPrice - 1e-9 && w.price_eur <= state.maxPrice + 1e-9;
    const matchesOffer = !state.offerOnly || w.is_offer;
    const inSelection = inBand && inPriceWindow && matchesOffer;

    const bucketKey = `${Math.round(w.price_eur * 4)}_${w.rating.toFixed(1)}`;
    const stackIndex = stackSeen.get(bucketKey) || 0;
    stackSeen.set(bucketKey, stackIndex + 1);

    return {
      ...w,
      frontierRating: top,
      gap,
      inBand,
      inPriceWindow,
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

  const maxUniversePrice = universe.length
    ? Math.max(40, Math.min(LOG_MAX_PRICE, Math.ceil(universe[universe.length - 1].price_eur * 1.08)))
    : 50;

  return {
    countsByType,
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

/**
 * Find the best cheaper-or-equal in-band bottle that dominates a below-band bottle.
 */
export function findBetterAlternative(bottle, vm) {
  if (!bottle || !vm.bandPoints.length) return null;
  const cheaperBetter = vm.bandPoints
    .filter((b) => b.sku !== bottle.sku && b.price_eur <= bottle.price_eur + 0.01 && b.rating > bottle.rating)
    .sort((a, b) => b.rating - a.rating || a.price_eur - b.price_eur);
  if (cheaperBetter.length) return cheaperBetter[0];

  const cheaperSame = vm.bandPoints
    .filter((b) => b.sku !== bottle.sku && b.price_eur < bottle.price_eur && b.rating >= bottle.rating)
    .sort((a, b) => a.price_eur - b.price_eur || b.rating - a.rating);
  return cheaperSame[0] || null;
}

export function searchAllWines(allWines, query) {
  const q = (query || "").trim().toLowerCase();
  if (q.length < 2) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const w of allWines) {
    const hay = `${w.title} ${w.vivino_name || ""} ${w.winery || ""} ${w.region || ""} ${w.country || ""} ${(w.grapes || []).join(" ")}`.toLowerCase();
    if (!terms.every((t) => hay.includes(t))) continue;
    const titleHit = (w.title || "").toLowerCase().includes(q) ? 2 : 0;
    const matchedBonus = w.match_status === "matched" ? 1 : 0;
    scored.push({ w, score: titleHit + matchedBonus, votes: w.ratings_count || 0 });
  }
  scored.sort((a, b) => b.score - a.score || b.votes - a.votes || a.w.price_eur - b.w.price_eur);
  return scored.slice(0, 10).map((s) => s.w);
}
