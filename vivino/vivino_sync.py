#!/usr/bin/env python3
"""Append-only Vivino wine catalogue collector and AH-to-Vivino candidate matcher.

Stores all observations, taste profiles, search candidates, and AH matches in a
resumable WAL SQLite database without overwriting historical observations.
"""

from __future__ import annotations

import argparse
import csv
import html
import io
import json
import os
import random
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

DEFAULT_VIVINO_DB = os.environ.get(
    "VIVINO_DB", str(Path.home() / "grocery-catalogue" / "vivino.sqlite")
)
DEFAULT_AH_DB = os.environ.get(
    "AH_DB", str(Path.home() / "grocery-catalogue" / "ah.sqlite")
)

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/126.0.0.0 Safari/537.36"
)

HF_CSV_URL = (
    "https://huggingface.co/datasets/Mr-Bridge/vivino-wine-ratings-2026/"
    "resolve/main/vivino_wines_2026.csv"
)

WINE_TYPE_NAMES = {
    1: "red",
    2: "white",
    3: "sparkling",
    4: "rose",
    7: "dessert",
    24: "fortified",
}

# Price slices keep each Vivino explore query well below deep pagination caps
# while still capturing the full catalogue from cheap supermarket bottles up to
# collector wines.
DEFAULT_PRICE_SLICES: list[tuple[int, int | None]] = [
    (0, 6),
    (6, 8),
    (8, 10),
    (10, 12),
    (12, 15),
    (15, 18),
    (18, 22),
    (22, 28),
    (28, 35),
    (35, 50),
    (50, 75),
    (75, 120),
    (120, 250),
    (250, 1000),
    (1000, None),
]

GLOBAL_MARKETS = [
    "NL",
    "FR",
    "IT",
    "ES",
    "DE",
    "GB",
    "US",
    "PT",
    "AU",
    "CH",
    "BE",
    "AT",
    "CA",
    "DK",
    "SE",
    "BR",
    "JP",
]

AH_WINE_CATEGORY_SQL = """
(
    category LIKE 'Bier, wijn, aperitieven/%wijn%'
    OR category LIKE 'Bier, wijn, aperitieven/Pinot%'
    OR category LIKE 'Bier, wijn, aperitieven/Cabernet%'
    OR category LIKE 'Bier, wijn, aperitieven/Merlot%'
    OR category LIKE 'Bier, wijn, aperitieven/Malbec%'
    OR category LIKE 'Bier, wijn, aperitieven/Syrah%'
    OR category LIKE 'Bier, wijn, aperitieven/Tempranillo%'
    OR category LIKE 'Bier, wijn, aperitieven/Sangiovese%'
    OR category LIKE 'Bier, wijn, aperitieven/Grenache%'
    OR category LIKE 'Bier, wijn, aperitieven/Nebbiolo%'
    OR category LIKE 'Bier, wijn, aperitieven/Chardonnay%'
    OR category LIKE 'Bier, wijn, aperitieven/Sauvignon%'
    OR category LIKE 'Bier, wijn, aperitieven/Riesling%'
    OR category LIKE 'Bier, wijn, aperitieven/Grüner%'
    OR category LIKE 'Bier, wijn, aperitieven/Verdejo%'
    OR category LIKE 'Bier, wijn, aperitieven/Verdicchio%'
    OR category LIKE 'Bier, wijn, aperitieven/Vermentino%'
    OR category LIKE 'Bier, wijn, aperitieven/Viognier%'
    OR category LIKE 'Bier, wijn, aperitieven/Chenin%'
    OR category LIKE 'Bier, wijn, aperitieven/Pecorino%'
    OR category LIKE 'Bier, wijn, aperitieven/Moscato%'
    OR category LIKE 'Bier, wijn, aperitieven/Corvina%'
    OR category LIKE 'Bier, wijn, aperitieven/Montepulciano%'
    OR category LIKE 'Bier, wijn, aperitieven/Primitivo%'
    OR category LIKE 'Bier, wijn, aperitieven/Carménère%'
    OR category LIKE 'Bier, wijn, aperitieven/Pinotage%'
    OR category LIKE 'Bier, wijn, aperitieven/Droge rosé'
    OR category LIKE 'Bier, wijn, aperitieven/Lichtzoete rosé'
    OR category LIKE 'Bier, wijn, aperitieven/Champagne%'
    OR category LIKE 'Bier, wijn, aperitieven/Prosecco%'
    OR category LIKE 'Bier, wijn, aperitieven/Cava%'
    OR category LIKE 'Bier, wijn, aperitieven/Bubbels%'
    OR category LIKE 'Bier, wijn, aperitieven/Port'
    OR category LIKE 'Bier, wijn, aperitieven/Sherry'
)
AND category NOT LIKE '%Alcoholvrij%'
AND category NOT LIKE '%wijncocktail%'
AND category NOT LIKE '%Wijnpakketten%'
"""

SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS crawl_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    scope TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    items_seen INTEGER NOT NULL DEFAULT 0,
    observations_added INTEGER NOT NULL DEFAULT 0,
    error TEXT
);

CREATE TABLE IF NOT EXISTS vivino_wines (
    wine_id INTEGER PRIMARY KEY,
    winery_id INTEGER,
    winery_name TEXT,
    wine_name TEXT,
    full_name TEXT,
    wine_type_id INTEGER,
    wine_type TEXT,
    country_code TEXT,
    country_name TEXT,
    region_name TEXT,
    style_name TEXT,
    grapes_json TEXT,
    is_natural INTEGER,
    vivino_url TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vivino_wines_type ON vivino_wines(wine_type_id);
CREATE INDEX IF NOT EXISTS idx_vivino_wines_winery ON vivino_wines(winery_name);
CREATE INDEX IF NOT EXISTS idx_vivino_wines_full_name ON vivino_wines(full_name);

-- Strictly append-only rating & market price observations.
CREATE TABLE IF NOT EXISTS vivino_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER REFERENCES crawl_runs(id),
    wine_id INTEGER NOT NULL REFERENCES vivino_wines(wine_id),
    source TEXT NOT NULL,
    market_country TEXT,
    observed_at TEXT NOT NULL,
    rating_avg REAL,
    ratings_count INTEGER,
    vintage_year TEXT,
    vintage_rating_avg REAL,
    vintage_ratings_count INTEGER,
    price_eur REAL,
    price_currency TEXT,
    price_amount REAL,
    merchant_name TEXT,
    structure_json TEXT,
    raw_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_vivino_obs_wine_time ON vivino_observations(wine_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_vivino_obs_market_time ON vivino_observations(market_country, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_vivino_obs_source ON vivino_observations(source);

-- Strictly append-only taste structure & flavor snapshots from /api/wines/<id>/tastes.
CREATE TABLE IF NOT EXISTS vivino_tastes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER REFERENCES crawl_runs(id),
    wine_id INTEGER NOT NULL REFERENCES vivino_wines(wine_id),
    observed_at TEXT NOT NULL,
    acidity REAL,
    intensity REAL,
    sweetness REAL,
    tannin REAL,
    fizziness REAL,
    user_structure_count INTEGER,
    calculated_structure_count INTEGER,
    flavors_json TEXT,
    raw_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_vivino_tastes_wine_time ON vivino_tastes(wine_id, observed_at DESC);

-- Append-only raw Vivino search candidates retrieved for each AH product ID.
CREATE TABLE IF NOT EXISTS ah_vivino_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER REFERENCES crawl_runs(id),
    ah_product_id INTEGER NOT NULL,
    ah_title TEXT NOT NULL,
    ah_brand TEXT,
    ah_category TEXT,
    query_used TEXT NOT NULL,
    rank INTEGER NOT NULL,
    vivino_wine_id INTEGER,
    vivino_title TEXT,
    vivino_winery TEXT,
    vivino_region TEXT,
    vivino_country TEXT,
    vivino_rating REAL,
    vivino_ratings_count INTEGER,
    vivino_url TEXT,
    fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ah_cand_product ON ah_vivino_candidates(ah_product_id, fetched_at DESC);

-- Append-only verified AH -> Vivino match log (latest row per ah_product_id wins).
CREATE TABLE IF NOT EXISTS ah_vivino_matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ah_product_id INTEGER NOT NULL,
    vivino_wine_id INTEGER REFERENCES vivino_wines(wine_id),
    match_status TEXT NOT NULL, -- matched | unmatched | ambiguous | private_label
    confidence REAL,
    method TEXT NOT NULL,       -- hydrogen_agent | exact | manual
    reason TEXT,
    matched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ah_matches_prod_time ON ah_vivino_matches(ah_product_id, id DESC);

-- Resumable checkpoints for paginated explore slices.
CREATE TABLE IF NOT EXISTS crawl_checkpoints (
    scope_key TEXT PRIMARY KEY,
    next_page INTEGER NOT NULL DEFAULT 1,
    total_reported INTEGER,
    items_fetched INTEGER NOT NULL DEFAULT 0,
    completed_at TEXT,
    updated_at TEXT NOT NULL
);

-- Read views always pick the latest appended row without mutating history.
CREATE VIEW IF NOT EXISTS current_vivino_observations AS
SELECT o.*
FROM vivino_observations o
JOIN (
    SELECT wine_id, MAX(id) AS max_id
    FROM vivino_observations
    GROUP BY wine_id
) latest ON o.id = latest.max_id;

CREATE VIEW IF NOT EXISTS current_vivino_tastes AS
SELECT t.*
FROM vivino_tastes t
JOIN (
    SELECT wine_id, MAX(id) AS max_id
    FROM vivino_tastes
    GROUP BY wine_id
) latest ON t.id = latest.max_id;

CREATE VIEW IF NOT EXISTS current_ah_vivino_matches AS
SELECT m.*
FROM ah_vivino_matches m
JOIN (
    SELECT ah_product_id, MAX(id) AS max_id
    FROM ah_vivino_matches
    GROUP BY ah_product_id
) latest ON m.id = latest.max_id;
"""


def utcnow() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def connect_db(db_path: str) -> sqlite3.Connection:
    Path(db_path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=60.0)
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA_SQL)
    return conn


def start_run(conn: sqlite3.Connection, kind: str, scope: str | None = None) -> int:
    cur = conn.execute(
        "INSERT INTO crawl_runs (kind, scope, started_at, status) VALUES (?, ?, ?, 'running')",
        (kind, scope, utcnow()),
    )
    conn.commit()
    return int(cur.lastrowid)


def finish_run(
    conn: sqlite3.Connection,
    run_id: int,
    status: str,
    items_seen: int,
    observations_added: int,
    error: str | None = None,
) -> None:
    conn.execute(
        """
        UPDATE crawl_runs
        SET finished_at = ?, status = ?, items_seen = ?, observations_added = ?, error = ?
        WHERE id = ?
        """,
        (utcnow(), status, items_seen, observations_added, error, run_id),
    )
    conn.commit()


def http_get(url: str, accept: str = "application/json", max_retries: int = 6) -> bytes:
    headers = {
        "User-Agent": USER_AGENT,
        "Accept": accept,
        "Accept-Language": "en-US,en;q=0.9",
    }
    for attempt in range(max_retries):
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=25) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            if e.code == 429 and attempt < max_retries - 1:
                ra = e.headers.get("Retry-After") if e.headers else None
                base = float(ra) if (ra and ra.isdigit()) else min(180.0, 20.0 * (2**attempt))
                sleep_s = base + random.uniform(1.0, 5.0)
                print(f"  [retry-429] {url[:85]} -> sleeping {sleep_s:.1f}s", file=sys.stderr, flush=True)
                time.sleep(sleep_s)
                continue
            if e.code in (500, 502, 503, 504) and attempt < max_retries - 1:
                sleep_s = 3.0 * (2**attempt) + random.uniform(0.5, 2.0)
                print(f"  [retry-{e.code}] {url[:85]} -> sleeping {sleep_s:.1f}s", file=sys.stderr, flush=True)
                time.sleep(sleep_s)
                continue
            raise
        except (urllib.error.URLError, TimeoutError) as e:
            if attempt < max_retries - 1:
                sleep_s = 3.0 * (2**attempt) + random.uniform(0.5, 2.0)
                print(f"  [retry-net] {e} on {url[:85]} -> sleeping {sleep_s:.1f}s", file=sys.stderr, flush=True)
                time.sleep(sleep_s)
                continue
            raise
    raise RuntimeError(f"Exhausted retries for {url}")


def upsert_wine(
    conn: sqlite3.Connection,
    *,
    wine_id: int,
    winery_id: int | None = None,
    winery_name: str | None = None,
    wine_name: str | None = None,
    full_name: str | None = None,
    wine_type_id: int | None = None,
    wine_type: str | None = None,
    country_code: str | None = None,
    country_name: str | None = None,
    region_name: str | None = None,
    style_name: str | None = None,
    grapes_json: str | None = None,
    is_natural: int | None = None,
    vivino_url: str | None = None,
    seen_at: str | None = None,
) -> None:
    ts = seen_at or utcnow()
    if wine_type is None and wine_type_id is not None:
        wine_type = WINE_TYPE_NAMES.get(wine_type_id)
    if not full_name:
        parts = [p for p in (winery_name, wine_name) if p]
        full_name = " ".join(parts) if parts else None
    conn.execute(
        """
        INSERT INTO vivino_wines (
            wine_id, winery_id, winery_name, wine_name, full_name,
            wine_type_id, wine_type, country_code, country_name, region_name,
            style_name, grapes_json, is_natural, vivino_url, first_seen_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(wine_id) DO UPDATE SET
            winery_id = COALESCE(excluded.winery_id, vivino_wines.winery_id),
            winery_name = COALESCE(excluded.winery_name, vivino_wines.winery_name),
            wine_name = COALESCE(excluded.wine_name, vivino_wines.wine_name),
            full_name = COALESCE(excluded.full_name, vivino_wines.full_name),
            wine_type_id = COALESCE(excluded.wine_type_id, vivino_wines.wine_type_id),
            wine_type = COALESCE(excluded.wine_type, vivino_wines.wine_type),
            country_code = COALESCE(excluded.country_code, vivino_wines.country_code),
            country_name = COALESCE(excluded.country_name, vivino_wines.country_name),
            region_name = COALESCE(excluded.region_name, vivino_wines.region_name),
            style_name = COALESCE(excluded.style_name, vivino_wines.style_name),
            grapes_json = COALESCE(excluded.grapes_json, vivino_wines.grapes_json),
            is_natural = COALESCE(excluded.is_natural, vivino_wines.is_natural),
            vivino_url = COALESCE(excluded.vivino_url, vivino_wines.vivino_url),
            last_seen_at = excluded.last_seen_at
        """,
        (
            wine_id,
            winery_id,
            winery_name,
            wine_name,
            full_name,
            wine_type_id,
            wine_type,
            country_code,
            country_name,
            region_name,
            style_name,
            grapes_json,
            is_natural,
            vivino_url,
            ts,
            ts,
        ),
    )


def should_append_observation(
    conn: sqlite3.Connection,
    wine_id: int,
    market_country: str | None,
    rating_avg: float | None,
    ratings_count: int | None,
    price_eur: float | None,
) -> bool:
    row = conn.execute(
        """
        SELECT rating_avg, ratings_count, price_eur
        FROM vivino_observations
        WHERE wine_id = ? AND COALESCE(market_country, '') = COALESCE(?, '')
        ORDER BY id DESC LIMIT 1
        """,
        (wine_id, market_country),
    ).fetchone()
    if row is None:
        return True
    return (
        row["rating_avg"] != rating_avg
        or row["ratings_count"] != ratings_count
        or row["price_eur"] != price_eur
    )


def cmd_ingest_hf(args: argparse.Namespace) -> None:
    conn = connect_db(args.db)
    run_id = start_run(conn, "ingest_hf", HF_CSV_URL)
    items = 0
    obs_added = 0
    try:
        raw = http_get(HF_CSV_URL, accept="text/csv,*/*")
        text = raw.decode("utf-8", errors="replace")
        reader = csv.DictReader(io.StringIO(text))
        type_map = {
            "red": 1,
            "white": 2,
            "sparkling": 3,
            "rosé": 4,
            "rose": 4,
            "dessert": 7,
            "fortified": 24,
        }
        for row in reader:
            wid_str = (row.get("wine_id") or "").strip()
            if not wid_str.isdigit():
                continue
            wid = int(wid_str)
            items += 1
            wt_raw = (row.get("wine_type") or "").strip().lower()
            wt_id = type_map.get(wt_raw)
            rating = float(row["rating"]) if row.get("rating") else None
            rcnt = int(float(row["ratings_count"])) if row.get("ratings_count") else None
            obs_at = (row.get("scraped_at") or "").strip() or utcnow()
            is_nat = 1 if (row.get("is_natural") or "").lower() == "true" else 0
            upsert_wine(
                conn,
                wine_id=wid,
                winery_name=(row.get("winery_name") or "").strip() or None,
                wine_name=(row.get("wine_name") or "").strip() or None,
                full_name=(row.get("full_name") or "").strip() or None,
                wine_type_id=wt_id,
                wine_type=WINE_TYPE_NAMES.get(wt_id) if wt_id else (wt_raw or None),
                country_name=(row.get("country") or "").strip() or None,
                region_name=(row.get("region") or "").strip() or None,
                is_natural=is_nat,
                vivino_url=(row.get("vivino_url") or "").strip() or None,
                seen_at=obs_at,
            )
            if should_append_observation(conn, wid, "GLOBAL_HF", rating, rcnt, None):
                conn.execute(
                    """
                    INSERT INTO vivino_observations (
                        run_id, wine_id, source, market_country, observed_at,
                        rating_avg, ratings_count, vintage_year
                    ) VALUES (?, ?, 'huggingface_2026', 'GLOBAL_HF', ?, ?, ?, ?)
                    """,
                    (
                        run_id,
                        wid,
                        obs_at,
                        rating,
                        rcnt,
                        (row.get("vintage_year") or "").strip() or None,
                    ),
                )
                obs_added += 1
            if items % 2000 == 0:
                conn.commit()
        conn.commit()
        finish_run(conn, run_id, "ok", items, obs_added)
        print(json.dumps({"status": "ok", "items_seen": items, "observations_added": obs_added}))
    except Exception as e:
        finish_run(conn, run_id, "error", items, obs_added, str(e))
        raise


def normalize_ah_query(title: str, brand: str | None) -> str:
    q = title.strip()
    # Strip AH pack/promo noise that hurts Vivino search precision
    noise = [
        r"\bgeschenkverpakking\b",
        r"\b6 flessen\b",
        r"\borganic wine\b",
        r"\bbiologische wijn\b",
        r"\bbio\b",
        r"\b0,75\s*l\b",
        r"\b75\s*cl\b",
        r"\bdocg?\b",
        r"\bige?t\b",
        r"\bdo\b",
    ]
    for pat in noise:
        q = re.sub(pat, " ", q, flags=re.I)
    q = re.sub(r"\s+", " ", q).strip()
    if q.lower().startswith("ah excellent selectie "):
        q = "Albert Heijn " + q[len("ah excellent selectie ") :]
    elif q.lower().startswith("ah biologisch "):
        q = "Albert Heijn " + q[len("ah biologisch ") :]
    elif q.lower().startswith("ah "):
        q = "Albert Heijn " + q[3:]
    return q


def parse_vivino_search_html(body: str, limit: int = 5) -> list[dict[str, Any]]:
    """Parse Vivino's data-testid="wineCard" HTML blocks into structured candidates."""
    results: list[dict[str, Any]] = []
    seen_ids: set[int] = set()
    parts = body.split('data-testid="wineCard"')
    cards = parts[1:] if len(parts) > 1 else []
    if not cards:
        for m in re.finditer(r'href="((?:/[a-z]{2})?/[^"]+/w/(\d+)[^"]*)"', body):
            wid = int(m.group(2))
            if wid in seen_ids:
                continue
            seen_ids.add(wid)
            start = max(0, m.start() - 400)
            end = min(len(body), m.end() + 2600)
            cards.append(body[start:end])
            if len(cards) >= limit * 2:
                break

    seen_ids.clear()
    for chunk in cards:
        lm = re.search(r'href="((?:/[a-z]{2})?/[^"]+/w/(\d+)[^"]*)"', chunk)
        if not lm:
            continue
        wid = int(lm.group(2))
        if wid in seen_ids:
            continue
        seen_ids.add(wid)
        rel_url = html.unescape(lm.group(1)).split("?")[0]
        full_url = "https://www.vivino.com" + rel_url

        # Winery and wine/vintage labels from wineInfoVintage__truncate
        truncs = [
            re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", t))).strip()
            for t in re.findall(r'wineInfoVintage__truncate[^"]*"[^>]*>(.*?)</div>', chunk, re.S)
        ]
        winery = truncs[0] if len(truncs) >= 1 else None
        wine_part = truncs[1] if len(truncs) >= 2 else None
        title = " ".join(p for p in (winery, wine_part) if p).strip()
        if not title:
            slug_part = rel_url.rsplit("/w/", 1)[0].rsplit("/", 1)[-1]
            title = slug_part.replace("-", " ").title()

        # Region & country
        reg_m = re.search(r'wineInfoLocation__regionAndCountry[^"]*"[^>]*>(.*?)</div>', chunk, re.S)
        reg_txt = (
            re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", reg_m.group(1)))).strip()
            if reg_m
            else None
        )
        region_only, country_only = reg_txt, None
        if reg_txt and "," in reg_txt:
            r_parts = [p.strip() for p in reg_txt.rsplit(",", 1)]
            region_only, country_only = r_parts[0], r_parts[1]

        # Average rating & rating count
        rm = re.search(r'vivinoRating__averageValue[^"]*"[^>]*>\s*([0-9][.,][0-9])\s*<', chunk)
        rating = float(rm.group(1).replace(",", ".")) if rm else None
        cm = re.search(r'vivinoRating__caption[^"]*"[^>]*>\s*([^<]+)<', chunk)
        rcnt = None
        if cm:
            digits = re.sub(r"[^0-9]", "", cm.group(1))
            rcnt = int(digits) if digits else None

        results.append(
            {
                "wine_id": wid,
                "winery": winery,
                "title": title,
                "region": region_only,
                "country": country_only,
                "rating": rating,
                "ratings_count": rcnt,
                "url": full_url,
            }
        )
        if len(results) >= limit:
            break
    return results


def load_ah_wines(ah_db_path: str) -> list[dict[str, Any]]:
    conn = sqlite3.connect(f"file:{ah_db_path}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    tables = {
        r[0]
        for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')"
        ).fetchall()
    }
    source_rel = "current_products" if "current_products" in tables else "products"
    cols = {r[1] for r in conn.execute(f"PRAGMA table_info({source_rel})").fetchall()}
    if "sku" in cols and "price_now_cents" in cols:
        extra_cols = []
        if "min_qualifying_qty" in cols:
            extra_cols.append("min_qualifying_qty")
        if "bonus_period_desc" in cols:
            extra_cols.append("bonus_period_desc")
        extra_sql = (", " + ", ".join(extra_cols)) if extra_cols else ""
        sql = f"""
            SELECT sku AS id, shop_type, title, brand, category,
                   price_now_cents / 100.0 AS price_now,
                   price_was_cents / 100.0 AS price_was,
                   discount_desc, discount_type, discount_segment,
                   promo_eligibility, private_label,
                   sales_unit_size, is_orderable, online_status,
                   primary_image_url, web_path,
                   bonus_start_date, bonus_end_date{extra_sql}
            FROM {source_rel}
            WHERE active = 1 AND {AH_WINE_CATEGORY_SQL}
            ORDER BY sku ASC
        """
    else:
        sql = f"""
            SELECT id, shop_type, title, brand, category, price_now, price_was,
                   discount_desc, discount_type, discount_segment, sales_unit_size,
                   is_orderable, online_status, primary_image_url, web_path
            FROM {source_rel}
            WHERE active = 1 AND {AH_WINE_CATEGORY_SQL}
            ORDER BY id ASC
        """
    rows = [dict(r) for r in conn.execute(sql).fetchall()]
    conn.close()
    return rows


def cmd_fetch_ah_candidates(args: argparse.Namespace) -> None:
    conn = connect_db(args.db)
    ah_wines = load_ah_wines(args.ah_db)
    already_fetched = {
        r[0]
        for r in conn.execute("SELECT DISTINCT ah_product_id FROM ah_vivino_candidates").fetchall()
    }
    already_settled = {
        r[0]
        for r in conn.execute(
            "SELECT ah_product_id FROM current_ah_vivino_matches WHERE match_status IN ('matched', 'private_label')"
        ).fetchall()
    }
    todo = [
        w
        for w in ah_wines
        if args.force or (w["id"] not in already_fetched and w["id"] not in already_settled)
    ]
    if args.limit:
        todo = todo[: args.limit]
    run_id = start_run(conn, "ah_candidates", f"{len(todo)}/{len(ah_wines)} AH wines")
    seen = 0
    cand_added = 0
    try:
        for idx, w in enumerate(todo, 1):
            if not args.force:
                m_row = conn.execute(
                    "SELECT match_status FROM current_ah_vivino_matches WHERE ah_product_id = ?",
                    (w["id"],),
                ).fetchone()
                if m_row and m_row["match_status"] in ("matched", "private_label"):
                    continue
            q = normalize_ah_query(w["title"], w.get("brand"))
            url = "https://www.vivino.com/search/wines?q=" + urllib.parse.quote(q)
            try:
                body = http_get(url, accept="text/html,application/xhtml+xml").decode(
                    "utf-8", errors="ignore"
                )
                cands = parse_vivino_search_html(body, limit=5)
            except Exception as e:
                print(f"  [warn-skip] AH {w['id']} ({q}): {e}", file=sys.stderr, flush=True)
                # Do NOT cache failed/429 lookups as rank=0 so resume retries them cleanly.
                time.sleep(args.delay * 2)
                continue
            ts = utcnow()
            seen += 1
            if not cands:
                conn.execute(
                    """
                    INSERT INTO ah_vivino_candidates (
                        run_id, ah_product_id, ah_title, ah_brand, ah_category,
                        query_used, rank, fetched_at
                    ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
                    """,
                    (run_id, w["id"], w["title"], w.get("brand"), w.get("category"), q, ts),
                )
            else:
                for rank, c in enumerate(cands, 1):
                    upsert_wine(
                        conn,
                        wine_id=c["wine_id"],
                        winery_name=c.get("winery"),
                        full_name=c["title"],
                        region_name=c.get("region"),
                        country_name=c.get("country"),
                        vivino_url=c["url"],
                        seen_at=ts,
                    )
                    if c.get("rating") is not None and should_append_observation(
                        conn, c["wine_id"], "SEARCH", c["rating"], c.get("ratings_count"), None
                    ):
                        conn.execute(
                            """
                            INSERT INTO vivino_observations (
                                run_id, wine_id, source, market_country, observed_at,
                                rating_avg, ratings_count
                            ) VALUES (?, ?, 'vivino_search', 'SEARCH', ?, ?, ?)
                            """,
                            (run_id, c["wine_id"], ts, c["rating"], c.get("ratings_count")),
                        )
                    conn.execute(
                        """
                        INSERT INTO ah_vivino_candidates (
                            run_id, ah_product_id, ah_title, ah_brand, ah_category,
                            query_used, rank, vivino_wine_id, vivino_title,
                            vivino_winery, vivino_region, vivino_country,
                            vivino_rating, vivino_ratings_count,
                            vivino_url, fetched_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            run_id,
                            w["id"],
                            w["title"],
                            w.get("brand"),
                            w.get("category"),
                            q,
                            rank,
                            c["wine_id"],
                            c["title"],
                            c.get("winery"),
                            c.get("region"),
                            c.get("country"),
                            c["rating"],
                            c["ratings_count"],
                            c["url"],
                            ts,
                        ),
                    )
                    cand_added += 1
            if idx % 20 == 0 or idx == len(todo):
                conn.commit()
                print(
                    f"  [ah_candidates] {idx}/{len(todo)} done ({cand_added} candidates)",
                    flush=True,
                )
            time.sleep(args.delay + random.uniform(0.0, 0.25))
        conn.commit()
        finish_run(conn, run_id, "ok", seen, cand_added)
        print(json.dumps({"status": "ok", "ah_wines_checked": seen, "candidates_added": cand_added}))
    except Exception as e:
        conn.commit()
        finish_run(conn, run_id, "error", seen, cand_added, str(e))
        raise


def discover_algolia_config() -> tuple[str, str, str]:
    app_id = os.environ.get("VIVINO_ALGOLIA_APP_ID")
    api_key = os.environ.get("VIVINO_ALGOLIA_API_KEY")
    index_name = os.environ.get("VIVINO_ALGOLIA_INDEX", "WINES_prod")
    if app_id and api_key:
        return app_id, api_key, index_name
    # Dynamically read the public client-side search config from Vivino's own navigation bundle.
    page = http_get("https://www.vivino.com/explore", accept="text/html").decode("utf-8", "ignore")
    m_nav = re.search(r'src="(/packs/navigation-[a-f0-9]+\.js)"', page)
    if not m_nav:
        raise RuntimeError("Could not locate Vivino navigation bundle")
    js = http_get("https://www.vivino.com" + m_nav.group(1), accept="*/*").decode("utf-8", "ignore")
    m_cfg = re.search(r'e\.default\("([A-Z0-9]+)","([a-f0-9]+)"\).*?initIndex\("([^"]+)"\)', js)
    if not m_cfg:
        raise RuntimeError("Could not extract public search index config from Vivino bundle")
    return m_cfg.group(1), m_cfg.group(2), m_cfg.group(3)


def query_vivino_algolia(
    app_id: str, api_key: str, index_name: str, query: str, hits_per_page: int = 6
) -> list[dict[str, Any]]:
    url = f"https://{app_id.lower()}-dsn.algolia.net/1/indexes/{index_name}/query"
    payload = json.dumps({"query": query, "hitsPerPage": hits_per_page}).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=payload,
        headers={
            "X-Algolia-Application-Id": app_id,
            "X-Algolia-API-Key": api_key,
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
            "Referer": "https://www.vivino.com/",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8", "replace"))
    return data.get("hits") or []


def cmd_fetch_ah_algolia(args: argparse.Namespace) -> None:
    conn = connect_db(args.db)
    ah_wines = load_ah_wines(args.ah_db)
    already_settled = {
        r[0]
        for r in conn.execute(
            "SELECT ah_product_id FROM current_ah_vivino_matches WHERE match_status IN ('matched', 'private_label')"
        ).fetchall()
    }
    todo = [w for w in ah_wines if args.force or w["id"] not in already_settled]
    if args.limit:
        todo = todo[: args.limit]
    app_id, api_key, index_name = discover_algolia_config()
    run_id = start_run(conn, "ah_algolia", f"{len(todo)}/{len(ah_wines)} AH wines ({index_name})")
    seen = 0
    added = 0
    try:
        for idx, w in enumerate(todo, 1):
            q1 = normalize_ah_query(w["title"], w.get("brand"))
            queries = [q1]
            # Strip Dutch grape/style words for a second fallback query if q1 is too specific
            q2 = re.sub(
                r"\b(rood|rode|wit|witte|rosé|rose|droog|droge|soepel|stevig|fris|vol|zoet|halfzoet|spumante|frizzante|tinto|blanco)\b",
                " ",
                q1,
                flags=re.I,
            )
            q2 = re.sub(r"\s+", " ", q2).strip()
            if q2 and q2.lower() != q1.lower():
                queries.append(q2)
            hits_by_id: dict[int, dict[str, Any]] = {}
            used_q = q1
            for q in queries:
                try:
                    hits = query_vivino_algolia(app_id, api_key, index_name, q, hits_per_page=6)
                except Exception as e:
                    print(f"  [warn-algolia] AH {w['id']} ({q}): {e}", file=sys.stderr, flush=True)
                    continue
                for h in hits:
                    wid = h.get("id")
                    if wid and int(wid) not in hits_by_id:
                        hits_by_id[int(wid)] = h
                if len(hits_by_id) >= 4:
                    break
            ts = utcnow()
            seen += 1
            for rank, (wid, h) in enumerate(list(hits_by_id.items())[:8], 1):
                winery = h.get("winery") or {}
                region = h.get("region") or {}
                stats = h.get("statistics") or {}
                w_name = h.get("name") or ""
                winery_name = winery.get("name")
                full_name = f"{winery_name} {w_name}".strip() if winery_name else w_name
                seo = h.get("seo_name") or ""
                v_url = f"https://www.vivino.com/{seo}/w/{wid}" if seo else f"https://www.vivino.com/w/{wid}"
                rating = stats.get("ratings_average")
                if rating == 0:
                    rating = None
                rcnt = stats.get("ratings_count")
                cc = region.get("country")
                cc_upper = cc.upper() if isinstance(cc, str) else None
                upsert_wine(
                    conn,
                    wine_id=wid,
                    winery_id=winery.get("id"),
                    winery_name=winery_name,
                    wine_name=w_name,
                    full_name=full_name,
                    wine_type_id=h.get("type_id"),
                    country_code=cc_upper,
                    region_name=region.get("name"),
                    is_natural=1 if h.get("is_natural") else 0,
                    vivino_url=v_url,
                    seen_at=ts,
                )
                if rating is not None and should_append_observation(
                    conn, wid, "ALGOLIA", float(rating), rcnt, None
                ):
                    conn.execute(
                        """
                        INSERT INTO vivino_observations (
                            run_id, wine_id, source, market_country, observed_at,
                            rating_avg, ratings_count
                        ) VALUES (?, ?, 'vivino_algolia', 'ALGOLIA', ?, ?, ?)
                        """,
                        (run_id, wid, ts, float(rating), rcnt),
                    )
                conn.execute(
                    """
                    INSERT INTO ah_vivino_candidates (
                        run_id, ah_product_id, ah_title, ah_brand, ah_category,
                        query_used, rank, vivino_wine_id, vivino_title,
                        vivino_winery, vivino_region, vivino_country,
                        vivino_rating, vivino_ratings_count,
                        vivino_url, fetched_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        run_id,
                        w["id"],
                        w["title"],
                        w.get("brand"),
                        w.get("category"),
                        f"algolia:{used_q}",
                        rank,
                        wid,
                        full_name,
                        winery_name,
                        region.get("name"),
                        cc_upper,
                        float(rating) if rating is not None else None,
                        rcnt,
                        v_url,
                        ts,
                    ),
                )
                added += 1
            if idx % 50 == 0 or idx == len(todo):
                conn.commit()
                print(f"  [ah_algolia] {idx}/{len(todo)} done ({added} candidates)", flush=True)
            time.sleep(args.delay)
        conn.commit()
        finish_run(conn, run_id, "ok", seen, added)
        print(json.dumps({"status": "ok", "ah_wines_checked": seen, "candidates_added": added}))
    except Exception as e:
        conn.commit()
        finish_run(conn, run_id, "error", seen, added, str(e))
        raise


def cmd_import_matches(args: argparse.Namespace) -> None:
    conn = connect_db(args.db)
    rows = json.loads(Path(args.input).read_text(encoding="utf-8"))
    ts = utcnow()
    inserted = 0
    skipped = 0
    for item in rows:
        sku = int(item["sku"])
        status = str(item["match_status"])
        wid = item.get("vivino_wine_id")
        if wid is not None:
            wid = int(wid)
            exists = conn.execute("SELECT 1 FROM vivino_wines WHERE wine_id = ?", (wid,)).fetchone()
            if not exists:
                skipped += 1
                continue
        if status not in ("matched", "unmatched", "ambiguous", "private_label"):
            skipped += 1
            continue
        cur = conn.execute(
            "SELECT vivino_wine_id, match_status FROM current_ah_vivino_matches WHERE ah_product_id = ?",
            (sku,),
        ).fetchone()
        if cur and cur["match_status"] == status and cur["vivino_wine_id"] == wid:
            continue
        conn.execute(
            """
            INSERT INTO ah_vivino_matches (
                ah_product_id, vivino_wine_id, match_status, confidence, method, reason, matched_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                sku,
                wid,
                status,
                float(item["confidence"]) if item.get("confidence") is not None else None,
                args.method,
                item.get("reason"),
                ts,
            ),
        )
        inserted += 1
    conn.commit()
    print(json.dumps({"status": "ok", "inserted": inserted, "skipped": skipped, "total_input": len(rows)}))


def cmd_fetch_tastes(args: argparse.Namespace) -> None:
    conn = connect_db(args.db)
    if args.matched_only:
        rows = conn.execute(
            """
            SELECT DISTINCT m.vivino_wine_id AS wine_id
            FROM current_ah_vivino_matches m
            WHERE m.match_status = 'matched' AND m.vivino_wine_id IS NOT NULL
              AND (? = 1 OR m.vivino_wine_id NOT IN (SELECT DISTINCT wine_id FROM vivino_tastes))
            ORDER BY m.vivino_wine_id
            """,
            (1 if args.force else 0,),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT DISTINCT c.vivino_wine_id AS wine_id
            FROM ah_vivino_candidates c
            WHERE c.vivino_wine_id IS NOT NULL AND c.rank = 1
              AND (? = 1 OR c.vivino_wine_id NOT IN (SELECT DISTINCT wine_id FROM vivino_tastes))
            ORDER BY c.vivino_wine_id
            """,
            (1 if args.force else 0,),
        ).fetchall()
    wids = [int(r["wine_id"]) for r in rows]
    if args.limit:
        wids = wids[: args.limit]
    run_id = start_run(conn, "fetch_tastes", f"{len(wids)} wines")
    seen = 0
    added = 0
    try:
        for idx, wid in enumerate(wids, 1):
            url = f"https://www.vivino.com/api/wines/{wid}/tastes"
            try:
                raw = http_get(url, accept="application/json")
                data = json.loads(raw.decode("utf-8", errors="replace"))
                tastes = data.get("tastes") or {}
                struct = tastes.get("structure") or {}
                flavors = tastes.get("flavor") or []
                conn.execute(
                    """
                    INSERT INTO vivino_tastes (
                        run_id, wine_id, observed_at, acidity, intensity, sweetness,
                        tannin, fizziness, user_structure_count,
                        calculated_structure_count, flavors_json, raw_json
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        run_id,
                        wid,
                        utcnow(),
                        struct.get("acidity"),
                        struct.get("intensity"),
                        struct.get("sweetness"),
                        struct.get("tannin"),
                        struct.get("fizziness"),
                        struct.get("user_structure_count"),
                        struct.get("calculated_structure_count"),
                        json.dumps(flavors, ensure_ascii=False),
                        raw.decode("utf-8", errors="replace"),
                    ),
                )
                added += 1
            except Exception as e:
                print(f"  [warn] tastes {wid}: {e}", file=sys.stderr)
            seen += 1
            if idx % 25 == 0 or idx == len(wids):
                conn.commit()
                print(f"  [tastes] {idx}/{len(wids)} done ({added} stored)", flush=True)
            time.sleep(args.delay + random.uniform(0.0, 0.2))
        conn.commit()
        finish_run(conn, run_id, "ok", seen, added)
        print(json.dumps({"status": "ok", "wines_checked": seen, "tastes_added": added}))
    except Exception as e:
        conn.commit()
        finish_run(conn, run_id, "error", seen, added, str(e))
        raise


def cmd_crawl_explore(args: argparse.Namespace) -> None:
    conn = connect_db(args.db)
    countries = [c.strip().upper() for c in args.countries.split(",") if c.strip()]
    wine_types = [int(t.strip()) for t in args.types.split(",") if t.strip()]
    scope_desc = f"countries={','.join(countries)} types={','.join(map(str, wine_types))}"
    run_id = start_run(conn, "explore_crawl", scope_desc)
    total_seen = 0
    total_obs = 0
    max_pages_per_slice = args.max_pages_per_slice

    try:
        for country in countries:
            for wtype in wine_types:
                for pmin, pmax in DEFAULT_PRICE_SLICES:
                    scope_key = f"{country}:t{wtype}:p{pmin}-{pmax or 'inf'}"
                    ck = conn.execute(
                        "SELECT next_page, completed_at, items_fetched FROM crawl_checkpoints WHERE scope_key = ?",
                        (scope_key,),
                    ).fetchone()
                    if ck and ck["completed_at"] and not args.force:
                        continue
                    page = 1 if (not ck or args.force) else int(ck["next_page"])
                    slice_fetched = 0 if (not ck or args.force) else int(ck["items_fetched"])

                    while page <= max_pages_per_slice:
                        params = [
                            ("country_code", country),
                            ("currency_code", "EUR"),
                            ("min_rating", "1"),
                            ("order_by", "ratings_count"),
                            ("order", "desc"),
                            ("page", str(page)),
                            ("price_range_min", str(pmin)),
                            ("wine_type_ids[]", str(wtype)),
                        ]
                        if pmax is not None:
                            params.append(("price_range_max", str(pmax)))
                        url = "https://www.vivino.com/api/explore/explore?" + urllib.parse.urlencode(
                            params
                        )
                        try:
                            raw = http_get(url, accept="application/json")
                            data = json.loads(raw.decode("utf-8", errors="replace"))
                        except urllib.error.HTTPError as e:
                            if e.code in (400, 404, 422):
                                break
                            raise
                        ev = data.get("explore_vintage") or {}
                        reported = ev.get("records_matched") or 0
                        matches = ev.get("matches") or []
                        if not matches:
                            conn.execute(
                                """
                                INSERT INTO crawl_checkpoints (scope_key, next_page, total_reported, items_fetched, completed_at, updated_at)
                                VALUES (?, ?, ?, ?, ?, ?)
                                ON CONFLICT(scope_key) DO UPDATE SET
                                    next_page = excluded.next_page,
                                    total_reported = excluded.total_reported,
                                    items_fetched = excluded.items_fetched,
                                    completed_at = excluded.completed_at,
                                    updated_at = excluded.updated_at
                                """,
                                (scope_key, page, reported, slice_fetched, utcnow(), utcnow()),
                            )
                            conn.commit()
                            break

                        ts = utcnow()
                        for rec in matches:
                            v = rec.get("vintage") or {}
                            w = v.get("wine") or {}
                            wid = w.get("id")
                            if not wid:
                                continue
                            wid = int(wid)
                            winery = w.get("winery") or {}
                            region = w.get("region") or {}
                            rcountry = region.get("country") or {}
                            style = w.get("style") or {}
                            grapes = [g.get("name") for g in (style.get("grapes") or []) if g.get("name")]
                            vstats = v.get("statistics") or {}
                            wine_avg = vstats.get("wine_ratings_average")
                            wine_cnt = vstats.get("wine_ratings_count")
                            v_avg = vstats.get("ratings_average")
                            v_cnt = vstats.get("ratings_count")
                            price_obj = rec.get("price") or {}
                            price_amt = price_obj.get("amount")
                            price_cur = (price_obj.get("currency") or {}).get("code")
                            price_eur = price_amt if price_cur == "EUR" else None
                            struct = (w.get("taste") or {}).get("structure")
                            seo = w.get("seo_name") or ""
                            v_url = f"https://www.vivino.com/{seo}/w/{wid}" if seo else f"https://www.vivino.com/w/{wid}"

                            upsert_wine(
                                conn,
                                wine_id=wid,
                                winery_id=winery.get("id"),
                                winery_name=winery.get("name"),
                                wine_name=w.get("name"),
                                full_name=f"{winery.get('name', '')} {w.get('name', '')}".strip(),
                                wine_type_id=w.get("type_id") or wtype,
                                country_code=rcountry.get("code"),
                                country_name=rcountry.get("name"),
                                region_name=region.get("name"),
                                style_name=style.get("name"),
                                grapes_json=json.dumps(grapes, ensure_ascii=False) if grapes else None,
                                is_natural=1 if w.get("is_natural") else 0,
                                vivino_url=v_url,
                                seen_at=ts,
                            )

                            eff_avg = wine_avg if wine_avg is not None else v_avg
                            eff_cnt = wine_cnt if wine_cnt is not None else v_cnt
                            if should_append_observation(conn, wid, country, eff_avg, eff_cnt, price_eur):
                                conn.execute(
                                    """
                                    INSERT INTO vivino_observations (
                                        run_id, wine_id, source, market_country, observed_at,
                                        rating_avg, ratings_count, vintage_year,
                                        vintage_rating_avg, vintage_ratings_count,
                                        price_eur, price_currency, price_amount,
                                        merchant_name, structure_json
                                    ) VALUES (?, ?, 'vivino_explore', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                    """,
                                    (
                                        run_id,
                                        wid,
                                        country,
                                        ts,
                                        eff_avg,
                                        eff_cnt,
                                        str(v.get("year")) if v.get("year") is not None else None,
                                        v_avg,
                                        v_cnt,
                                        price_eur,
                                        price_cur,
                                        price_amt,
                                        (price_obj.get("merchant_name") or None),
                                        json.dumps(struct, ensure_ascii=False) if struct else None,
                                    ),
                                )
                                total_obs += 1
                            total_seen += 1
                            slice_fetched += 1

                        page += 1
                        done_slice = len(matches) < 24 or (page > max_pages_per_slice) or (reported and slice_fetched >= reported)
                        conn.execute(
                            """
                            INSERT INTO crawl_checkpoints (scope_key, next_page, total_reported, items_fetched, completed_at, updated_at)
                            VALUES (?, ?, ?, ?, ?, ?)
                            ON CONFLICT(scope_key) DO UPDATE SET
                                next_page = excluded.next_page,
                                total_reported = excluded.total_reported,
                                items_fetched = excluded.items_fetched,
                                completed_at = excluded.completed_at,
                                updated_at = excluded.updated_at
                            """,
                            (
                                scope_key,
                                page,
                                reported,
                                slice_fetched,
                                utcnow() if done_slice else None,
                                utcnow(),
                            ),
                        )
                        conn.commit()
                        if page % 10 == 0 or done_slice:
                            print(
                                f"  [explore] {scope_key} page={page-1} fetched={slice_fetched}/{reported} total_obs={total_obs}",
                                flush=True,
                            )
                        if done_slice:
                            break
                        time.sleep(args.delay + random.uniform(0.0, 0.25))

        finish_run(conn, run_id, "ok", total_seen, total_obs)
        print(json.dumps({"status": "ok", "items_seen": total_seen, "observations_added": total_obs}))
    except Exception as e:
        conn.commit()
        finish_run(conn, run_id, "error", total_seen, total_obs, str(e))
        raise


def cmd_status(args: argparse.Namespace) -> None:
    conn = connect_db(args.db)
    db_size_mb = round(Path(args.db).stat().st_size / (1024 * 1024), 2) if Path(args.db).exists() else 0.0
    out = {
        "db_path": args.db,
        "db_size_mb": db_size_mb,
        "vivino_wines": conn.execute("SELECT COUNT(*) FROM vivino_wines").fetchone()[0],
        "vivino_observations": conn.execute("SELECT COUNT(*) FROM vivino_observations").fetchone()[0],
        "vivino_tastes": conn.execute("SELECT COUNT(*) FROM vivino_tastes").fetchone()[0],
        "ah_products_with_candidates": conn.execute(
            "SELECT COUNT(DISTINCT ah_product_id) FROM ah_vivino_candidates"
        ).fetchone()[0],
        "ah_matches_total": conn.execute("SELECT COUNT(*) FROM current_ah_vivino_matches").fetchone()[0],
        "ah_matches_verified": conn.execute(
            "SELECT COUNT(*) FROM current_ah_vivino_matches WHERE match_status = 'matched'"
        ).fetchone()[0],
        "checkpoints_done": conn.execute(
            "SELECT COUNT(*) FROM crawl_checkpoints WHERE completed_at IS NOT NULL"
        ).fetchone()[0],
        "checkpoints_total": conn.execute("SELECT COUNT(*) FROM crawl_checkpoints").fetchone()[0],
        "recent_runs": [
            dict(r)
            for r in conn.execute("SELECT * FROM crawl_runs ORDER BY id DESC LIMIT 8").fetchall()
        ],
    }
    print(json.dumps(out, indent=2))


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Append-only Vivino collector & AH wine matcher")
    p.add_argument("--db", default=DEFAULT_VIVINO_DB, help="Path to vivino.sqlite")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("init", help="Initialize vivino.sqlite schema")
    sub.add_parser("status", help="Show database counts and recent runs")
    sub.add_parser("ingest-hf", help="Ingest Hugging Face 2026 Vivino seed CSV")

    p_cand = sub.add_parser("fetch-ah-candidates", help="Fetch Vivino search candidates for AH wines")
    p_cand.add_argument("--ah-db", default=DEFAULT_AH_DB, help="Path to ah.sqlite")
    p_cand.add_argument("--delay", type=float, default=0.65, help="Base delay between requests (s)")
    p_cand.add_argument("--limit", type=int, default=0, help="Optional cap for testing")
    p_cand.add_argument("--force", action="store_true", help="Re-fetch even if already cached")

    p_tastes = sub.add_parser("fetch-tastes", help="Fetch /api/wines/<id>/tastes snapshots")
    p_tastes.add_argument("--matched-only", action="store_true", help="Only fetch verified matches")
    p_tastes.add_argument("--delay", type=float, default=0.45, help="Base delay between requests (s)")
    p_tastes.add_argument("--limit", type=int, default=0, help="Optional cap")
    p_tastes.add_argument("--force", action="store_true", help="Re-fetch existing tastes")

    p_exp = sub.add_parser("crawl-explore", help="Resumable append-only Vivino explore crawl")
    p_exp.add_argument("--countries", default="NL", help="Comma-separated country codes, or ALL")
    p_exp.add_argument("--types", default="1,2,3,4", help="Comma-separated Vivino wine_type_ids")
    p_exp.add_argument("--delay", type=float, default=0.55, help="Base delay between pages (s)")
    p_exp.add_argument("--max-pages-per-slice", type=int, default=90, help="Safety page cap per price slice")
    p_exp.add_argument("--force", action="store_true", help="Re-crawl completed checkpoints")

    p_alg = sub.add_parser("fetch-ah-algolia", help="Fetch full-catalogue Vivino search candidates via Vivino's public search index")
    p_alg.add_argument("--ah-db", default=DEFAULT_AH_DB, help="Path to ah.sqlite")
    p_alg.add_argument("--delay", type=float, default=0.06, help="Delay between requests (s)")
    p_alg.add_argument("--limit", type=int, default=0, help="Optional cap")
    p_alg.add_argument("--force", action="store_true", help="Include already-settled SKUs")

    p_imp = sub.add_parser("import-matches", help="Append verified AH->Vivino match JSON")
    p_imp.add_argument("--input", required=True, help="Path to JSON array of matches")
    p_imp.add_argument("--method", default="hydrogen_agent", help="Match method tag")

    return p


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    if args.cmd == "init":
        connect_db(args.db).close()
        print(json.dumps({"status": "ok", "db": args.db}))
    elif args.cmd == "status":
        cmd_status(args)
    elif args.cmd == "ingest-hf":
        cmd_ingest_hf(args)
    elif args.cmd == "fetch-ah-candidates":
        cmd_fetch_ah_candidates(args)
    elif args.cmd == "fetch-ah-algolia":
        cmd_fetch_ah_algolia(args)
    elif args.cmd == "fetch-tastes":
        cmd_fetch_tastes(args)
    elif args.cmd == "crawl-explore":
        if args.countries.upper() == "ALL":
            args.countries = ",".join(GLOBAL_MARKETS)
        cmd_crawl_explore(args)
    elif args.cmd == "import-matches":
        cmd_import_matches(args)


if __name__ == "__main__":
    main()
