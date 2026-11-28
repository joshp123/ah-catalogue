/**
 * Pure domain core for Beerculator (multi-store, NL + UK).
 * Zero DOM dependencies: additive drink tabs (Beer, Cider & radler, 0.0),
 * multi-select style checkboxes (with Fruit & pastry opt-in),
 * country-aware store registries & currency (€ for NL, £ for UK),
 * active-today & next-week offer resolution, 0.15★ dominance-trimmed
 * best-value band, cross-store pack deduplication, sorting, and aisle lookup.
 */

export const BAND_EPS = 0.15;
export const DOMINANCE_RATIO = 0.75; // drop a beer if one rated >= costs 25% less

export const BEER_TABS = [
  { id: "beer", label: "Beer", dotClass: "tab-dot-beer" },
  { id: "cider_radler", label: "Cider & radler", dotClass: "tab-dot-cider" },
  { id: "na", label: "0.0", dotClass: "tab-dot-na" },
];

export const DEFAULT_TAB_IDS = ["beer"];

export const STORE_GROUPS = [
  { id: "supermarket", label: "Supermarkets", defaultOn: true },
  { id: "wholesale", label: "Wholesale", defaultOn: false },
  { id: "specialist", label: "Specialists", defaultOn: false },
];

export const STORES_BY_COUNTRY = {
  nl: [
    { id: "ah", group: "supermarket", label: "Albert Heijn", shortLabel: "AH" },
    { id: "jumbo", group: "supermarket", label: "Jumbo", shortLabel: "Jumbo" },
    { id: "dirk", group: "supermarket", label: "Dirk", shortLabel: "Dirk" },
    { id: "picnic", group: "supermarket", label: "Picnic", shortLabel: "Picnic" },
    { id: "lidl", group: "supermarket", label: "Lidl", shortLabel: "Lidl" },
    { id: "aldi", group: "supermarket", label: "Aldi", shortLabel: "Aldi" },
    { id: "hanos", group: "wholesale", label: "HANOS", shortLabel: "HANOS" },
    { id: "sligro", group: "wholesale", label: "Sligro", shortLabel: "Sligro" },
    { id: "drankdozijn", group: "specialist", label: "Drankdozijn", shortLabel: "Drankdozijn" },
    { id: "beerrepublic", group: "specialist", label: "BeerRepublic", shortLabel: "BeerRepublic" },
  ],
  gb: [
    { id: "tesco_uk", group: "supermarket", label: "Tesco", shortLabel: "Tesco" },
    { id: "sainsburys_uk", group: "supermarket", label: "Sainsbury's", shortLabel: "Sainsbury's" },
    { id: "asda_uk", group: "supermarket", label: "Asda", shortLabel: "Asda" },
    { id: "waitrose_uk", group: "supermarket", label: "Waitrose", shortLabel: "Waitrose" },
    { id: "ms_uk", group: "supermarket", label: "M&S Foodhall", shortLabel: "M&S" },
    { id: "ocado_uk", group: "supermarket", label: "Ocado", shortLabel: "Ocado" },
    { id: "aldi_uk", group: "supermarket", label: "Aldi UK", shortLabel: "Aldi" },
    { id: "lidl_uk", group: "supermarket", label: "Lidl UK", shortLabel: "Lidl" },
  ],
};

export const STORES = [...STORES_BY_COUNTRY.nl, ...STORES_BY_COUNTRY.gb];
export const ALL_STORE_IDS = STORES.map((s) => s.id);
export const DEFAULT_STORE_IDS = STORES_BY_COUNTRY.nl.filter((s) => s.group === "supermarket").map((s) => s.id);
const STORE_MAP = new Map(STORES.map((s) => [s.id, s]));

export function getStoresForCountry(country = "nl") {
  return STORES_BY_COUNTRY[country] || STORES_BY_COUNTRY.nl;
}

export function getDefaultStoreIds(country = "nl") {
  return getStoresForCountry(country)
    .filter((s) => s.group === "supermarket")
    .map((s) => s.id);
}

export function getCurrencySymbol(country = "nl") {
  return country === "gb" ? "£" : "€";
}

export function getStoreMeta(id) {
  return (
    STORE_MAP.get(id) || {
      id: id || "ah",
      group: "supermarket",
      label: id || "AH",
      shortLabel: id || "AH",
    }
  );
}

export const STYLE_DEFS = {
  beer: [
    { id: "pils_lager", label: "Pils & lager", description: "Pilsners, helles, export, Mexican & dark lagers.", defaultOn: true },
    { id: "blond", label: "Blond & golden", description: "Belgian blond, saison, golden ale, bitter, kölsch & amber ale.", defaultOn: true },
    { id: "tripel_strong", label: "Tripel & strong", description: "Tripels, Belgian strong golden ales & bière brut.", defaultOn: true },
    { id: "dubbel_quad", label: "Dubbel & quad", description: "Dark abbey ales, quadrupels, barleywines & strong ales.", defaultOn: true },
    { id: "ipa", label: "IPA & pale ale", description: "West Coast, hazy/NEIPA, double/triple IPA & pale ales.", defaultOn: true },
    { id: "wit_weizen", label: "Wit & weizen", description: "Witbier, hefeweizen, dunkelweizen & wheat ales.", defaultOn: true },
    { id: "bock_stout", label: "Bock & stout", description: "Bocks, doppelbocks, stouts & porters (excluding pastry).", defaultOn: true },
    { id: "lambic_wild", label: "Lambic & wild", description: "Traditional gueuze, kriek, oud bruin, Flanders red & wild ales.", defaultOn: true },
    { id: "strong_lager", label: "Strong lager", description: "High-ABV strong lager cans (8.6, Kanon).", defaultOn: true },
    { id: "other_beer", label: "Other styles", description: "Spiced, smoked, honey, historical & specialty grain beers.", defaultOn: true },
    { id: "fruit_pastry", label: "Fruit & pastry", description: "Smoothie & fruited sours, pastry stouts, milkshake IPAs & fruit beers.", defaultOn: false, group: "hype" },
  ],
  cider_radler: [
    { id: "cider", label: "Cider & perry", description: "Dry, sweet, traditional & fruit ciders and perries.", defaultOn: true },
    { id: "radler_shandy", label: "Radler & flavoured", description: "Radlers, shandies & tequila-flavoured beers (Desperados).", defaultOn: true },
  ],
  na: [
    { id: "pils_lager", label: "0.0 Pils & lager", description: "Alcohol-free pilsners and lagers.", defaultOn: true },
    { id: "blond_dark", label: "0.0 Blond & dark", description: "Alcohol-free blonds, dubbels, tripels & stouts.", defaultOn: true },
    { id: "ipa", label: "0.0 IPA & pale ale", description: "Alcohol-free hoppy IPAs and pale ales.", defaultOn: true },
    { id: "wit_weizen", label: "0.0 Wit & weizen", description: "Alcohol-free wheat beers and weizens.", defaultOn: true },
    { id: "radler_fruit", label: "0.0 Radler & cider", description: "0.0 radlers, fruit beers & ciders.", defaultOn: true },
  ],
};

export function styleKey(tabId, styleId) {
  return `${tabId}:${styleId}`;
}

export function getDefaultStyleKeys() {
  const keys = new Set();
  for (const [tabId, defs] of Object.entries(STYLE_DEFS)) {
    for (const def of defs) {
      if (def.defaultOn) keys.add(styleKey(tabId, def.id));
    }
  }
  return keys;
}

export function getAllStyleKeysForTabs(tabs) {
  const keys = [];
  for (const t of BEER_TABS) {
    if (!tabs.has(t.id)) continue;
    for (const def of STYLE_DEFS[t.id] || []) {
      keys.push(styleKey(t.id, def.id));
    }
  }
  return keys;
}

export function getDefaultStyleKeysForTabs(tabs) {
  const keys = [];
  for (const t of BEER_TABS) {
    if (!tabs.has(t.id)) continue;
    for (const def of STYLE_DEFS[t.id] || []) {
      if (def.defaultOn) keys.push(styleKey(t.id, def.id));
    }
  }
  return keys;
}

export function getPrimaryTab(tabs) {
  if (tabs.has("beer")) return "beer";
  if (tabs.has("cider_radler")) return "cider_radler";
  return "na";
}

export function getAxisMeta(axis, country = "nl") {
  const sym = getCurrencySymbol(country);
  if (axis === "ppu") {
    return {
      id: "ppu",
      symbol: sym,
      title: "Price per unit of alcohol",
      definition:
        country === "gb"
          ? "1 unit = 10 ml of pure alcohol (half a pint of 4% beer)"
          : "1 unit = 10 ml of pure alcohol (200 ml of 5% pils)",
      switchLabel: `Back to ${sym}/L`,
      colLabel: "Price / unit",
      suffix: "/unit",
      minDom: 0.2,
      maxDomCap: 3.5,
      defaultMin: 0.2,
      defaultMax: 1.0,
      ticks: [0.25, 0.4, 0.6, 1.0, 1.5, 2.5],
      presets: [
        { id: "low", label: `Under ${sym}0.50`, min: 0.2, max: 0.5 },
        { id: "mid", label: `${sym}0.50–${sym}1`, min: 0.5, max: 1.0 },
        { id: "high", label: `${sym}1+`, min: 1.0, max: 99 },
        { id: "all", label: "All", min: 0.2, max: 99 },
      ],
      fmt: (v) => `${sym}${v.toFixed(2)}`,
      fmtHandle: (v) => `${sym}${v.toFixed(2)}/unit`,
      snap: (v) => Math.round(v * 20) / 20,
      minGap: 0.08,
      step: "0.05",
    };
  }
  const midMax = country === "gb" ? 7.0 : 8.0;
  return {
    id: "ppl",
    symbol: sym,
    title: "Price per litre",
    definition: "",
    switchLabel: `Compare ${sym}/unit`,
    colLabel: "Price / litre",
    suffix: "/L",
    minDom: 1.0,
    maxDomCap: 35.0,
    defaultMin: 1.0,
    defaultMax: midMax,
    ticks: [1.5, 2.5, 4, 6, 10, 16, 25],
    presets: [
      { id: "low", label: `Under ${sym}3`, min: 1.0, max: 3.0 },
      { id: "mid", label: `${sym}3–${sym}${midMax}`, min: 3.0, max: midMax },
      { id: "high", label: `${sym}${midMax}+`, min: midMax, max: 99 },
      { id: "all", label: "All", min: 1.0, max: 99 },
    ],
    fmt: (v) => `${sym}${v.toFixed(2)}`,
    fmtHandle: (v) => `${sym}${v.toFixed(2)}/L`,
    snap: (v) => Math.round(v * 4) / 4,
    minGap: 0.4,
    step: "0.5",
  };
}

export function getAmsterdamToday(country = "nl") {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: country === "gb" ? "Europe/London" : "Europe/Amsterdam",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function safeHttpUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

export function resolvePackPricing(pk, abv, todayIso = getAmsterdamToday(), { previewNextWeek = false } = {}) {
  const reg = pk.regular_price_eur ?? (pk.price_was_eur || pk.price_eur);
  const curStart = pk.bonus_start_date || null;
  const curEnd = pk.bonus_end_date || null;
  const curNotStarted = Boolean(curStart && curStart > todayIso);
  const curExpired = Boolean(curEnd && curEnd < todayIso);

  let eur = pk.price_eur;
  let was = pk.price_was_eur;
  let isBonus = Boolean(pk.is_bonus);
  let upcoming = pk.upcoming_bonus || null;
  let isNextWeekOffer = false;

  if ((curNotStarted || curExpired) && isBonus) {
    eur = reg;
    was = null;
    isBonus = false;
  }

  if (upcoming && upcoming.price_eur) {
    const upStart = upcoming.start_date || null;
    const upEnd = upcoming.end_date || null;
    const upStarted = Boolean(upStart && upStart <= todayIso);
    const upExpired = Boolean(upEnd && upEnd < todayIso);
    if (upStarted && !upExpired && (upcoming.min_qty || 1) <= 1) {
      eur = upcoming.price_eur;
      was = reg > eur ? reg : null;
      isBonus = Boolean(was);
      upcoming = null;
    } else if (upExpired) {
      upcoming = null;
    } else if (previewNextWeek && upStart && upStart > todayIso && upcoming.price_eur < reg) {
      eur = upcoming.price_eur;
      was = reg;
      isBonus = true;
      isNextWeekOffer = true;
    }
  }

  const vol = pk.volume_l || 0;
  const units = vol > 0 && abv != null && abv > 0.55 ? vol * abv : 0;
  const ppl = vol > 0 ? +(eur / vol).toFixed(2) : null;
  const ppu = units > 0 ? +(eur / units).toFixed(3) : null;

  return {
    ...pk,
    store: pk.store || "ah",
    url: safeHttpUrl(pk.url || pk.ah_url),
    price_eur: eur,
    price_was_eur: was,
    is_bonus: isBonus,
    is_next_week_offer: isNextWeekOffer,
    upcoming_bonus: upcoming,
    eur_per_litre: ppl,
    eur_per_unit: ppu,
  };
}

export function formatReviews(n) {
  if (n == null) return "";
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M reviews`;
  if (n >= 10000) return `${Math.round(n / 1000)}k reviews`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k reviews`;
  return `${n} reviews`;
}

export function formatReviewsShort(n) {
  if (n == null) return "";
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 10000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return `${n}`;
}

export function formatShortWeekday(isoDate) {
  if (!isoDate) return "";
  const d = new Date(`${isoDate}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString("en-GB", { weekday: "short" });
}

export function getTabMeta(id) {
  return BEER_TABS.find((t) => t.id === id) || BEER_TABS[0];
}

export function computeViewModel(allBeers, state) {
  const country = state.country || "nl";
  const countryStores = getStoresForCountry(country);
  const activeTabs = state.tabs;
  const primaryTab = getPrimaryTab(activeTabs);
  const canUsePpu = !activeTabs.has("na");
  const ax = canUsePpu ? state.axis : "ppl";
  const meta = getAxisMeta(ax, country);
  const todayNl = getAmsterdamToday(country);
  const activeStores = state.stores;
  const previewNextWeek = state.bonusFilter === "next_week";

  const availableStoresSet = new Set();
  for (const b of allBeers) {
    for (const pk of b.packs || []) {
      availableStoresSet.add(pk.store || "ah");
    }
  }
  const availableStores = countryStores.filter((s) => availableStoresSet.has(s.id));

  const tabCounts = { beer: 0, cider_radler: 0, na: 0 };
  const storeCounts = {};
  for (const s of countryStores) storeCounts[s.id] = 0;

  let nextWeekCount = 0;
  let nextWeekStart = null;

  for (const b of allBeers) {
    const storesInBeer = new Set((b.packs || []).map((pk) => pk.store || "ah"));
    const matchesStore = [...storesInBeer].some((st) => activeStores.has(st));
    if (matchesStore && tabCounts[b.tab] !== undefined) tabCounts[b.tab] += 1;
    if (activeTabs.has(b.tab)) {
      for (const st of storesInBeer) {
        if (storeCounts[st] !== undefined) storeCounts[st] += 1;
      }
      if (matchesStore && state.selectedStyles.has(styleKey(b.tab, b.style_group))) {
        for (const pk of b.packs || []) {
          if (!activeStores.has(pk.store || "ah")) continue;
          const up = pk.upcoming_bonus;
          if (up && up.start_date && up.start_date > todayNl && up.price_eur) {
            nextWeekCount += 1;
            if (!nextWeekStart || up.start_date < nextWeekStart) nextWeekStart = up.start_date;
            break;
          }
        }
      }
    }
  }

  const tabPool = allBeers.filter(
    (b) => activeTabs.has(b.tab) && (b.packs || []).some((pk) => activeStores.has(pk.store || "ah"))
  );

  const styleCounts = {};
  for (const t of BEER_TABS) {
    if (!activeTabs.has(t.id)) continue;
    for (const def of STYLE_DEFS[t.id] || []) {
      styleCounts[styleKey(t.id, def.id)] = 0;
    }
  }
  for (const b of tabPool) {
    const k = styleKey(b.tab, b.style_group);
    if (styleCounts[k] !== undefined) styleCounts[k] += 1;
  }

  const metricKey = ax === "ppu" ? "eur_per_unit" : "eur_per_litre";
  const universeRaw = [];

  for (const b of tabPool) {
    if (!state.selectedStyles.has(styleKey(b.tab, b.style_group))) continue;
    const resolvedPacks = b.packs
      .filter((pk) => activeStores.has(pk.store || "ah"))
      .map((pk) => resolvePackPricing(pk, b.abv, todayNl, { previewNextWeek }))
      .filter((pk) => pk[metricKey] != null && pk[metricKey] > 0);
    if (!resolvedPacks.length) continue;

    const pool = previewNextWeek
      ? resolvedPacks.filter((pk) => pk.is_next_week_offer)
      : resolvedPacks;
    if (!pool.length) continue;

    pool.sort((a, c) => a[metricKey] - c[metricKey] || a.price_eur - c.price_eur);
    const bp = pool[0];
    const storeSet = new Set(resolvedPacks.map((pk) => pk.store));
    universeRaw.push({ b, bp, resolvedPacks, storeCount: storeSet.size, x: bp[metricKey], y: b.rating });
  }

  universeRaw.sort((a, c) => a.x - c.x || c.y - a.y || (c.b.ratings_count || 0) - (a.b.ratings_count || 0));

  const frontier = [];
  let maxR = -Infinity;
  for (const pt of universeRaw) {
    if (pt.y > maxR) {
      frontier.push(pt);
      maxR = pt.y;
    }
  }
  const frontierAt = (x) => {
    let best = 0;
    for (const f of frontier) {
      if (f.x <= x) best = f.y;
      else break;
    }
    return best;
  };

  const maxX = universeRaw.length ? Math.max(...universeRaw.map((p) => p.x)) : meta.maxDomCap;
  const maxDom = Math.min(meta.maxDomCap, Math.max(meta.defaultMax * 1.15, Math.ceil(maxX * 1.08)));
  const minDom = meta.minDom;

  const isUnboundedMax = state.maxPrice >= maxDom - 0.1 || state.maxPrice >= 90;
  const stackKeyCount = new Map();
  const points = universeRaw.map((pt) => {
    const top = frontierAt(pt.x);
    const gap = +(top - pt.y).toFixed(2);
    const dominatesCheaper = frontierAt(pt.x * DOMINANCE_RATIO) >= pt.y - 1e-9;
    const inBand = gap <= BAND_EPS + 1e-9 && !dominatesCheaper;
    const inPriceWindow = pt.x >= state.minPrice - 1e-9 && (isUnboundedMax || pt.x <= state.maxPrice + 1e-9);
    const matchesOffer =
      state.bonusFilter === "all"
        ? true
        : state.bonusFilter === "this_week"
          ? pt.bp.is_bonus
          : pt.bp.is_next_week_offer;
    const inSelection = inBand && inPriceWindow && matchesOffer;
    const sk = `${Math.round(pt.x * 10)}_${Math.round(pt.y * 20)}`;
    const stackIndex = stackKeyCount.get(sk) || 0;
    stackKeyCount.set(sk, stackIndex + 1);
    return { ...pt, top, gap, inBand, inPriceWindow, inSelection, stackIndex };
  });

  const tableRows = points.filter((p) => p.inSelection);
  if (state.sortBy === "price") {
    tableRows.sort((a, c) => a.x - c.x || c.y - a.y);
  } else {
    tableRows.sort((a, c) => c.y - a.y || a.x - c.x || (c.b.ratings_count || 0) - (a.b.ratings_count || 0));
  }

  const storeSelectionCounts = {};
  const storeBestInWindow = new Map();
  for (const p of tableRows) {
    const sid = p.bp.store;
    storeSelectionCounts[sid] = (storeSelectionCounts[sid] || 0) + 1;
    const prev = storeBestInWindow.get(sid);
    if (!prev || p.y > prev.y || (p.y === prev.y && p.x < prev.x)) {
      storeBestInWindow.set(sid, p);
    }
  }

  const maxRatingSeen = points.length ? Math.max(...points.map((p) => p.y)) : 4.1;
  const onlyNa = state.tabs && state.tabs.size === 1 && state.tabs.has("na");
  const axisMinRating = onlyNa ? 2.2 : 2.6;
  const axisMaxRating = Math.max(4.2, Math.ceil((maxRatingSeen + 0.08) * 10) / 10);
  const axisMinClamped = points.some((p) => p.y < axisMinRating);
  const axisClamped = maxX > maxDom;

  const bandPoints = points.filter((p) => p.inBand);
  const inBandKeys = new Set(bandPoints.map((p) => String(p.b.bid)));
  const listedKeys = new Set(tableRows.map((p) => String(p.b.bid)));

  return {
    country,
    countryStores,
    currency: meta.symbol,
    symbol: meta.symbol,
    ax,
    canUsePpu,
    primaryTab,
    meta,
    todayNl,
    minDom,
    maxDom,
    axisMinPrice: minDom,
    axisMaxPrice: maxDom,
    maxUniversePrice: maxDom,
    axisClamped,
    axisMinRating,
    axisMinClamped,
    axisMaxRating,
    bandEps: BAND_EPS,
    availableStores,
    tabCounts,
    storeCounts,
    styleCounts,
    nextWeekCount,
    nextWeekStart,
    universe: points,
    bandPoints,
    inBandKeys,
    listedKeys,
    points,
    frontier,
    tableRows,
    storeSelectionCounts,
    storeBestInWindow,
  };
}

export function findBetterAlternative(targetPt, vm) {
  const candidates = vm.points.filter(
    (p) => p.inBand && p.b.bid !== targetPt.b.bid && p.x <= targetPt.x * 1.05 && p.y > targetPt.y
  );
  if (!candidates.length) return null;
  candidates.sort((a, c) => c.y - a.y || a.x - c.x);
  return candidates[0];
}

export function searchAllBeers(allBeers, query, activeStores = null, todayNl = getAmsterdamToday()) {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const b of allBeers) {
    const hay = `${b.display_name} ${b.brewery} ${b.style}`.toLowerCase();
    if (!terms.every((t) => hay.includes(t))) continue;
    const inActive = activeStores
      ? (b.packs || []).some((pk) => activeStores.has(pk.store || "ah"))
      : true;
    let score = (inActive ? 1000 : 0) + (b.ratings_count || 0) / 10000;
    if (b.display_name.toLowerCase().startsWith(q)) score += 100;
    const resolvedPacks = (b.packs || [])
      .map((pk) => resolvePackPricing(pk, b.abv, todayNl))
      .filter((pk) => pk.eur_per_litre != null && pk.eur_per_litre > 0);
    const activePacks = activeStores
      ? resolvedPacks.filter((pk) => activeStores.has(pk.store))
      : resolvedPacks;
    const pool = activePacks.length ? activePacks : resolvedPacks;
    pool.sort((a, c) => a.eur_per_litre - c.eur_per_litre || a.price_eur - c.price_eur);
    scored.push({ b, score, bp: pool[0] || null, inActive });
  }
  scored.sort((a, c) => c.score - a.score);
  return scored.slice(0, 8);
}
