/**
 * Main UI controller for Albert Wine.
 * Connects the pure domain core (core.js) and log-price band chart (chart.js)
 * with the aligned price-sorted table, live 814-SKU aisle search, and bottle detail drawer.
 */

import {
  LOG_MAX_PRICE,
  LOG_MIN_PRICE,
  PRICE_PRESETS,
  WINE_TYPES,
  computeViewModel,
  findBetterAlternative,
  formatOrigin,
  formatReviews,
  formatReviewsShort,
  formatStore,
  formatTasteLabel,
  searchAllWines,
} from "./core.js";
import { renderBandChart } from "./chart.js";

const state = {
  wineType: "red",
  dryOnly: false,
  ahOnly: false,
  offerOnly: false,
  minPrice: 7,
  maxPrice: 15,
  hoveredSku: null,
  selectedSku: null,
  pinnedSku: null,
  pinnedRawBottle: null,
};

let allWines = [];
let summary = null;
let generatedDate = "";
let lastVm = null;

const $ = (id) => document.getElementById(id);

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function formatPriceRange(minP, maxP, maxUniverse) {
  if (minP <= LOG_MIN_PRICE + 0.1 && maxP >= maxUniverse - 0.5) return "all prices";
  if (minP <= LOG_MIN_PRICE + 0.1) return `under €${maxP}`;
  if (maxP >= maxUniverse - 0.5) return `€${minP}+`;
  return `€${minP} to €${maxP}`;
}

function matchingPresetId(minP, maxP, maxUniverse) {
  if (minP <= LOG_MIN_PRICE + 0.1 && maxP >= maxUniverse - 0.5) return "all";
  if (minP <= LOG_MIN_PRICE + 0.1 && Math.abs(maxP - 8) < 0.2) return "under8";
  if (Math.abs(minP - 7) < 0.2 && Math.abs(maxP - 15) < 0.2) return "sweet";
  if (Math.abs(minP - 15) < 0.2 && maxP >= maxUniverse - 0.5) return "over15";
  return null;
}

function renderTypeNav(vm) {
  const nav = $("type-nav");
  nav.innerHTML = "";
  for (const t of WINE_TYPES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `type-btn${state.wineType === t.id ? " active" : ""}`;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(state.wineType === t.id));
    btn.innerHTML = `${t.label}<span class="type-count">${vm.countsByType[t.id] || 0}</span>`;
    btn.addEventListener("click", () => {
      state.wineType = t.id;
      state.pinnedSku = null;
      state.pinnedRawBottle = null;
      render();
    });
    nav.appendChild(btn);
  }
}

function renderPresets(vm) {
  const wrap = $("preset-group");
  const activeId = matchingPresetId(state.minPrice, state.maxPrice, vm.maxUniversePrice);
  wrap.innerHTML = "";
  for (const p of PRICE_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `preset-btn${activeId === p.id ? " active" : ""}`;
    btn.textContent = p.label;
    btn.addEventListener("click", () => {
      state.minPrice = p.min;
      state.maxPrice = p.max === LOG_MAX_PRICE ? vm.maxUniversePrice : p.max;
      render();
    });
    wrap.appendChild(btn);
  }
}

function renderAisleBanner(vm) {
  const banner = $("aisle-banner");
  const raw = state.pinnedRawBottle;
  if (!raw) {
    banner.hidden = true;
    return;
  }

  const inUniverse = vm.universe.find((u) => u.sku === raw.sku);
  let headline = "";
  let sub = "";

  let altBottle = null;

  if (inUniverse) {
    if (inUniverse.inBand) {
      headline = `${inUniverse.title} (€${inUniverse.price_eur.toFixed(2)}, ${inUniverse.rating.toFixed(1)}★) is inside the best-value band.`;
      sub = inUniverse.inPriceWindow
        ? "Highlighted in the chart and table below."
        : "Outside your current price range. Widen the range to see it in the table.";
    } else {
      altBottle = findBetterAlternative(inUniverse, vm);
      headline = `${inUniverse.title} (€${inUniverse.price_eur.toFixed(2)}, ${inUniverse.rating.toFixed(1)}★) sits ${inUniverse.gap.toFixed(1)}★ below the best at this price (${inUniverse.frontierRating.toFixed(1)}★).`;
      if (altBottle) {
        const diffEur = (inUniverse.price_eur - altBottle.price_eur).toFixed(2);
        const diffStar = (altBottle.rating - inUniverse.rating).toFixed(1);
        sub =
          altBottle.price_eur < inUniverse.price_eur
            ? `In the band instead: ${altBottle.title} (€${altBottle.price_eur.toFixed(2)}, ${altBottle.rating.toFixed(1)}★), +${diffStar}★ higher for €${diffEur} less.`
            : `In the band at the same price: ${altBottle.title} (€${altBottle.price_eur.toFixed(2)}, ${altBottle.rating.toFixed(1)}★).`;
      } else {
        sub = "Pinned with a dashed ring on the chart.";
      }
    }
  } else if (raw.match_status === "private_label") {
    headline = `${raw.title} (€${raw.price_eur.toFixed(2)}) is an Albert Heijn private-label bottling with no Vivino match.`;
    sub = "Private-label bottles are excluded from the Vivino band rather than guessed.";
  } else if (!raw.is_standard_75cl) {
    headline = `${raw.title} (${raw.size}, €${raw.price_eur.toFixed(2)}) is not a standard 75 cl bottle.`;
    sub = raw.rating
      ? `Vivino rating: ${raw.rating.toFixed(1)}★ (${formatReviews(raw.ratings_count)}). Excluded from the per-bottle 75 cl chart.`
      : "Excluded from the per-bottle 75 cl chart.";
  } else {
    headline = `${raw.title} (€${raw.price_eur.toFixed(2)}) has no verified Vivino match with 100+ reviews yet.`;
    sub = raw.rating
      ? `Matched on Vivino at ${raw.rating.toFixed(1)}★ (${formatReviews(raw.ratings_count)}), below the 100-review floor.`
      : "Unmatched bottles are omitted from the value band.";
  }

  $("aisle-banner-body").textContent = headline;
  const subEl = $("aisle-banner-sub");
  if (altBottle) {
    subEl.innerHTML = "";
    subEl.append(document.createTextNode(altBottle.price_eur < inUniverse.price_eur ? "In the band instead: " : "In the band at the same price: "));
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "inline-link-btn";
    btn.textContent = altBottle.title;
    btn.addEventListener("click", () => openDrawer(altBottle));
    subEl.append(btn);
    const tail =
      altBottle.price_eur < inUniverse.price_eur
        ? ` (€${altBottle.price_eur.toFixed(2)}, ${altBottle.rating.toFixed(1)}★), +${(altBottle.rating - inUniverse.rating).toFixed(1)}★ higher for €${(inUniverse.price_eur - altBottle.price_eur).toFixed(2)} less.`
        : ` (€${altBottle.price_eur.toFixed(2)}, ${altBottle.rating.toFixed(1)}★).`;
    subEl.append(document.createTextNode(tail));
  } else {
    subEl.textContent = sub;
  }
  banner.hidden = false;
}

function priceSubHtml(w) {
  if (w.price_was_eur) {
    const pct = Math.round((1 - w.price_eur / w.price_was_eur) * 100);
    return `<span class="price-was">€${w.price_was_eur.toFixed(2)}</span><span class="offer-tag">−${pct}%</span>`;
  }
  if (w.card_price_eur) {
    return `€${w.card_price_eur.toFixed(2)} Gall card`;
  }
  return "";
}

function renderTableAndMobile(vm) {
  const tbody = $("wine-tbody");
  const mlist = $("mobile-list");
  const empty = $("empty-state");
  const tableEl = $("wine-table");

  tbody.innerHTML = "";
  mlist.innerHTML = "";

  if (!vm.tableRows.length) {
    tableEl.hidden = true;
    mlist.hidden = true;
    empty.hidden = false;
    $("empty-msg").textContent = state.offerOnly
      ? `No bottles in the value band between €${state.minPrice} and €${Math.min(state.maxPrice, vm.maxUniversePrice)} are on public offer right now.`
      : `No bottles in the value band sit between €${state.minPrice} and €${Math.min(state.maxPrice, vm.maxUniversePrice)}.`;
    return;
  }

  tableEl.hidden = false;
  mlist.hidden = false;
  empty.hidden = true;

  for (const w of vm.tableRows) {
    const origin = formatOrigin(w);
    const taste = formatTasteLabel(w);
    const store = formatStore(w);
    const subPrice = priceSubHtml(w);
    const hlClass =
      state.selectedSku === w.sku
        ? " is-selected"
        : state.hoveredSku === w.sku
          ? " is-highlighted"
          : "";

    const tr = document.createElement("tr");
    tr.className = hlClass.trim();
    tr.dataset.sku = String(w.sku);
    tr.innerHTML = `
      <td>
        <div class="wine-id">
          <img class="bottle-img" src="${w.image_url || ""}" alt="${w.title}" loading="lazy" />
          <div>
            <div class="wine-name">${w.title}</div>
            <div class="wine-origin">${origin}</div>
          </div>
        </div>
      </td>
      <td class="cell-text">${taste}</td>
      <td class="cell-muted">${store}</td>
      <td class="num">
        <div class="rating-main">${w.rating.toFixed(1)}<span class="rating-star">★</span></div>
        <div class="rating-sub">${formatReviews(w.ratings_count)}</div>
      </td>
      <td class="num">
        <div class="price-main">€${w.price_eur.toFixed(2)}</div>
        ${subPrice ? `<div class="price-sub">${subPrice}</div>` : ""}
      </td>
      <td class="num">
        <a class="buy-link" href="${w.ah_url || "#"}" target="_blank" rel="noopener noreferrer">Open on AH ↗</a>
      </td>
    `;
    tr.querySelector(".buy-link").addEventListener("click", (e) => e.stopPropagation());
    tr.addEventListener("pointerenter", () => setHoveredSku(w.sku));
    tr.addEventListener("pointerleave", () => setHoveredSku(null));
    tr.addEventListener("click", () => openDrawer(w));
    tbody.appendChild(tr);

    const mr = document.createElement("article");
    mr.className = `m-row${hlClass}`;
    mr.dataset.sku = String(w.sku);
    mr.innerHTML = `
      <img class="bottle-img" src="${w.image_url || ""}" alt="${w.title}" loading="lazy" />
      <div>
        <div class="wine-name">${w.title}</div>
        <div class="wine-origin">${origin}</div>
      </div>
      <div class="m-right">
        <div class="rating-main">${w.rating.toFixed(1)}<span class="rating-star">★</span></div>
        <div class="rating-sub">${formatReviewsShort(w.ratings_count)} reviews</div>
      </div>
      <div class="m-meta">${taste} · ${store}</div>
      <div class="m-foot">
        <div>
          <span class="price-main">€${w.price_eur.toFixed(2)}</span>
          ${subPrice ? `<span class="price-sub" style="margin-left:6px">${subPrice}</span>` : ""}
        </div>
        <a class="buy-link" href="${w.ah_url || "#"}" target="_blank" rel="noopener noreferrer">Open on AH ↗</a>
      </div>
    `;
    mr.querySelector(".buy-link").addEventListener("click", (e) => e.stopPropagation());
    mr.addEventListener("click", () => openDrawer(w));
    mlist.appendChild(mr);
  }
}

function setHoveredSku(sku) {
  if (state.hoveredSku === sku) return;
  state.hoveredSku = sku;
  // Sync table row highlight cleanly without re-creating the table DOM
  for (const row of document.querySelectorAll("#wine-tbody tr")) {
    row.classList.toggle("is-highlighted", Number(row.dataset.sku) === sku);
  }
  if (lastVm) {
    renderBandChart({
      svg: $("band-svg"),
      tooltip: $("chart-tooltip"),
      vm: lastVm,
      state,
      onWindowChange: handleWindowChange,
      onHoverSku: setHoveredSku,
      onSelectSku: handleSelectSku,
    });
  }
}

function handleWindowChange(nextMin, nextMax) {
  state.minPrice = nextMin;
  state.maxPrice = nextMax;
  render();
}

function handleSelectSku(sku) {
  const bottle = allWines.find((w) => w.sku === sku);
  if (!bottle) return;
  state.selectedSku = sku;
  openDrawer(bottle);
  render();
}

function openDrawer(w) {
  state.selectedSku = w.sku;
  const backdrop = $("drawer-backdrop");
  const t = w.taste || {};
  const vmPoint = lastVm?.universe.find((u) => u.sku === w.sku);

  $("drawer-img").src = w.image_url || "";
  $("drawer-img").alt = w.title;
  $("drawer-title").textContent = w.title;
  $("drawer-sub").textContent = formatOrigin(w) || (w.vivino_name || "");

  const bandNote = vmPoint
    ? vmPoint.inBand
      ? "Inside best-value band"
      : `${vmPoint.gap.toFixed(1)}★ below best at €${w.price_eur.toFixed(2)}`
    : w.match_status === "private_label"
      ? "AH private label (no Vivino rating)"
      : "Outside standard 75 cl band";

  const priceNote = w.price_was_eur
    ? `€${w.price_eur.toFixed(2)} (was €${w.price_was_eur.toFixed(2)})`
    : w.card_price_eur
      ? `€${w.price_eur.toFixed(2)} (€${w.card_price_eur.toFixed(2)} with Gall & Gall card)`
      : `€${w.price_eur.toFixed(2)}`;

  const cleanSize = w.size ? String(w.size).replace(/(\d),(\d)/g, "$1.$2").replace(/\bl\b/, "L") : "0.75 L";

  const kvRows = [
    ["Vivino", w.rating ? `${w.rating.toFixed(1)}★ (${formatReviews(w.ratings_count)})` : "Unmatched"],
    ["Shelf price", priceNote],
    ["Value band", bandNote],
    ["Store", formatStore(w)],
    ["Size", cleanSize],
    ["Vivino bottle", w.vivino_name || "-"],
  ];
  if (Array.isArray(w.grapes) && w.grapes.length) {
    kvRows.push(["Grapes", w.grapes.join(", ")]);
  }

  $("drawer-kv").innerHTML = kvRows
    .map(
      ([k, v]) =>
        `<div class="kv-row"><span class="kv-label">${k}</span><span class="kv-val">${v}</span></div>`
    )
    .join("");

  const meters = [
    ["Light", "Full", t.intensity],
    ["Dry", "Sweet", t.sweetness],
    ["Smooth", "Tannic", t.tannin],
    ["Soft", "Crisp", t.acidity],
    ["Gentle", "Fizzy", t.fizziness],
  ].filter(([, , val]) => val != null);

  const metersWrap = $("drawer-meters");
  if (meters.length) {
    metersWrap.hidden = false;
    metersWrap.innerHTML =
      `<div class="meters-heading">Taste profile (Vivino)</div>` +
      meters
        .map(([low, high, val]) => {
          const pct = Math.max(8, Math.min(92, Math.round(((val - 1) / 4) * 100)));
          return `<div class="meter-row">
            <span class="meter-pole">${low}</span>
            <div class="meter-track"><span class="meter-marker" style="left:${pct}%"></span></div>
            <span class="meter-pole meter-pole-right">${high}</span>
          </div>`;
        })
        .join("");
  } else {
    metersWrap.hidden = true;
  }

  const ahLink = $("drawer-ah-link");
  ahLink.href = w.ah_url || "#";
  ahLink.hidden = !w.ah_url;

  const vivLink = $("drawer-vivino-link");
  vivLink.href = w.vivino_url || "#";
  vivLink.hidden = !w.vivino_url;

  backdrop.hidden = false;
}

function closeDrawer() {
  $("drawer-backdrop").hidden = true;
  state.selectedSku = null;
  render();
}

function render() {
  const vm = computeViewModel(allWines, state);
  lastVm = vm;

  // Clamp window max to current universe max when switching from Red (€58) to Rosé (€18)
  if (state.maxPrice > vm.maxUniversePrice && state.maxPrice < LOG_MAX_PRICE) {
    state.maxPrice = vm.maxUniversePrice;
  }

  renderTypeNav(vm);
  renderPresets(vm);

  const typeLabel = WINE_TYPES.find((t) => t.id === state.wineType)?.label.toLowerCase() || "wines";
  const rangeTxt = formatPriceRange(state.minPrice, state.maxPrice, vm.maxUniversePrice);
  $("legend-selected-count").textContent = String(vm.tableRows.length);
  $("legend-pinned").hidden = !(state.pinnedSku && vm.universe.some((u) => u.sku === state.pinnedSku));
  $("window-count").innerHTML = `<strong>${vm.tableRows.length}</strong> ${typeLabel} in band · <strong>${rangeTxt}</strong> (sorted by price)`;

  // Concise one-line empirical takeaway for current universe
  if (vm.frontier.length >= 2) {
    const topR = vm.frontier[vm.frontier.length - 1].rating.toFixed(1);
    const knee = vm.frontier.find((f) => f.rating >= vm.frontier[vm.frontier.length - 1].rating - 0.25);
    $("chart-takeaway").textContent = knee
      ? `${vm.universe.length} matched bottles · reaches ${knee.rating.toFixed(1)}★ at €${knee.price_eur.toFixed(2)} (top ${topR}★)`
      : `${vm.universe.length} matched bottles`;
  } else {
    $("chart-takeaway").textContent = `${vm.universe.length} matched bottles`;
  }

  renderBandChart({
    svg: $("band-svg"),
    tooltip: $("chart-tooltip"),
    vm,
    state,
    onWindowChange: handleWindowChange,
    onHoverSku: setHoveredSku,
    onSelectSku: handleSelectSku,
  });

  renderAisleBanner(vm);
  renderTableAndMobile(vm);
}

function wireEvents() {
  $("dry-only").addEventListener("change", (e) => {
    state.dryOnly = e.target.checked;
    render();
  });
  $("ah-only").addEventListener("change", (e) => {
    state.ahOnly = e.target.checked;
    render();
  });
  $("offer-only").addEventListener("change", (e) => {
    state.offerOnly = e.target.checked;
    render();
  });

  $("reset-range-btn").addEventListener("click", () => {
    state.minPrice = LOG_MIN_PRICE;
    state.maxPrice = lastVm?.maxUniversePrice || LOG_MAX_PRICE;
    state.offerOnly = false;
    $("offer-only").checked = false;
    render();
  });

  $("clear-pin-btn").addEventListener("click", () => {
    state.pinnedSku = null;
    state.pinnedRawBottle = null;
    $("aisle-search").value = "";
    render();
  });

  $("drawer-close").addEventListener("click", closeDrawer);
  $("drawer-backdrop").addEventListener("click", (e) => {
    if (e.target === $("drawer-backdrop")) closeDrawer();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("drawer-backdrop").hidden) closeDrawer();
  });

  // Live aisle search across all 814 active AH + Gall SKUs
  const input = $("aisle-search");
  const resultsBox = $("search-results");

  input.addEventListener("input", () => {
    const hits = searchAllWines(allWines, input.value);
    if (!hits.length) {
      resultsBox.hidden = true;
      resultsBox.innerHTML = "";
      return;
    }
    resultsBox.innerHTML = "";
    for (const w of hits) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-item";
      const ratingTxt =
        w.match_status === "matched" && w.rating
          ? `${w.rating.toFixed(1)}★ (${formatReviewsShort(w.ratings_count)})`
          : w.match_status === "private_label"
            ? "AH private label"
            : "Unmatched";
      btn.innerHTML = `
        <div>
          <div class="search-item-title">${w.title}</div>
          <div class="search-item-sub">${formatStore(w)} · ${w.size || ""}</div>
        </div>
        <div class="search-item-right">
          <div>€${w.price_eur.toFixed(2)}</div>
          <div class="search-item-sub">${ratingTxt}</div>
        </div>
      `;
      btn.addEventListener("click", () => {
        resultsBox.hidden = true;
        input.value = w.title;
        if (["red", "white", "rose", "sparkling"].includes(w.wine_type)) {
          state.wineType = w.wine_type;
        }
        state.pinnedSku = w.sku;
        state.pinnedRawBottle = w;
        render();
      });
      resultsBox.appendChild(btn);
    }
    resultsBox.hidden = false;
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search-wrap")) resultsBox.hidden = true;
  });

  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => render(), 100);
  });
}

async function init() {
  wireEvents();
  const [winesRes, sumRes] = await Promise.all([
    fetch("./data/wines.json"),
    fetch("./data/summary.json"),
  ]);
  const winesJson = await winesRes.json();
  summary = await sumRes.json();
  allWines = winesJson.wines || [];
  generatedDate = formatDate(summary.generated_at);

  $("footer-meta").textContent = `Albert Heijn & Gall & Gall (${generatedDate}) · ${summary.total_active_skus} active SKUs checked · Vivino all-vintage ratings (min. 100 reviews)`;
  render();
}

init().catch((err) => {
  console.error(err);
  $("empty-state").hidden = false;
  $("empty-msg").textContent = `Failed to load wine catalogue: ${err.message}`;
});
