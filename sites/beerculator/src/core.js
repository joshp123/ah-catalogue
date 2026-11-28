/**
 * Pure domain core for Beerculator (multi-store).
 * Zero DOM dependencies: store registry, active-today Europe/Amsterdam bonus
 * resolution, Untappd style taxonomy, 0.15★ dominance-trimmed best-value band,
 * cross-store pack deduplication, sorting, and aisle lookup.
 */

export const BAND_EPS = 0.15;
export const DOMINANCE_RATIO = 0.75; // drop a beer if one rated >= costs 25% less

export const BEER_TABS = [
  { id: "beer", label: "Beer", color: "#1b5e38", dotColor: "#3ea86b" },
  { id: "na", label: "0.0", color: "#225c6e", dotColor: "#58a6bd" },
];

export const STORES = [
  { id: "ah", label: "Albert Heijn", shortLabel: "AH", kind: "supermarket", color: "#00ade6" },
  { id: "jumbo", label: "Jumbo", shortLabel: "Jumbo", kind: "supermarket", color: "#e5a000" },
  { id: "dirk", label: "Dirk", shortLabel: "Dirk", kind: "supermarket", color: "#d62828" },
  { id: "picnic", label: "Picnic", shortLabel: "Picnic", kind: "supermarket", color: "#2c8c5e" },
  { id: "lidl", label: "Lidl", shortLabel: "Lidl", kind: "supermarket", color: "#0050aa" },
  { id: "aldi", label: "Aldi", shortLabel: "Aldi", kind: "supermarket", color: "#00a0df" },
  { id: "hanos", label: "HANOS", shortLabel: "HANOS", kind: "wholesale", color: "#8b3a62" },
  { id: "drankdozijn", label: "Drankdozijn", shortLabel: "Drankdozijn", kind: "specialist", color: "#8c5a2b" },
  { id: "beerrepublic", label: "BeerRepublic", shortLabel: "BeerRepublic", kind: "specialist", color: "#c94a1c" },
];

export const ALL_STORE_IDS = STORES.map((s) => s.id);
const STORE_MAP = new Map(STORES.map((s) => [s.id, s]));

export function getStoreMeta(id) {
  return STORE_MAP.get(id) || { id: id || "ah", label: id || "AH", shortLabel: id || "AH", kind: "supermarket", color: "#576d5f" };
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
 * Re-evaluate a pack's active price in Europe/Amsterdam time so upcoming
 * bonuses activate automatically at midnight and never leak early.
 */
export function resolvePackPricing(pk, abv, todayNl = getAmsterdamToday()) {
  const reg = pk.regular_price_eur ?? (pk.price_was_eur || pk.price_eur);
  const start = pk.bonus_start_date || null;
  const end = pk.bonus_end_date || null;
  const isFuture = Boolean(start && start > todayNl);
  const isExpired = Boolean(end && end < todayNl);

  let eur = pk.price_eur;
  let was = pk.price_was_eur;
  let isBonus = pk.is_bonus;
  let upcoming = pk.upcoming_bonus;

  if (!isFuture && !isExpired && upcoming && upcoming.price_eur && (upcoming.min_qty || 1) <= 1) {
    eur = upcoming.price_eur;
    was = reg > eur ? reg : null;
    isBonus = Boolean(was);
    upcoming = null;
  } else if (isExpired && was) {
    eur = reg;
    was = null;
    isBonus = false;
  }

  const vol = pk.volume_l || 0;
  const units = vol > 0 && abv > 0.55 ? vol * abv : 0;
  const ppl = vol > 0 ? +(eur / vol).toFixed(2) : null;
  const ppu = units > 0 ? +(eur / units).toFixed(3) : null;

  return {
    ...pk,
    store: pk.store || "ah",
    url: pk.url || pk.ah_url || null,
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

  const maxDom = universeRaw.length
    ? Math.max(ax === "ppu" ? 1.8 : 12.0, Math.min(meta.maxDomCap, Math.ceil(universeRaw[universeRaw.length - 1].x * 1.08 * 10) / 10))
    : meta.maxDomCap;

  const stackSeen = new Map();
  const points = universeRaw.map((pt) => {
    const top = frontierAt(pt.x);
    const gap = +(top - pt.y).toFixed(2);
    const dominated = universeRaw.some((o) => o.b.bid !== pt.b.bid && o.y >= pt.y && o.x <= pt.x * DOMINANCE_RATIO);
    const inBand = gap <= BAND_EPS + 1e-9 && !dominated;
    const inPriceWindow = pt.x >= state.minPrice - 1e-9 && pt.x <= Math.min(state.maxPrice, maxDom) + 1e-9;
    const matchesOffer = !state.offerOnly || pt.bp.is_bonus;
    const inSelection = inBand && inPriceWindow && matchesOffer;
    const bk = `${Math.round(pt.x * (ax === "ppu" ? 25 : 4))}_${pt.y.toFixed(2)}`;
    const stackIndex = stackSeen.get(bk) || 0;
    stackSeen.set(bk, stackIndex + 1);
    return { ...pt, top, gap, inBand, inPriceWindow, inSelection, stackIndex };
  });

  const tableRows = points
    .filter((p) => p.inSelection)
    .sort((a, c) =>
      state.sortBy === "price"
        ? a.x - c.x || c.y - a.y || (c.b.ratings_count || 0) - (a.b.ratings_count || 0)
        : c.y - a.y || a.x - c.x || (c.b.ratings_count || 0) - (a.b.ratings_count || 0)
    );

  return {
    ax,
    meta,
    availableStores,
    storeCounts,
    tabCounts,
    styleDefs,
    styleCounts,
    points,
    frontier,
    bandPoints: points.filter((p) => p.inBand),
    tableRows,
    minDom: meta.minDom,
    maxDom,
  };
}

export function findBetterAlternative(pt, vm) {
  if (!pt || !vm.bandPoints.length) return null;
  const cheaperBetter = vm.bandPoints
    .filter((o) => o.b.bid !== pt.b.bid && o.x <= pt.x + 0.01 && o.y > pt.y)
    .sort((a, c) => c.y - a.y || a.x - c.x);
  if (cheaperBetter.length) return cheaperBetter[0];
  return (
    vm.bandPoints
      .filter((o) => o.b.bid !== pt.b.bid && o.x < pt.x && o.y >= pt.y)
      .sort((a, c) => a.x - c.x || c.y - a.y)[0] || null
  );
}

export function searchAllBeers(allBeers, query) {
  const q = (query || "").trim().toLowerCase();
  if (q.length < 2) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  const scored = [];
  for (const b of allBeers) {
    const hay = `${b.display_name} ${b.name} ${b.brewery} ${b.style}`.toLowerCase();
    if (!terms.every((t) => hay.includes(t))) continue;
    const hit = b.display_name.toLowerCase().includes(q) ? 2 : 0;
    scored.push({ b, score: hit, votes: b.ratings_count || 0 });
  }
  scored.sort((a, c) => c.score - a.score || c.votes - a.votes);
  return scored.slice(0, 10).map((s) => s.b);
}
