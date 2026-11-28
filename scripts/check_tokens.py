#!/usr/bin/env python3
"""
Automated design-token gate for Albert Wine.

Enforces the closed token contract:
1. `sites/albertwine/styles/tokens.css` is the ONLY file allowed to declare raw
   design values, and must define strictly:
   - 5 font sizes (--text-xs, --text-sm, --text-base, --text-lg, --text-title)
   - 3 box radii (--radius-sm, --radius-md, --radius-lg) + --radius-pill
   - 6 spacing steps (--space-1 .. --space-6)
   - 1 control height (--control-h)
2. `sites/albertwine/styles/app.css` and `sites/albertwine/src/*.js` must NOT
   contain:
   - raw `font-size: <N>px`
   - raw `border-radius: ...<N>px`
   - raw `#hex` colour literals
   - raw `rgb(` or `rgba(` colour literals
"""

from __future__ import annotations

import glob
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(ROOT, "sites", "albertwine")
TOKENS_PATH = os.path.join(SITE, "styles", "tokens.css")
APP_CSS_PATH = os.path.join(SITE, "styles", "app.css")
SRC_GLOB = os.path.join(SITE, "src", "*.js")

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
# Hex colour literal in CSS value (`:` ... `;`) or JS string/literal (not CSS `#id` selectors or `url(#id)`).
RE_CSS_HEX_VALUE = re.compile(r":[^;{}]*#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b")
RE_JS_HEX = re.compile(r"['\"`][^'\"`]*#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b[^'\"`]*['\"`]")


def strip_css_comments(text: str) -> str:
    return RE_COMMENT_BLOCK.sub(lambda m: "\n" * m.group(0).count("\n"), text)


def strip_js_comments(text: str) -> str:
    text = RE_COMMENT_BLOCK.sub(lambda m: "\n" * m.group(0).count("\n"), text)
    return RE_JS_LINE_COMMENT.sub(lambda m: m.group(1), text)


def check_tokens_contract() -> list[str]:
    errors: list[str] = []
    if not os.path.exists(TOKENS_PATH):
        return [f"Missing tokens file: {TOKENS_PATH}"]
    raw = strip_css_comments(open(TOKENS_PATH, encoding="utf-8").read())
    decls = re.findall(r"(--[a-z0-9-]+)\s*:\s*([^;]+);", raw, re.I)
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
            f"tokens.css font-size tokens mismatch: got {text_tokens}, expected {EXPECTED_FONT_TOKENS}"
        )
    if radius_tokens != EXPECTED_RADIUS_TOKENS:
        errors.append(
            f"tokens.css radius tokens mismatch: got {radius_tokens}, expected {EXPECTED_RADIUS_TOKENS}"
        )
    if space_tokens != EXPECTED_SPACE_TOKENS:
        errors.append(
            f"tokens.css spacing tokens mismatch: got {space_tokens}, expected {EXPECTED_SPACE_TOKENS}"
        )
    if "34px" not in control_h_values or "36px" not in control_h_values:
        errors.append(
            f"tokens.css --control-h must declare 34px (desktop) and 36px (mobile), got {control_h_values}"
        )
    return errors


def check_css_file(path: str) -> list[str]:
    errors: list[str] = []
    rel = os.path.relpath(path, ROOT)
    cleaned = strip_css_comments(open(path, encoding="utf-8").read())
    for lineno, line in enumerate(cleaned.splitlines(), 1):
        if RE_RAW_FONT_SIZE.search(line):
            errors.append(f"{rel}:{lineno}: raw font-size px literal -> {line.strip()}")
        if RE_RAW_BORDER_RADIUS.search(line):
            errors.append(f"{rel}:{lineno}: raw border-radius px literal -> {line.strip()}")
        if RE_RGB.search(line):
            errors.append(f"{rel}:{lineno}: raw rgb()/rgba() literal -> {line.strip()}")
        # Ignore url(#...) SVG references
        line_no_url = re.sub(r"url\([^)]*\)", "", line)
        if RE_CSS_HEX_VALUE.search(line_no_url):
            errors.append(f"{rel}:{lineno}: raw #hex colour literal -> {line.strip()}")
    return errors


def check_js_file(path: str) -> list[str]:
    errors: list[str] = []
    rel = os.path.relpath(path, ROOT)
    cleaned = strip_js_comments(open(path, encoding="utf-8").read())
    for lineno, line in enumerate(cleaned.splitlines(), 1):
        if RE_RAW_FONT_SIZE.search(line):
            errors.append(f"{rel}:{lineno}: raw font-size px literal -> {line.strip()}")
        if RE_RAW_BORDER_RADIUS.search(line):
            errors.append(f"{rel}:{lineno}: raw border-radius px literal -> {line.strip()}")
        if RE_RGB.search(line):
            errors.append(f"{rel}:{lineno}: raw rgb()/rgba() literal -> {line.strip()}")
        # Allow HTML entity &#39; and SVG url(#bandHatch) and href="#" and CSS #id selectors
        line_safe = (
            line.replace("&#39;", "")
            .replace("url(#bandHatch)", "")
        )
        # Check for hex colour literals (e.g. #fff, #4d0b1d, #ff7900, %234d0b1d)
        for m in re.finditer(r"(?:#|%23)([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b", line_safe):
            # Ignore DOM IDs in querySelector/closest like #deal-group or #store-picker (they have non-hex chars)
            # Only pure hex of length 3, 4, 6, 8 matches here; also ignore if immediately followed by `-` (CSS id like #cab-1)
            end = m.end()
            if end < len(line_safe) and line_safe[end] in "-_":
                continue
            errors.append(f"{rel}:{lineno}: raw #hex colour literal '{m.group(0)}' -> {line.strip()}")
    return errors


def main() -> int:
    errors: list[str] = []
    errors.extend(check_tokens_contract())
    if os.path.exists(APP_CSS_PATH):
        errors.extend(check_css_file(APP_CSS_PATH))
    else:
        errors.append(f"Missing CSS file: {APP_CSS_PATH}")

    js_files = sorted(glob.glob(SRC_GLOB))
    if not js_files:
        errors.append(f"No JS files matched: {SRC_GLOB}")
    for path in js_files:
        errors.extend(check_js_file(path))

    if errors:
        print(f"FAIL: {len(errors)} token contract violation(s):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        f"OK: Closed token contract verified (tokens.css + app.css + {len(js_files)} JS files, 0 violations)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
