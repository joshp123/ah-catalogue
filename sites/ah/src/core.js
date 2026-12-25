// Grounded period engine, physical-unit math, and human formatting for ah.jjpcodes.com

export const EPOCH_MS = Date.UTC(2014, 0, 1);
export const DAY_MS = 86400000;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function dayFromISO(iso) {
  if (!iso || iso.length < 10) return null;
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7)) - 1;
  const d = Number(iso.slice(8, 10));
  return Math.round((Date.UTC(y, m, d) - EPOCH_MS) / DAY_MS);
}

export function isoFromDay(day) {
  const dt = new Date(EPOCH_MS + day * DAY_MS);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function fmtMonthYear(day) {
  const dt = new Date(EPOCH_MS + day * DAY_MS);
  return `${MONTHS[dt.getUTCMonth()]} '${String(dt.getUTCFullYear()).slice(2)}`;
}

export function fmtDateShort(dayOrIso) {
  const iso = typeof dayOrIso === "number" ? isoFromDay(dayOrIso) : dayOrIso;
  const y = iso.slice(0, 4);
  const m = MONTHS[Number(iso.slice(5, 7)) - 1];
  const d = Number(iso.slice(8, 10));
  return `${d} ${m} ${y}`;
}

export function imgUrl(imageId) {
  if (!imageId) return "";
  const m = imageId.match(/^(AHI_[A-Za-z0-9-]+)(?:_r(\d+))?/);
  if (m) {
    return `https://static.ah.nl/dam/product/${m[1]}?revLabel=${m[2] || "1"}&rendition=200x200_JPG_Q85&fileType=binary`;
  }
  return `https://static.ah.nl/dam/product/AHI_${encodeURIComponent(imageId)}?rendition=200x200_JPG_Q85&fileType=binary`;
}

export function fmtEur(eur, decimals = 2) {
  const abs = Math.abs(eur);
  const s = (abs + 1e-9).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return (eur < 0 ? "−" : "") + "€" + s;
}

export function fmtSignedEur(eur, decimals = 2) {
  if (Math.abs(eur) < (decimals === 0 ? 0.5 : 0.005)) return "€0";
  const sign = eur > 0 ? "+" : "−";
  const abs = (Math.abs(eur) + 1e-9).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${sign}€${abs}`;
}

export function fmtCents(cents) {
  return fmtEur(cents / 100, 2);
}

// Human unit labels: rolls for toilet paper, "per 100" for sub-10c pieces (tissues, tablets)
export function displayUnitInfo(item, valPerBaseUnit) {
  if (!item || !item.ub) return { label: "", scale: 1 };
  if (item.ub === "pc") {
    const text = `${item.t || ""} ${item.c || ""}`.toLowerCase();
    if (/toiletpapier|rollen|keukenrol/.test(text)) {
      return { label: "/roll", scale: 1 };
    }
    if (valPerBaseUnit != null && valPerBaseUnit > 0 && valPerBaseUnit < 0.10) {
      return { label: "/100", scale: 100 };
    }
    return { label: "/pc", scale: 1 };
  }
  return { label: `/${item.ub}`, scale: 1 };
}

export function fmtUnitForItem(item, valPerBaseUnit) {
  if (!valPerBaseUnit || !item?.ub) return "";
  const { label, scale } = displayUnitInfo(item, valPerBaseUnit);
  const scaled = valPerBaseUnit * scale;
  return `€${(scaled + 1e-9).toFixed(2)}${label}`;
}

export function fmtPct(pct, decimals = 1) {
  if (pct == null || Number.isNaN(pct)) return "—";
  if (Math.abs(pct) < 0.05) return "0%";
  const sign = pct > 0 ? "+" : "−";
  return `${sign}${Math.abs(pct).toFixed(decimals)}%`;
}

export function fmtCount(n) {
  if (!n) return "0";
  return Math.abs(n - Math.round(n)) < 0.05 ? String(Math.round(n)) : n.toFixed(1);
}

// Exact pack net quantity active on `day`
export function qtyAtDay(item, sizeChanges, day) {
  if (!item || !item.gq || item.gq <= 0) return 0;
  let qty = item.gq;
  const z = sizeChanges;
  for (let i = z.length - 1; i >= 0; i--) {
    const ev = z[i];
    if (day < ev.day && ev.old_qty > 0 && ev.new_qty > 0) {
      qty *= ev.old_qty / ev.new_qty;
    }
  }
  return qty;
}

// Price in cents on a day; 0 inside a gap of more than 60 days
export function rawIntervalAt(ivs, day) {
  if (!ivs || !ivs.length) return 0;
  let idx = -1;
  for (let i = 0; i < ivs.length; i++) {
    if (ivs[i][0] <= day) idx = i;
    else break;
  }
  if (idx < 0) return 0;
  const iv = ivs[idx];
  if (day <= iv[1]) return iv[2];
  if (idx + 1 < ivs.length && ivs[idx + 1][0] - iv[1] <= 60) return iv[2];
  if (idx === ivs.length - 1 && day - iv[1] <= 21) return iv[2];
  return 0;
}

// A personal entry carries its own series ("r", "a", "o" or "z"); an example-basket entry has none.
export function seriesFor(entry, item, key) {
  return entry?.[key]?.length ? entry[key] : (item?.[key] || []);
}

function medianNum(vals) {
  if (!vals || !vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function periodDescriptor(periodKey, todayDay) {
  if (periodKey === "12m") {
    const startDay = todayDay - 365;
    const lbl = fmtMonthYear(startDay);
    return {
      kind: "rolling",
      startDay,
      endDay: todayDay,
      title: "Last 12 months",
      changeHeader: `Since ${lbl}`,
      qtySuffix: "× a year",
      isYear: false,
    };
  }
  if (periodKey === "4y") {
    const startDay = todayDay - 1461;
    return {
      kind: "cumulative",
      startDay,
      endDay: todayDay,
      title: `4 years (${fmtMonthYear(startDay)} – ${fmtMonthYear(todayDay)})`,
      changeHeader: `Since ${fmtMonthYear(startDay)}`,
      qtySuffix: "× a year",
      isYear: false,
    };
  }
  const yr = Number(periodKey);
  const startDay = dayFromISO(`${yr}-01-01`);
  const dec31 = dayFromISO(`${yr}-12-31`);
  const endDay = Math.min(dec31, todayDay);
  const isPartial = endDay < dec31;
  return {
    kind: yr <= 2022 ? "receipt_year" : "shelf_year",
    year: yr,
    startDay,
    endDay,
    title: isPartial ? `${yr} (to ${fmtDateShort(endDay).slice(0, -5)})` : String(yr),
    changeHeader: yr <= 2022 ? `vs ${yr - 1}` : `In ${yr}`,
    qtySuffix: "×",
    isYear: true,
    isPartial,
  };
}

// Resolve start and end regular prices (both sticker cents and per-unit €/kg) for one item in `period`
export function resolvePeriodPrices(item, entry, pd, todayDay) {
  const ivs = seriesFor(entry, item, "r");
  const zList = seriesFor(entry, item, "z");
  const purchases = entry?.p || [];

  let startRawC = 0;
  let endRawC = 0;
  let startPriceDay = pd.startDay;
  let endPriceDay = pd.endDay;

  if (pd.kind === "receipt_year") {
    // 2021 / 2022: compare median receipt price in yr-1 vs yr (shelf series begins Sep 2022)
    const prevStart = dayFromISO(`${pd.year - 1}-01-01`);
    const prevEnd = dayFromISO(`${pd.year - 1}-12-31`);
    const prevPrices = purchases.filter((p) => p.d >= prevStart && p.d <= prevEnd && p.c > 0).map((p) => p.c);
    const currPrices = purchases.filter((p) => p.d >= pd.startDay && p.d <= pd.endDay && p.c > 0).map((p) => p.c);
    startRawC = Math.round(medianNum(prevPrices));
    endRawC = Math.round(medianNum(currPrices));
    startPriceDay = dayFromISO(`${pd.year - 1}-07-01`);
    endPriceDay = dayFromISO(`${pd.year}-07-01`);
  } else {
    startRawC = rawIntervalAt(ivs, pd.startDay);
    endRawC = pd.endDay >= todayDay - 3 && item?.now > 0 ? item.now : rawIntervalAt(ivs, pd.endDay);
    // For calendar shelf years, also accept earliest Jan observation within 14d if exact Jan 1 gap
    if (!startRawC) startRawC = rawIntervalAt(ivs, pd.startDay + 14);
    if (!endRawC && pd.endDay < todayDay) endRawC = rawIntervalAt(ivs, pd.endDay - 14);
  }

  // Reject impossible 2.5x jumps in receipt-year matching
  if (pd.kind === "receipt_year" && startRawC > 0 && endRawC > 0) {
    const r = endRawC / startRawC;
    if (r > 2.5 || r < 0.4) {
      startRawC = 0;
      endRawC = 0;
    }
  }

  const startQty = qtyAtDay(item, zList, startPriceDay);
  const endQty = qtyAtDay(item, zList, endPriceDay);
  const startUnit = startRawC > 0 && startQty > 0 ? (startRawC / 100) / startQty : 0;
  const endUnit = endRawC > 0 && endQty > 0 ? (endRawC / 100) / endQty : 0;

  let unitPct = null;
  let packPct = null;
  if (startRawC > 0 && endRawC > 0) {
    packPct = Math.round(((endRawC - startRawC) / startRawC) * 1000) / 10;
    if (startUnit > 0 && endUnit > 0) {
      unitPct = Math.round(((endUnit - startUnit) / startUnit) * 1000) / 10;
    } else {
      unitPct = packPct;
    }
  }

  // Genuine shrinkflation = pack shrank AND unit price actually rose (> +1%) inside this period
  const shrankEvents = zList.filter((ev) => ev.new_qty < ev.old_qty && ev.day >= pd.startDay && ev.day <= pd.endDay);
  const trueShrinkflation = shrankEvents.filter((ev) => ev.unit_delta_pct > 1.0);

  return {
    startRawC,
    endRawC,
    startUnit,
    endUnit,
    unitPct,
    packPct,
    shrankEvents,
    trueShrinkflation,
  };
}

// Everything shown for one period: rows, hero totals and the monthly curve
export function computePeriodData(periodKey, entries, bySKU, cpiList, todayDay, isPersonal) {
  const pd = periodDescriptor(periodKey, todayDay);
  const qtyStart = pd.kind === "cumulative" ? todayDay - 365 : pd.startDay;
  const qtyEnd = pd.kind === "cumulative" ? todayDay : pd.endDay;

  const rows = [];
  let sumStartEur = 0;
  let sumEndEur = 0;
  const matchedForCurve = [];

  for (const e of entries) {
    const it = bySKU.get(e.s);
    if (!it) continue;

    let packs = 0;
    let physQty = 0;
    let ordersSet = new Set();
    let recordedSpend = 0;
    let lastDay = 0;
    let lastPriceC = 0;

    if (isPersonal) {
      const zList = seriesFor(e, it, "z");
      for (const p of e.p || []) {
        if (p.d >= qtyStart && p.d <= qtyEnd) {
          packs += p.q;
          const qd = qtyAtDay(it, zList, p.d);
          physQty += qd > 0 ? p.q * qd : p.q;
          ordersSet.add(p.o || p.d);
          recordedSpend += (p.q * p.c) / 100;
          if (p.d >= lastDay) { lastDay = p.d; lastPriceC = p.c; }
        }
      }
      if (packs <= 0) continue;
    } else {
      packs = e.u1;
      physQty = it.gq > 0 ? packs * it.gq : packs;
    }

    const pr = resolvePeriodPrices(it, e, pd, todayDay);
    const hasBoth = pr.startRawC > 0 && pr.endRawC > 0;
    const usePhys = it.gq > 0 && pr.startUnit > 0 && pr.endUnit > 0;

    let startCost = 0;
    let endCost = 0;
    let diffEur = null;

    if (hasBoth) {
      if (usePhys) {
        startCost = physQty * pr.startUnit;
        endCost = physQty * pr.endUnit;
      } else {
        startCost = (packs * pr.startRawC) / 100;
        endCost = (packs * pr.endRawC) / 100;
      }
      diffEur = Math.round((endCost - startCost) * 100) / 100;
      sumStartEur += startCost;
      sumEndEur += endCost;
      matchedForCurve.push({
        it,
        e,
        packs,
        physQty,
        usePhys,
        startCost,
        ivs: seriesFor(e, it, "r"),
        zList: seriesFor(e, it, "z"),
      });
    }

    const displaySpend = endCost > 0
      ? Math.round(endCost * 100) / 100
      : (recordedSpend > 0 ? Math.round(recordedSpend * 100) / 100 : (packs * (it.now || 0)) / 100);

    rows.push({
      it,
      e,
      packs: Math.round(packs * 100) / 100,
      physQty,
      shops: ordersSet.size,
      spendEur: displaySpend,
      lastDay,
      lastPriceC,
      ...pr,
      diffEur,
    });
  }

  const diffEur = sumEndEur - sumStartEur;
  const diffPct = sumStartEur > 0 ? ((sumEndEur - sumStartEur) / sumStartEur) * 100 : 0;

  // Build fixed-set monthly percentage curve (0% baseline at period start); the items are the same throughout
  const basketPts = [];
  if (pd.kind !== "receipt_year" && matchedForCurve.length > 0 && sumStartEur > 0) {
    const sampleDays = [];
    const dt = new Date(EPOCH_MS + pd.startDay * DAY_MS);
    let curY = dt.getUTCFullYear();
    let curM = dt.getUTCMonth();
    const endDt = new Date(EPOCH_MS + pd.endDay * DAY_MS);
    const endY = endDt.getUTCFullYear();
    const endM = endDt.getUTCMonth();

    while (curY < endY || (curY === endY && curM <= endM)) {
      const d = Math.round((Date.UTC(curY, curM, 15) - EPOCH_MS) / DAY_MS);
      if (d > pd.startDay + 6 && d < pd.endDay - 6) sampleDays.push(d);
      curM++;
      if (curM > 11) { curM = 0; curY++; }
    }
    sampleDays.unshift(pd.startDay);
    sampleDays.push(pd.endDay);

    for (const d of sampleDays) {
      if (d === pd.startDay) {
        basketPts.push({ day: d, pct: 0, eur: sumStartEur });
        continue;
      }
      if (d === pd.endDay) {
        basketPts.push({ day: d, pct: diffPct, eur: sumEndEur });
        continue;
      }
      // Leave a month out when prices are known for less than 85% of the basket.
      let curSum = 0;
      let baseSum = 0;
      for (const m of matchedForCurve) {
        const rawC = rawIntervalAt(m.ivs, d);
        if (rawC > 0) {
          const cost = m.usePhys
            ? m.physQty * ((rawC / 100) / qtyAtDay(m.it, m.zList, d))
            : (m.packs * rawC) / 100;
          curSum += cost;
          baseSum += m.startCost;
        }
      }
      if (baseSum >= sumStartEur * 0.85) {
        const pct = ((curSum - baseSum) / baseSum) * 100;
        basketPts.push({ day: d, pct, eur: sumStartEur * (1 + pct / 100) });
      }
    }
  } else if (pd.kind === "receipt_year" && sumStartEur > 0) {
    basketPts.push({ day: pd.startDay, pct: 0, eur: sumStartEur });
    basketPts.push({ day: pd.endDay, pct: diffPct, eur: sumEndEur });
  }

  // Align CBS Dutch Food CPI to identical start/end month range (expressed in signed % from 0%)
  const startMonth = isoFromDay(pd.startDay).slice(0, 7);
  const endMonth = isoFromDay(pd.endDay).slice(0, 7);
  const cpiPts = [];
  let cpiBase = null;
  for (const c of cpiList || []) {
    if (c.m >= startMonth && c.m <= endMonth) {
      if (cpiBase == null) cpiBase = c.i;
      const d = dayFromISO(`${c.m}-15`);
      if (d != null && cpiBase > 0) {
        cpiPts.push({ day: Math.max(pd.startDay, Math.min(pd.endDay, d)), pct: ((c.i - cpiBase) / cpiBase) * 100 });
      }
    }
  }

  return {
    pd,
    rows,
    sumStartEur,
    sumEndEur,
    diffEur,
    diffPct,
    basketPts,
    cpiPts,
  };
}

// Compute the clickable Each-Year bars with the same period engine, so a bar equals the hero figure for that year
export function computeYearBars(entries, bySKU, cpiList, todayDay, isPersonal) {
  const years = [];
  for (let yr = isPersonal ? 2021 : 2023; yr <= Number(isoFromDay(todayDay).slice(0, 4)); yr++) years.push(yr);
  return years.map((yr) => {
    const res = computePeriodData(String(yr), entries, bySKU, cpiList, todayDay, isPersonal);
    return {
      year: yr,
      key: String(yr),
      title: res.pd.title,
      pct: Math.round(res.diffPct * 10) / 10,
      startEur: res.sumStartEur,
      endEur: res.sumEndEur,
      count: res.rows.length,
      isPartial: res.pd.isPartial,
    };
  });
}

export function buildPublicBasketEntries(seeds, bySKU) {
  return seeds.filter((seed) => bySKU.has(seed.s)).map((seed) => ({ s: seed.s, u1: seed.u }));
}
