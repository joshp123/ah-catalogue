#!/usr/bin/env python3
"""Match multi-store beer SKUs (beer_stores.sqlite) to canonical Untappd beer IDs.

Queries Untappd's public Algolia index in batches, applies strict alcohol-free,
ABV, brand, and token-overlap scoring, and caches decisions in `untappd.sqlite`
(`store_untappd_matches` + `untappd_beers`).
"""

from __future__ import annotations

import argparse
import json
import re
import sqlite3
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from untappd_sync import DEFAULT_UNTAPPD_DB, SCHEMA as BASE_SCHEMA, algolia_batch, clean_query, utcnow

DEFAULT_BEER_STORES_DB = Path.home() / "grocery-catalogue" / "beer_stores.sqlite"

STORE_MATCH_SCHEMA = """
CREATE TABLE IF NOT EXISTS store_untappd_matches (
    store TEXT NOT NULL,
    sku TEXT NOT NULL,
    bid INTEGER REFERENCES untappd_beers(bid),
    match_status TEXT NOT NULL, -- matched | unmatched | ambiguous
    confidence REAL,
    method TEXT NOT NULL,
    reason TEXT,
    matched_at TEXT NOT NULL,
    PRIMARY KEY (store, sku)
);
CREATE INDEX IF NOT EXISTS idx_sum_bid ON store_untappd_matches(bid);
"""

STOPWORDS = {
    "bier", "beer", "beers", "speciaalbier", "pils", "pilsener", "pilsner", "blond", "blonde",
    "tripel", "triple", "dubbel", "wit", "witbier", "weizen", "weissbier", "ipa", "lager", "radler", "cider",
    "ale", "bitter", "stout", "porter", "wheat", "white", "draught", "draft", "cerveza", "biere",
    "alcoholvrij", "alcohol", "free", "non", "alcoholic", "zero", "low",
    "fles", "flesje", "blik", "blikje", "krat", "pack", "fust", "vat",
    "can", "cans", "bottle", "bottles", "btl", "case", "box", "pint", "pints", "mini", "keg", "multipack",
    "beugel", "draaidop", "premium", "original", "extra", "classic", "klassiek", "smooth", "crisp", "refreshing",
    "new", "england", "hazy", "session", "strong", "infused", "flavored", "flavoured", "trappist", "abbey",
    "spanish", "italian", "german", "belgian", "czech", "mexican", "irish", "scottish", "british", "english", "munich", "mediterranean",
    "van", "het", "een", "the", "and", "met", "voor", "per", "uit", "de", "la", "le", "les", "with", "of",
    "brouwerij", "brasserie", "brewery", "brewing", "brew", "co", "company", "bierbrouwerij", "koninklijke",
    "cl", "ml", "l", "ltr", "litre", "liter", "lt", "abv", "vol", "alc", "0", "0.0",
}

GENERIC_STYLE_WORDS = {
    "pils", "pilsener", "pilsner", "lager", "blond", "blonde", "tripel", "dubbel",
    "quadrupel", "ipa", "neipa", "dipa", "stout", "porter", "bock", "herfstbok",
    "lentebok", "wit", "witbier", "weizen", "hefeweizen", "radler", "cider", "kriek",
    "amber", "saison", "sour", "gose", "barleywine", "ale", "pale", "wheat", "strong",
    "dark", "gold", "golden", "red", "white", "black", "brown", "fruit", "zero", "free",
}


def norm_text(s: str | None) -> str:
    if not s:
        return ""
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode("ascii").lower()
    s = re.sub(r"(\d),(\d)", r"\1.\2", s)
    s = re.sub(r"\b6\.66\b", "666", s)
    s = re.sub(r"[^a-z0-9.]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


VARIANT_NUMBERS = {"6", "7", "8", "9", "10", "12", "45", "150", "175", "666", "8.6"}


def tokens(s: str | None, drop_stops: bool = True) -> set[str]:
    t = norm_text(s).split()
    out = set()
    for w in t:
        if w in VARIANT_NUMBERS:
            out.add(w)
            continue
        if len(w) <= 1:
            continue
        if re.fullmatch(r"\d+(?:\.\d+)?", w):
            continue
        if drop_stops and w in STOPWORDS:
            continue
        out.add(w)
    return out


def build_store_queries(row: dict[str, Any]) -> list[tuple[str, bool]]:
    store = row["store"]
    title = row["title"] or ""
    brand = row.get("brand") or ""

    # Clean packaging noise from title (NL + UK)
    t_clean = re.sub(r"\b\d+\s*[x×]\s*\d+(?:[.,]\d+)?\s*(?:ml|cl|ltr|litre|liter|l)\b", " ", title, flags=re.I)
    t_clean = re.sub(r"\b\d+(?:[.,]\d+)?\s*(?:ml|cl|ltr|litre|liter|l)\b", " ", t_clean, flags=re.I)
    t_clean = re.sub(r"\b\d{1,2}(?:[.,]\d)?\s*%\s*(?:abv|vol)?\b", " ", t_clean, flags=re.I)
    t_clean = re.sub(r"\b\d+\s*[-]?\s*(?:pack|pk|cans?|bottles?|btls?|pints?)\b", " ", t_clean, flags=re.I)
    t_clean = re.sub(r"\b(?:cans?|bottles?|btls?|multipack|abv|alc|vol)\b", " ", t_clean, flags=re.I)
    t_clean = re.sub(r"\s+", " ", t_clean).strip()

    queries: list[tuple[str, bool]] = []
    if store == "beerrepublic":
        # BeerRepublic title already starts with vendor or raw_title; exact brewery + beer name hits cleanly
        queries.append((t_clean, False))
        if brand and t_clean.lower().startswith(brand.lower()):
            bare = t_clean[len(brand):].strip(" -–:")
            if len(bare) >= 3:
                queries.append((f"{brand} {bare}", True))
        else:
            queries.append((t_clean, True))
    else:
        queries.extend(clean_query(t_clean, brand))
        if brand and brand.lower() not in t_clean.lower():
            queries.append((f"{brand} {t_clean}", True))

    # Deduplicate
    seen: set[tuple[str, bool]] = set()
    out: list[tuple[str, bool]] = []
    for q, opt in queries:
        qn = re.sub(r"\s+", " ", q).strip()
        k = (qn.lower(), opt)
        if qn and len(qn) >= 2 and k not in seen:
            seen.add(k)
            out.append((qn, opt))
    return out[:3]


GENERIC_BRANDS = {"best", "export", "gold", "premium", "classic", "bier", "beer", "eigen", "huismerk", "ah", "jumbo", "dirk", "aldi", "lidl"}


def score_candidate(row: dict[str, Any], hit: dict[str, Any]) -> tuple[float, str]:
    title = row["title"] or ""
    brand = (row.get("brand") or "").strip()
    is_af = bool(row.get("is_alcohol_free")) or bool(re.search(r"\b0[.,]0\b|alcoholvrij|alkoholfrei|non[- ]alcoholic", title, re.I))
    store_abv = row.get("abv")

    h_name = hit.get("beer_name") or ""
    h_brew = hit.get("brewery_name") or ""
    h_type = (hit.get("type_name") or "").lower()
    h_abv = float(hit.get("beer_abv") or 0)
    h_na = bool(hit.get("is_non_alcoholic")) or h_abv <= 0.55
    h_cnt = int(hit.get("rating_count") or 0)

    # Hard lock: never cross alcoholic <-> alcohol-free
    if is_af != h_na:
        return -10.0, "na_mismatch"

    # Hard lock: never cross cider/perry <-> beer (stops e.g. Thatchers Haze Cider -> Tree House Haze IPA)
    src_is_cider = bool(re.search(r"\b(cider|cidre|perry|scrumpy)\b", f"{brand} {title}", re.I))
    cand_is_cider = ("cider" in h_type) or ("perry" in h_type)
    if src_is_cider != cand_is_cider:
        return -10.0, "cider_mismatch"

    # Hard lock: never match a 1-token generic title (like "Grande" or "Dragon") unless exact beer name
    src_clean_for_len = re.sub(r"\b\d+\s*[x×]\s*\d+(?:[.,]\d+)?\s*(?:ml|cl|ltr|litre|liter|l)\b", " ", title, flags=re.I)
    src_clean_for_len = re.sub(r"\b\d+(?:[.,]\d+)?\s*(?:ml|cl|ltr|litre|liter|l)\b", " ", src_clean_for_len, flags=re.I)
    if len(tokens(f"{brand} {src_clean_for_len}", drop_stops=True)) == 1 and norm_text(src_clean_for_len) != norm_text(h_name):
        return -3.0, "single_generic_token_non_exact"

    # Hard lock on ABV when store explicitly provides it
    if store_abv is not None and not is_af and h_abv > 0:
        diff = abs(float(store_abv) - h_abv)
        if diff > 1.5:
            return -5.0, f"abv_mismatch({store_abv} vs {h_abv})"

    src_full = norm_text(f"{brand} {title}")
    cand_full = norm_text(f"{h_brew} {h_name}")
    cand_name = norm_text(h_name)
    cand_brew = norm_text(h_brew)

    # Strip promotional multi-pack & volume/packaging noise before tokenizing
    title_clean = re.sub(r"\b\d+\s*\+\s*\d+\b", " ", title)
    title_clean = re.sub(r"\b\d+\s*[x×]\s*\d+(?:[.,]\d+)?\s*(?:ml|cl|ltr|litre|liter|l)\b", " ", title_clean, flags=re.I)
    title_clean = re.sub(r"\b\d+(?:[.,]\d+)?\s*(?:ml|cl|ltr|litre|liter|l)\b", " ", title_clean, flags=re.I)
    title_clean = re.sub(r"\b\d{1,2}(?:[.,]\d)?\s*%\b", " ", title_clean)
    src_toks = tokens(f"{brand} {title_clean}", drop_stops=True)
    src_all = tokens(f"{brand} {title_clean}", drop_stops=False)
    cand_toks = tokens(f"{h_brew} {h_name}", drop_stops=True)
    cand_brew_toks = tokens(h_brew, drop_stops=True)
    brand_norm = norm_text(brand)
    brand_toks = set() if brand_norm in GENERIC_BRANDS else tokens(brand, drop_stops=True)

    if not src_toks or not cand_toks:
        return -1.0, "empty_tokens"

    overlap = src_toks & cand_toks
    distinctive_src = src_toks - GENERIC_STYLE_WORDS - GENERIC_BRANDS
    distinctive_cand = cand_toks - GENERIC_STYLE_WORDS - GENERIC_BRANDS
    dist_overlap = distinctive_src & distinctive_cand

    # Special guard: Dutch "Brand" brewery must match Brand Bierbrouwerij, never "Jack Brand"
    if brand_norm == "brand" and "brand bierbrouwerij" not in cand_brew and cand_brew != "brand":
        return -4.0, f"brand_brewery_mismatch({h_brew})"

    # Must share at least one distinctive non-style token (or valid non-generic brand match)
    brand_hit = bool(brand_toks and (brand_toks & (cand_brew_toks | tokens(h_name, drop_stops=True))))
    if not dist_overlap and not brand_hit:
        return -2.0, "no_distinctive_overlap"

    # Style contradiction checks (prevents e.g. Witbier -> IPA, Pilsener -> Wheat Wine, Bitter -> Imperial Stout)
    style_pen = 0.0
    cat_l = (row.get("category") or "").lower()
    src_style_ctx = f"{src_full} {cat_l}"
    if re.search(r"\b(pils|pilsener|pilsner)\b", src_full) and not any(k in h_type for k in ("pils", "lager", "helles", "kölsch", "kolsch", "kellerbier", "non-alcoholic")):
        style_pen -= 0.55
    if re.search(r"\b(witbier|weizen|weissbier|hefeweizen|hefe weiss)\b", src_full) and not any(k in h_type for k in ("wheat", "wit", "weizen", "weiss")):
        style_pen -= 0.55
    if re.search(r"\b(ipa|neipa)\b", src_full) and not any(k in h_type for k in ("ipa", "pale ale", "ipl")):
        style_pen -= 0.55
    if re.search(r"\btripel\b", src_full) and not any(k in h_type for k in ("tripel", "strong golden")):
        style_pen -= 0.40
    if re.search(r"\bquadrup(?:el|le)\b", src_full) and not any(k in h_type for k in ("quadrupel", "strong dark")):
        style_pen -= 0.40
    if re.search(r"\bbitter\b", src_style_ctx) and any(k in h_type for k in ("stout", "porter", "sour", "lager", "pilsner")):
        return -5.0, f"style_contradiction(bitter vs {h_type})"
    if re.search(r"\b(stout|porter)\b", src_full) and any(k in h_type for k in ("lager", "pilsner", "wheat", "wit")):
        return -5.0, f"style_contradiction(dark vs {h_type})"
    if re.search(r"\b(ale|pale ale|golden ale|amber ale)\b", src_full) and not re.search(r"\b(stout|porter|dark|black)\b", src_full) and any(k in h_type for k in ("stout", "porter")):
        return -5.0, f"style_contradiction(ale vs {h_type})"

    # Numeric beer-variant lock (e.g. Duvel 6.66 / 666 must never collapse into 8.5% Duvel)
    src_nums = set(re.findall(r"(?<![0-9])(666|6\.66|1664|1936|1845|1906|1898)(?![0-9])", f"{brand} {title}"))
    cand_nums = set(re.findall(r"(?<![0-9])(666|6\.66|1664|1936|1845|1906|1898)(?![0-9])", f"{h_brew} {h_name}"))
    if src_nums and not (src_nums & cand_nums):
        return -4.0, f"numeric_variant_mismatch({sorted(src_nums)} vs {sorted(cand_nums)})"

    src_cov = len(overlap) / max(1, len(src_toks))
    name_cov = len(src_all & tokens(h_name, drop_stops=False)) / max(1, len(tokens(h_name, drop_stops=False)))

    brew_bonus = 0.0
    if brand and brand_norm not in GENERIC_BRANDS:
        if brand_norm and (brand_norm in cand_brew or cand_brew in brand_norm or brand_norm in cand_name):
            brew_bonus = 0.30
        elif brand_hit:
            brew_bonus = 0.22
        elif row["store"] == "beerrepublic":
            return -3.0, f"br_brewery_mismatch({brand} vs {h_brew})"
    elif cand_brew_toks and (cand_brew_toks & distinctive_src):
        brew_bonus = 0.20

    exact_bonus = 0.0
    if cand_name and len(cand_name) >= 4 and cand_name in src_full:
        exact_bonus = 0.22
    elif src_full and cand_full and src_full == cand_full:
        exact_bonus = 0.35

    abv_bonus = 0.0
    if store_abv is not None and h_abv > 0:
        diff = abs(float(store_abv) - h_abv)
        if diff <= 0.3:
            abv_bonus = 0.18
        elif diff <= 0.8:
            abv_bonus = 0.08
        else:
            abv_bonus = -0.15

    # Require brewery token overlap when a multi-word brewery/brand appears at start of title (prevents Siren -> Founders)
    if brew_bonus == 0.0 and len(src_toks) >= 2:
        # Check if the candidate brewery shares ZERO tokens with source text
        if cand_brew_toks and not (cand_brew_toks & src_all):
            brew_bonus -= 0.45

    # Penalize unprompted special editions, variants, barrel-aged, coffee/milk/unfiltered, dunkel, or vintage years
    edition_pen = 0.0
    unprompted_variants = (
        "proeftuin", "vatgerijpt", "tarwewijn", "heritage", "mega blend", "horal",
        "gisttank", "barrel aged", "barrel selection", "bourbon", "whisky", "whiskey",
        "rum", "rhum", "gin", "oak aged", "dunkel", "kristall", "dark", "special edition",
        "grand cru", "cuvee", "reserve", "reserva", "limited", "radler", "kriek",
        "cherry", "mango", "lemon", "grapefruit", "coffee", "cold brew", "nitro",
        "milk", "chocolate", "vanilla", "coconut", "peanut", "marshmallow", "ruby", "unfiltered",
    )
    for kw in unprompted_variants:
        if kw in cand_full and kw not in src_full:
            if kw in ("whisky", "whiskey") and ("whisky" in src_full or "whiskey" in src_full):
                continue
            if kw in ("rum", "rhum") and ("rum" in src_full or "rhum" in src_full):
                continue
            edition_pen -= 0.35

    # Bidirectional barrel-aged / flavour / unfiltered guard: never match a special edition SKU to the plain base beer
    barrel_cues = (
        "barrel aged", "oak aged", "vatgerijpt", "bourbon", "whisky", "whiskey",
        "rum", "rhum", "cognac", "calvados", "sherry", "sauternes", "unfiltered",
        "cold brew", "coffee", "gluten free",
    )
    for kw in barrel_cues:
        if kw in src_full and kw not in cand_full:
            if kw in ("whisky", "whiskey") and ("whisky" in cand_full or "whiskey" in cand_full):
                continue
            if kw in ("rum", "rhum") and ("rum" in cand_full or "rhum" in cand_full):
                continue
            edition_pen -= 0.45

    # Variant number mismatch guard (e.g. Rochefort 8 vs Rochefort 6, Westvleteren 12 vs 8)
    src_nums = src_all & VARIANT_NUMBERS
    cand_nums = tokens(h_name, drop_stops=False) & VARIANT_NUMBERS
    if src_nums and cand_nums and not (src_nums & cand_nums):
        edition_pen -= 0.55

    # Penalize vintage years in Untappd name when not present in store title
    cand_years = set(re.findall(r"\b(19\d{2}|20\d{2})\b", cand_name))
    src_years = set(re.findall(r"\b(19\d{2}|20\d{2})\b", src_full))
    if cand_years - src_years:
        edition_pen -= 0.30

    pop_bonus = 0.0
    if h_cnt >= 50000:
        pop_bonus = 0.18
    elif h_cnt >= 5000:
        pop_bonus = 0.12
    elif h_cnt >= 500:
        pop_bonus = 0.06
    elif h_cnt >= 50:
        pop_bonus = 0.02
    elif h_cnt < 15:
        pop_bonus = -0.12

    score = (0.45 * src_cov) + (0.35 * name_cov) + brew_bonus + exact_bonus + abv_bonus + edition_pen + style_pen + pop_bonus
    reason = f"src={src_cov:.2f} name={name_cov:.2f} brew={brew_bonus:.2f} ex={exact_bonus:.2f} ed={edition_pen:.2f} st={style_pen:.2f} pop={pop_bonus:.2f}"
    return round(score, 3), reason


def upsert_untappd_beer(conn: sqlite3.Connection, h: dict[str, Any], now: str) -> None:
    conn.execute(
        """
        INSERT OR REPLACE INTO untappd_beers (
            bid, beer_name, brewery_id, brewery_name, type_name,
            beer_abv, beer_ibu, is_non_alcoholic, rating_score, rating_count,
            popularity, beer_slug, beer_label, beer_label_hd, brewery_label,
            in_production, index_date, raw_json, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            int(h["bid"]),
            h.get("beer_name") or "",
            h.get("brewery_id"),
            h.get("brewery_name"),
            h.get("type_name"),
            h.get("beer_abv"),
            h.get("beer_ibu"),
            1 if h.get("is_non_alcoholic") else 0,
            h.get("rating_score"),
            h.get("rating_count"),
            h.get("popularity"),
            h.get("beer_slug"),
            h.get("beer_label"),
            h.get("beer_label_hd"),
            h.get("brewery_label"),
            h.get("in_production"),
            h.get("index_date"),
            json.dumps(h, ensure_ascii=False),
            now,
        ),
    )


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--stores-db", type=Path, default=DEFAULT_BEER_STORES_DB)
    ap.add_argument("--untappd-db", type=Path, default=DEFAULT_UNTAPPD_DB)
    ap.add_argument("--stores", default="", help="Optional comma-separated store filter")
    ap.add_argument("--recheck-unmatched", action="store_true")
    ap.add_argument("--force", action="store_true", help="Re-evaluate all matching decisions for selected stores")
    ap.add_argument("--min-score", type=float, default=0.72)
    args = ap.parse_args()

    sconn = sqlite3.connect(f"file:{args.stores_db}?mode=ro", uri=True)
    sconn.row_factory = sqlite3.Row
    uconn = sqlite3.connect(args.untappd_db, timeout=60.0)
    uconn.row_factory = sqlite3.Row
    uconn.executescript(BASE_SCHEMA)
    uconn.executescript(STORE_MATCH_SCHEMA)

    store_filter = [s.strip().lower() for s in args.stores.split(",") if s.strip()]
    if store_filter:
        ph = ",".join("?" for _ in store_filter)
        rows = [
            dict(r)
            for r in sconn.execute(
                f"SELECT * FROM beer_store_products WHERE active = 1 AND store IN ({ph}) ORDER BY store, sku",
                store_filter,
            ).fetchall()
        ]
    else:
        rows = [
            dict(r)
            for r in sconn.execute("SELECT * FROM beer_store_products WHERE active = 1 ORDER BY store, sku").fetchall()
        ]
    sconn.close()

    existing = {
        (r["store"], r["sku"]): dict(r)
        for r in uconn.execute("SELECT store, sku, bid, match_status FROM store_untappd_matches").fetchall()
    }

    pending: list[dict[str, Any]] = []
    for r in rows:
        k = (r["store"], r["sku"])
        ex = existing.get(k)
        if not args.force and ex and (ex["match_status"] == "matched" or not args.recheck_unmatched):
            continue
        pending.append(r)

    print(f"Total active store SKUs: {len(rows)} | Pending match: {len(pending)}")
    if not pending:
        uconn.close()
        return

    row_queries: list[tuple[dict[str, Any], list[tuple[str, bool]]]] = []
    unique_queries: list[tuple[str, bool]] = []
    q_seen: set[tuple[str, bool]] = set()
    for r in pending:
        qs = build_store_queries(r)
        row_queries.append((r, qs))
        for q in qs:
            if q not in q_seen:
                q_seen.add(q)
                unique_queries.append(q)

    print(f"Querying Untappd Algolia with {len(unique_queries)} unique queries...")
    hit_lists = algolia_batch(unique_queries, hits_per_page=8)
    query_hits = dict(zip(unique_queries, hit_lists))

    now = utcnow()
    stats: dict[str, dict[str, int]] = {}
    for r, qs in row_queries:
        st = r["store"]
        srec = stats.setdefault(st, {"matched": 0, "ambiguous": 0, "unmatched": 0})
        cands_by_bid: dict[int, dict[str, Any]] = {}
        for q in qs:
            for h in query_hits.get(q, [])[:8]:
                bid = int(h["bid"])
                if bid not in cands_by_bid:
                    cands_by_bid[bid] = h

        scored: list[tuple[float, dict[str, Any], str]] = []
        for h in cands_by_bid.values():
            sc, reason = score_candidate(r, h)
            scored.append((sc, h, reason))
        scored.sort(key=lambda t: t[0], reverse=True)

        best_score = scored[0][0] if scored else -99.0
        best_hit = scored[0][1] if scored else None
        best_reason = scored[0][2] if scored else "no_hits"
        is_tie = (
            len(scored) >= 2
            and best_score >= args.min_score
            and (best_score - scored[1][0]) < 0.03
            and int(scored[0][1]["bid"]) != int(scored[1][1]["bid"])
        )

        if best_hit is not None and best_score >= args.min_score and not is_tie:
            upsert_untappd_beer(uconn, best_hit, now)
            uconn.execute(
                """
                INSERT OR REPLACE INTO store_untappd_matches (
                    store, sku, bid, match_status, confidence, method, reason, matched_at
                ) VALUES (?, ?, ?, 'matched', ?, 'algolia_scored_v1', ?, ?)
                """,
                (st, r["sku"], int(best_hit["bid"]), best_score, best_reason, now),
            )
            srec["matched"] += 1
        elif is_tie:
            tie_reason = f"tie({scored[0][1]['bid']}:{scored[0][0]} vs {scored[1][1]['bid']}:{scored[1][0]})"
            uconn.execute(
                """
                INSERT OR REPLACE INTO store_untappd_matches (
                    store, sku, bid, match_status, confidence, method, reason, matched_at
                ) VALUES (?, ?, NULL, 'ambiguous', ?, 'algolia_scored_v1', ?, ?)
                """,
                (st, r["sku"], best_score, tie_reason, now),
            )
            srec["ambiguous"] += 1
        else:
            uconn.execute(
                """
                INSERT OR REPLACE INTO store_untappd_matches (
                    store, sku, bid, match_status, confidence, method, reason, matched_at
                ) VALUES (?, ?, NULL, 'unmatched', ?, 'algolia_scored_v1', ?, ?)
                """,
                (st, r["sku"], max(0.0, best_score), best_reason, now),
            )
            srec["unmatched"] += 1

    uconn.commit()
    uconn.close()
    print(json.dumps(stats, indent=2))


if __name__ == "__main__":
    main()
