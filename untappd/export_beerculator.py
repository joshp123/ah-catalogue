#!/usr/bin/env python3
"""Export multi-store Dutch beer catalogue x Untappd into atomic static JSON.

Reads:
  - ah.sqlite (or --ah-json)       : Albert Heijn beer/cider catalogue
  - beer_stores.sqlite (optional)  : Dirk, Jumbo, Picnic, Lidl, Aldi, HANOS,
                                     Drankdozijn, BeerRepublic
  - untappd.sqlite (read-only)     : Untappd beers + AH/store verified matches

Groups all in-stock, priced, volume-known packs by canonical Untappd beer ID,
applies active-today Europe/Amsterdam bonus pricing, classifies Untappd styles
into human beer buckets, and atomically writes:
  - beers.json   : multi-store beer catalogue consumed by sites/beerculator/
  - summary.json : coverage counts by store, tab, style group, and promos
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from untappd_sync import DEFAULT_AH_DB, DEFAULT_UNTAPPD_DB, load_ah_beers

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT_DIR = REPO_ROOT / "sites" / "beerculator" / "data"
DEFAULT_STORES_DB = Path.home() / "grocery-catalogue" / "beer_stores.sqlite"


def utcnow() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def amsterdam_today() -> str:
    return datetime.now(ZoneInfo("Europe/Amsterdam")).strftime("%Y-%m-%d")


def infer_pack_dims(sku: dict[str, Any]) -> tuple[int, int | None]:
    pc = sku.get("pack_count") or 1
    uml = sku.get("unit_ml")
    vol_l = float(sku.get("volume_l") or 0)
    if pc == 1 and vol_l >= 5.0:
        if abs(vol_l - 7.92) < 0.05:
            return 24, 330
        if abs(vol_l - 7.2) < 0.05:
            return 24, 300
        if abs(vol_l - 6.0) < 0.05:
            return 24, 250
        if abs(vol_l - 12.0) < 0.05:
            return 24, 500
    if pc == 1 and vol_l >= 1.5 and "pack" in (sku.get("title") or "").lower():
        if abs(vol_l - 3.96) < 0.05:
            return 12, 330
        if abs(vol_l - 3.6) < 0.05:
            return 12, 300
        if abs(vol_l - 3.0) < 0.05:
            return 12, 250
    return pc, uml


def pack_bucket(pack_count: int, vol_l: float) -> str:
    if pack_count >= 12 or vol_l >= 5.0:
        return "crate"
    if pack_count >= 4 or vol_l >= 1.1:
        return "multipack"
    return "single"


def format_pack_label(pc: int, uml: int | None, raw_size: str | None) -> str:
    if pc > 1 and uml:
        return f"{pc} × {uml} ml"
    if uml:
        return f"{uml} ml" if uml < 2000 else f"{uml / 1000:.1f} L"
    return raw_size or ""


def clean_display_name(beer_name: str, brewery_name: str) -> str:
    bn = (beer_name or "").strip()
    br = (brewery_name or "").strip()
    if " / " in bn:
        bn = bn.split(" / ")[0].strip()
    short_br = br
    for prefix in (
        "Brouwerij der Trappisten van ",
        "Abbaye Notre-Dame de ",
        "Bierbrouwerij de ",
        "Bierbrouwerij ",
        "Koninklijke ",
        "Royal ",
        "Brouwerij ",
        "Brasserie ",
        "Abbaye de ",
        "Bières de ",
        "Bayerische Staatsbrauerei ",
        "Delirium - ",
    ):
        if short_br.lower().startswith(prefix.lower()):
            short_br = short_br[len(prefix) :].strip()
    for suffix in ("Bierbrouwerij", "Brewing Company", "Brewing Co.", "Brewery"):
        short_br = short_br.replace(suffix, "").strip()
    bn_l = bn.lower()
    brand_cues = [
        "leffe", "grimbergen", "kasteel", "karmeliet", "rochefort", "la trappe",
        "chimay", "chouffe", "duvel", "delirium", "straffe hendrik", "affligem",
        "heineken", "amstel", "grolsch", "bavaria", "stella artois", "corona",
        "guinness", "pilsner urquell", "weihenstephaner", "vedett", "cornet",
        "paix dieu", "gulden draak", "westmalle", "orval", "brugse zot",
        "warsteiner", "birra moretti", "peroni", "desperados", "somersby",
        "apple bandit", "strongbow", "brouwers", "kwaremont", "omer", "sportzot",
        "texels", "skuumkoppe", "ijwit", "jopen", "lowlander", "uiltje", "frontaal",
        "vandestreek", "alfa", "brand ", "gulpener", "de klok", "8.6", "lander bräu",
        "st. pierre", "grisette", "lindemans", "hoegaarden", "erdinger", "paulaner",
        "franziskaner", "schultenbräu", "kordaat", "ayinger", "benediktiner", "weihenstephan",
        "st.bernardus", "westvleteren", "cantillon", "3 fonteinen", "tilquin",
    ]
    if any(c in bn_l for c in brand_cues) or (short_br and short_br.lower().split()[0] in bn_l):
        return bn
    if short_br and short_br.lower() not in ("aldi nederland", "lidl nederland", "spaten-franziskaner-löwenbräu-gruppe"):
        return f"{short_br} {bn}"
    return bn


def classify_beer(
    style: str | None,
    display_name: str,
    abv: float,
    is_na: bool,
    packs: list[dict[str, Any]],
) -> tuple[str | None, str | None]:
    """Map raw Untappd type_name strings into 9 Beer buckets or 5 0.0 buckets."""
    st = (style or "").strip()
    stl = st.lower()
    nm = display_name.lower()

    if st in ("Non-Alcoholic - Malta", "Non-Alcoholic - Energy Drink", "Root Beer", "Mead - Other"):
        return None, None
    if not any((p.get("volume_l") or 0) > 0 for p in packs):
        return None, None

    if is_na or abv <= 0.55:
        if (
            any(
                stl.startswith(p)
                for p in (
                    "cider",
                    "shandy / radler",
                    "fruit beer",
                    "lambic",
                    "sour",
                    "lager - fruited",
                    "wheat beer - fruited",
                    "non-alcoholic - other",
                )
            )
            or "desperados" in nm
            or "radler" in nm
        ):
            return "na", "radler_fruit"
        if any(stl.startswith(p) for p in ("ipa", "pale ale", "lager - ipl", "non-alcoholic - ipa", "non-alcoholic - pale ale")):
            return "na", "ipa"
        if (stl.startswith("wheat beer") or stl.startswith("non-alcoholic - wheat")) and not stl.startswith("wheat beer - other"):
            return "na", "wit_weizen"
        if any(stl.startswith(p) for p in ("pilsner", "lager", "kellerbier", "non-alcoholic - lager", "non-alcoholic - pilsner")) and "strong" not in stl:
            return "na", "pils_lager"
        return "na", "blond_dark"

    if (
        any(
            stl.startswith(p)
            for p in (
                "cider",
                "shandy / radler",
                "fruit beer",
                "lambic",
                "sour",
                "wild ale",
                "lager - fruited",
                "wheat beer - fruited",
                "pumpkin",
                "spiced / herbed",
                "non-alcoholic - other",
            )
        )
        or "desperados" in nm
    ):
        return "beer", "fruit_radler_cider"
    if any(stl.startswith(p) for p in ("ipa", "pale ale - american", "pale ale - new england", "pale ale - english", "pale ale - other", "lager - ipl")):
        return "beer", "ipa"
    if any(stl.startswith(p) for p in ("bock", "stout", "porter", "black & tan", "schwarzbier")):
        return "beer", "bock_stout"
    if any(
        stl.startswith(p)
        for p in (
            "belgian dubbel",
            "belgian quadrupel",
            "belgian strong dark ale",
            "brown ale",
            "barleywine",
            "winter ale",
            "old / stock ale",
            "scotch ale",
            "strong ale",
        )
    ):
        return "beer", "dubbel_quad"
    if any(stl.startswith(p) for p in ("belgian tripel", "belgian strong golden ale")):
        return "beer", "tripel_strong"
    if any(
        stl.startswith(p)
        for p in (
            "belgian blonde",
            "blonde / golden ale",
            "belgian enkel",
            "historical beer",
            "pale ale - belgian",
            "farmhouse ale",
            "wheat beer - other",
            "red ale",
            "bitter",
            "kölsch",
            "altbier",
            "cream ale",
        )
    ):
        return ("beer", "tripel_strong") if abv >= 7.5 else ("beer", "blond")
    if stl.startswith("wheat beer"):
        return "beer", "wit_weizen"
    if any(stl.startswith(p) for p in ("lager - strong", "malt liquor")):
        return "beer", "strong_lager"
    return "beer", "pils_lager"


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, path)


def export_catalogue(
    ah_skus: list[dict[str, Any]],
    untappd_db: Path,
    out_dir: Path,
    stores_db: Path | None = None,
    min_ratings: int = 50,
) -> dict[str, Any]:
    today_nl = amsterdam_today()
    uconn = sqlite3.connect(f"file:{untappd_db}?mode=ro", uri=True)
    uconn.row_factory = sqlite3.Row
    ah_matches = {int(r["ah_sku"]): dict(r) for r in uconn.execute("SELECT * FROM ah_untappd_matches")}
    ubeers = {int(r["bid"]): dict(r) for r in uconn.execute("SELECT * FROM untappd_beers")}
    store_matches: dict[tuple[str, str], dict[str, Any]] = {}
    has_sm = uconn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='store_untappd_matches'"
    ).fetchone()
    if has_sm:
        for r in uconn.execute("SELECT * FROM store_untappd_matches WHERE match_status='matched' AND bid IS NOT NULL"):
            store_matches[(str(r["store"]), str(r["sku"]))] = dict(r)
    uconn.close()

    by_bid: dict[int, list[dict[str, Any]]] = defaultdict(list)
    store_sku_stats: dict[str, Counter[str]] = defaultdict(Counter)
    promo_stats = Counter()

    # 1. Albert Heijn packs
    for s in ah_skus:
        store_sku_stats["ah"]["total"] += 1
        m = ah_matches.get(int(s["sku"]))
        if not m or m["match_status"] != "matched" or not m["bid"]:
            store_sku_stats["ah"]["unmatched"] += 1
            continue
        bid = int(m["bid"])
        ub = ubeers.get(bid)
        if not ub:
            store_sku_stats["ah"]["unmatched"] += 1
            continue
        vol_l = float(s.get("volume_l") or 0)
        if vol_l <= 0:
            continue

        now_c = int(s["price_now_cents"] or 0)
        was_c = int(s["price_was_cents"] or 0)
        eff_c = int(s["effective_unit_price_cents"] or 0)
        min_qty = int(s.get("min_qualifying_qty") or 1)
        promo_elig = (s.get("promo_eligibility") or "").upper()
        bonus_start = s.get("bonus_start_date")
        bonus_end = s.get("bonus_end_date")
        discount_desc = s.get("discount_desc")

        is_online_only = promo_elig == "ONLINE_ONLY"
        is_future = bool(bonus_start and bonus_start > today_nl)
        is_expired = bool(bonus_end and bonus_end < today_nl)
        is_active_window = not is_future and not is_expired
        is_multibuy = min_qty > 1

        has_drop = was_c > now_c > 0
        regular_eur = round((was_c if has_drop else now_c) / 100.0, 2)
        promo_single_eur = round(now_c / 100.0, 2) if has_drop else None
        multibuy_eff_eur = round(eff_c / 100.0, 2) if (is_multibuy and 0 < eff_c < now_c) else None

        open_eur = regular_eur
        was_eur = None
        is_bonus_today = False
        is_online_offer = False
        upcoming_bonus = None
        multibuy_info = None

        if is_future:
            promo_stats["upcoming_bonus"] += 1
            next_p = multibuy_eff_eur or promo_single_eur
            if next_p and next_p < regular_eur:
                upcoming_bonus = {
                    "price_eur": next_p,
                    "start_date": bonus_start,
                    "end_date": bonus_end,
                    "discount_desc": discount_desc,
                    "min_qty": min_qty if is_multibuy else 1,
                    "online_only": is_online_only,
                }
        elif is_active_window and promo_elig != "NO_SAVING":
            if is_multibuy and multibuy_eff_eur:
                promo_stats["multibuy"] += 1
                open_eur = regular_eur
                multibuy_info = {
                    "effective_eur": multibuy_eff_eur,
                    "min_qty": min_qty,
                    "discount_desc": discount_desc,
                    "online_only": is_online_only,
                }
            elif promo_single_eur is not None:
                open_eur = promo_single_eur
                was_eur = regular_eur
                is_bonus_today = True
                is_online_offer = is_online_only
                promo_stats["today_offer"] += 1

        abv = float(ub["beer_abv"] or 0)
        units = round(vol_l * abv, 3) if abv > 0.55 else 0.0
        eur_per_unit = round(open_eur / units, 3) if units > 0 else None
        eur_per_litre = round(open_eur / vol_l, 2)
        pc, uml = infer_pack_dims(s)
        store_sku_stats["ah"]["matched"] += 1

        by_bid[bid].append(
            {
                "store": "ah",
                "sku": str(s["sku"]),
                "pack_label": format_pack_label(pc, uml, s.get("size")),
                "pack_count": pc,
                "unit_ml": uml,
                "pack_bucket": pack_bucket(pc, vol_l),
                "volume_l": vol_l,
                "price_eur": open_eur,
                "regular_price_eur": regular_eur,
                "price_was_eur": was_eur,
                "is_bonus": is_bonus_today,
                "is_online_only": is_online_offer,
                "bonus_start_date": bonus_start,
                "bonus_end_date": bonus_end,
                "multibuy": multibuy_info,
                "upcoming_bonus": upcoming_bonus,
                "eur_per_litre": eur_per_litre,
                "eur_per_unit": eur_per_unit,
                "url": f"https://www.ah.nl{s['web_path']}" if s.get("web_path") else None,
                "image_url": s.get("image_url"),
                "_is_na_hint": bool(s.get("is_alc_free_hint")),
            }
        )

    # 2. Multi-store packs (Dirk, Jumbo, Picnic, Lidl, Aldi, HANOS, Drankdozijn, BeerRepublic)
    if stores_db and stores_db.exists():
        sconn = sqlite3.connect(f"file:{stores_db}?mode=ro", uri=True)
        sconn.row_factory = sqlite3.Row
        srows = sconn.execute(
            "SELECT * FROM beer_store_products WHERE active = 1 AND in_stock = 1 ORDER BY store, sku"
        ).fetchall()
        sconn.close()

        for r in srows:
            st = str(r["store"])
            sku = str(r["sku"])
            store_sku_stats[st]["total"] += 1
            m = store_matches.get((st, sku))
            if not m or not m["bid"]:
                store_sku_stats[st]["unmatched"] += 1
                continue
            bid = int(m["bid"])
            ub = ubeers.get(bid)
            if not ub:
                store_sku_stats[st]["unmatched"] += 1
                continue
            vol_l = float(r["volume_l"] or 0)
            if vol_l <= 0:
                store_sku_stats[st]["no_volume"] += 1
                continue

            open_eur = round(float(r["price_eur"]), 2)
            regular_eur = round(float(r["regular_price_eur"]), 2)
            was_eur = round(float(r["price_was_eur"]), 2) if r["price_was_eur"] else None
            is_offer = bool(r["is_offer"]) and bool(was_eur and was_eur > open_eur)
            if is_offer:
                promo_stats["today_offer"] += 1

            multibuy_info = None
            if r["is_multibuy"] and r["multibuy_desc"]:
                promo_stats["multibuy"] += 1
                multibuy_info = {
                    "effective_eur": round(float(r["multibuy_effective_unit_eur"]), 2) if r["multibuy_effective_unit_eur"] else None,
                    "min_qty": int(r["min_qualifying_qty"] or 2),
                    "discount_desc": r["multibuy_desc"],
                    "online_only": bool(r["is_online_only"]),
                }

            upcoming_bonus = None
            if r["upcoming_bonus_json"]:
                try:
                    up = json.loads(r["upcoming_bonus_json"])
                    if up and up.get("price_eur") and up.get("start_date") and up["start_date"] > today_nl:
                        promo_stats["upcoming_bonus"] += 1
                        upcoming_bonus = {
                            "price_eur": round(float(up["price_eur"]), 2),
                            "start_date": up["start_date"],
                            "end_date": up.get("end_date"),
                            "discount_desc": up.get("discount_desc"),
                            "min_qty": int(up.get("min_qualifying_qty") or 1),
                            "online_only": bool(r["is_online_only"]),
                        }
                except Exception:
                    pass

            abv = float(ub["beer_abv"] or 0)
            units = round(vol_l * abv, 3) if abv > 0.55 else 0.0
            eur_per_unit = round(open_eur / units, 3) if units > 0 else None
            eur_per_litre = round(open_eur / vol_l, 2)
            pc = int(r["pack_count"] or 1)
            uml = int(r["unit_ml"]) if r["unit_ml"] else None
            store_sku_stats[st]["matched"] += 1

            by_bid[bid].append(
                {
                    "store": st,
                    "sku": sku,
                    "pack_label": format_pack_label(pc, uml, r["size"]),
                    "pack_count": pc,
                    "unit_ml": uml,
                    "pack_bucket": pack_bucket(pc, vol_l),
                    "volume_l": vol_l,
                    "price_eur": open_eur,
                    "regular_price_eur": regular_eur,
                    "price_was_eur": was_eur,
                    "is_bonus": is_offer,
                    "is_online_only": bool(r["is_online_only"]),
                    "bonus_start_date": r["bonus_start_date"],
                    "bonus_end_date": r["bonus_end_date"],
                    "multibuy": multibuy_info,
                    "upcoming_bonus": upcoming_bonus,
                    "eur_per_litre": eur_per_litre,
                    "eur_per_unit": eur_per_unit,
                    "url": r["product_url"],
                    "image_url": r["image_url"],
                    "_is_na_hint": bool(r["is_alcohol_free"]),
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

        # Prefer crisp cross-origin-friendly bottle/can image (skip img.drankdozijn.nl which sets CORP: same-origin)
        img = next((p["image_url"] for p in packs if p.get("image_url") and p["store"] == "ah"), None)
        if not img:
            img = next((p["image_url"] for p in packs if p.get("image_url") and p["store"] != "drankdozijn"), None)
        if not img:
            img = ub.get("beer_label_hd") or ub.get("beer_label")

        stores_present = sorted({p["store"] for p in packs})
        for st in stores_present:
            store_beer_counts[st] += 1
        tab_counts[tab] += 1
        style_counts[f"{tab}:{style_group}"] += 1

        clean_packs = []
        for p in packs:
            cp = {k: v for k, v in p.items() if k not in ("image_url", "_is_na_hint")}
            # Keep ah_url alias for backward compatibility while emitting canonical url
            if p["store"] == "ah":
                cp["ah_url"] = p["url"]
            clean_packs.append(cp)

        beers.append(
            {
                "bid": bid,
                "tab": tab,
                "style_group": style_group,
                "name": ub["beer_name"],
                "brewery": ub["brewery_name"],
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

    generated_at = utcnow()
    summary = {
        "generated_at": generated_at,
        "today_nl": today_nl,
        "published_beers": len(beers),
        "tabs": dict(tab_counts),
        "stores_unique_beers": dict(sorted(store_beer_counts.items())),
        "stores_sku_coverage": {st: dict(c) for st, c in sorted(store_sku_stats.items())},
        "styles": dict(sorted(style_counts.items())),
        "promos": dict(promo_stats),
    }
    payload = {
        "generated_at": generated_at,
        "today_nl": today_nl,
        "beers": beers,
    }
    atomic_write_json(out_dir / "beers.json", payload)
    atomic_write_json(out_dir / "summary.json", summary)
    return summary


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--ah-db", type=Path, default=DEFAULT_AH_DB)
    ap.add_argument("--ah-json", type=Path, default=None, help="Optional pre-extracted ah_beers.json")
    ap.add_argument("--stores-db", type=Path, default=DEFAULT_STORES_DB, help="Path to beer_stores.sqlite")
    ap.add_argument("--untappd-db", type=Path, default=DEFAULT_UNTAPPD_DB)
    ap.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    ap.add_argument("--min-ratings", type=int, default=50)
    args = ap.parse_args()

    ah_skus = json.loads(args.ah_json.read_text(encoding="utf-8"))["skus"] if args.ah_json else load_ah_beers(args.ah_db)
    summary = export_catalogue(
        ah_skus,
        args.untappd_db,
        args.out_dir,
        stores_db=args.stores_db if args.stores_db and args.stores_db.exists() else None,
        min_ratings=args.min_ratings,
    )
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
