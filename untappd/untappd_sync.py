#!/usr/bin/env python3
"""Pull Untappd Algolia candidates for active AH beer/cider SKUs into untappd.sqlite."""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import re
import sqlite3
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

APP_ID = "9WBO4RQ3HO"
API_KEY = "1d347324d67ec472bb7132c66aead485"
MULTI_URL = f"https://{APP_ID.lower()}-dsn.algolia.net/1/indexes/*/queries"

DEFAULT_AH_DB = Path("/Users/josh/grocery-catalogue/ah.sqlite")
DEFAULT_UNTAPPD_DB = Path("/Users/josh/grocery-catalogue/untappd.sqlite")

AH_BEER_CATEGORIES = (
    "Bier, wijn, aperitieven/Alcoholvrij IPA",
    "Bier, wijn, aperitieven/Alcoholvrij blond, dubbel, tripel",
    "Bier, wijn, aperitieven/Alcoholvrij pils",
    "Bier, wijn, aperitieven/Alcoholvrij wit, weizen, radler",
    "Bier, wijn, aperitieven/Blond bier",
    "Bier, wijn, aperitieven/Bockbier",
    "Bier, wijn, aperitieven/Cider",
    "Bier, wijn, aperitieven/Dubbel, tripel, quadrupel bier",
    "Bier, wijn, aperitieven/IPA",
    "Bier, wijn, aperitieven/Mexicaans bier",
    "Bier, wijn, aperitieven/Pils blik",
    "Bier, wijn, aperitieven/Pils fles",
    "Bier, wijn, aperitieven/Pils krat",
    "Bier, wijn, aperitieven/Porter en stout bier",
    "Bier, wijn, aperitieven/Radler",
    "Bier, wijn, aperitieven/Rosé bier, fruitbier",
    "Bier, wijn, aperitieven/Rosé bier, fruitbier 0.0",
    "Bier, wijn, aperitieven/Saison bier",
    "Bier, wijn, aperitieven/Wit en weizen",
    "Bier, wijn, aperitieven/Zwaar bier",
    "Glutenvrij/Glutenvrij bier",
)

SCHEMA = """
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS untappd_beers (
    bid INTEGER PRIMARY KEY,
    beer_name TEXT NOT NULL,
    brewery_id INTEGER,
    brewery_name TEXT,
    type_name TEXT,
    beer_abv REAL,
    beer_ibu REAL,
    is_non_alcoholic INTEGER,
    rating_score REAL,
    rating_count INTEGER,
    popularity INTEGER,
    beer_slug TEXT,
    beer_label TEXT,
    beer_label_hd TEXT,
    brewery_label TEXT,
    in_production INTEGER,
    index_date TEXT,
    raw_json TEXT,
    fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ah_untappd_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ah_sku INTEGER NOT NULL,
    ah_title TEXT NOT NULL,
    ah_brand TEXT,
    query_used TEXT NOT NULL,
    rank INTEGER NOT NULL,
    bid INTEGER,
    beer_name TEXT,
    brewery_name TEXT,
    type_name TEXT,
    beer_abv REAL,
    beer_ibu REAL,
    is_non_alcoholic INTEGER,
    rating_score REAL,
    rating_count INTEGER,
    fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cand_sku ON ah_untappd_candidates(ah_sku);

CREATE TABLE IF NOT EXISTS ah_untappd_matches (
    ah_sku INTEGER PRIMARY KEY,
    bid INTEGER REFERENCES untappd_beers(bid),
    match_status TEXT NOT NULL,
    confidence REAL,
    method TEXT NOT NULL,
    reason TEXT,
    matched_at TEXT NOT NULL
);
"""


def utcnow() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_pack_volume(size: str | None, title: str | None = None, web_path: str | None = None) -> tuple[int, int | None, float]:
    """Return (pack_count, unit_ml, total_volume_l) from AH sales_unit_size + title/web_path."""
    s = (size or "").lower().replace(",", ".").strip()
    t = (title or "").lower().replace(",", ".")
    p = (web_path or "").lower().replace("-", " ")

    # Check explicit N x M ml in both size and title before single total volume
    for raw in (s, t):
        m_pack = re.search(r"(\d+)\s*[x×]\s*([0-9.]+)\s*(ml|cl|l)\b", raw)
        if m_pack:
            cnt = int(m_pack.group(1))
            val = float(m_pack.group(2))
            unit = m_pack.group(3)
            unit_ml = int(round(val * (1.0 if unit == "ml" else (10.0 if unit == "cl" else 1000.0))))
            return cnt, unit_ml, round(cnt * unit_ml / 1000.0, 4)

    m_single = re.search(r"([0-9.]+)\s*(ml|cl|l)\b", s)
    if m_single:
        val = float(m_single.group(1))
        unit = m_single.group(2)
        total_ml = int(round(val * (1.0 if unit == "ml" else (10.0 if unit == "cl" else 1000.0))))
        combined = f"{t} {p}"
        m_cnt = re.search(r"\b(\d+)\s*[-]?\s*(?:pack|stuks|flesjes|blikken|flessen)\b", combined)
        word_cnt = 6 if "sixpack" in combined else (4 if "fourpack" in combined else (12 if "twelvepack" in combined else 0))
        cnt = int(m_cnt.group(1)) if m_cnt else word_cnt
        if 2 <= cnt <= 36 and total_ml > 750:
            cand_uml = int(round(total_ml / cnt))
            if 200 <= cand_uml <= 660 and abs(cand_uml * cnt - total_ml) <= max(20, cnt * 2):
                return cnt, cand_uml, round(cnt * cand_uml / 1000.0, 4)
        if "krat" in combined:
            krat_map = {7200: (24, 300), 7920: (24, 330), 6000: (24, 250), 3960: (12, 330), 3600: (12, 300)}
            if total_ml in krat_map:
                kc, kml = krat_map[total_ml]
                return kc, kml, round(kc * kml / 1000.0, 4)
        return 1, total_ml, round(total_ml / 1000.0, 4)

    return 1, None, 0.0


def load_ah_beers(ah_db: Path) -> list[dict[str, Any]]:
    """Read active single-beer/cider SKUs from ah.sqlite current_products view (read-only)."""
    conn = sqlite3.connect(f"file:{ah_db}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    placeholders = ",".join("?" for _ in AH_BEER_CATEGORIES)
    rows = conn.execute(
        f"""
        SELECT
            sku,
            title,
            brand,
            category,
            sales_unit_size AS size,
            private_label,
            web_path,
            primary_image_url AS image_url,
            price_now_cents,
            price_was_cents,
            effective_unit_price_cents,
            min_qualifying_qty,
            promo_eligibility,
            bonus_start_date,
            bonus_end_date,
            discount_desc
        FROM current_products
        WHERE active = 1
          AND price_now_cents > 0
          AND category IN ({placeholders})
        ORDER BY sku
        """,
        AH_BEER_CATEGORIES,
    ).fetchall()
    conn.close()

    out: list[dict[str, Any]] = []
    for r in rows:
        d = dict(r)
        pc, uml, vol_l = parse_pack_volume(d.get("size"), d.get("title"), d.get("web_path"))
        d["pack_count"] = pc
        d["unit_ml"] = uml
        d["volume_l"] = vol_l
        t_low = (d.get("title") or "").lower()
        d["is_alc_free_hint"] = (
            "alcoholvrij" in (d.get("category") or "").lower()
            or "0.0" in (d.get("category") or "").lower()
            or bool(re.search(r"\b0[.,]0\b|alcoholvrij|non[- ]alcoholic|alkoholfrei", t_low))
        )
        out.append(d)
    return out


def clean_query(title: str, brand: str | None) -> list[tuple[str, bool]]:
    t = title or ""
    t = re.sub(r"(\d),(\d)", r"\1.\2", t)
    replacements = [
        (r"\bGebrouwen door vrouw\b", "Gebrouwen door Vrouwen"),
        (r"\bAntwerpse Brouw Comp\b", "Antwerpse Brouw Compagnie"),
        (r"\bDraugt\b", "Draught"),
        (r"\bNEIPA\b", "New England IPA"),
        (r"\bglutenfree\b", "gluten free"),
    ]
    for pat, rep in replacements:
        t = re.sub(pat, rep, t, flags=re.I)

    noise = [
        r"\b\d+\s*[x×]\s*\d+(?:\.\d+)?\s*(?:ml|cl|l)?\b",
        r"\b\d+\s*[-–]?\s*(?:pack|krat|stuks|blikken|flesjes|flessen|pk)\b",
        r"\b\d+(?:\.\d+)?\s*(?:ml|cl)\b",
        r"\buit\s*\d+\s*pk\b",
        r"\b(?:krat|fles|flesje|blik|blikje|draaidop|beugel|fl|kruik|tap|vat|fust|mini)\b",
        r"\b(?:speciaalbier|abdijbier|trappistenbier|tarwebier|witbier|bockbier|fruitbier|seizoensbier|glutenvrij|biologisch|biologische|robuust|flavoured|bier)\b",
        r"\b(?:alcoholvrij|alcoholarm|non[- ]alcoholic)\b",
    ]
    q1 = t
    for pat in noise:
        q1 = re.sub(pat, " ", q1, flags=re.I)
    q1 = re.sub(r"\b0\.0%", "0.0", q1)
    q1 = re.sub(r"\b0\.[1-5]%", " ", q1)
    q1 = re.sub(r"[^\w\s.'&+-]", " ", q1)
    q1 = re.sub(r"\s+", " ", q1).strip()

    is_af = bool(re.search(r"\b0[.,]0\b|alcoholvrij|non[- ]alcoholic|0[.,][1-5]%|alkoholfrei", t, re.I))
    if is_af and not re.search(r"0\.[0-5]|free|zero|non|vrij|malt|alkoholfrei", q1, re.I):
        q1 = f"{q1} 0.0"

    queries: list[tuple[str, bool]] = [(q1, False)]

    q2 = re.sub(r"\b(?:premium|pilsener|pilsner|pils|extra|original|klassiek|sterk|holland|the)\b", " ", q1, flags=re.I)
    q2 = re.sub(r"\s+", " ", q2).strip()
    if brand and brand.lower() not in q2.lower() and brand.lower() not in ("ah", "huismerk"):
        b_fixed = brand
        for pat, rep in replacements:
            b_fixed = re.sub(pat, rep, b_fixed, flags=re.I)
        q2 = f"{b_fixed} {q2}".strip()
    if q2 and len(q2) >= 3:
        queries.append((q2, True))

    if brand and brand.lower() == "brouwers":
        if is_af:
            queries.append(("Brouwers 0.0", True))
        elif "radler" in t.lower():
            queries.append(("Brouwers Radler", True))
        else:
            queries.append(("Brouwers Pilsener", True))
    if "klok" in t.lower():
        queries.append(("De Klok Bier", False))
    if (brand or "").lower() == "brand":
        queries.append(("Brand Bierbrouwerij " + re.sub(r"^brand\s+", "", q1, flags=re.I), True))
    if is_af:
        queries.append((re.sub(r"\b0\.0\b", "0.0%", q1), True))

    seen = set()
    out: list[tuple[str, bool]] = []
    for q, opt in queries:
        k = (q.lower().strip(), opt)
        if k[0] and k not in seen:
            seen.add(k)
            out.append((q.strip(), opt))
    return out


def _algolia_chunk(chunk: list[tuple[str, bool]], hits_per_page: int) -> list[list[dict[str, Any]]]:
    reqs = []
    for q, opt in chunk:
        p = {"query": q, "hitsPerPage": hits_per_page}
        if opt:
            p["removeWordsIfNoResults"] = "allOptional"
        reqs.append({"indexName": "beer", "params": urllib.parse.urlencode(p)})
    payload = {"requests": reqs}
    req = urllib.request.Request(
        MULTI_URL,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "X-Algolia-Application-Id": APP_ID,
            "X-Algolia-API-Key": API_KEY,
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return [r.get("hits", []) for r in data.get("results", [])]


def algolia_batch(queries: list[tuple[str, bool]], hits_per_page: int = 8, workers: int = 6) -> list[list[dict[str, Any]]]:
    chunk_size = 40
    chunks = [queries[i : i + chunk_size] for i in range(0, len(queries), chunk_size)]
    if len(chunks) <= 1 or workers <= 1:
        results: list[list[dict[str, Any]]] = []
        for ch in chunks:
            results.extend(_algolia_chunk(ch, hits_per_page))
        return results

    chunk_results: list[list[list[dict[str, Any]]]] = [[] for _ in chunks]
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {pool.submit(_algolia_chunk, ch, hits_per_page): idx for idx, ch in enumerate(chunks)}
        for fut in concurrent.futures.as_completed(futs):
            chunk_results[futs[fut]] = fut.result()

    results = []
    for cr in chunk_results:
        results.extend(cr)
    return results


def refresh_matched_beers(db_path: Path) -> int:
    """Refresh Untappd rating_score / rating_count for all already-matched beer IDs across AH + all stores."""
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    has_sm = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_untappd_matches'"
    ).fetchone()
    if has_sm:
        rows = conn.execute(
            """
            SELECT DISTINCT ub.bid, ub.beer_name, ub.brewery_name
            FROM untappd_beers ub
            WHERE ub.bid IN (
                SELECT bid FROM ah_untappd_matches WHERE match_status = 'matched' AND bid IS NOT NULL
                UNION
                SELECT bid FROM store_untappd_matches WHERE match_status = 'matched' AND bid IS NOT NULL
            )
            """
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT DISTINCT ub.bid, ub.beer_name, ub.brewery_name
            FROM ah_untappd_matches m
            JOIN untappd_beers ub ON ub.bid = m.bid
            WHERE m.match_status = 'matched' AND m.bid IS NOT NULL
            """
        ).fetchall()
    queries = [(f"{r['brewery_name']} {r['beer_name']}", True) for r in rows]
    hit_lists = algolia_batch(queries, hits_per_page=8)
    now = utcnow()
    updated = 0
    for r, hits in zip(rows, hit_lists):
        target = next((h for h in hits if int(h["bid"]) == int(r["bid"])), None)
        if not target:
            continue
        conn.execute(
            """
            UPDATE untappd_beers
            SET rating_score = ?, rating_count = ?, popularity = ?,
                beer_abv = COALESCE(?, beer_abv), beer_ibu = COALESCE(?, beer_ibu),
                index_date = ?, raw_json = ?, fetched_at = ?
            WHERE bid = ?
            """,
            (
                target.get("rating_score"),
                target.get("rating_count"),
                target.get("popularity"),
                target.get("beer_abv"),
                target.get("beer_ibu"),
                target.get("index_date"),
                json.dumps(target, ensure_ascii=False),
                now,
                int(r["bid"]),
            ),
        )
        updated += 1
    conn.commit()
    conn.close()
    return updated


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--ah-db", type=Path, default=DEFAULT_AH_DB)
    ap.add_argument("--ah-json", type=Path, default=None, help="Optional pre-extracted ah_beers.json")
    ap.add_argument("--untappd-db", type=Path, default=DEFAULT_UNTAPPD_DB)
    ap.add_argument("--refresh-only", action="store_true", help="Refresh ratings for already-matched beers only")
    args = ap.parse_args()

    if args.refresh_only:
        n = refresh_matched_beers(args.untappd_db)
        print(f"Refreshed {n} matched Untappd beers in {args.untappd_db}")
        return

    skus = json.loads(args.ah_json.read_text(encoding="utf-8"))["skus"] if args.ah_json else load_ah_beers(args.ah_db)

    conn = sqlite3.connect(args.untappd_db)
    conn.executescript(SCHEMA)
    conn.execute("DELETE FROM ah_untappd_candidates")
    conn.commit()

    sku_queries: list[tuple[dict[str, Any], list[tuple[str, bool]]]] = []
    unique_queries: list[tuple[str, bool]] = []
    q_seen: set[tuple[str, bool]] = set()
    for s in skus:
        qs = clean_query(s["title"], s.get("brand"))
        sku_queries.append((s, qs))
        for q in qs:
            if q not in q_seen:
                q_seen.add(q)
                unique_queries.append(q)

    print(f"SKUs: {len(skus)} | Unique Algolia queries: {len(unique_queries)}")
    hit_lists = algolia_batch(unique_queries, hits_per_page=8)
    query_hits = dict(zip(unique_queries, hit_lists))

    now = utcnow()
    beers_seen: dict[int, dict[str, Any]] = {}
    cand_rows = []
    for s, qs in sku_queries:
        for q in qs:
            q_label = q[0] + (" [opt]" if q[1] else "")
            for rank, h in enumerate(query_hits.get(q, [])[:8], start=1):
                bid = int(h["bid"])
                beers_seen[bid] = h
                cand_rows.append(
                    (
                        s["sku"],
                        s["title"],
                        s.get("brand"),
                        q_label,
                        rank,
                        bid,
                        h.get("beer_name"),
                        h.get("brewery_name"),
                        h.get("type_name"),
                        h.get("beer_abv"),
                        h.get("beer_ibu"),
                        1 if h.get("is_non_alcoholic") else 0,
                        h.get("rating_score"),
                        h.get("rating_count"),
                        now,
                    )
                )

    for bid, h in beers_seen.items():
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
                bid,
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

    conn.executemany(
        """
        INSERT INTO ah_untappd_candidates (
            ah_sku, ah_title, ah_brand, query_used, rank, bid,
            beer_name, brewery_name, type_name, beer_abv, beer_ibu,
            is_non_alcoholic, rating_score, rating_count, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        cand_rows,
    )
    conn.commit()
    conn.close()
    print(f"Stored {len(beers_seen)} unique Untappd beers and {len(cand_rows)} candidate rows in {args.untappd_db}")


if __name__ == "__main__":
    main()
