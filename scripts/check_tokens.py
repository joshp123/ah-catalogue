#!/usr/bin/env python3
"""
Automated design-token and copy gate for Albert Wine and Beerculator.

Enforces the closed token contract:
1. `sites/shared/base.css` owns all non-colour geometry tokens in `:root`:
   - 5 font sizes (--text-xs, --text-sm, --text-base, --text-lg, --text-title)
   - 3 box radii (--radius-sm, --radius-md, --radius-lg) + --radius-pill
   - 6 spacing steps (--space-1 .. --space-6)
   - 1 control height (--control-h: 34px desktop, 36px mobile)
   Outside `:root`, `sites/shared/base.css` must contain zero raw font-size px,
   border-radius px, #hex, or rgb()/rgba() literals.
2. Each site's `styles/tokens.css` is the ONLY file allowed to declare raw
   colour/shadow literals (#hex, rgb(), rgba()) and must NOT redeclare geometry
   tokens (--text-*, --radius-*, --space-*, --control-h).
3. Shared and per-site JS/CSS files (`sites/shared/*.js`, `sites/<site>/src/*.js`,
   any extra `sites/<site>/styles/*.css` other than `tokens.css`/`fonts.css`)
   must contain zero raw font-size px, border-radius px, #hex, or rgb()/rgba().
4. Zero middots (`·`) in `sites/shared/` and checked site HTML/CSS/JS files.

Usage:
  python3 scripts/check_tokens.py                   # validates shared + albertwine
  python3 scripts/check_tokens.py --site beerculator
  python3 scripts/check_tokens.py --all
"""

from __future__ import annotations

import argparse
import glob
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITES_DIR = os.path.join(ROOT, "sites")
SHARED_DIR = os.path.join(SITES_DIR, "shared")
BASE_CSS_PATH = os.path.join(SHARED_DIR, "base.css")

EXPECTED_FONT_TOKENS = {
    "--text-xs": "12px",
    "--text-sm": "13.5px",
    "--text-base": "15px",
    "--text-lg": "19px",
    "--text-title": "26px",
}
EXPECTED_RADIUS_TOKENS = {
    "--radius-sm": "4px",
    "--radius-md": "6px",
    "--radius-lg": "10px",
    "--radius-pill": "999px",
}
EXPECTED_SPACE_TOKENS = {
    "--space-1": "4px",
    "--space-2": "8px",
    "--space-3": "12px",
    "--space-4": "16px",
    "--space-5": "20px",
    "--space-6": "24px",
}

RE_COMMENT_BLOCK = re.compile(r"/\*.*?\*/", re.S)
RE_JS_LINE_COMMENT = re.compile(r"(^|[^\:])//.*$", re.M)
RE_RAW_FONT_SIZE = re.compile(r"\bfont-size\s*:\s*\d+(?:\.\d+)?px\b", re.I)
RE_RAW_BORDER_RADIUS = re.compile(r"\bborder-radius\s*:[^;]*\b\d+(?:\.\d+)?px\b", re.I)
RE_RGB = re.compile(r"\brgba?\s*\(", re.I)
# Hex colour literal in CSS value (`:` ... `;`) (not CSS `#id` selectors or `url(#id)`).
RE_CSS_HEX_VALUE = re.compile(
    r":[^;{}]*#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b"
)
RE_GEOMETRY_TOKEN_DECL = re.compile(
    r"(--(?:text|radius|space)-[a-z0-9-]+|--control-h)\s*:", re.I
)


def strip_css_comments(text: str) -> str:
    return RE_COMMENT_BLOCK.sub(lambda m: "\n" * m.group(0).count("\n"), text)


def strip_js_comments(text: str) -> str:
    text = RE_COMMENT_BLOCK.sub(lambda m: "\n" * m.group(0).count("\n"), text)
    return RE_JS_LINE_COMMENT.sub(lambda m: m.group(1), text)


def check_no_middots(path: str, raw_text: str | None = None) -> list[str]:
    errors: list[str] = []
    rel = os.path.relpath(path, ROOT)
    text = raw_text if raw_text is not None else open(path, encoding="utf-8").read()
    for lineno, line in enumerate(text.splitlines(), 1):
        if "·" in line:
            errors.append(f"{rel}:{lineno}: disallowed middot '·' -> {line.strip()}")
    return errors


def check_base_css() -> list[str]:
    errors: list[str] = []
    if not os.path.exists(BASE_CSS_PATH):
        return [f"Missing shared base stylesheet: {BASE_CSS_PATH}"]
    raw_orig = open(BASE_CSS_PATH, encoding="utf-8").read()
    errors.extend(check_no_middots(BASE_CSS_PATH, raw_orig))
    cleaned = strip_css_comments(raw_orig)

    # 1. Verify exact geometry token declarations
    decls = re.findall(r"(--[a-z0-9-]+)\s*:\s*([^;]+);", cleaned, re.I)
    text_tokens: dict[str, str] = {}
    radius_tokens: dict[str, str] = {}
    space_tokens: dict[str, str] = {}
    control_h_values: list[str] = []

    for name, val in decls:
        val = val.strip()
        if name.startswith("--text-"):
            text_tokens[name] = val
        elif name.startswith("--radius-"):
            radius_tokens[name] = val
        elif name.startswith("--space-"):
            space_tokens[name] = val
        elif name == "--control-h":
            control_h_values.append(val)

    if text_tokens != EXPECTED_FONT_TOKENS:
        errors.append(
            f"sites/shared/base.css font-size tokens mismatch: got {text_tokens}, expected {EXPECTED_FONT_TOKENS}"
        )
    if radius_tokens != EXPECTED_RADIUS_TOKENS:
        errors.append(
            f"sites/shared/base.css radius tokens mismatch: got {radius_tokens}, expected {EXPECTED_RADIUS_TOKENS}"
        )
    if space_tokens != EXPECTED_SPACE_TOKENS:
        errors.append(
            f"sites/shared/base.css spacing tokens mismatch: got {space_tokens}, expected {EXPECTED_SPACE_TOKENS}"
        )
    if "34px" not in control_h_values or "36px" not in control_h_values:
        errors.append(
            f"sites/shared/base.css --control-h must declare 34px (desktop) and 36px (mobile), got {control_h_values}"
        )

    # 2. Verify zero raw font-size/border-radius/colour literals across rules
    errors.extend(check_css_file(BASE_CSS_PATH, check_middots=False))
    return errors


def check_site_tokens_file(path: str) -> list[str]:
    errors: list[str] = []
    rel = os.path.relpath(path, ROOT)
    if not os.path.exists(path):
        return [f"Missing tokens file: {rel}"]
    raw_orig = open(path, encoding="utf-8").read()
    errors.extend(check_no_middots(path, raw_orig))
    cleaned = strip_css_comments(raw_orig)
    for lineno, line in enumerate(cleaned.splitlines(), 1):
        m = RE_GEOMETRY_TOKEN_DECL.search(line)
        if m:
            errors.append(
                f"{rel}:{lineno}: geometry token '{m.group(1)}' belongs in sites/shared/base.css -> {line.strip()}"
            )
        if RE_RAW_FONT_SIZE.search(line):
            errors.append(f"{rel}:{lineno}: raw font-size px literal -> {line.strip()}")
        if RE_RAW_BORDER_RADIUS.search(line):
            errors.append(f"{rel}:{lineno}: raw border-radius px literal -> {line.strip()}")
    return errors


def check_css_file(path: str, *, check_middots: bool = True) -> list[str]:
    errors: list[str] = []
    rel = os.path.relpath(path, ROOT)
    raw_orig = open(path, encoding="utf-8").read()
    if check_middots:
        errors.extend(check_no_middots(path, raw_orig))
    cleaned = strip_css_comments(raw_orig)
    for lineno, line in enumerate(cleaned.splitlines(), 1):
        if RE_RAW_FONT_SIZE.search(line):
            errors.append(f"{rel}:{lineno}: raw font-size px literal -> {line.strip()}")
        if RE_RAW_BORDER_RADIUS.search(line):
            errors.append(f"{rel}:{lineno}: raw border-radius px literal -> {line.strip()}")
        if RE_RGB.search(line):
            errors.append(f"{rel}:{lineno}: raw rgb()/rgba() literal -> {line.strip()}")
        line_no_url = re.sub(r"url\([^)]*\)", "", line)
        if RE_CSS_HEX_VALUE.search(line_no_url):
            errors.append(f"{rel}:{lineno}: raw #hex colour literal -> {line.strip()}")
    return errors


def check_js_file(path: str) -> list[str]:
    errors: list[str] = []
    rel = os.path.relpath(path, ROOT)
    raw_orig = open(path, encoding="utf-8").read()
    errors.extend(check_no_middots(path, raw_orig))
    cleaned = strip_js_comments(raw_orig)
    for lineno, line in enumerate(cleaned.splitlines(), 1):
        if RE_RAW_FONT_SIZE.search(line):
            errors.append(f"{rel}:{lineno}: raw font-size px literal -> {line.strip()}")
        if RE_RAW_BORDER_RADIUS.search(line):
            errors.append(f"{rel}:{lineno}: raw border-radius px literal -> {line.strip()}")
        if RE_RGB.search(line):
            errors.append(f"{rel}:{lineno}: raw rgb()/rgba() literal -> {line.strip()}")
        # Allow HTML entity &#39; and SVG url(#bandHatch)
        line_safe = line.replace("&#39;", "").replace("url(#bandHatch)", "")
        for m in re.finditer(
            r"(?:#|%23)([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b",
            line_safe,
        ):
            end = m.end()
            if end < len(line_safe) and line_safe[end] in "-_":
                continue
            errors.append(
                f"{rel}:{lineno}: raw #hex colour literal '{m.group(0)}' -> {line.strip()}"
            )
    return errors


def check_site(site_name: str) -> tuple[list[str], int]:
    errors: list[str] = []
    site_dir = os.path.join(SITES_DIR, site_name)
    if not os.path.isdir(site_dir):
        return [f"Site directory not found: sites/{site_name}"], 0

    shared_link = os.path.join(site_dir, "shared")
    if not os.path.islink(shared_link) or os.path.realpath(shared_link) != os.path.realpath(SHARED_DIR):
        errors.append(
            f"sites/{site_name}/shared must be a symlink to ../shared"
        )

    tokens_path = os.path.join(site_dir, "styles", "tokens.css")
    errors.extend(check_site_tokens_file(tokens_path))

    for css_path in sorted(glob.glob(os.path.join(site_dir, "styles", "*.css"))):
        base = os.path.basename(css_path)
        if base in ("tokens.css", "fonts.css"):
            continue
        errors.extend(check_css_file(css_path))

    index_path = os.path.join(site_dir, "index.html")
    if os.path.exists(index_path):
        errors.extend(check_no_middots(index_path))

    js_files = sorted(glob.glob(os.path.join(site_dir, "src", "*.js")))
    if not js_files:
        errors.append(f"No JS files matched: sites/{site_name}/src/*.js")
    for path in js_files:
        errors.extend(check_js_file(path))

    return errors, len(js_files)


def discover_token_sites() -> list[str]:
    sites: list[str] = []
    for entry in sorted(os.listdir(SITES_DIR)):
        if entry == "shared":
            continue
        if os.path.isfile(os.path.join(SITES_DIR, entry, "styles", "tokens.css")):
            sites.append(entry)
    return sites


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate shared and per-site design token contracts.")
    parser.add_argument(
        "--site",
        action="append",
        dest="sites",
        help="Site directory under sites/ to validate (repeatable). Defaults to albertwine.",
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="Validate every site under sites/ that has styles/tokens.css.",
    )
    args = parser.parse_args(argv)

    if args.all:
        target_sites = discover_token_sites()
    elif args.sites:
        target_sites = args.sites
    else:
        target_sites = ["albertwine"]

    errors: list[str] = []
    errors.extend(check_base_css())

    shared_js_files = sorted(glob.glob(os.path.join(SHARED_DIR, "*.js")))
    if not shared_js_files:
        errors.append("No shared JS files matched: sites/shared/*.js")
    for path in shared_js_files:
        errors.extend(check_js_file(path))

    total_site_js = 0
    for site_name in target_sites:
        site_errors, js_count = check_site(site_name)
        errors.extend(site_errors)
        total_site_js += js_count

    if errors:
        print(f"FAIL: {len(errors)} token/copy contract violation(s):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    sites_label = ", ".join(target_sites)
    print(
        f"OK: Closed token contract verified (sites/shared/base.css + {len(shared_js_files)} shared JS + [{sites_label}] {total_site_js} JS files, 0 violations)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
