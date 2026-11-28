#!/usr/bin/env python3
"""ZFC-compliant, €0 hands-off Vivino matcher using Ollama Cloud + RRP guardrail.

Architecture (Zero Framework Cognition):
  1. Pure IO: Load unseen (store, store_sku) bottles from normalized store JSONs,
     fetch top-5 Vivino Algolia candidates (type-filtered), and enrich each
     candidate with Vivino's EUR market reference price from vivino.sqlite.
  2. Model decision: Batch unseen bottles (15/call) to Ollama Cloud
     (`deepseek-v4.1-flash:1017`, JSON mode) to classify exact Vivino bottle vs
     `private_label` vs `unmatched`.
  3. Deterministic policy guardrails (ZFC-allowed):
     - Chosen vivino_wine_id must appear in that SKU's top-5 Algolia candidates.
     - Wine type must match (red/white/rose/sparkling/fortified/dessert).
     - Hard RRP vs regular-shelf-price ratio check: if Vivino has an EUR
       reference price and `vivino_ref_eur / store_regular_75cl_eur > 2.5` or
       `< 0.35`, reject the match automatically so cheap house bottles can never
       spoof €120+ Grand Cru estates.
  4. Persistent SQLite cache: Write decisions permanently into
     `store_matches.sqlite` (compatible with match_stores.py and
     export_albertwine.py), so scheduled runs only evaluate newly seen SKUs.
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
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from match_stores import STORE_CACHE_SCHEMA, TYPE_TO_VIVINO_ID  # noqa: E402
from vivino_sync import discover_algolia_config, query_vivino_algolia  # noqa: E402


def connect_cache(db_path: str) -> sqlite3.Connection:
    Path(db_path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.executescript(STORE_CACHE_SCHEMA)
    return conn

DEFAULT_OLLAMA_URL = "https://ollama.com/v1/chat/completions"
DEFAULT_OLLAMA_MODEL = "deepseek-v4.1-flash:1017"
DEFAULT_OLLAMA_KEY_FILE = ""

SYSTEM_PROMPT = """You are a strict wine entity matcher for a Dutch & UK supermarket price-comparison chart.
For each shop bottle, you are given its raw shop metadata and up to 5 candidate Vivino wines (each with id, name, winery, region, country, ratings_count, and optional vivino_ref_eur market price).

Choose ONE decision per item:
- "matched": ONLY if a candidate is unambiguously the EXACT SAME wine (same producer/brand AND same cuvée/range/grape/appellation AND same color/style). Minor vintage differences are fine.
- "private_label": If the bottle is a supermarket own-label / generic appellation bottle with no matching Vivino entry (e.g., bare "Lidl Barolo Riserva", "AH Huiswijn Merlot", "Tesco Finest Chablis" when the candidate is a different producer or different grape/appellation).
- "unmatched": If none of the candidates is the exact same wine, or if the candidate is a higher-tier cuvée / flagship / different grape / different producer (e.g., Vega Sicilia Pintia != Unico; second wine != Grand Vin; Rosso di Montalcino != Brunello; generic Châteauneuf-du-Pape != Château de Beaucastel).

Hard rules:
- Never match a retailer tier name alone (e.g., "Waitrose No.1 Chablis" != "Waitrose No.1 Albariño").
- Never match a cheap supermarket bottle to a luxury Grand Cru / flagship wine whose market price is far higher.
- When in doubt, choose "unmatched" or "private_label". Precision beats recall.

Return ONLY valid JSON:
{"results": [{"key": "<item key>", "status": "matched"|"private_label"|"unmatched", "vivino_wine_id": <int or null>, "reason": "<short 5-10 word reason>"}]}"""


def utcnow() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_ollama_key(key_file: str) -> str:
    env_key = os.environ.get("OLLAMA_API_KEY", "").strip()
    if env_key:
        return env_key
    p = Path(key_file)
    if p.exists():
        return p.read_text(encoding="utf-8").strip()
    raise RuntimeError(f"Ollama API key not found in OLLAMA_API_KEY or {key_file}")


def load_vivino_ref_prices(vivino_db: str) -> dict[int, float]:
    """Load median/latest non-null EUR reference prices per wine_id from vivino.sqlite."""
    if not vivino_db or not Path(vivino_db).exists():
        return {}
    conn = sqlite3.connect(f"file:{vivino_db}?mode=ro", uri=True)
    try:
        rows = conn.execute(
            """
            SELECT wine_id, AVG(price_eur)
            FROM vivino_observations
            WHERE price_eur IS NOT NULL AND price_eur > 0
            GROUP BY wine_id
            """
        ).fetchall()
        return {int(r[0]): round(float(r[1]), 2) for r in rows}
    finally:
        conn.close()


def normalize_75cl_regular_price(item: dict[str, Any]) -> float | None:
    reg = item.get("regular_price_eur") or item.get("price_eur")
    if reg is None:
        return None
    try:
        reg_f = float(reg)
    except (TypeError, ValueError):
        return None
    if reg_f <= 0:
        return None
    vol = item.get("volume_ml")
    if isinstance(vol, (int, float)) and 250 <= vol <= 3000 and not item.get("is_standard_75cl"):
        return round(reg_f * 750.0 / float(vol), 2)
    return round(reg_f, 2)


def clean_search_query(item: dict[str, Any]) -> str:
    title = str(item.get("title") or "").strip()
    brand = str(item.get("brand") or "").strip()
    q = title
    if brand and brand.lower() not in q.lower() and len(brand) >= 3:
        q = f"{brand} {q}"
    q = re.sub(r"\b\d+(?:[.,]\d+)?\s*(?:ml|cl|l|ltr)\b", " ", q, flags=re.I)
    q = re.sub(r"\b(?:19|20)\d{2}\b", " ", q)
    q = re.sub(r"\s+", " ", q).strip()
    return q[:120]


def fetch_algolia_candidates(
    cfg: tuple[str, str, str],
    item: dict[str, Any],
    ref_prices: dict[int, float],
    hits_per_page: int = 5,
) -> list[dict[str, Any]]:
    app_id, api_key, index_name = cfg
    wtype = item.get("wine_type") or "red"
    tid = TYPE_TO_VIVINO_ID.get(wtype)
    q = clean_search_query(item)
    if not q:
        return []
    payload_obj: dict[str, Any] = {"query": q, "hitsPerPage": hits_per_page}
    if tid is not None:
        payload_obj["numericFilters"] = [f"type_id={tid}"]
    url = f"https://{app_id.lower()}-dsn.algolia.net/1/indexes/{index_name}/query"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload_obj).encode("utf-8"),
        headers={
            "X-Algolia-Application-Id": app_id,
            "X-Algolia-API-Key": api_key,
            "Content-Type": "application/json",
            "User-Agent": "albertwine-zfc-matcher/1.0",
            "Referer": "https://www.vivino.com/",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    raw_hits = data.get("hits") or []
    out = []
    for h in raw_hits[:hits_per_page]:
        wid = h.get("id") or h.get("objectID")
        if wid is None:
            continue
        try:
            wid_int = int(wid)
        except (TypeError, ValueError):
            continue
        stats = h.get("statistics") or {}
        winery = (h.get("winery") or {}).get("name") if isinstance(h.get("winery"), dict) else h.get("winery")
        region_obj = h.get("region") if isinstance(h.get("region"), dict) else {}
        region = region_obj.get("name")
        country_obj = region_obj.get("country") if isinstance(region_obj.get("country"), dict) else {}
        country = country_obj.get("name") or h.get("country")
        out.append(
            {
                "vivino_wine_id": wid_int,
                "name": h.get("name") or "",
                "winery": winery or "",
                "region": region or "",
                "country": country or "",
                "type_id": h.get("type_id"),
                "rating": stats.get("ratings_average"),
                "ratings_count": stats.get("ratings_count") or 0,
                "vivino_ref_eur": ref_prices.get(wid_int),
                "vivino_url": f"https://www.vivino.com/w/{wid_int}",
            }
        )
    return out


def call_ollama_batch(
    api_key: str,
    batch_payload: list[dict[str, Any]],
    *,
    model: str = DEFAULT_OLLAMA_MODEL,
    url: str = DEFAULT_OLLAMA_URL,
    retries: int = 3,
) -> dict[str, dict[str, Any]]:
    req_body = json.dumps(
        {
            "model": model,
            "temperature": 0,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": json.dumps({"items": batch_payload}, ensure_ascii=False)},
            ],
        },
        ensure_ascii=False,
    ).encode("utf-8")

    last_err: Exception | None = None
    for attempt in range(retries):
        req = urllib.request.Request(
            url,
            data=req_body,
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "User-Agent": "albertwine-zfc-matcher/1.0",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                body = json.loads(resp.read().decode("utf-8"))
            content = body["choices"][0]["message"]["content"]
            parsed = json.loads(content)
            rows = parsed.get("results") if isinstance(parsed, dict) else parsed
            if not isinstance(rows, list):
                raise ValueError("Unexpected Ollama JSON structure")
            return {str(r["key"]): r for r in rows if isinstance(r, dict) and "key" in r}
        except Exception as exc:
            last_err = exc
            time.sleep(min(8.0, 1.5 * (2**attempt)))
    raise RuntimeError(f"Ollama Cloud batch failed after {retries} tries: {last_err}")


def check_rrp_guardrail(
    store_75cl_eur: float | None,
    vivino_ref_eur: float | None,
    *,
    max_ratio: float = 2.5,
    min_ratio: float = 0.35,
) -> tuple[bool, str]:
    """Deterministic policy guardrail against cheap-bottle -> luxury-estate spoofing."""
    if store_75cl_eur is None or store_75cl_eur <= 0 or vivino_ref_eur is None or vivino_ref_eur <= 0:
        return True, ""
    ratio = vivino_ref_eur / store_75cl_eur
    if ratio > max_ratio:
        return False, f"rrp_guard_high({vivino_ref_eur:.2f}/{store_75cl_eur:.2f}={ratio:.2f}x)"
    if ratio < min_ratio:
        return False, f"rrp_guard_low({vivino_ref_eur:.2f}/{store_75cl_eur:.2f}={ratio:.2f}x)"
    return True, ""


def main() -> None:
    p = argparse.ArgumentParser(description="ZFC Ollama Cloud Vivino matcher with RRP policy guardrail")
    p.add_argument("--store-json", action="append", required=True, help="Normalized store JSON file(s)")
    p.add_argument("--cache-db", required=True, help="SQLite cache DB (store_matches.sqlite)")
    p.add_argument("--vivino-db", default="", help="Optional vivino.sqlite for EUR reference prices")
    p.add_argument("--ollama-key-file", default=DEFAULT_OLLAMA_KEY_FILE)
    p.add_argument("--model", default=DEFAULT_OLLAMA_MODEL)
    p.add_argument("--batch-size", type=int, default=15)
    p.add_argument("--delay", type=float, default=0.04, help="Algolia request delay")
    p.add_argument("--max-new", type=int, default=0, help="Optional cap on new SKUs to match (0 = unlimited)")
    p.add_argument("--rrp-max-ratio", type=float, default=2.5)
    p.add_argument("--rrp-min-ratio", type=float, default=0.35)
    p.add_argument("--dry-run", action="store_true")
    args = p.parse_args()

    api_key = load_ollama_key(args.ollama_key_file)
    ref_prices = load_vivino_ref_prices(args.vivino_db)
    cfg = discover_algolia_config()

    conn = connect_cache(args.cache_db)
    existing: set[tuple[str, str]] = {
        (str(r[0]), str(r[1]))
        for r in conn.execute("SELECT store, store_sku FROM store_vivino_matches").fetchall()
    }

    unseen: list[dict[str, Any]] = []
    seen_in_run: set[tuple[str, str]] = set()
    for path in args.store_json:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
        wines = raw["wines"] if isinstance(raw, dict) else raw
        for w in wines:
            if w.get("is_alcohol_free") or w.get("is_multipack"):
                continue
            store = str(w["store"])
            ssku = str(w.get("store_sku") or w["sku"])
            key = (store, ssku)
            if key in existing or key in seen_in_run:
                continue
            seen_in_run.add(key)
            unseen.append(w)

    if args.max_new > 0:
        unseen = unseen[: args.max_new]

    print(f"ZFC matcher: {len(unseen)} unseen SKUs to evaluate (ref prices loaded: {len(ref_prices)})")
    if not unseen:
        conn.close()
        return

    matched_cnt = 0
    rejected_rrp = 0
    unmatched_cnt = 0

    for i in range(0, len(unseen), args.batch_size):
        chunk = unseen[i : i + args.batch_size]
        batch_items = []
        cand_lookup: dict[str, tuple[dict[str, Any], dict[int, dict[str, Any]]]] = {}

        for w in chunk:
            store = str(w["store"])
            ssku = str(w.get("store_sku") or w["sku"])
            k = f"{store}:{ssku}"
            cands = fetch_algolia_candidates(cfg, w, ref_prices, hits_per_page=5)
            time.sleep(args.delay)
            if not cands:
                if not args.dry_run:
                    conn.execute(
                        """
                        INSERT OR REPLACE INTO store_vivino_matches (
                            store, store_sku, title, brand, wine_type, match_status,
                            reason, matched_at
                        ) VALUES (?, ?, ?, ?, ?, 'unmatched', 'no_algolia_hits', ?)
                        """,
                        (store, ssku, w.get("title") or "", w.get("brand"), w.get("wine_type"), utcnow()),
                    )
                unmatched_cnt += 1
                continue
            cand_map = {c["vivino_wine_id"]: c for c in cands}
            cand_lookup[k] = (w, cand_map)
            batch_items.append(
                {
                    "key": k,
                    "store": store,
                    "title": w.get("title"),
                    "brand": w.get("brand"),
                    "wine_type": w.get("wine_type"),
                    "size": w.get("size"),
                    "regular_75cl_eur": normalize_75cl_regular_price(w),
                    "origin": w.get("origin") or w.get("country"),
                    "candidates": [
                        {
                            "vivino_wine_id": c["vivino_wine_id"],
                            "name": c["name"],
                            "winery": c["winery"],
                            "region": c["region"],
                            "country": c["country"],
                            "ratings_count": c["ratings_count"],
                            "vivino_ref_eur": c["vivino_ref_eur"],
                        }
                        for c in cands
                    ],
                }
            )

        if not batch_items:
            continue

        decisions = call_ollama_batch(api_key, batch_items, model=args.model)
        now = utcnow()
        for k, (w, cand_map) in cand_lookup.items():
            store = str(w["store"])
            ssku = str(w.get("store_sku") or w["sku"])
            dec = decisions.get(k)
            if dec is None:
                # Never permanently cache transient model omissions as unmatched; retry on next run.
                print(f"  warn: Ollama omitted key {k}; leaving uncached for retry", file=sys.stderr)
                continue
            status = str(dec.get("status") or "unmatched")
            reason = str(dec.get("reason") or "ollama_zfc")
            wid_raw = dec.get("vivino_wine_id")
            chosen = None
            if status == "matched" and wid_raw is not None:
                try:
                    chosen = cand_map.get(int(wid_raw))
                except (TypeError, ValueError):
                    chosen = None

            if chosen is not None:
                # Deterministic policy guardrails (type + RRP sanity)
                expected_tid = TYPE_TO_VIVINO_ID.get(w.get("wine_type") or "")
                if expected_tid and chosen.get("type_id") and int(chosen["type_id"]) != expected_tid:
                    status = "unmatched"
                    reason = f"type_guard({chosen.get('type_id')}!={expected_tid})"
                    chosen = None
                else:
                    ok_rrp, rrp_msg = check_rrp_guardrail(
                        normalize_75cl_regular_price(w),
                        chosen.get("vivino_ref_eur"),
                        max_ratio=args.rrp_max_ratio,
                        min_ratio=args.rrp_min_ratio,
                    )
                    if not ok_rrp:
                        status = "unmatched"
                        reason = rrp_msg
                        chosen = None
                        rejected_rrp += 1
            elif status == "matched":
                status = "unmatched"
                reason = "invalid_candidate_id"

            if chosen is not None:
                matched_cnt += 1
                if not args.dry_run:
                    conn.execute(
                        """
                        INSERT OR REPLACE INTO store_vivino_matches (
                            store, store_sku, title, brand, wine_type, match_status,
                            vivino_wine_id, vivino_name, vivino_winery, vivino_region,
                            vivino_country, vivino_type_id, vivino_url, rating,
                            ratings_count, confidence, reason, matched_at
                        ) VALUES (?, ?, ?, ?, ?, 'matched', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.95, ?, ?)
                        """,
                        (
                            store,
                            ssku,
                            w.get("title") or "",
                            w.get("brand"),
                            w.get("wine_type"),
                            chosen["vivino_wine_id"],
                            chosen["name"],
                            chosen["winery"],
                            chosen["region"],
                            chosen["country"],
                            chosen["type_id"],
                            chosen["vivino_url"],
                            chosen["rating"],
                            chosen["ratings_count"],
                            f"ollama_zfc:{reason[:80]}",
                            now,
                        ),
                    )
            else:
                unmatched_cnt += 1
                final_status = "private_label" if status == "private_label" else "unmatched"
                if not args.dry_run:
                    conn.execute(
                        """
                        INSERT OR REPLACE INTO store_vivino_matches (
                            store, store_sku, title, brand, wine_type, match_status,
                            reason, matched_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            store,
                            ssku,
                            w.get("title") or "",
                            w.get("brand"),
                            w.get("wine_type"),
                            final_status,
                            f"ollama_zfc:{reason[:80]}",
                            now,
                        ),
                    )

        if not args.dry_run:
            conn.commit()
        print(
            f"  progress {min(i + args.batch_size, len(unseen))}/{len(unseen)}: "
            f"matched={matched_cnt} unmatched={unmatched_cnt} rrp_rejected={rejected_rrp}"
        )

    if not args.dry_run:
        conn.commit()
    conn.close()
    print(f"Done: matched={matched_cnt}, unmatched={unmatched_cnt}, rrp_rejected={rejected_rrp}")


if __name__ == "__main__":
    main()
