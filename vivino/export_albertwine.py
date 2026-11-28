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
    if any(k in c for k in ("cabernet sauvignon", "cabernet franc", "cabernet ")):
        return "red"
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
    # Collapse spaces around decimal commas/dots (e.g. AH "0, 75 l" -> "0.75 l")
    s = re.sub(r"(\d)\s*[.,]\s*(\d)", r"\1.\2", unit_size.lower().strip())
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
        ml = int(round(val * mult))
        if ml == 75000:
            return 750
        return ml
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


def atomic_write_json(path: Path, payload: Any, *, compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    if compact:
        text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    else:
        text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    tmp.write_text(text, encoding="utf-8")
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


UPPER_ACRONYMS = {"IGP", "DOC", "DOCG", "AOP", "AOC", "DO", "DOCA", "IGT", "BIB", "NV", "VS", "VSOP", "XO", "PX", "LBV", "VDP", "PDO", "PGI", "BRUT", "II", "III", "IV"}
LOWER_WORDS = {"de", "du", "des", "del", "della", "delle", "dei", "da", "di", "la", "le", "les", "el", "los", "las", "van", "der", "den", "en", "et", "y", "e", "a", "au", "aux", "sur", "in", "of", "the", "and"}


def smart_title_case(text: str) -> str:
    letters = [ch for ch in text if ch.isalpha()]
    if len(letters) < 6:
        return text
    upper_ratio = sum(1 for ch in letters if ch.isupper()) / len(letters)
    if upper_ratio < 0.85:
        return text
    words = text.split()
    out = []
    for idx, w in enumerate(words):
        clean = re.sub(r"[^A-Za-z]", "", w).upper()
        if clean in UPPER_ACRONYMS:
            out.append(w.upper() if clean != "DOCA" else "DOCa")
            continue
        low = w.lower()
        if idx > 0 and low in LOWER_WORDS:
            out.append(low)
            continue
        # Handle apostrophes like D'AVOLA or L'ESPRIT
        parts = re.split(r"(['’\-])", low)
        rebuilt = []
        for p in parts:
            if p in ("'", "’", "-") or not p:
                rebuilt.append(p)
            elif p in ("d", "l") and len(parts) > 1:
                rebuilt.append(p)
            else:
                rebuilt.append(p[0].upper() + p[1:])
        out.append("".join(rebuilt))
    return " ".join(out)


def clean_display_title(title: str, store: str) -> str:
    t = title.strip()
    if store == "jumbo":
        # Jumbo titles often read "Mount Fishtail - Sauvignon Blanc - 750 ML"
        t = re.sub(r"\s*[-–—]?\s*\b750\s*m?l\b\s*$", "", t, flags=re.I)
        t = re.sub(r"\s*[-–—]?\s*\b75\s*cl\b\s*$", "", t, flags=re.I)
        t = re.sub(r"\s+[-–—]\s+", " ", t)
        t = re.sub(r"\s+", " ", t).strip(" -–—")
    t = smart_title_case(t)
    return t


def normalize_multibuy_desc(desc: str | None) -> str | None:
    if not desc:
        return None
    s = re.sub(r"\s+", " ", str(desc)).strip()
    if not s or s.upper() == "ACTIE":
        return None
    if re.search(r"2e\s+halve\s+prijs", s, re.I):
        return "2nd half price"
    m_pct = re.search(r"2e\s*=?\s*(\d+)%\s*korting", s, re.I)
    if m_pct:
        return f"2nd {m_pct.group(1)}% off"
    m_for = re.search(r"(\d+)\s*voor\s*€?\s*(\d+(?:[.,]\d+)?)", s, re.I)
    if m_for:
        price = m_for.group(2).replace(",", ".")
        return f"{m_for.group(1)} for €{price}"
    m_plus = re.search(r"(\d+)\s*\+\s*(\d+)\s*gratis", s, re.I)
    if m_plus:
        return f"{m_plus.group(1)}+{m_plus.group(2)} free"
    m_case = re.search(r"per\s+doos\s*€?\s*(\d+(?:[.,]\d+)?)\s*,?-?", s, re.I)
    if m_case:
        return f"€{m_case.group(1).replace(',', '.')} per case"
    m_from = re.search(r"vanaf\s+(\d+)\s+stuks?\s*€?\s*(\d+(?:[.,]\d+)?)", s, re.I)
    if m_from:
        return f"{m_from.group(1)}+ bottles: €{m_from.group(2).replace(',', '.')} each"
    return s


def is_valid_bag_in_box(title: str | None, size: str | None) -> bool:
    hay = f"{title or ''} {size or ''}"
    if re.search(r"\b(gift\s*box|black\s*box|collection\s*case|wooden|kist|cadeau|geschenk|owc)\b", hay, re.I):
        return False
    return bool(re.search(r"\b(bag[\s-]*in[\s-]*box|bib|wijntap|tap|schenkpak|wijnbox)\b", hay, re.I))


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
    p.add_argument("--store-matches-db", default="", help="Optional store_matches.sqlite for shared Vivino taste profiles")
    p.add_argument("--extra-matched", action="append", default=[], help="Optional matched JSON files from match_stores.py")
    p.add_argument("--out-dir", required=True, help="Output directory for wines.json and summary.json")
    args = p.parse_args()

    ah_rows = load_ah_wines(args.ah_db)
    matches, wines, obs_map, tastes_map = load_vivino_join_maps(args.vivino_db)
    if args.store_matches_db and Path(args.store_matches_db).exists():
        sm_conn = sqlite3.connect(f"file:{args.store_matches_db}?mode=ro", uri=True)
        sm_conn.row_factory = sqlite3.Row
        try:
            for r in sm_conn.execute("SELECT * FROM store_vivino_tastes").fetchall():
                wid = int(r["wine_id"])
                if wid not in tastes_map or all(
                    tastes_map[wid].get(k) is None for k in ("intensity", "sweetness", "acidity")
                ):
                    tastes_map[wid] = {
                        "acidity": r["acidity"],
                        "intensity": r["intensity"],
                        "sweetness": r["sweetness"],
                        "tannin": r["tannin"],
                        "fizziness": r["fizziness"],
                    }
        finally:
            sm_conn.close()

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
            "is_multibuy": bool(normalize_multibuy_desc(multibuy_desc)),
            "min_qualifying_qty": min_qty,
            "multibuy_desc": normalize_multibuy_desc(multibuy_desc),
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

    seen_extra: set[tuple[str, str]] = set()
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
            if store == "gall_full":
                store = "gall"
            # Aldi.nl already publishes its live regular shelf; skip stale Hamersma-only review rows.
            prod_url = ew.get("product_url") or ""
            if store == "aldi" and (
                "degrotehamersma.nl" in prod_url.lower() or ew.get("in_online_catalogue") is False
            ):
                continue
            # Lidl NL: keep live weekly flyers + recent (<= 6 months) Hamersma shelf tastings; drop old 2025 ghosts.
            if store == "lidl" and "degrotehamersma.nl" in prod_url.lower():
                tasted = str(ew.get("tasted_date") or "")
                if not tasted or tasted < "2026-05-28":
                    continue
            ssku = str(ew.get("store_sku") or ew["sku"])
            if (store, ssku) in seen_extra:
                continue
            seen_extra.add((store, ssku))
            if not ew.get("in_stock", True):
                continue
            wtype = ew.get("wine_type") or "red"
            if wtype not in ("red", "white", "rose", "sparkling", "fortified", "dessert"):
                continue
            title_clean = clean_display_title(ew["title"], store)
            if re.search(r"\b(kookwijn|fust|keykeg)\b", title_clean, re.I):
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
            elif isinstance(ew.get("grape"), str) and ew.get("grape"):
                grapes = [g.strip() for g in re.split(r"[,/]", ew["grape"]) if g.strip()][:3]
            rating_val = ew.get("rating")
            rcnt_val = ew.get("ratings_count")
            status = ew.get("match_status") or "unmatched"
            viv_name = ew.get("vivino_name") or (vw.get("full_name") if vw else None)
            # Guard known house-brand homonyms & stale false matches from legacy matcher
            tl = title_clean.lower()
            if (
                (store == "dirk" and "neon" in tl and viv_name and "neon-eon" in viv_name.lower())
                or (store == "jumbo" and "lieblich witte wijn" in tl)
                or (store == "dirk" and "vino de casa semi sweet" in tl)
            ):
                status = "unmatched"
                wid = None
                viv_name = None
                rating_val = None
                rcnt_val = None

            reg = float(ew.get("regular_price_eur") or ew["price_eur"])
            cur = float(ew["price_eur"])
            is_offer = bool(ew.get("is_offer"))
            raw_mb_desc = ew.get("multibuy_desc")
            min_q = int(ew.get("min_qualifying_qty") or 1)
            mb_unit = ew.get("multibuy_effective_unit_eur") or ew.get("multibuy_per_bottle_eur")
            if raw_mb_desc and mb_unit is None:
                mb_unit = compute_multibuy_unit_price(raw_mb_desc, reg, min_q)
            mb_desc = normalize_multibuy_desc(raw_mb_desc)
            if not mb_desc:
                mb_unit = None

            rec = {
                "sku": f"{store}:{ssku}",
                "ah_sku": None,
                "title": title_clean,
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
                "card_price_eur": round(float(ew["premium_price_eur"]), 2) if ew.get("premium_price_eur") is not None else None,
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
                "vivino_name": viv_name,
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
    SUPERMARKET_STORES = {
        "ah", "gall", "jumbo", "picnic", "dirk",
        "lidl", "aldi", "plus", "hoogvliet", "dekamarkt", "vomar",
    }

    def _is_chart_eligible_rec(r: dict[str, Any]) -> bool:
        if r.get("match_status") != "matched" or r.get("is_multipack"):
            return False
        if r.get("rating") is None or (r.get("ratings_count") or 0) < 100:
            return False
        if r.get("wine_type") not in ("red", "white", "rose", "sparkling"):
            return False
        if re.search(r"\b(bellini|hugo|spritz|sangria|glühwein|gluhwein|kookwijn|fust|keykeg)\b", r.get("title") or "", re.I):
            return False
        vol = r.get("volume_ml")
        is_box = is_valid_bag_in_box(r.get("title"), r.get("size"))
        return bool(r.get("is_standard_75cl")) or (
            isinstance(vol, (int, float))
            and ((375 <= vol <= 1500) or (1500 < vol <= 3000 and is_box))
        )

    def _norm_price(r: dict[str, Any]) -> float:
        p = float(r.get("price_eur") or 0.0)
        vol = r.get("volume_ml")
        if not r.get("is_standard_75cl") and isinstance(vol, (int, float)) and vol > 0:
            return round(p * 750.0 / float(vol), 2)
        return p

    def _collect_band_skus(pool: list[dict[str, Any]], eps: float = 0.25) -> set[str]:
        ordered = sorted(pool, key=lambda r: (_norm_price(r), -(r.get("rating") or 0.0), -(r.get("ratings_count") or 0)))
        best = -1.0
        keep: set[str] = set()
        for r in ordered:
            rating = float(r.get("rating") or 0.0)
            if rating > best:
                best = rating
            if best - rating <= eps + 1e-9:
                keep.add(str(r["sku"]))
        return keep

    def _select_supermarket_frontier_skus(super_recs: list[dict[str, Any]]) -> set[str]:
        elig = [r for r in super_recs if _is_chart_eligible_rec(r)]
        keep: set[str] = set()
        for wt in ("red", "white", "rose", "sparkling"):
            wt_pool = [r for r in elig if r.get("wine_type") == wt]
            # Overall supermarket frontier + band
            keep |= _collect_band_skus(wt_pool, eps=0.25)
            # Per-store frontier + band so selecting any single supermarket is instant in Tier 1
            for st in SUPERMARKET_STORES:
                st_pool = [r for r in wt_pool if r.get("store") == st]
                if st_pool:
                    keep |= _collect_band_skus(st_pool, eps=0.20)
            # Style filter slices
            if wt == "red":
                slices = [
                    [r for r in wt_pool if (r.get("taste") or {}).get("is_dry") is not False and ((r.get("taste") or {}).get("tannin") or 3.0) < 3.1],
                    [r for r in wt_pool if (r.get("taste") or {}).get("is_dry") is not False and ((r.get("taste") or {}).get("tannin") or 3.0) >= 3.1],
                    [r for r in wt_pool if (r.get("taste") or {}).get("is_dry") is False],
                ]
            elif wt == "white":
                slices = [
                    [r for r in wt_pool if (r.get("taste") or {}).get("is_dry") is not False and ((r.get("taste") or {}).get("intensity") or 3.0) < 3.2],
                    [r for r in wt_pool if (r.get("taste") or {}).get("is_dry") is not False and ((r.get("taste") or {}).get("intensity") or 3.0) >= 3.2],
                    [r for r in wt_pool if (r.get("taste") or {}).get("is_dry") is False],
                ]
            else:
                slices = [
                    [r for r in wt_pool if (r.get("taste") or {}).get("is_dry") is not False],
                    [r for r in wt_pool if (r.get("taste") or {}).get("is_dry") is False],
                ]
            for sl in slices:
                keep |= _collect_band_skus(sl, eps=0.20)
            # Active deals & next-week bonuses always appear in first paint
            for r in wt_pool:
                if r.get("is_offer") or r.get("is_multibuy") or r.get("upcoming_bonus"):
                    keep.add(str(r["sku"]))
        return keep

    super_raw = [r for r in exported if r["store"] in SUPERMARKET_STORES]
    frontier_skus = _select_supermarket_frontier_skus(super_raw)

    compact_frontier = []
    compact_super_rest = []
    compact_extra = []
    store_eligible_counts: dict[str, dict[str, int]] = {}
    extra_eligible_counts: dict[str, dict[str, int]] = {}
    total_matched_eligible = 0

    for rec in exported:
        is_elig = _is_chart_eligible_rec(rec)
        if is_elig:
            total_matched_eligible += 1
            wt = rec["wine_type"]
            st_all = store_eligible_counts.setdefault(wt, {})
            st_all[rec["store"]] = st_all.get(rec["store"], 0) + 1

        c = {k: v for k, v in rec.items() if v is not None and v is not False and v != []}
        # Strip dead/redundant fields to stay well under CloudFront's 10 MB Brotli compression ceiling
        c.pop("ah_url", None)
        c.pop("vivino_url", None)
        if c.get("regular_price_eur") == c.get("price_eur"):
            c.pop("regular_price_eur", None)
        if c.get("min_qualifying_qty") == 1:
            c.pop("min_qualifying_qty", None)
        if "taste" in c and isinstance(c["taste"], dict):
            t = {
                tk: tv
                for tk, tv in c["taste"].items()
                if tv is not None and tk not in ("body_label", "dryness_label")
            }
            if t:
                c["taste"] = t
            else:
                del c["taste"]

        if rec["store"] in SUPERMARKET_STORES:
            if str(rec["sku"]) in frontier_skus:
                compact_frontier.append(c)
            else:
                compact_super_rest.append(c)
        elif is_elig:
            compact_extra.append(c)
            wt = rec["wine_type"]
            st_map = extra_eligible_counts.setdefault(wt, {})
            st_map[rec["store"]] = st_map.get(rec["store"], 0) + 1

    # Deduplicated supermarket eligible counts per wine type so first-paint tab counts never jump
    super_type_keys: dict[str, set[str]] = {wt: set() for wt in ("red", "white", "rose", "sparkling")}
    for r in super_raw:
        if not _is_chart_eligible_rec(r):
            continue
        wt = r["wine_type"]
        wid = r.get("vivino_wine_id")
        dk = f"{wid}:{'75' if r.get('is_standard_75cl') else 'alt'}" if wid else f"sku:{r['sku']}"
        super_type_keys[wt].add(dk)
    summary["supermarket_type_totals"] = {wt: len(ks) for wt, ks in super_type_keys.items()}
    summary["store_eligible_counts"] = store_eligible_counts
    summary["extra_store_counts"] = extra_eligible_counts
    summary["total_matched_eligible"] = total_matched_eligible
    summary["frontier_skus"] = len(compact_frontier)
    summary["supermarket_skus"] = len(compact_frontier) + len(compact_super_rest)
    summary["extra_skus"] = len(compact_extra)

    atomic_write_json(out_dir / "wines-frontier.json", {"generated_at": summary["generated_at"], "wines": compact_frontier}, compact=True)
    atomic_write_json(out_dir / "wines-supermarkets.json", {"generated_at": summary["generated_at"], "wines": compact_super_rest}, compact=True)
    atomic_write_json(out_dir / "wines.json", {"generated_at": summary["generated_at"], "wines": compact_frontier + compact_super_rest}, compact=True)
    atomic_write_json(out_dir / "wines-extra.json", {"generated_at": summary["generated_at"], "wines": compact_extra}, compact=True)
    atomic_write_json(out_dir / "summary.json", summary)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
