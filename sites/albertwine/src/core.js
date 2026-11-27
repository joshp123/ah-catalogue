/**
 * Pure domain core for Albert Wine.
 * Zero DOM dependencies: computes the active wine universe, the 0.15★ best-value
 * Pareto band, price-window membership, overplot stacking, and aisle comparisons
 * from one single source of truth so chart and table can never disagree.
 */

export const BAND_EPS = 0.15;
export const MIN_REVIEWS = 100;
export const LOG_MIN_PRICE = 2.5;
export const LOG_MAX_PRICE = 75;

export const WINE_TYPES = [
  { id: "red", label: "Red" },
  { id: "white", label: "White" },
  { id: "rose", label: "Rosé" },
  { id: "sparkling", label: "Sparkling" },
];

export const PRICE_PRESETS = [
  { id: "all", label: "All €", min: LOG_MIN_PRICE, max: LOG_MAX_PRICE },
  { id: "under8", label: "Under €8", min: LOG_MIN_PRICE, max: 8 },
  { id: "sweet", label: "€7 to €15", min: 7, max: 15 },
  { id: "over15", label: "€15+", min: 15, max: LOG_MAX_PRICE },
];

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

export function formatTasteLabel(w) {
  const t = w.taste || {};
  // Sparkling wines on Vivino omit sweetness for dry Brut/Champagne and only set it on sweet bottles.
  if (w.wine_type === "sparkling") {
    if (t.is_dry === false) return "Sweet sparkling";
    return t.body_label ? `${t.body_label}, dry` : "Dry sparkling";
  }
  const parts = [];
  if (t.body_label) parts.push(t.body_label);
  if (t.dryness_label) parts.push(t.dryness_label.toLowerCase());
  return parts.length ? parts.join(", ") : "—";
}

export function formatOrigin(w) {
  const loc = [w.region, w.country].filter(Boolean);
  // Deduplicate if region == country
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
  if (n >= 100000) return `${Math.round(n / 1000)}k reviews`;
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

/**
 * Compute the complete derived view model from raw wines + UI filter state.
 * - Universe filters (wineType, dryOnly, ahOnly) determine which wines exist
 *   and recompute the upper Pareto envelope F(p) and 0.15★ value band.
 * - Window filters (minPrice, maxPrice, offerOnly) select WITHIN the band
 *   without shifting the frontier.
 */
export function computeViewModel(allWines, state) {
  const countsByType = { red: 0, white: 0, rose: 0, sparkling: 0 };
  for (const w of allWines) {
    if (!isChartEligible(w)) continue;
    if (state.dryOnly && w.taste?.is_dry === false) continue;
    if (state.ahOnly && w.store !== "ah") continue;
    if (countsByType[w.wine_type] !== undefined) countsByType[w.wine_type] += 1;
  }

  const universe = allWines
    .filter((w) => {
      if (!isChartEligible(w)) return false;
      if (w.wine_type !== state.wineType) return false;
      if (state.dryOnly && w.taste?.is_dry === false) return false;
      if (state.ahOnly && w.store !== "ah") return false;
      return true;
    })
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

  // Annotate every wine in the universe + assign deterministic overplot stack index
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
    };
  });

  // Table rows = EXACTLY the selected in-band points, sorted by PRICE ascending
  // so reading down the table matches reading left-to-right along the band.
  const tableRows = points
    .filter((p) => p.inSelection)
    .sort((a, b) => a.price_eur - b.price_eur || b.rating - a.rating || (b.ratings_count || 0) - (a.ratings_count || 0));

  const bandPoints = points.filter((p) => p.inBand);

  // Price bounds of universe for chart clamping
  const maxUniversePrice = universe.length
    ? Math.max(40, Math.min(LOG_MAX_PRICE, Math.ceil(universe[universe.length - 1].price_eur * 1.08)))
    : 50;

  return {
    countsByType,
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
