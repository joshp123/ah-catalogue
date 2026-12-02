#!/usr/bin/env python3
"""Match UK supermarket beer snapshots to Untappd (with UK licence-brew guard) and export data/gb/beers.json.

UK variant rule (confirmed by Josh on 2026-11-28):
  1. When a UK-specific Untappd entry exists at the UK shelf ABV, use that exact UK BID
     (e.g. Grolsch 3.4%, Carlsberg 3.4% UK, 1664 4.6% UK, Beck's Vier 4.0%, Cruzcampo Sevilla 4.4%,
     Leffe Blonde 6% UK, Budweiser 4.5% UK, Madrí Excepcional 4.6%).
  2. When a continental beer is brewed under licence or cut in ABV for the UK with NO dedicated
     UK Untappd entry (e.g. Stella Artois 4.6% UK, San Miguel 5.0% UK, Estrella Damm 4.6% UK,
     Birra Moretti UK Manchester, Heineken UK cans), explicitly mark it `uk_variant_unrated`
     (no score), bumping it off the value chart instead of borrowing a continental rating.
  3. Any other UK listing whose known shelf ABV differs by >0.4% from the Untappd candidate
     (for alcoholic beers >0.5%) is likewise marked `uk_variant_unrated`.

Written by AI on 2026.11.28 by model gemini 4 neon.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
from export_beerculator import (
    assert_clean_export,
    atomic_write_json,
    classify_beer,
    clean_brewery_name,
    clean_display_name,
    clean_text_separators,
    format_pack_label,
    is_tap_keg,
    pack_bucket,
    resolve_multipack,
)
from match_stores import build_store_queries, norm_text, score_candidate, upsert_untappd_beer
from untappd_sync import SCHEMA as BASE_SCHEMA, algolia_batch, utcnow

UK_MATCH_SCHEMA = """
CREATE TABLE IF NOT EXISTS uk_untappd_matches (
    store TEXT NOT NULL,
    sku TEXT NOT NULL,
    bid INTEGER REFERENCES untappd_beers(bid),
    match_status TEXT NOT NULL, -- matched | uk_variant_unrated | ambiguous | unmatched
    confidence REAL,
    method TEXT NOT NULL,
    reason TEXT,
    matched_at TEXT NOT NULL,
    PRIMARY KEY (store, sku)
);
CREATE INDEX IF NOT EXISTS idx_ukm_bid ON uk_untappd_matches(bid);
"""

# Dedicated UK Untappd entries verified against Untappd Algolia (2026-11-28).
# Checked before generic Algolia matching so UK cuts never borrow the stronger continental entry.
UK_EXPLICIT_BIDS: list[tuple[re.Pattern[str], int, str]] = [
    (re.compile(r"\bgrolsch\b", re.I), 6127514, "uk_grolsch_3_4"),
    (re.compile(r"\bcarlsberg\b(?!.*(?:export|special brew|0\.0|zero|alcohol[- ]?free))", re.I), 6239045, "uk_carlsberg_3_4"),
    (re.compile(r"\b(?:kronenbourg\s+)?1664\b(?!.*(?:blanc|0\.0|zero|alcohol[- ]?free))", re.I), 6013718, "uk_1664_4_6"),
    (re.compile(r"\bbeck'?s\b(?!.*(?:blue|0\.0|zero|alcohol[- ]?free|non[- ]?alcoholic))", re.I), 28778, "uk_becks_vier_4_0"),
    (re.compile(r"\bcruzcampo\b(?!.*(?:0\.0|zero|gran reserva|especial|radler|orange))", re.I), 5448988, "uk_cruzcampo_sevilla_4_4"),
    (re.compile(r"\bmadr[ií]\b(?!.*(?:0\.0|zero|limon))", re.I), 4220038, "uk_madri_4_6"),
    (re.compile(r"\bleffe\s+blond(?:e)?\b(?!.*(?:0\.0|zero|alcohol[- ]?free))", re.I), 6184921, "uk_leffe_blonde_6_0"),
    (re.compile(r"\bbudweiser\b(?!.*(?:budvar|zero|0\.0|alcohol[- ]?free))", re.I), 4672242, "uk_budweiser_4_5"),
    (re.compile(r"\bblack\s+sheep\b(?!.*(?:milk\s+stout|golden|riggwelter|best\s+bitter|respire|0\.0|zero))", re.I), 23059, "uk_black_sheep_ale"),
    (re.compile(r"\btribute\b(?!.*(?:extra|0\.0|zero))", re.I), 5512, "uk_st_austell_tribute"),
    (re.compile(r"\bbrewdog\s+lost\b(?!.*(?:0\.0|zero))", re.I), 2593729, "uk_brewdog_lost_lager"),
]

# Canonical BID remaps applied on export so duplicate/wrong cached UK DB matches merge cleanly.
UK_CANONICAL_BID_REMAP: dict[int, int] = {
    4139257: 2593729,  # BrewDog Lost -> BrewDog Lost Lager
}
UK_SKU_BID_OVERRIDES: dict[tuple[str, str], int] = {
    ("asda_uk", "628702"): 23059,     # Asda Black Sheep Ale (not White Pony 10.1% Imperial Stout)
    ("ms_uk", "60073090"): 5512,      # M&S St Austell Tribute (not US Big Storm 6.0% Pale Ale)
}


def detect_uk_loyalty_label(discount_desc: str | None) -> str | None:
    dd = discount_desc or ""
    if re.search(r"clubcard", dd, re.I):
        return "Clubcard"
    if re.search(r"nectar", dd, re.I):
        return "Nectar"
    if re.search(r"lidl\s+plus", dd, re.I):
        return "Lidl Plus"
    return None

# Continental beers sold in UK supermarkets as UK-cut / UK-brewed-under-licence versions
# with NO dedicated UK Untappd entry -> explicitly unrated (bumped off chart).
def check_uk_unrated_variant(item: dict[str, Any]) -> str | None:
    title = (item.get("title") or "").strip()
    tl = title.lower()
    is_af = bool(item.get("is_alcohol_free"))
    abv = item.get("abv")
    origin = (item.get("origin") or "").lower()
    brewer = (item.get("brewer") or "").lower()

    if is_af or (abv is not None and abv <= 0.55):
        return None

    # Stella Artois UK core lager is cut to 4.6% and brewed in Magor/Samlesbury; Unfiltered 5.0% is separate.
    # Handle pack strings split between brand words (e.g. "Stella 18 x 440ml Artois").
    if "stella" in tl and "artois" in tl and "unfiltered" not in tl and "cidre" not in tl:
        if abv is None or abv < 4.9:
            return "uk_variant_no_untappd_entry(stella_uk_4.6)"
    if "perfect draft" in tl or "perfectdraft" in tl:
        return "uk_keg_excluded(perfectdraft)"

    # San Miguel Especial UK is brewed by AB InBev UK at 5.0% (Spanish original is 5.4%).
    if "san miguel" in tl and "gluten" not in tl and "radler" not in tl:
        if abv is None or abv <= 5.1:
            return "uk_variant_no_untappd_entry(san_miguel_uk_5.0)"

    # Estrella Damm UK is cut to 4.6% (Barcelona original is 5.4%).
    if "estrella damm" in tl and "in[eé]dit" not in tl and "daura" not in tl:
        if abv is None or abv <= 4.8:
            return "uk_variant_no_untappd_entry(estrella_damm_uk_4.6)"

    # Birra Moretti UK core lager is brewed in Manchester (same 4.6% ABV, different brewery).
    if "moretti" in tl and "sale di mare" not in tl and "la rossa" not in tl:
        if "italy" not in origin or "united kingdom" in origin or "uk" in origin or not origin:
            return "uk_variant_no_untappd_entry(moretti_uk_manchester)"

    # Heineken UK cans are brewed in Manchester; imported NL bottles are genuine Heineken.
    if re.search(r"\bheineken\b", tl) and "silver" not in tl:
        is_can = any(k in tl for k in ("can", "cans", "440ml", "500ml", "568ml", "pint"))
        uk_origin = any(k in f"{origin} {brewer}" for k in ("united kingdom", "uk", "manchester", "heineken uk"))
        nl_only = ("netherlands" in origin or "holland" in origin) and not uk_origin
        if (is_can or uk_origin) and not nl_only:
            return "uk_variant_no_untappd_entry(heineken_uk_manchester)"

    return None


def london_today() -> str:
    return datetime.now(ZoneInfo("Europe/London")).strftime("%Y-%m-%d")


def fetch_bids_by_query(uconn: sqlite3.Connection, needed_bids: set[int]) -> None:
    existing = {r[0] for r in uconn.execute("SELECT bid FROM untappd_beers").fetchall()}
    missing = needed_bids - existing
    if not missing:
        return
    # Targeted Algolia queries for explicit UK BIDs
    seed_queries = [
        ("Grolsch Premium Pilsner 3.4", True),
        ("Carlsberg Danish Pilsner 3.4 UK", True),
        ("1664 4.6 UK Can", True),
        ("Becks Vier", False),
        ("Cruzcampo Sevilla", False),
        ("Madri Excepcional", False),
        ("Leffe Blonde 6 UK Release", True),
        ("Budweiser 4.5 AB InBev UK", True),
    ]
    now = utcnow()
    for hl in algolia_batch(seed_queries, hits_per_page=8):
        for h in hl:
            if int(h["bid"]) in missing:
                upsert_untappd_beer(uconn, h, now)
    uconn.commit()


UK_NON_SINGLE_RE = re.compile(
    r"\b(gift\s*set|gift\s*pack|gift\s*box|tankard|bobble\s*hat|glass\s*pack|with\s+glass|fudge|hamper|"
    r"selection\s*pack|selection\s*box|variety\s*pack|mixed\s*pack|mixed\s*case|tasting\s*pack|discovery\s*pack|"
    r"great\s+british\s+beers|advent\s*calendar|beer\s*box|cooler\s*bag|shandy\s*bass|ginger\s*beer\s*mixer)\b",
    re.I,
)


def load_uk_snapshots(in_dir: Path) -> list[dict[str, Any]]:
    all_items: list[dict[str, Any]] = []
    for p in sorted(in_dir.glob("*_uk.json")):
        data = json.loads(p.read_text(encoding="utf-8"))
        for item in data.get("beers") or []:
            title = item.get("title") or ""
            if UK_NON_SINGLE_RE.search(title):
                continue
            all_items.append(item)
    return all_items


def run_match_and_export(
    in_dir: Path,
    untappd_db: Path,
    out_dir: Path,
    min_ratings: int = 50,
    min_score: float = 0.72,
    force: bool = False,
    preserve_from: Path | None = None,
) -> dict[str, Any]:
    items = load_uk_snapshots(in_dir)
    uconn = sqlite3.connect(untappd_db, timeout=60.0)
    uconn.row_factory = sqlite3.Row
    uconn.executescript(BASE_SCHEMA)
    uconn.executescript(UK_MATCH_SCHEMA)

    fetch_bids_by_query(uconn, {bid for _, bid, _ in UK_EXPLICIT_BIDS})

    existing_matches = {
        (r["store"], r["sku"]): dict(r)
        for r in uconn.execute("SELECT * FROM uk_untappd_matches").fetchall()
    }

    now = utcnow()
    to_query: list[tuple[dict[str, Any], list[tuple[str, bool]]]] = []
    unique_queries: list[tuple[str, bool]] = []
    q_seen: set[tuple[str, bool]] = set()
    match_stats: dict[str, Counter[str]] = defaultdict(Counter)

    for item in items:
        st = str(item["store"])
        sku = str(item["sku"])
        if not force and (st, sku) in existing_matches:
            continue

        # 1. Explicit UK unrated variant guard (bumped off chart)
        unrated_reason = check_uk_unrated_variant(item)
        if unrated_reason:
            uconn.execute(
                """
                INSERT OR REPLACE INTO uk_untappd_matches
                    (store, sku, bid, match_status, confidence, method, reason, matched_at)
                VALUES (?, ?, NULL, 'uk_variant_unrated', 0.0, 'uk_variant_guard_v1', ?, ?)
                """,
                (st, sku, unrated_reason, now),
            )
            match_stats[st]["uk_variant_unrated"] += 1
            continue

        # 2. Explicit UK Untappd entry (when ABV matches or isn't contradictory)
        explicit_hit = None
        if not item.get("is_alcohol_free") and (item.get("abv") is None or float(item["abv"]) > 0.55):
            for pat, bid, tag in UK_EXPLICIT_BIDS:
                if pat.search(item.get("title") or ""):
                    ub_row = uconn.execute("SELECT beer_abv FROM untappd_beers WHERE bid = ?", (bid,)).fetchone()
                    if ub_row:
                        u_abv = float(ub_row["beer_abv"] or 0)
                        s_abv = item.get("abv")
                        if s_abv is None or abs(float(s_abv) - u_abv) <= 0.45:
                            explicit_hit = (bid, tag)
                            break
        if explicit_hit:
            bid, tag = explicit_hit
            uconn.execute(
                """
                INSERT OR REPLACE INTO uk_untappd_matches
                    (store, sku, bid, match_status, confidence, method, reason, matched_at)
                VALUES (?, ?, ?, 'matched', 1.0, 'uk_explicit_bid_v1', ?, ?)
                """,
                (st, sku, bid, tag, now),
            )
            match_stats[st]["matched_explicit"] += 1
            continue

        # 3. Queue for Algolia search
        qs = build_store_queries(item)
        to_query.append((item, qs))
        for q in qs:
            if q not in q_seen:
                q_seen.add(q)
                unique_queries.append(q)

    if unique_queries:
        print(f"Querying Untappd Algolia for {len(to_query)} UK SKUs ({len(unique_queries)} unique queries)...", file=sys.stderr)
        hit_lists = algolia_batch(unique_queries, hits_per_page=8)
        query_hits = dict(zip(unique_queries, hit_lists))

        for item, qs in to_query:
            st = str(item["store"])
            sku = str(item["sku"])
            cands: dict[int, dict[str, Any]] = {}
            for q in qs:
                for h in query_hits.get(q, [])[:8]:
                    cands.setdefault(int(h["bid"]), h)

            scored = []
            for h in cands.values():
                sc, reason = score_candidate(item, h)
                scored.append((sc, h, reason))
            scored.sort(key=lambda t: t[0], reverse=True)

            best_score = scored[0][0] if scored else -99.0
            best_hit = scored[0][1] if scored else None
            best_reason = scored[0][2] if scored else "no_hits"
            is_tie = (
                len(scored) >= 2
                and best_score >= min_score
                and (best_score - scored[1][0]) < 0.03
                and int(scored[0][1]["bid"]) != int(scored[1][1]["bid"])
            )

            # Enforce strict 0.4% UK ABV cut guard on matched candidates
            if best_hit is not None and best_score >= min_score and not is_tie:
                s_abv = item.get("abv")
                h_abv = float(best_hit.get("beer_abv") or 0)
                if s_abv is not None and float(s_abv) > 0.55 and h_abv > 0.55 and abs(float(s_abv) - h_abv) > 0.4:
                    uconn.execute(
                        """
                        INSERT OR REPLACE INTO uk_untappd_matches
                            (store, sku, bid, match_status, confidence, method, reason, matched_at)
                        VALUES (?, ?, NULL, 'uk_variant_unrated', ?, 'uk_abv_guard_v1', ?, ?)
                        """,
                        (st, sku, best_score, f"abv_cut({s_abv} vs {h_abv} bid={best_hit['bid']})", now),
                    )
                    match_stats[st]["uk_variant_unrated"] += 1
                    continue

                upsert_untappd_beer(uconn, best_hit, now)
                uconn.execute(
                    """
                    INSERT OR REPLACE INTO uk_untappd_matches
                        (store, sku, bid, match_status, confidence, method, reason, matched_at)
                    VALUES (?, ?, ?, 'matched', ?, 'algolia_uk_v1', ?, ?)
                    """,
                    (st, sku, int(best_hit["bid"]), best_score, best_reason, now),
                )
                match_stats[st]["matched"] += 1
            elif is_tie:
                uconn.execute(
                    """
                    INSERT OR REPLACE INTO uk_untappd_matches
                        (store, sku, bid, match_status, confidence, method, reason, matched_at)
                    VALUES (?, ?, NULL, 'ambiguous', ?, 'algolia_uk_v1', ?, ?)
                    """,
                    (st, sku, best_score, f"tie({scored[0][1]['bid']} vs {scored[1][1]['bid']})", now),
                )
                match_stats[st]["ambiguous"] += 1
            else:
                uconn.execute(
                    """
                    INSERT OR REPLACE INTO uk_untappd_matches
                        (store, sku, bid, match_status, confidence, method, reason, matched_at)
                    VALUES (?, ?, NULL, 'unmatched', ?, 'algolia_uk_v1', ?, ?)
                    """,
                    (st, sku, max(0.0, best_score), best_reason, now),
                )
                match_stats[st]["unmatched"] += 1

    uconn.commit()

    # Export data/gb/beers.json
    matches = {(r["store"], r["sku"]): dict(r) for r in uconn.execute("SELECT * FROM uk_untappd_matches").fetchall()}
    ubeers = {int(r["bid"]): dict(r) for r in uconn.execute("SELECT * FROM untappd_beers").fetchall()}
    uconn.close()

    by_bid: dict[int, list[dict[str, Any]]] = defaultdict(list)
    store_sku_stats: dict[str, Counter[str]] = defaultdict(Counter)

    for item in items:
        if not item.get("in_stock", True):
            continue
        st = str(item["store"])
        sku = str(item["sku"])
        store_sku_stats[st]["total"] += 1
        m = matches.get((st, sku))
        if not m:
            store_sku_stats[st]["unmatched"] += 1
            continue
        if m["match_status"] != "matched" or not m["bid"]:
            store_sku_stats[st][m["match_status"]] += 1
            continue
        bid = int(m["bid"])
        bid = UK_SKU_BID_OVERRIDES.get((st, sku), UK_CANONICAL_BID_REMAP.get(bid, bid))
        ub = ubeers.get(bid)
        if not ub:
            store_sku_stats[st]["unmatched"] += 1
            continue
        vol_l = float(item.get("volume_l") or 0)
        price_gbp = float(item.get("price_gbp") or 0)
        if vol_l <= 0 or price_gbp <= 0:
            store_sku_stats[st]["no_volume"] += 1
            continue

        pc, uml, vol_l = resolve_multipack(
            int(item.get("pack_count") or 1),
            int(item["unit_ml"]) if item.get("unit_ml") else None,
            vol_l,
            title=item.get("title") or "",
            url=item.get("product_url") or "",
            country="gb",
        )
        if is_tap_keg(item.get("title") or "", item.get("product_url") or "", item.get("category") or "", pc, uml):
            store_sku_stats[st]["excluded_keg"] += 1
            continue

        regular_gbp = float(item.get("regular_price_gbp") or price_gbp)
        was_gbp = float(item["price_was_gbp"]) if item.get("price_was_gbp") else None
        raw_desc = clean_text_separators(item.get("discount_desc"))
        loyalty_label = detect_uk_loyalty_label(raw_desc)

        card_price_gbp = None
        card_label = None
        if loyalty_label and price_gbp < regular_gbp - 0.001:
            # Follow Wine: shelf price is the headline; loyalty card price sits as a note underneath
            card_price_gbp = round(price_gbp, 2)
            card_label = loyalty_label
            shelf_gbp = round(regular_gbp, 2)
            was_out = None
            is_offer = False
        else:
            shelf_gbp = round(price_gbp, 2)
            is_offer = bool(item.get("is_offer")) and bool(was_gbp and was_gbp > shelf_gbp + 0.001)
            was_out = round(was_gbp, 2) if is_offer else None

        abv = float(ub["beer_abv"] or item.get("abv") or 0)
        units = round(vol_l * abv, 3) if abv > 0.55 else 0.0
        ppu = round(shelf_gbp / units, 3) if units > 0 else None
        ppl = round(shelf_gbp / vol_l, 2)
        store_sku_stats[st]["matched"] += 1

        by_bid[bid].append(
            {
                "store": st,
                "sku": sku,
                "pack_label": format_pack_label(pc, uml, item.get("size")),
                "pack_count": pc,
                "unit_ml": uml,
                "pack_bucket": pack_bucket(pc, vol_l),
                "volume_l": vol_l,
                "price_eur": shelf_gbp,
                "regular_price_eur": round(regular_gbp, 2),
                "price_was_eur": was_out,
                "card_price_eur": card_price_gbp,
                "card_label": card_label,
                "is_bonus": is_offer,
                "is_online_only": st == "ocado_uk",
                "discount_desc": raw_desc,
                "bonus_start_date": None,
                "bonus_end_date": None,
                "multibuy": None,
                "upcoming_bonus": None,
                "eur_per_litre": ppl,
                "eur_per_unit": ppu,
                "url": item.get("product_url"),
                "image_url": item.get("image_url"),
                "_is_na_hint": bool(item.get("is_alcohol_free")),
            }
        )

    beers: list[dict[str, Any]] = []
    tab_counts: Counter[str] = Counter()
    style_counts: Counter[str] = Counter()
    store_beer_counts: Counter[str] = Counter()

    for bid, packs in by_bid.items():
        ub = ubeers[bid]
        rating = round(float(ub["rating_score"]), 2) if ub.get("rating_score") else None
        ratings_count = int(ub.get("rating_count") or 0)
        if not rating or ratings_count < min_ratings:
            continue

        packs.sort(key=lambda p: (p["eur_per_litre"], p["price_eur"], p["store"]))
        abv = round(float(ub["beer_abv"] or 0), 1)
        is_na = bool(ub["is_non_alcoholic"]) or abv <= 0.55 or all(p.get("_is_na_hint") for p in packs)
        display_name = clean_display_name(ub["beer_name"], ub["brewery_name"] or "")
        tab, style_group = classify_beer(ub.get("type_name"), display_name, abv, is_na, packs)
        if not tab or not style_group:
            continue

        img = next((p["image_url"] for p in packs if p.get("image_url")), None) or ub.get("beer_label_hd") or ub.get("beer_label")
        stores_present = sorted({p["store"] for p in packs})
        for st in stores_present:
            store_beer_counts[st] += 1
        tab_counts[tab] += 1
        style_counts[f"{tab}:{style_group}"] += 1

        clean_packs = [{k: v for k, v in p.items() if k not in ("image_url", "_is_na_hint")} for p in packs]
        beers.append(
            {
                "bid": bid,
                "tab": tab,
                "style_group": style_group,
                "name": ub["beer_name"],
                "brewery": clean_brewery_name(ub["brewery_name"]),
                "display_name": display_name,
                "style": ub["type_name"],
                "abv": abv,
                "ibu": int(ub["beer_ibu"]) if ub.get("beer_ibu") else None,
                "rating": rating,
                "ratings_count": ratings_count,
                "untappd_url": f"https://untappd.com/b/{ub['beer_slug']}/{bid}" if ub.get("beer_slug") else None,
                "image_url": img,
                "stores": stores_present,
                "packs": clean_packs,
            }
        )

    beers.sort(key=lambda b: (b["packs"][0]["eur_per_litre"], -b["rating"]))

    # Preserve verified packs for any store absent from this run (e.g. ocado_uk or transient outage)
    if preserve_from and preserve_from.exists():
        fresh_stores = set(store_beer_counts.keys())
        prev_data = json.loads(preserve_from.read_text(encoding="utf-8"))
        by_pub_bid = {int(b["bid"]): b for b in beers}
        preserved_stores: set[str] = set()
        for pb in prev_data.get("beers") or []:
            raw_carry = [pk for pk in (pb.get("packs") or []) if pk.get("store") not in fresh_stores]
            carry_packs = []
            for pk in raw_carry:
                cpk = dict(pk)
                c_vol = float(cpk.get("volume_l") or 0)
                c_pc, c_uml, c_vol = resolve_multipack(
                    int(cpk.get("pack_count") or 1),
                    int(cpk["unit_ml"]) if cpk.get("unit_ml") else None,
                    c_vol,
                    title=pb.get("display_name") or "",
                    url=cpk.get("url") or "",
                    country="gb",
                )
                if is_tap_keg(pb.get("display_name") or "", cpk.get("url") or "", "", c_pc, c_uml):
                    continue
                cpk["pack_count"] = c_pc
                cpk["unit_ml"] = c_uml
                cpk["volume_l"] = c_vol
                cpk["pack_label"] = format_pack_label(c_pc, c_uml, cpk.get("pack_label"))
                cpk["pack_bucket"] = pack_bucket(c_pc, c_vol)
                cpk["discount_desc"] = clean_text_separators(cpk.get("discount_desc"))
                carry_packs.append(cpk)
            if not carry_packs:
                continue
            for pk in carry_packs:
                preserved_stores.add(pk["store"])
            pbid = UK_CANONICAL_BID_REMAP.get(int(pb["bid"]), int(pb["bid"]))
            if pbid in by_pub_bid:
                cur = by_pub_bid[pbid]
                cur["packs"].extend(carry_packs)
                cur["packs"].sort(key=lambda p: (p["eur_per_litre"], p["price_eur"], p["store"]))
                cur["stores"] = sorted({p["store"] for p in cur["packs"]})
            else:
                copy_b = dict(pb)
                copy_b["bid"] = pbid
                copy_b["brewery"] = clean_brewery_name(copy_b.get("brewery"))
                copy_b["display_name"] = clean_display_name(copy_b.get("name") or copy_b.get("display_name") or "", copy_b["brewery"])
                copy_b["packs"] = sorted(carry_packs, key=lambda p: (p["eur_per_litre"], p["price_eur"], p["store"]))
                copy_b["stores"] = sorted({p["store"] for p in copy_b["packs"]})
                by_pub_bid[pbid] = copy_b
        if preserved_stores:
            beers = sorted(by_pub_bid.values(), key=lambda b: (b["packs"][0]["eur_per_litre"], -b["rating"]))
            tab_counts = Counter(b["tab"] for b in beers)
            style_counts = Counter(f"{b['tab']}:{b['style_group']}" for b in beers)
            store_beer_counts = Counter()
            for b in beers:
                for st in b["stores"]:
                    store_beer_counts[st] += 1

    assert_clean_export(beers)
    generated_at = utcnow()
    today_uk = london_today()
    summary = {
        "country": "gb",
        "currency": "GBP",
        "symbol": "£",
        "generated_at": generated_at,
        "today_uk": today_uk,
        "published_beers": len(beers),
        "tabs": dict(tab_counts),
        "stores_unique_beers": dict(sorted(store_beer_counts.items())),
        "stores_sku_coverage": {st: dict(c) for st, c in sorted(store_sku_stats.items())},
        "styles": dict(sorted(style_counts.items())),
    }
    payload = {
        "country": "gb",
        "currency": "GBP",
        "symbol": "£",
        "generated_at": generated_at,
        "today_nl": today_uk,
        "beers": beers,
    }
    atomic_write_json(out_dir / "beers.json", payload)
    atomic_write_json(out_dir / "summary.json", summary)
    return summary


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--in-dir", type=Path, required=True)
    ap.add_argument("--untappd-db", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--min-ratings", type=int, default=50)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--preserve-from", type=Path, help="Carry forward packs for stores absent from --in-dir")
    args = ap.parse_args()
    summary = run_match_and_export(
        args.in_dir,
        args.untappd_db,
        args.out_dir,
        min_ratings=args.min_ratings,
        force=args.force,
        preserve_from=args.preserve_from,
    )
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
