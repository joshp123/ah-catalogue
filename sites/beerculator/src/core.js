/**
 * Pure domain core for Beerculator (multi-store).
 * Zero DOM dependencies: grouped store registry matching Albert Wine,
 * active-today Europe/Amsterdam offer resolution, Untappd style taxonomy,
 * 0.15★ dominance-trimmed best-value band, cross-store pack deduplication,
 * store-level band stats, sorting, and aisle lookup.
 */

export const BAND_EPS = 0.15;
export const DOMINANCE_RATIO = 0.75; // drop a beer if one rated >= costs 25% less

export const BEER_TABS = [
  { id: "beer", label: "Beer", color: "#1b5e38", dotColor: "#3ea86b" },
  { id: "na", label: "0.0", color: "#225c6e", dotColor: "#58a6bd" },
];

export const STORE_GROUPS = [
  { id: "supermarket", label: "Supermarkets", defaultOn: true },
  { id: "wholesale", label: "Wholesale", defaultOn: false },
  { id: "specialist", label: "Specialists", defaultOn: false },
];

export const STORES = [
  { id: "ah", group: "supermarket", label: "Albert Heijn", shortLabel: "AH", color: "#0088d6" },
  { id: "jumbo", group: "supermarket", label: "Jumbo", shortLabel: "Jumbo", color: "#c98800" },
  { id: "dirk", group: "supermarket", label: "Dirk", shortLabel: "Dirk", color: "#d1232a" },
  { id: "picnic", group: "supermarket", label: "Picnic", shortLabel: "Picnic", color: "#15803d" },
  { id: "lidl", group: "supermarket", label: "Lidl", shortLabel: "Lidl", color: "#1d4ed8" },
  { id: "aldi", group: "supermarket", label: "Aldi", shortLabel: "Aldi", color: "#0284c7" },
  { id: "hanos", group: "wholesale", label: "HANOS", shortLabel: "HANOS", color: "#334155" },
  { id: "sligro", group: "wholesale", label: "Sligro", shortLabel: "Sligro", color: "#3f6212" },
  { id: "drankdozijn", group: "specialist", label: "Drankdozijn", shortLabel: "Drankdozijn", color: "#8c5a2b" },
  { id: "beerrepublic", group: "specialist", label: "BeerRepublic", shortLabel: "BeerRepublic", color: "#c94a1c" },
];

export const ALL_STORE_IDS = STORES.map((s) => s.id);
export const DEFAULT_STORE_IDS = STORES.filter((s) => s.group === "supermarket").map((s) => s.id);
const STORE_MAP = new Map(STORES.map((s) => [s.id, s]));

export function getStoreMeta(id) {
  return (
    STORE_MAP.get(id) || {
      id: id || "ah",
      group: "supermarket",
      label: id || "AH",
      shortLabel: id || "AH",
      color: "#576d5f",
    }
  );
}

export const STYLE_DEFS = {
  beer: [
    { id: "all", label: "All beers", description: "Every matched alcoholic beer and cider across selected stores." },
    { id: "pils_lager", label: "Pils & lager", description: "Crisp everyday pilsners and lagers (Hertog Jan, Heineken, Corona)." },
    { id: "blond", label: "Blond", description: "Smooth, lightly malty blond ales under 7.5% (Leffe Blonde, Brugse Zot)." },
    { id: "tripel_strong", label: "Tripel & strong", description: "Strong golden Belgian ales and tripels at 7.5%+ (Tripel Karmeliet, Duvel, La Chouffe)." },
    { id: "dubbel_quad", label: "Dubbel & quad", description: "Rich dark abbey ales, quadrupels, and barleywines (Rochefort 10, Grand Prestige)." },
    { id: "ipa", label: "IPA & pale ale", description: "Hoppy, citrusy or hazy IPAs and pale ales (Lagunitas, Punk IPA, Jopen)." },
    { id: "wit_weizen", label: "Wit & weizen", description: "Unfiltered wheat beers with citrus or banana notes (Weihenstephaner, IJwit, Hoegaarden)." },
    { id: "bock_stout", label: "Bock & stout", description: "Toasty seasonal bocks, stouts, and porters (Guinness, Grolsch Herfstbock)." },
    { id: "fruit_radler_cider", label: "Fruit & cider", description: "Sweet fruit beers, krieks, radlers, ciders, and Desperados." },
    { id: "strong_lager", label: "Strong lager", description: "High-ABV 7.5%–11.6% strong lager cans (8.6, Grolsch Kanon)." },
  ],
  na: [
    { id: "all", label: "All 0.0", description: "Every matched alcohol-free beer, radler, and cider (≤0.5% ABV)." },
    { id: "pils_lager", label: "Pils & lager", description: "Alcohol-free pilsners and lagers." },
    { id: "blond_dark", label: "Blond & dark", description: "Alcohol-free blonds, dubbels, tripels, and stouts." },
    { id: "ipa", label: "IPA", description: "Alcohol-free hoppy IPAs and pale ales." },
    { id: "wit_weizen", label: "Wit & weizen", description: "Alcohol-free wheat beers and weizens." },
    { id: "radler_fruit", label: "Radler & fruit", description: "0.0 radlers, fruit beers, and ciders." },
  ],
};

export function getAxisMeta(axis) {
  if (axis === "ppu") {
    return {
      id: "ppu",
      title: "Price per unit of alcohol",
      definition: "1 unit = 10 ml of pure alcohol, about a 20 cl glass of 5% pils",
      switchLabel: "· Back to €/L",
      colLabel: "Price / unit",
      suffix: "/unit",
      minDom: 0.2,
      maxDomCap: 3.5,
      defaultMin: 0.2,
      defaultMax: 1.0,
      ticks: [0.25, 0.4, 0.6, 1.0, 1.5, 2.5],
      presets: [
        { id: "all", label: "All", min: 0.2, max: 99 },
        { id: "low", label: "Under €0.50", min: 0.2, max: 0.5 },
        { id: "mid", label: "€0.50 to €1", min: 0.5, max: 1.0 },
        { id: "high", label: "€1+", min: 1.0, max: 99 },
      ],
      fmt: (v) => `€${v.toFixed(2)}`,
      fmtHandle: (v) => `€${v.toFixed(2)}/unit`,
      snap: (v) => Math.round(v * 20) / 20,
      minGap: 0.08,
      step: "0.05",
    };
  }
  return {
    id: "ppl",
    title: "Price per litre",
    definition: "",
    switchLabel: "· Compare €/unit",
    colLabel: "Price / litre",
    suffix: "/L",
    minDom: 1.0,
    maxDomCap: 35.0,
    defaultMin: 1.0,
    defaultMax: 8.0,
    ticks: [1.5, 2.5, 4, 6, 10, 16, 25],
    presets: [
      { id: "all", label: "All", min: 1.0, max: 99 },
      { id: "low", label: "Under €3", min: 1.0, max: 3.0 },
      { id: "mid", label: "€3 to €8", min: 3.0, max: 8.0 },
      { id: "high", label: "€8+", min: 8.0, max: 99 },
    ],
    fmt: (v) => `€${v.toFixed(2)}`,
    fmtHandle: (v) => `€${v.toFixed(2)}/L`,
    snap: (v) => Math.round(v * 4) / 4,
    minGap: 0.4,
    step: "0.5",
  };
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
 * Validate external retailer/Untappd URLs before placing them in href/src.
 */
export function safeHttpUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Re-evaluate a pack's active price in Europe/Amsterdam time.
 * Each offer's own start/end dates are checked so future promotions never
 * activate early and expired promotions revert cleanly to regular price.
 */
export function resolvePackPricing(pk, abv, todayNl = getAmsterdamToday()) {
  const reg = pk.regular_price_eur ?? (pk.price_was_eur || pk.price_eur);
  const curStart = pk.bonus_start_date || null;
  const curEnd = pk.bonus_end_date || null;
  const curNotStarted = Boolean(curStart && curStart > todayNl);
  const curExpired = Boolean(curEnd && curEnd < todayNl);

  let eur = pk.price_eur;
  let was = pk.price_was_eur;
  let isBonus = Boolean(pk.is_bonus);
  let upcoming = pk.upcoming_bonus || null;

  if ((curNotStarted || curExpired) && isBonus) {
    eur = reg;
    was = null;
    isBonus = false;
  }

  if (upcoming && upcoming.price_eur && (upcoming.min_qty || 1) <= 1) {
    const upStart = upcoming.start_date || null;
    const upEnd = upcoming.end_date || null;
    const upStarted = Boolean(upStart && upStart <= todayNl);
    const upExpired = Boolean(upEnd && upEnd < todayNl);
    if (upStarted && !upExpired) {
      eur = upcoming.price_eur;
      was = reg > eur ? reg : null;
      isBonus = Boolean(was);
      upcoming = null;
    } else if (upExpired) {
      upcoming = null;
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
  const ax = state.tab === "na" ? "ppl" : state.axis;
  const meta = getAxisMeta(ax);
  const todayNl = getAmsterdamToday();
  const activeStores = state.stores;

  const availableStoresSet = new Set();
  for (const b of allBeers) {
    for (const pk of b.packs || []) {
      availableStoresSet.add(pk.store || "ah");
    }
  }
  const availableStores = STORES.filter((s) => availableStoresSet.has(s.id));

  const tabCounts = { beer: 0, na: 0 };
  const storeCounts = {};
  for (const s of STORES) storeCounts[s.id] = 0;

  for (const b of allBeers) {
    const storesInBeer = new Set((b.packs || []).map((pk) => pk.store || "ah"));
    const matchesStore = [...storesInBeer].some((st) => activeStores.has(st));
    if (matchesStore && tabCounts[b.tab] !== undefined) tabCounts[b.tab] += 1;
    if (b.tab === state.tab) {
      for (const st of storesInBeer) {
        if (storeCounts[st] !== undefined) storeCounts[st] += 1;
      }
    }
  }

  const tabPool = allBeers.filter(
    (b) => b.tab === state.tab && (b.packs || []).some((pk) => activeStores.has(pk.store || "ah"))
  );
  const styleDefs = STYLE_DEFS[state.tab] || STYLE_DEFS.beer;
  const styleCounts = {};
  for (const def of styleDefs) {
    styleCounts[def.id] = def.id === "all" ? tabPool.length : tabPool.filter((b) => b.style_group === def.id).length;
  }

  const metricKey = ax === "ppu" ? "eur_per_unit" : "eur_per_litre";
  const universeRaw = [];

  for (const b of tabPool) {
    if (state.styleFilter !== "all" && b.style_group !== state.styleFilter) continue;
    const resolvedPacks = b.packs
      .filter((pk) => activeStores.has(pk.store || "ah"))
      .map((pk) => resolvePackPricing(pk, b.abv, todayNl))
      .filter((pk) => pk[metricKey] != null && pk[metricKey] > 0);
    if (!resolvedPacks.length) continue;
    resolvedPacks.sort((a, c) => a[metricKey] - c[metricKey] || a.price_eur - c.price_eur);
    const bp = resolvedPacks[0];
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
    const matchesOffer = !state.offerOnly || pt.bp.is_bonus;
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

  // Per-store counts and top pick inside the active selection (matches Albert Wine legend & takeaway)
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

  return {
    ax,
    meta,
    todayNl,
    minDom,
    maxDom,
    availableStores,
    tabCounts,
    storeCounts,
    styleDefs,
    styleCounts,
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
    // Resolve pack pricing using the exact same date logic as the chart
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
