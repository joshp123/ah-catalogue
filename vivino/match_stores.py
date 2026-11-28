#!/usr/bin/env python3
"""Match multi-supermarket wine JSON feeds against Vivino's public Algolia index.

Strict precision rules:
1. Wine type must match (red=1, white=2, sparkling=3, rose=4, fortified=24).
2. Non-alcoholic wines are excluded from Vivino matching.
3. Producer/cuvée tokens (not just bare grape/region words) must match.
4. Results are cached in a local SQLite table so daily runs only query new SKUs.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sqlite3
import sys
import time
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

# Reuse Vivino Algolia config discovery from sibling vivino_sync.py
sys.path.insert(0, str(Path(__file__).resolve().parent))
from vivino_sync import discover_algolia_config, http_get, query_vivino_algolia  # noqa: E402

TYPE_TO_VIVINO_ID = {
    "red": 1,
    "white": 2,
    "sparkling": 3,
    "rose": 4,
    "dessert": 7,
    "fortified": 24,
}

# Generic wine / supermarket words that must NOT be the sole basis for a match
GENERIC_TOKENS = {
    "red", "white", "rose", "rosato", "rosado", "rood", "rode", "wit", "witte",
    "vino", "tinto", "blanco", "bianco", "rosso", "vin", "rouge", "blanc", "wein",
    "rotwein", "weisswein", "wijn", "wijnen", "bubbels", "mousserend", "mousserende",
    "sparkling", "brut", "extra", "dry", "sec", "demi", "doux", "droog", "droge",
    "zoet", "zoete", "halfzoet", "soepel", "stevig", "fris", "vol", "fruitig",
    "bio", "biologisch", "biologische", "organic", "eco", "vegan",
    "selectie", "selection", "classic", "classico", "joven", "roble", "barrique", "oak", "aged",
    "chateau", "domaine", "bodega", "bodegas", "tenuta", "cantina", "casa", "finca",
    "villa", "clos", "mas", "estate", "vineyards", "vineyard", "winery", "wines",
    "cellars", "cellar", "famille", "maison", "les", "des", "del", "della", "delle",
    "dei", "van", "der", "den", "het", "een", "voor", "met", "sur", "aux", "du",
    "la", "le", "el", "il", "lo", "di", "da", "de", "en", "et", "and", "the",
    "doos", "fles", "pak", "liter", "ml", "cl", "750", "75", "100", "250", "375",
    "geschenkverpakking", "giftbox", "xl", "mini", "piccolo", "magnum", "spumante",
    "frizzante",
    "doc", "docg", "dop", "igp", "igt", "aoc", "aop", "vdp", "vinho", "verde",
    # Major grapes
    "merlot", "cabernet", "sauvignon", "chardonnay", "pinot", "noir", "grigio",
    "gris", "blanc", "meunier", "syrah", "shiraz", "malbec", "tempranillo",
    "sangiovese", "grenache", "garnacha", "primitivo", "zinfandel", "nebbiolo",
    "barbera", "dolcetto", "corvina", "montepulciano", "nero", "davola", "avola",
    "negroamaro", "carmenere", "pinotage", "monastrell", "mourvedre", "gamay",
    "riesling", "verdejo", "vermentino", "verdicchio", "viognier", "chenin",
    "moscato", "muscat", "gewurztraminer", "gruner", "veltliner", "albarino",
    "alvarinho", "trebbiano", "garganega", "fiano", "pecorino", "cortese",
    "glera", "macabeo", "airén", "airen", "blend", "assemblage", "cinsault",
    # Major regions / appellations
    "bordeaux", "bourgogne", "burgundy", "rhone", "loire", "alsace", "elzas",
    "languedoc", "roussillon", "provence", "champagne", "beaujolais", "medoc",
    "rioja", "ribera", "rueda", "navarra", "la", "mancha", "valencia", "catalunya",
    "toscana", "tuscany", "chianti", "piemonte", "piedmont", "puglia", "sicilia",
    "sicily", "veneto", "abruzzo", "trentino", "alto", "adige", "prosecco", "cava",
    "cremant", "port", "porto", "tawny", "ruby", "sherry", "espana", "spain",
    "france", "frankrijk", "italia", "italy", "italie", "chili", "chile",
    "argentina", "argentinie", "australia", "australie", "california", "zuid",
    "afrika", "south", "africa", "stellenbosch", "mendoza", "marlborough",
    "central", "valley", "valle", "colchagua", "maule", "maipo", "western", "cape",
    "pays", "doc", "oc", "cotes", "du", "d", "a", "o", "s",
    # Store house brands
    "ah", "albert", "heijn", "jumbo", "dirk", "picnic", "lidl", "gall",
}

STORE_CACHE_SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS store_vivino_matches (
    store TEXT NOT NULL,
    store_sku TEXT NOT NULL,
    title TEXT NOT NULL,
    brand TEXT,
    wine_type TEXT,
    match_status TEXT NOT NULL, -- matched | unmatched | ambiguous | excluded
    vivino_wine_id INTEGER,
    vivino_name TEXT,
    vivino_winery TEXT,
    vivino_region TEXT,
    vivino_country TEXT,
    vivino_type_id INTEGER,
    vivino_url TEXT,
    rating REAL,
    ratings_count INTEGER,
    confidence REAL,
    reason TEXT,
    matched_at TEXT NOT NULL,
    PRIMARY KEY (store, store_sku)
);

CREATE TABLE IF NOT EXISTS store_vivino_tastes (
    wine_id INTEGER PRIMARY KEY,
    acidity REAL,
    intensity REAL,
    sweetness REAL,
    tannin REAL,
    fizziness REAL,
    fetched_at TEXT NOT NULL
);
"""


def strip_accents(text: str) -> str:
    return "".join(
        c for c in unicodedata.normalize("NFKD", text) if not unicodedata.combining(c)
    )


def tokenize(text: str) -> list[str]:
    cleaned = strip_accents(text.lower())
    cleaned = re.sub(r"['’`]", "", cleaned)
    cleaned = re.sub(r"[^a-z0-9]+", " ", cleaned)
    return [t for t in cleaned.split() if len(t) >= 2]


def clean_query(title: str, brand: str | None) -> list[str]:
    base = title.strip()
    # Replace dashes/slashes first so Algolia never interprets "- word" as negation
    base = re.sub(r"[-–—/|]+", " ", base)
    if brand:
        b_clean = re.sub(r"[-–—/|]+", " ", brand).strip()
        if b_clean and b_clean.lower() not in base.lower() and b_clean.lower() not in {"ah", "jumbo", "dirk", "picnic"}:
            base = f"{b_clean} {base}"
    # Remove sizes, percentages, packaging
    q1 = re.sub(r"\b\d+(?:[.,]\d+)?\s*(ml|cl|l|liter|%)\b", " ", base, flags=re.I)
    q1 = re.sub(r"\b(biologisch|biologische|organic|bio|0\.0%|0,0%|alcoholvrij|geschenkverpakking|doos|pak|fles|per stuk)\b", " ", q1, flags=re.I)
    q1 = re.sub(r"\b(jumbo|dirk|picnic|ah excellent selectie|ah biologisch|ah)\b", " ", q1, flags=re.I)
    q1 = re.sub(r"\s+", " ", q1).strip()

    q2 = re.sub(
        r"\b(rood|rode|wit|witte|ros[eé]|droog|droge|soepel|stevig|fris|vol|zoet|halfzoet|mousserend|mousserende|wijn|wijnen)\b",
        " ",
        q1,
        flags=re.I,
    )
    q2 = re.sub(r"\s+", " ", q2).strip()

    queries = []
    for q in (q1, q2):
        if q and q.lower() not in {x.lower() for x in queries}:
            queries.append(q)
    return queries


def score_candidate(wine: dict[str, Any], hit: dict[str, Any]) -> tuple[float, str]:
    """Score a Vivino Algolia hit against a store wine. Returns (confidence, reason)."""
    w_type = wine.get("wine_type") or ""
    expected_tid = TYPE_TO_VIVINO_ID.get(w_type)
    hit_tid = hit.get("type_id")
    if expected_tid is not None and hit_tid is not None and int(hit_tid) != expected_tid:
        return 0.0, f"type mismatch ({w_type}!={hit_tid})"

    stats = hit.get("statistics") or {}
    rating = stats.get("ratings_average")
    rcnt = stats.get("ratings_count") or 0
    if not rating or float(rating) <= 0 or int(rcnt) < 25:
        return 0.0, f"low/no ratings ({rating}, n={rcnt})"

    winery_name = (hit.get("winery") or {}).get("name") or ""
    wine_name = hit.get("name") or ""
    region_name = (hit.get("region") or {}).get("name") or ""
    v_full = f"{winery_name} {wine_name}".strip()
    v_all = f"{v_full} {region_name}".strip()

    store_text = wine["title"]
    brand = wine.get("brand") or ""
    if brand and brand.lower() not in store_text.lower() and brand.lower() not in {"ah", "jumbo", "dirk", "picnic"}:
        store_text = f"{brand} {store_text}"

    s_toks = set(tokenize(store_text))
    v_toks = set(tokenize(v_full))
    v_all_toks = set(tokenize(v_all))
    winery_toks = set(tokenize(winery_name))

    if not s_toks or not v_toks:
        return 0.0, "empty tokens"

    # Distinctive (non-generic) tokens = producer / cuvée identity
    s_dist = {t for t in s_toks if t not in GENERIC_TOKENS and not t.isdigit()}
    v_dist = {t for t in v_toks if t not in GENERIC_TOKENS and not t.isdigit()}
    w_dist = {t for t in winery_toks if t not in GENERIC_TOKENS and not t.isdigit()}

    # Allow prefix/substring matches for slight spelling differences (len >= 5)
    def fuzzy_hit(tok: str, pool: set[str]) -> bool:
        if tok in pool:
            return True
        if len(tok) >= 5:
            for p in pool:
                if len(p) >= 5 and (p.startswith(tok[:5]) or tok.startswith(p[:5])):
                    return True
        return False

    dist_matched = {t for t in s_dist if fuzzy_hit(t, v_dist)}
    winery_matched = {t for t in w_dist if fuzzy_hit(t, s_toks)}

    # Reject if no distinctive producer/cuvée tokens exist or match!
    if not s_dist:
        return 0.0, "no distinctive producer tokens in store title"
    if not dist_matched:
        return 0.0, f"no distinctive token match ({sorted(s_dist)[:4]} vs {sorted(v_dist)[:4]})"

    # Guard against matching a totally different producer when Vivino winery has distinctive words
    if w_dist and not winery_matched:
        # Allow only if >= 2 distinctive cuvée tokens matched directly (e.g. "Mucho Mas")
        if len(dist_matched) < 2:
            return 0.0, f"winery mismatch ({sorted(w_dist)[:3]})"

    # Compute precision/recall across both all tokens and distinctive tokens
    s_non_noise = {t for t in s_toks if t not in {"rood", "rode", "wit", "witte", "rose", "wijn", "ml", "cl", "750", "75", "bio", "biologisch", "organic", "jumbo", "dirk", "picnic", "ah"}}
    all_matched = {t for t in s_non_noise if fuzzy_hit(t, v_all_toks)}
    s_cov = len(all_matched) / max(len(s_non_noise), 1)
    dist_cov = len(dist_matched) / max(len(s_dist), 1)
    v_dist_cov = len({t for t in v_dist if fuzzy_hit(t, s_toks)}) / max(len(v_dist), 1)

    # Check conflicting grape / style words (e.g., store says Merlot, Vivino says Cabernet Sauvignon)
    major_grapes = {
        "merlot", "cabernet", "chardonnay", "sauvignon", "riesling", "malbec",
        "tempranillo", "primitivo", "sangiovese", "barbera", "pinotage", "carmenere",
        "verdejo", "viognier", "chenin", "syrah", "shiraz", "grenache", "garnacha",
        "grigio", "noir", "moscato", "gewurztraminer", "nebbiolo", "monastrell",
        "prosecco", "cava", "champagne",
    }
    s_grapes = s_toks & major_grapes
    v_grapes = v_toks & major_grapes
    if s_grapes and v_grapes and not (s_grapes & v_grapes):
        # Allow syrah == shiraz, grenache == garnacha
        equivalents = ({"syrah", "shiraz"}, {"grenache", "garnacha"})
        equiv_ok = any((s_grapes & eq) and (v_grapes & eq) for eq in equivalents)
        if not equiv_ok:
            return 0.0, f"grape mismatch ({sorted(s_grapes)} vs {sorted(v_grapes)})"

    # Reject UK/foreign supermarket exclusive labels (Waitrose, Tesco, Sainsbury's, Aldi, etc.)
    foreign_retailers = {"waitrose", "tesco", "sainsbury", "sainsburys", "asda", "morrisons", "aldi", "marks", "spencer", "coop", "costco", "kirkland", "trader", "joes"}
    extra_retailers = (v_toks & foreign_retailers) - s_toks
    if extra_retailers:
        return 0.0, f"foreign retailer exclusive ({sorted(extra_retailers)})"

    # Reject tier-upgrade mismatches (e.g. basic Valpolicella must NEVER match Amarone della Valpolicella,
    # and standard bottle must NEVER match a Reserva/Riserva/Grand Cru/Gold/Black/Cellar Selection tier).
    tier_words = {
        "amarone", "ripasso", "appassimento", "passimento", "riserva", "reserva",
        "crianza", "gran", "grand", "cru", "superiore", "gold", "black", "platinum",
        "prestige", "vintage", "millesime", "imperial", "barolo", "barbaresco",
        "brunello", "limited", "special", "cellar", "fiefs",
    }
    extra_v_tiers = (v_toks & tier_words) - s_toks
    missing_s_tiers = (s_toks & tier_words) - v_toks
    if extra_v_tiers & {"amarone", "ripasso", "appassimento", "barolo", "barbaresco", "brunello", "cru", "gold", "black", "riserva", "reserva", "gran", "cellar", "fiefs"}:
        return 0.0, f"tier upgrade mismatch (vivino has {sorted(extra_v_tiers)})"
    if missing_s_tiers & {"amarone", "ripasso", "gold", "black", "riserva", "reserva", "fiefs"}:
        return 0.0, f"tier downgrade mismatch (store has {sorted(missing_s_tiers)})"

    score = 0.45 * dist_cov + 0.30 * s_cov + 0.25 * v_dist_cov
    if extra_v_tiers:
        score -= 0.10 * len(extra_v_tiers)
    if winery_matched:
        score += 0.08
    if int(rcnt) >= 500:
        score += 0.03
    score = min(round(score, 3), 0.99)

    if score < 0.62 or dist_cov < 0.5:
        return score, f"low score ({score:.2f}, dist={dist_cov:.2f}, v_dist={v_dist_cov:.2f})"
    return score, f"ok (dist={dist_cov:.2f}, cov={s_cov:.2f}, v={v_dist_cov:.2f})"


def fetch_missing_tastes(
    conn: sqlite3.Connection,
    wine_ids: list[int],
    vivino_db: Path | None,
    delay_s: float = 0.25,
) -> int:
    # Seed from existing vivino.sqlite if provided
    already = {r[0] for r in conn.execute("SELECT wine_id FROM store_vivino_tastes").fetchall()}
    if vivino_db and vivino_db.exists():
        vconn = sqlite3.connect(f"file:{vivino_db}?mode=ro", uri=True)
        vconn.row_factory = sqlite3.Row
        placeholders = ",".join("?" for _ in wine_ids) if wine_ids else "NULL"
        if wine_ids:
            rows = vconn.execute(
                f"""
                SELECT wine_id, acidity, intensity, sweetness, tannin, fizziness
                FROM vivino_tastes
                WHERE id IN (
                    SELECT MAX(id) FROM vivino_tastes WHERE wine_id IN ({placeholders}) GROUP BY wine_id
                )
                """,
                wine_ids,
            ).fetchall()
            ts = dt.datetime.now(dt.timezone.utc).isoformat()
            for r in rows:
                conn.execute(
                    """
                    INSERT OR REPLACE INTO store_vivino_tastes
                    (wine_id, acidity, intensity, sweetness, tannin, fizziness, fetched_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (r["wine_id"], r["acidity"], r["intensity"], r["sweetness"], r["tannin"], r["fizziness"], ts),
                )
                already.add(int(r["wine_id"]))
            conn.commit()
        vconn.close()

    todo = [wid for wid in sorted(set(wine_ids)) if wid not in already]
    added = 0
    for idx, wid in enumerate(todo, 1):
        try:
            raw = http_get(f"https://www.vivino.com/api/wines/{wid}/tastes", accept="application/json")
            data = json.loads(raw.decode("utf-8", errors="replace"))
            struct = ((data.get("tastes") or {}).get("structure")) or {}
            conn.execute(
                """
                INSERT OR REPLACE INTO store_vivino_tastes
                (wine_id, acidity, intensity, sweetness, tannin, fizziness, fetched_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    wid,
                    struct.get("acidity"),
                    struct.get("intensity"),
                    struct.get("sweetness"),
                    struct.get("tannin"),
                    struct.get("fizziness"),
                    dt.datetime.now(dt.timezone.utc).isoformat(),
                ),
            )
            added += 1
        except Exception as exc:
            print(f"  [warn] taste {wid}: {exc}", file=sys.stderr)
        if idx % 20 == 0 or idx == len(todo):
            conn.commit()
        if delay_s > 0:
            time.sleep(delay_s)
    return added


def main() -> int:
    parser = argparse.ArgumentParser(description="Match store wine feeds to Vivino via Algolia")
    parser.add_argument("--store-json", action="append", required=True, help="Path to store JSON file")
    parser.add_argument("--cache-db", required=True, help="SQLite cache DB for store Vivino matches")
    parser.add_argument("--vivino-db", default="", help="Optional existing vivino.sqlite for taste reuse")
    parser.add_argument("--out", required=True, help="Output matched JSON path")
    parser.add_argument("--delay", type=float, default=0.05, help="Delay between Algolia requests")
    parser.add_argument("--force", action="store_true", help="Re-match already cached SKUs")
    parser.add_argument("--skip-tastes", action="store_true", help="Skip fetching Vivino tastes")
    args = parser.parse_args()

    cache_path = Path(args.cache_db)
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(cache_path)
    conn.row_factory = sqlite3.Row
    conn.executescript(STORE_CACHE_SCHEMA)

    all_wines: list[dict[str, Any]] = []
    for p in args.store_json:
        data = json.loads(Path(p).read_text(encoding="utf-8"))
        wines = data["wines"] if isinstance(data, dict) else data
        all_wines.extend(wines)

    cached = {
        (r["store"], r["store_sku"]): dict(r)
        for r in conn.execute("SELECT * FROM store_vivino_matches").fetchall()
    }

    todo = [
        w for w in all_wines
        if args.force or (w["store"], str(w.get("store_sku") or w["sku"])) not in cached
    ]
    print(f"Total store wines: {len(all_wines)}, to match via Algolia: {len(todo)}", flush=True)

    if todo:
        app_id, api_key, index_name = discover_algolia_config()
        ts = dt.datetime.now(dt.timezone.utc).isoformat()
        for idx, w in enumerate(todo, 1):
            store = w["store"]
            ssku = str(w.get("store_sku") or w["sku"])
            wtype = w.get("wine_type") or ""
            is_af = bool(w.get("is_alcohol_free")) or wtype == "non_alcoholic"
            is_mp = bool(w.get("is_multipack"))
            if is_af or is_mp or wtype == "other":
                reason = "non_alcoholic" if is_af else ("multipack" if is_mp else "other")
                conn.execute(
                    """
                    INSERT OR REPLACE INTO store_vivino_matches
                    (store, store_sku, title, brand, wine_type, match_status, reason, matched_at)
                    VALUES (?, ?, ?, ?, ?, 'excluded', ?, ?)
                    """,
                    (store, ssku, w["title"], w.get("brand"), wtype, reason, ts),
                )
                continue

            queries = clean_query(w["title"], w.get("brand"))
            best_hit = None
            best_score = 0.0
            best_reason = "no hits"
            seen_ids: set[int] = set()
            for q in queries:
                try:
                    hits = query_vivino_algolia(app_id, api_key, index_name, q, hits_per_page=6)
                except Exception as exc:
                    best_reason = f"algolia error: {exc}"
                    continue
                for h in hits:
                    wid = h.get("id")
                    if not wid or int(wid) in seen_ids:
                        continue
                    seen_ids.add(int(wid))
                    sc, rsn = score_candidate(w, h)
                    if sc > best_score:
                        best_score = sc
                        best_hit = h
                        best_reason = rsn
                if best_score >= 0.85:
                    break
                if args.delay > 0:
                    time.sleep(args.delay)

            if best_hit and best_score >= 0.62:
                wid = int(best_hit["id"])
                winery_name = (best_hit.get("winery") or {}).get("name")
                w_name = best_hit.get("name") or ""
                full_name = f"{winery_name} {w_name}".strip() if winery_name else w_name
                region = best_hit.get("region") or {}
                stats = best_hit.get("statistics") or {}
                seo = best_hit.get("seo_name") or ""
                v_url = f"https://www.vivino.com/{seo}/w/{wid}" if seo else f"https://www.vivino.com/w/{wid}"
                cc = region.get("country")
                conn.execute(
                    """
                    INSERT OR REPLACE INTO store_vivino_matches
                    (store, store_sku, title, brand, wine_type, match_status, vivino_wine_id,
                     vivino_name, vivino_winery, vivino_region, vivino_country, vivino_type_id,
                     vivino_url, rating, ratings_count, confidence, reason, matched_at)
                    VALUES (?, ?, ?, ?, ?, 'matched', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        store, ssku, w["title"], w.get("brand"), wtype, wid,
                        full_name, winery_name, region.get("name"),
                        cc.upper() if isinstance(cc, str) else None,
                        best_hit.get("type_id"), v_url,
                        float(stats.get("ratings_average")),
                        int(stats.get("ratings_count") or 0),
                        best_score, best_reason, ts,
                    ),
                )
            else:
                conn.execute(
                    """
                    INSERT OR REPLACE INTO store_vivino_matches
                    (store, store_sku, title, brand, wine_type, match_status, confidence, reason, matched_at)
                    VALUES (?, ?, ?, ?, ?, 'unmatched', ?, ?, ?)
                    """,
                    (store, ssku, w["title"], w.get("brand"), wtype, best_score, best_reason, ts),
                )
            if idx % 40 == 0 or idx == len(todo):
                conn.commit()
                print(f"  [match] {idx}/{len(todo)} done", flush=True)
        conn.commit()

    # Reload cache and enrich output
    cached = {
        (r["store"], r["store_sku"]): dict(r)
        for r in conn.execute("SELECT * FROM store_vivino_matches").fetchall()
    }
    matched_wids = [
        int(cached[(w["store"], str(w.get("store_sku") or w["sku"]))]["vivino_wine_id"])
        for w in all_wines
        if (w["store"], str(w.get("store_sku") or w["sku"])) in cached
        and cached[(w["store"], str(w.get("store_sku") or w["sku"]))]["match_status"] == "matched"
        and cached[(w["store"], str(w.get("store_sku") or w["sku"]))]["vivino_wine_id"]
    ]
    if not args.skip_tastes and matched_wids:
        vdb = Path(args.vivino_db).expanduser() if args.vivino_db else None
        t_added = fetch_missing_tastes(conn, matched_wids, vdb)
        print(f"Tastes fetched for new wines: {t_added}", flush=True)

    tastes_map = {
        int(r["wine_id"]): {
            "acidity": r["acidity"],
            "intensity": r["intensity"],
            "sweetness": r["sweetness"],
            "tannin": r["tannin"],
            "fizziness": r["fizziness"],
        }
        for r in conn.execute("SELECT * FROM store_vivino_tastes").fetchall()
    }

    enriched = []
    by_store_stats: dict[str, dict[str, int]] = {}
    for w in all_wines:
        ssku = str(w.get("store_sku") or w["sku"])
        m = cached.get((w["store"], ssku)) or {}
        st = m.get("match_status", "unmatched")
        s_stat = by_store_stats.setdefault(w["store"], {"total": 0, "matched": 0, "unmatched": 0, "excluded": 0})
        s_stat["total"] += 1
        s_stat[st] = s_stat.get(st, 0) + 1
        row = dict(w)
        row["match_status"] = st
        row["vivino_wine_id"] = m.get("vivino_wine_id")
        row["vivino_name"] = m.get("vivino_name")
        row["winery"] = m.get("vivino_winery")
        row["region"] = m.get("vivino_region")
        row["country"] = m.get("vivino_country")
        row["vivino_url"] = m.get("vivino_url")
        row["rating"] = m.get("rating")
        row["ratings_count"] = m.get("ratings_count")
        row["confidence"] = m.get("confidence")
        row["taste"] = tastes_map.get(int(m["vivino_wine_id"])) if m.get("vivino_wine_id") else None
        enriched.append(row)

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps({"wines": enriched, "stats": by_store_stats}, ensure_ascii=False, indent=2), encoding="utf-8")
    print("Stats:", json.dumps(by_store_stats, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
