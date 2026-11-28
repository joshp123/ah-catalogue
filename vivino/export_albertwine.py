#!/usr/bin/env python3
"""Export joined AH + Gall & Gall + Vivino wine catalogue to atomic static JSON.

Reads ah.sqlite (read-only) and vivino.sqlite (read-only) and emits:
  - wines.json   : all active AH & Gall wine SKUs with open prices, Gall card
                   prices, bottle volume normalization, verified Vivino ratings,
                   and Vivino taste structure.
  - summary.json : coverage counts by wine type, match status, and taste coverage.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from vivino_sync import AH_WINE_CATEGORY_SQL, DEFAULT_AH_DB, DEFAULT_VIVINO_DB, load_ah_wines


def utcnow() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def amsterdam_today() -> str:
    return datetime.now(ZoneInfo("Europe/Amsterdam")).strftime("%Y-%m-%d")


def infer_wine_type(category: str | None, title: str | None, vivino_type: str | None) -> str:
    if vivino_type in ("red", "white", "rose", "sparkling", "dessert", "fortified"):
        return vivino_type
    c = (category or "").lower()
    t = (title or "").lower()
    if any(k in c for k in ("rosé", "rose")):
        return "rose"
    if any(k in c for k in ("champagne", "prosecco", "cava", "bubbels", "mousserend")):
        return "sparkling"
    if any(k in c for k in ("port", "sherry")):
        return "fortified"
    if any(
        k in c
        for k in (
            "witte wijn",
            "chardonnay",
            "sauvignon",
            "riesling",
            "grüner",
            "verdejo",
            "verdicchio",
            "vermentino",
            "viognier",
            "chenin",
            "pecorino",
            "moscato",
            "pinot grigio",
            "pinot blanc",
        )
    ):
        return "white"
    if any(
        k in c
        for k in (
            "rode wijn",
            "cabernet",
            "merlot",
            "malbec",
            "syrah",
            "tempranillo",
            "sangiovese",
            "grenache",
            "nebbiolo",
            "corvina",
            "montepulciano",
            "primitivo",
            "carménère",
            "pinotage",
            "pinot noir",
        )
    ):
        return "red"
    if "rosé" in t or "rose" in t:
        return "rose"
    if "wit" in t or "blanc" in t:
        return "white"
    return "red"


def parse_volume_ml(unit_size: str | None) -> int | None:
    if not unit_size:
        return None
    s = unit_size.lower().replace(",", ".").strip()
    # Multipacks like "6 x 0.75 l" or "6 x 750 ml"
    m_pack = re.search(r"(\d+)\s*x\s*([0-9.]+)\s*(ml|cl|l)\b", s)
    if m_pack:
        cnt = int(m_pack.group(1))
        val = float(m_pack.group(2))
        unit = m_pack.group(3)
        mult = 1.0 if unit == "ml" else (10.0 if unit == "cl" else 1000.0)
        return int(round(cnt * val * mult))
    m_single = re.search(r"([0-9.]+)\s*(ml|cl|l)\b", s)
    if m_single:
        val = float(m_single.group(1))
        unit = m_single.group(2)
        mult = 1.0 if unit == "ml" else (10.0 if unit == "cl" else 1000.0)
        return int(round(val * mult))
    return None


def classify_taste(struct: dict[str, Any] | None) -> dict[str, Any]:
    if not struct:
        return {
            "intensity": None,
            "sweetness": None,
            "tannin": None,
            "acidity": None,
            "fizziness": None,
            "body_label": None,
            "dryness_label": None,
            "is_dry": None,
        }
    intensity = struct.get("intensity")
    sweetness = struct.get("sweetness")
    tannin = struct.get("tannin")
    acidity = struct.get("acidity")
    fizziness = struct.get("fizziness")

    body_label = None
    if intensity is not None:
        if intensity < 2.4:
            body_label = "Light"
        elif intensity < 3.4:
            body_label = "Medium"
        else:
            body_label = "Full"

    dryness_label = None
    is_dry = None
    if sweetness is not None:
        if sweetness < 2.2:
            dryness_label = "Dry"
            is_dry = True
        elif sweetness < 3.0:
            dryness_label = "Slightly sweet"
            is_dry = False
        else:
            dryness_label = "Sweet"
            is_dry = False

    return {
        "intensity": round(float(intensity), 2) if intensity is not None else None,
        "sweetness": round(float(sweetness), 2) if sweetness is not None else None,
        "tannin": round(float(tannin), 2) if tannin is not None else None,
        "acidity": round(float(acidity), 2) if acidity is not None else None,
        "fizziness": round(float(fizziness), 2) if fizziness is not None else None,
        "body_label": body_label,
        "dryness_label": dryness_label,
        "is_dry": is_dry,
    }


def load_vivino_join_maps(vivino_db: str) -> tuple[dict[int, dict], dict[int, dict], dict[int, dict], dict[int, dict]]:
    conn = sqlite3.connect(f"file:{vivino_db}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row

    matches = {
        int(r["ah_product_id"]): dict(r)
        for r in conn.execute("SELECT * FROM current_ah_vivino_matches").fetchall()
    }
    wines = {
        int(r["wine_id"]): dict(r)
        for r in conn.execute("SELECT * FROM vivino_wines").fetchall()
    }

    # Prefer latest observation with non-null rating_avg and highest ratings_count
    obs_map: dict[int, dict[str, Any]] = {}
    obs_struct_map: dict[int, dict[str, Any]] = {}
    for r in conn.execute(
        """
        SELECT wine_id, rating_avg, ratings_count, observed_at, source, structure_json
        FROM vivino_observations
        ORDER BY id ASC
        """
    ):
        wid = int(r["wine_id"])
        if r["structure_json"] and r["structure_json"] != "{}":
            try:
                st = json.loads(r["structure_json"])
                if isinstance(st, dict) and any(
                    st.get(k) is not None for k in ("intensity", "sweetness", "acidity", "tannin")
                ):
                    obs_struct_map[wid] = st
            except Exception:
                pass
        if r["rating_avg"] is None:
            continue
        prev = obs_map.get(wid)
        cur_cnt = r["ratings_count"] or 0
        prev_cnt = (prev.get("ratings_count") or 0) if prev else -1
        # Keep newer observation unless older had real count and new has None/0
        if prev is None or cur_cnt >= prev_cnt or (cur_cnt > 0 and prev_cnt == 0):
            obs_map[wid] = {
                "rating_avg": round(float(r["rating_avg"]), 2),
                "ratings_count": int(cur_cnt) if r["ratings_count"] is not None else None,
                "observed_at": r["observed_at"],
                "source": r["source"],
            }

    tastes_map: dict[int, dict[str, Any]] = {}
    for r in conn.execute("SELECT * FROM current_vivino_tastes").fetchall():
        wid = int(r["wine_id"])
        tastes_map[wid] = {
            "acidity": r["acidity"],
            "intensity": r["intensity"],
            "sweetness": r["sweetness"],
            "tannin": r["tannin"],
            "fizziness": r["fizziness"],
        }

    # Merge structure fallbacks where dedicated /tastes wasn't fetched yet
    for wid, st in obs_struct_map.items():
        if wid not in tastes_map or all(tastes_map[wid].get(k) is None for k in ("intensity", "sweetness", "acidity")):
            tastes_map[wid] = st

    conn.close()
    return matches, wines, obs_map, tastes_map


def atomic_write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


ISO_COUNTRIES = {
    "AR": "Argentina", "AT": "Austria", "AU": "Australia", "BE": "Belgium",
    "BG": "Bulgaria", "BR": "Brazil", "CA": "Canada", "CH": "Switzerland",
    "CL": "Chile", "DE": "Germany", "ES": "Spain", "FR": "France",
    "GB": "United Kingdom", "GE": "Georgia", "GR": "Greece", "HR": "Croatia",
    "HU": "Hungary", "IL": "Israel", "IT": "Italy", "LB": "Lebanon",
    "LU": "Luxembourg", "MD": "Moldova", "MX": "Mexico", "NL": "Netherlands",
    "NZ": "New Zealand", "PT": "Portugal", "RO": "Romania", "SI": "Slovenia",
    "US": "United States", "UY": "Uruguay", "ZA": "South Africa",
}


def clean_display_title(title: str, store: str) -> str:
    t = title.strip()
    if store == "jumbo":
        # Jumbo titles often read "Mount Fishtail - Sauvignon Blanc - 750 ML"
        t = re.sub(r"\s*[-–—]?\s*\b750\s*m?l\b\s*$", "", t, flags=re.I)
        t = re.sub(r"\s*[-–—]?\s*\b75\s*cl\b\s*$", "", t, flags=re.I)
        t = re.sub(r"\s+[-–—]\s+", " ", t)
        t = re.sub(r"\s+", " ", t).strip(" -–—")
    return t


def normalize_country(country: str | None) -> str | None:
    if not country:
        return None
    c = country.strip()
    return ISO_COUNTRIES.get(c.upper(), c)


def compute_multibuy_unit_price(desc: str | None, regular_price: float, min_qty: int) -> float | None:
    if not desc or min_qty < 2 or regular_price <= 0:
        return None
    s = desc.lower()
    m = re.search(r"(\d+)\s*voor\s*€?\s*(\d+(?:[.,]\d+)?)", s)
    if m:
        q, tot = int(m.group(1)), float(m.group(2).replace(",", "."))
        if q >= 2 and tot > 0:
            return round(tot / q, 2)
    m = re.search(r"2e\s*=?\s*(\d+)%\s*korting", s)
    if m:
        return round(regular_price * (2 - int(m.group(1)) / 100.0) / 2.0, 2)
    if "2e halve prijs" in s:
        return round(regular_price * 0.75, 2)
    m = re.search(r"(\d+)\s*\+\s*(\d+)\s*gratis", s)
    if m:
        b, f = int(m.group(1)), int(m.group(2))
        if b + f >= 2:
            return round(regular_price * b / (b + f), 2)
    return None


def main() -> None:
    p = argparse.ArgumentParser(description="Export joined multi-store Albert Wine static JSON")
    p.add_argument("--ah-db", default=DEFAULT_AH_DB, help="Path to ah.sqlite")
    p.add_argument("--vivino-db", default=DEFAULT_VIVINO_DB, help="Path to vivino.sqlite")
    p.add_argument("--extra-matched", action="append", default=[], help="Optional matched JSON files from match_stores.py")
    p.add_argument("--out-dir", required=True, help="Output directory for wines.json and summary.json")
    args = p.parse_args()

    ah_rows = load_ah_wines(args.ah_db)
    matches, wines, obs_map, tastes_map = load_vivino_join_maps(args.vivino_db)

    exported: list[dict[str, Any]] = []
    counts_by_type: dict[str, dict[str, int]] = {}

    today_nl = amsterdam_today()

    for a in ah_rows:
        sku = int(a["id"])
        m = matches.get(sku)
        status = m["match_status"] if m else ("private_label" if a.get("private_label") else "unmatched")
        wid = int(m["vivino_wine_id"]) if (m and m.get("vivino_wine_id")) else None
        vw = wines.get(wid) if wid else None
        vo = obs_map.get(wid) if wid else None
        vt = tastes_map.get(wid) if wid else None

        promo_elig = (a.get("promo_eligibility") or "").upper()
        discount_seg = (a.get("discount_segment") or "").upper()
        discount_desc = a.get("discount_desc")
        min_qty = int(a.get("min_qualifying_qty") or 1)
        bonus_start = a.get("bonus_start_date")
        bonus_end = a.get("bonus_end_date")
        bonus_period = a.get("bonus_period_desc")

        is_card_only = (
            promo_elig in ("GALL_CARD", "CARD_ONLY")
            or discount_seg == "GALL_CUSTOMER_CARD"
            or "kaartkorting" in (discount_desc or "").lower()
        )
        is_online_only = promo_elig == "ONLINE_ONLY" or discount_seg in ("AH_ONLINE_ONLY", "GALL_ONLINE_ONLY")

        price_now = float(a["price_now"]) if a.get("price_now") is not None else None
        price_was = float(a["price_was"]) if a.get("price_was") is not None else None
        if price_now is None:
            continue

        has_price_drop = bool(price_was and price_was > price_now)
        regular_price = round(price_was, 2) if has_price_drop else round(price_now, 2)
        promo_price = round(price_now, 2) if has_price_drop else None

        is_future_bonus = bool(bonus_start and bonus_start > today_nl)
        is_expired_bonus = bool(bonus_end and bonus_end < today_nl)
        is_active_window = not is_future_bonus and not is_expired_bonus
        is_multibuy = min_qty > 1

        open_price = regular_price
        was_price = None
        card_price = None
        is_public_offer = False
        is_online_only_offer = False
        upcoming_bonus = None
        multibuy_desc = None

        if is_future_bonus:
            # Never rank or display next week's "vanaf maandag" price as today's shelf price.
            if promo_price is not None and not is_card_only and not is_multibuy:
                upcoming_bonus = {
                    "price_eur": promo_price,
                    "start_date": bonus_start,
                    "end_date": bonus_end,
                    "online_only": is_online_only,
                    "discount_desc": discount_desc,
                }
        elif is_active_window:
            if is_card_only:
                if promo_price is not None:
                    card_price = promo_price
            elif is_multibuy:
                # Keep 1-bottle shelf price honest; attach multi-buy label separately.
                multibuy_desc = discount_desc
            elif promo_price is not None:
                open_price = promo_price
                was_price = regular_price
                is_public_offer = True
                is_online_only_offer = is_online_only

        vol_ml = parse_volume_ml(a.get("sales_unit_size"))
        is_standard_75cl = bool(vol_ml is not None and 700 <= vol_ml <= 760)
        price_per_75cl = round(open_price * 750.0 / vol_ml, 2) if vol_ml else None

        wtype = infer_wine_type(a.get("category"), a.get("title"), vw["wine_type"] if vw else None)
        taste = classify_taste(vt)
        grapes = []
        if vw and vw.get("grapes_json"):
            try:
                grapes = json.loads(vw["grapes_json"])
            except Exception:
                grapes = []

        multibuy_unit = (
            compute_multibuy_unit_price(multibuy_desc, regular_price, min_qty)
            if multibuy_desc
            else None
        )
        ah_url = f"https://www.ah.nl{a['web_path']}" if a.get("web_path") else None

        rec = {
            "sku": sku,
            "ah_sku": sku,
            "title": a["title"],
            "brand": a.get("brand"),
            "store": "gall" if a.get("shop_type") == "GA" else "ah",
            "private_label": bool(a.get("private_label")),
            "wine_type": wtype,
            "size": a.get("sales_unit_size"),
            "volume_ml": vol_ml,
            "is_standard_75cl": is_standard_75cl,
            "price_eur": open_price,
            "regular_price_eur": regular_price,
            "promo_price_eur": promo_price,
            "price_was_eur": was_price,
            "card_price_eur": card_price,
            "price_per_75cl_eur": price_per_75cl,
            "is_offer": is_public_offer,
            "is_online_only_offer": is_online_only_offer,
            "promo_eligibility": promo_elig or None,
            "is_multibuy": bool(multibuy_desc),
            "min_qualifying_qty": min_qty,
            "multibuy_desc": multibuy_desc,
            "multibuy_effective_unit_eur": multibuy_unit,
            "upcoming_bonus": upcoming_bonus,
            "discount_desc": None if is_card_only else discount_desc,
            "bonus_start_date": bonus_start,
            "bonus_end_date": bonus_end,
            "bonus_period_desc": bonus_period,
            "image_url": a.get("primary_image_url"),
            "product_url": ah_url,
            "ah_url": ah_url,
            "app_only": False,
            "match_status": status,
            "vivino_wine_id": wid,
            "vivino_name": vw.get("full_name") if vw else None,
            "winery": vw.get("winery_name") if vw else None,
            "region": vw.get("region_name") if vw else None,
            "country": vw.get("country_name") if vw else None,
            "grapes": grapes,
            "vivino_url": vw.get("vivino_url") if vw else None,
            "rating": round(float(vo["rating_avg"]), 1) if (vo and vo.get("rating_avg") is not None) else None,
            "ratings_count": vo.get("ratings_count") if vo else None,
            "taste": taste,
        }
        exported.append(rec)

        bucket = counts_by_type.setdefault(
            wtype, {"total": 0, "matched": 0, "matched_75cl_100plus": 0, "private_label": 0, "unmatched": 0, "with_taste": 0}
        )
        bucket["total"] += 1
        if status == "matched" and rec["rating"] is not None:
            bucket["matched"] += 1
            if is_standard_75cl and (rec["ratings_count"] or 0) >= 100:
                bucket["matched_75cl_100plus"] += 1
            if taste["sweetness"] is not None or taste["intensity"] is not None:
                bucket["with_taste"] += 1
        elif status == "private_label":
            bucket["private_label"] += 1
        else:
            bucket["unmatched"] += 1

    # Merge optional extra supermarkets (Dirk, Jumbo, Picnic) from match_stores.py
    counts_by_store: dict[str, int] = {}
    for rec in exported:
        counts_by_store[rec["store"]] = counts_by_store.get(rec["store"], 0) + 1

    for extra_path in args.extra_matched:
        ep = Path(extra_path)
        if not ep.exists():
            continue
        raw_extra = json.loads(ep.read_text(encoding="utf-8"))
        extra_wines = raw_extra["wines"] if isinstance(raw_extra, dict) else raw_extra
        for ew in extra_wines:
            if ew.get("is_alcohol_free") or ew.get("is_multipack"):
                continue
            store = str(ew["store"])
            ssku = str(ew.get("store_sku") or ew["sku"])
            if not ew.get("in_stock", True):
                continue
            wtype = ew.get("wine_type") or "red"
            if wtype not in ("red", "white", "rose", "sparkling", "fortified", "dessert"):
                continue
            wid = int(ew["vivino_wine_id"]) if ew.get("vivino_wine_id") else None
            vw = wines.get(wid) if wid else None
            vt_raw = ew.get("taste") or (tastes_map.get(wid) if wid else None)
            taste = classify_taste(vt_raw)
            grapes = []
            if vw and vw.get("grapes_json"):
                try:
                    grapes = json.loads(vw["grapes_json"])
                except Exception:
                    grapes = []
            rating_val = ew.get("rating")
            rcnt_val = ew.get("ratings_count")
            status = ew.get("match_status") or "unmatched"

            reg = float(ew.get("regular_price_eur") or ew["price_eur"])
            cur = float(ew["price_eur"])
            is_offer = bool(ew.get("is_offer"))
            mb_desc = ew.get("multibuy_desc")
            min_q = int(ew.get("min_qualifying_qty") or 1)
            mb_unit = ew.get("multibuy_effective_unit_eur") or ew.get("multibuy_per_bottle_eur")
            if mb_desc and mb_unit is None:
                mb_unit = compute_multibuy_unit_price(mb_desc, reg, min_q)

            rec = {
                "sku": f"{store}:{ssku}",
                "ah_sku": None,
                "title": clean_display_title(ew["title"], store),
                "brand": ew.get("brand"),
                "store": store,
                "private_label": False,
                "wine_type": wtype,
                "size": ew.get("size"),
                "volume_ml": ew.get("volume_ml"),
                "is_standard_75cl": bool(ew.get("is_standard_75cl")),
                "price_eur": round(cur, 2),
                "regular_price_eur": round(reg, 2),
                "promo_price_eur": round(float(ew["promo_price_eur"]), 2) if ew.get("promo_price_eur") is not None else None,
                "price_was_eur": round(float(ew["price_was_eur"]), 2) if ew.get("price_was_eur") is not None else (round(reg, 2) if is_offer and reg > cur else None),
                "card_price_eur": None,
                "price_per_75cl_eur": ew.get("price_per_75cl_eur"),
                "is_offer": is_offer,
                "is_online_only_offer": bool(ew.get("is_online_only_offer")),
                "promo_eligibility": None,
                "is_multibuy": bool(mb_desc),
                "min_qualifying_qty": min_q,
                "multibuy_desc": mb_desc,
                "multibuy_effective_unit_eur": round(float(mb_unit), 2) if mb_unit is not None else None,
                "upcoming_bonus": ew.get("upcoming_bonus"),
                "discount_desc": ew.get("discount_desc"),
                "bonus_start_date": ew.get("bonus_start_date"),
                "bonus_end_date": ew.get("bonus_end_date"),
                "bonus_period_desc": ew.get("bonus_period_desc"),
                "image_url": ew.get("image_url"),
                "product_url": ew.get("product_url"),
                "ah_url": None,
                "app_only": bool(ew.get("app_only") or ew.get("availability") == "app_only" or store == "picnic"),
                "match_status": status,
                "vivino_wine_id": wid,
                "vivino_name": ew.get("vivino_name") or (vw.get("full_name") if vw else None),
                "winery": ew.get("winery") or (vw.get("winery_name") if vw else None),
                "region": ew.get("region") or (vw.get("region_name") if vw else None),
                "country": normalize_country((vw.get("country_name") if vw else None) or ew.get("country")),
                "grapes": grapes,
                "vivino_url": ew.get("vivino_url") or (vw.get("vivino_url") if vw else None),
                "rating": round(float(rating_val), 1) if rating_val is not None else None,
                "ratings_count": int(rcnt_val) if rcnt_val is not None else None,
                "taste": taste,
            }
            exported.append(rec)
            counts_by_store[store] = counts_by_store.get(store, 0) + 1
            bucket = counts_by_type.setdefault(
                wtype, {"total": 0, "matched": 0, "matched_75cl_100plus": 0, "private_label": 0, "unmatched": 0, "with_taste": 0}
            )
            bucket["total"] += 1
            if status == "matched" and rec["rating"] is not None:
                bucket["matched"] += 1
                if rec["is_standard_75cl"] and (rec["ratings_count"] or 0) >= 100:
                    bucket["matched_75cl_100plus"] += 1
                if taste["sweetness"] is not None or taste["intensity"] is not None:
                    bucket["with_taste"] += 1
            else:
                bucket["unmatched"] += 1

    out_dir = Path(args.out_dir)
    summary = {
        "generated_at": utcnow(),
        "total_active_skus": len(exported),
        "by_store": counts_by_store,
        "by_type": counts_by_type,
    }
    atomic_write_json(out_dir / "wines.json", {"generated_at": summary["generated_at"], "wines": exported})
    atomic_write_json(out_dir / "summary.json", summary)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
