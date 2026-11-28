/**
 * Pure domain core for Albert Wine.
 * Zero DOM dependencies: computes the active wine universe across Dutch
 * supermarkets, wholesale, and specialist shops; deduplicates cross-store
 * Vivino matches at the cheapest selected store; handles active offers and
 * next-week previews; and computes the 0.15★ top-value band.
 */

export const BAND_EPS = 0.15;
export const MIN_REVIEWS = 100;
export const LOG_MIN_PRICE = 2.5;
export const LOG_MAX_PRICE = 250;
export const SUPERMARKET_MAX_PRICE = 250;

export const STORE_GROUPS = [
  { id: "supermarket", label: "Supermarkets", defaultOn: true },
  { id: "wholesale", label: "Wholesale", defaultOn: false },
  { id: "specialist", label: "Specialists", defaultOn: false },
];

export const STORES = [
  // Supermarkets (default ON)
  { id: "ah", group: "supermarket", shortLabel: "AH", label: "Albert Heijn", buyLabel: "AH ↗", priority: 1 },
  { id: "gall", group: "supermarket", shortLabel: "Gall", label: "Gall & Gall", buyLabel: "Gall ↗", priority: 2 },
  { id: "jumbo", group: "supermarket", shortLabel: "Jumbo", label: "Jumbo", buyLabel: "Jumbo ↗", priority: 3 },
  { id: "picnic", group: "supermarket", shortLabel: "Picnic", label: "Picnic", buyLabel: "Picnic app ↗", priority: 4 },
  { id: "plus", group: "supermarket", shortLabel: "PLUS", label: "PLUS", buyLabel: "PLUS ↗", priority: 5 },
  { id: "dirk", group: "supermarket", shortLabel: "Dirk", label: "Dirk", buyLabel: "Dirk ↗", priority: 6 },
  { id: "hoogvliet", group: "supermarket", shortLabel: "Hoogvliet", label: "Hoogvliet", buyLabel: "Hoogvliet ↗", priority: 7 },
  { id: "dekamarkt", group: "supermarket", shortLabel: "Deka", label: "DekaMarkt", buyLabel: "Deka ↗", priority: 8 },
  { id: "vomar", group: "supermarket", shortLabel: "Vomar", label: "Vomar", buyLabel: "Vomar ↗", priority: 9 },
  { id: "aldi", group: "supermarket", shortLabel: "Aldi", label: "Aldi", buyLabel: "Aldi ↗", priority: 10 },
  { id: "lidl", group: "supermarket", shortLabel: "Lidl", label: "Lidl", buyLabel: "Lidl ↗", priority: 11 },
  // Wholesale (opt-in)
  { id: "hanos", group: "wholesale", shortLabel: "HANOS", label: "HANOS", buyLabel: "HANOS ↗", priority: 12 },
  // Specialists (opt-in)
  { id: "valkwijn", group: "specialist", shortLabel: "Valk Wijn", label: "Valk Wijn", buyLabel: "Valk Wijn ↗", priority: 13 },
  { id: "colaris", group: "specialist", shortLabel: "Colaris", label: "Colaris", buyLabel: "Colaris ↗", priority: 14 },
  { id: "okhuysen", group: "specialist", shortLabel: "Okhuysen", label: "Okhuysen", buyLabel: "Okhuysen ↗", priority: 15 },
  { id: "mitra", group: "specialist", shortLabel: "Mitra", label: "Mitra", buyLabel: "Mitra ↗", priority: 16 },
  { id: "dirckiii", group: "specialist", shortLabel: "DirckIII", label: "DirckIII", buyLabel: "DirckIII ↗", priority: 17 },
  { id: "wijnbeurs", group: "specialist", shortLabel: "Wijnbeurs", label: "Wijnbeurs", buyLabel: "Wijnbeurs ↗", priority: 18 },
  { id: "wijnvoordeel", group: "specialist", shortLabel: "Wijnvoordeel", label: "Wijnvoordeel", buyLabel: "Wijnvoordeel ↗", priority: 19 },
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

// Progressive non-empty caps grounded in Dutch supermarket pricing (median €10.49)
export const PRICE_PRESETS = [
  { id: "under10", label: "Under €10", min: null, max: 9.99 },
  { id: "under20", label: "Under €20", min: null, max: 20 },
  { id: "over20", label: "€20+", min: 20.01, max: null },
  { id: "all", label: "All prices", min: null, max: null },
];

export const STYLE_FILTERS = {
  red: [
    {
      id: "all",
      label: "All reds",
      description: "All red wines.",
      match: () => true,
    },
    {
      id: "smooth",
      label: "Soft & dry",
      description: "Dry red wine with low bitterness (Merlot, Malbec, Carménère).",
      match: (w) => w.taste?.is_dry !== false && w.taste?.tannin != null && w.taste.tannin < 3.1,
    },
    {
      id: "bold",
      label: "Full & dry",
      description: "Dry, heavier red wine with firm bitterness for rich food (Cabernet, Bordeaux).",
      match: (w) => w.taste?.is_dry !== false && w.taste?.tannin != null && w.taste.tannin >= 3.1,
    },
    {
      id: "sweet",
      label: "Fruity & sweet",
      description: "Sweeter red wine with little bitterness (Primitivo, Appassimento).",
      match: (w) => w.taste?.is_dry === false,
    },
  ],
  white: [
    {
      id: "all",
      label: "All whites",
      description: "All white wines.",
      match: () => true,
    },
    {
      id: "crisp",
      label: "Light & dry",
      description: "Dry, light white wine, similar in freshness to a crisp lager (Pinot Grigio, Sauvignon Blanc).",
      match: (w) => w.taste?.is_dry !== false && w.taste?.intensity != null && w.taste.intensity < 3.2,
    },
    {
      id: "rich",
      label: "Full & dry",
      description: "Dry, fuller white wine, often aged in oak (oaked Chardonnay, Chenin Blanc).",
      match: (w) => w.taste?.is_dry !== false && w.taste?.intensity != null && w.taste.intensity >= 3.2,
    },
    {
      id: "sweet",
      label: "Fruity & sweet",
      description: "Sweeter white wine with stronger fruit taste (Viognier, sweeter Chardonnay).",
      match: (w) => w.taste?.is_dry === false,
    },
  ],
  rose: [
    {
      id: "all",
      label: "All rosés",
      description: "All rosé wines.",
      match: () => true,
    },
    {
      id: "dry",
      label: "Dry",
      description: "Light, dry rosé with no sweetness.",
      match: (w) => w.taste?.is_dry === true,
    },
    {
      id: "sweet",
      label: "Sweet",
      description: "Sweeter rosé with berry fruit.",
      match: (w) => w.taste?.is_dry === false,
    },
  ],
  sparkling: [
    {
      id: "all",
      label: "All sparkling",
      description: "All sparkling wines.",
      match: () => true,
    },
    {
      id: "dry",
      label: "Dry (Brut)",
      description: "Dry sparkling wine (Cava, Crémant, Prosecco Brut, Champagne).",
      match: (w) =>
        w.taste?.is_dry === true ||
        (w.taste?.is_dry == null && /\b(brut|extra\s*brut|sec|nature)\b/i.test(w.title || "")),
    },
    {
      id: "sweet",
      label: "Sweet",
      description: "Sweet sparkling wine (Moscato d'Asti).",
      match: (w) => w.taste?.is_dry === false,
    },
  ],
};

export function isCocktail(w) {
  return /\b(bellini|hugo|spritz|sangria|glühwein|gluhwein|kookwijn|fust|keykeg)\b/i.test(w.title || "");
}

export function isBoxContainer(w) {
  const hay = `${w.title || ""} ${w.size || ""}`;
  if (/\b(gift\s*box|black\s*box|collection\s*case|wooden|kist|cadeau|geschenk|owc)\b/i.test(hay)) {
    return false;
  }
  return /\b(bag[\s-]*in[\s-]*box|bib|wijntap|tap|schenkpak|wijnbox)\b/i.test(hay);
}

export function isValidVolume(w) {
  if (w.is_standard_75cl) return true;
  const ml = w.volume_ml;
  if (typeof ml !== "number") return false;
  if (ml >= 375 && ml <= 1500) return true;
  if (ml > 1500 && ml <= 3000 && isBoxContainer(w)) return true;
  return false;
}

export function formatVolume(ml, isBox = false, fallbackSize = "") {
  if (typeof ml === "number" && ml > 0) {
    if (ml >= 1000) {
      const l = ml / 1000;
      const lStr = Number.isInteger(l) ? `${l} L` : `${Number(l.toFixed(2))} L`;
      return isBox || ml >= 2000 ? `${lStr} box` : lStr;
    }
    return `${Math.round(ml)} ml`;
  }
  return fallbackSize ? String(fallbackSize).replace(/(\d),(\d)/g, "$1.$2") : "750 ml";
}

export function formatSizeBadge(w) {
  if (w.is_standard_75cl) return "";
  return formatVolume(w.volume_ml, isBoxContainer(w), w.size);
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
  return { id: "unknown", label: "—", description: null };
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
 * Re-evaluate offer start/end dates dynamically in Europe/Amsterdam time.
 * In `dealView === "next_week"`, bottles with an upcoming offer are evaluated at
 * their upcoming offer price.
 */
export function resolveActivePricing(w, todayNl = getAmsterdamToday(), dealView = "all") {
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

  if (upcoming_bonus && upcoming_bonus.start_date && upcoming_bonus.start_date <= todayNl) {
    if (!is_offer && upcoming_bonus.price_eur < regular - 0.001) {
      price_eur = upcoming_bonus.price_eur;
      price_was_eur = regular;
      is_offer = true;
      is_online_only_offer = Boolean(upcoming_bonus.online_only);
    }
    upcoming_bonus = null;
  }

  if (dealView === "next_week" && upcoming_bonus && upcoming_bonus.price_eur < regular - 0.001) {
    price_eur = upcoming_bonus.price_eur;
    price_was_eur = regular;
    is_next_week_preview = true;
    is_online_only_offer = Boolean(upcoming_bonus.online_only);
  }

  const is_multibuy = Boolean(multibuy_desc);
  const has_this_week_deal = is_offer || is_multibuy;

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

function deduplicateByVivino(rows) {
  const byWid = new Map();
  const passthrough = [];

  for (const w of rows) {
    if (!w.vivino_wine_id) {
      passthrough.push({ ...w, otherStores: [] });
      continue;
    }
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
    const perStore = new Map();
    for (const item of group) {
      const prev = perStore.get(item.store);
      if (
        !prev ||
        item.price_eur < prev.price_eur - 0.001 ||
        (Math.abs(item.price_eur - prev.price_eur) <= 0.001 && item.is_offer && !prev.is_offer) ||
        (Math.abs(item.price_eur - prev.price_eur) <= 0.001 && item.ah_sku && !prev.ah_sku)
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

export function computeViewModel(state) {
  const allWines = state.catalog.wines;
  const todayNl = getAmsterdamToday();
  const dealView = state.dealView || "all";
  const selectedStores = state.selectedStores;

  const hasHighEndStores = [...selectedStores].some((id) => getStoreMeta(id).group !== "supermarket");
  const axisCap = hasHighEndStores ? LOG_MAX_PRICE : SUPERMARKET_MAX_PRICE;

  const resolvedAll = allWines.map((w) => resolveActivePricing(w, todayNl, dealView));

  const storeCounts = Object.fromEntries(ALL_STORE_IDS.map((id) => [id, 0]));
  for (const w of resolvedAll) {
    if (!isChartEligible(w)) continue;
    if (w.wine_type !== state.wineType) continue;
    if (storeCounts[w.store] !== undefined) storeCounts[w.store] += 1;
  }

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
    ? Math.max(40, Math.ceil(universe[universe.length - 1].price_eur * 1.08))
    : 50;

  const effMin = state.priceRange.min == null ? LOG_MIN_PRICE : state.priceRange.min;
  const effMax = state.priceRange.max == null ? maxUniversePrice : state.priceRange.max;
  const isUnboundedMin = state.priceRange.min == null;
  const isUnboundedMax = state.priceRange.max == null || effMax >= maxUniversePrice - 0.5;

  const dealCounts = { on_offer: 0, next_week: 0 };
  let nextWeekStartDate = null;

  const stackSeen = new Map();
  const points = universe.map((w) => {
    const top = frontierAt(w.price_eur);
    const gap = +(top - w.rating).toFixed(2);
    const inBand = gap <= BAND_EPS + 1e-9;
    const upperBudgetPrice = Math.max(w.price_eur, w.checkout_price_eur ?? w.price_eur);
    const inPriceWindow =
      (isUnboundedMin || w.price_eur >= effMin - 1e-9) &&
      (isUnboundedMax || upperBudgetPrice <= effMax + 1e-9);

    if (w.has_this_week_deal && inBand) dealCounts.on_offer += 1;
    if (w.upcoming_bonus) {
      dealCounts.next_week += 1;
      if (!nextWeekStartDate || (w.upcoming_bonus.start_date && w.upcoming_bonus.start_date < nextWeekStartDate)) {
        nextWeekStartDate = w.upcoming_bonus.start_date;
      }
    }

    const matchesDeal =
      dealView === "all"
        ? true
        : dealView === "on_offer"
          ? w.has_this_week_deal
          : w.is_next_week_preview;

    // Consistent rule across all modes: top-value band + price window + deal filter
    // (In next_week preview, show all upcoming offers inside the price window so users
    // can inspect every upcoming deal clearly, with a preview notice explaining why.)
    const inSelection =
      dealView === "next_week"
        ? matchesDeal && inPriceWindow
        : inBand && inPriceWindow && matchesDeal;

    const bucketKey = `${Math.round(w.price_eur * 4)}_${w.rating.toFixed(1)}`;
    const stackIndex = stackSeen.get(bucketKey) || 0;
    stackSeen.set(bucketKey, stackIndex + 1);

    return {
      ...w,
      frontierRating: top,
      gap,
      inBand,
      inPriceWindow,
      matchesDeal,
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

  let dominatedBy = null;
  if (!tableRows.length && dealView === "all" && frontier.length && !isUnboundedMin) {
    const cheaperWinners = frontier.filter((f) => f.price_eur < effMin - 1e-9);
    if (cheaperWinners.length) {
      dominatedBy = cheaperWinners[cheaperWinners.length - 1];
    }
  }

  return {
    countsByType,
    storeCounts,
    dealCounts,
    nextWeekStartDate,
    styleDefs,
    styleCounts,
    activeStyleDef,
    universe: points,
    frontier,
    frontierAt,
    bandPoints,
    dominatedBy,
    tableRows,
    maxUniversePrice,
    effMin,
    effMax,
    isUnboundedMin,
    isUnboundedMax,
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
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.votes - a.votes ||
      a.w.price_eur - b.w.price_eur ||
      (b.w.ah_sku ? 1 : 0) - (a.w.ah_sku ? 1 : 0)
  );
  const deduped = [];
  const seen = new Set();
  for (const item of scored) {
    const w = item.w;
    const key = `${w.store}:${w.vivino_wine_id || (w.title || "").toLowerCase().trim()}:${w.volume_ml || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(w);
    if (deduped.length >= 12) break;
  }
  return deduped;
}
