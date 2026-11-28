<!-- written by AI on 2026.11.27 by model gemini 4 pro -->
# ah.jjpcodes.com — Design System

## Concept
An honest multi-year price & `€/kg` value workbench for Albert Heijn products. Full-bleed deep Dutch Albert Heijn cobalt canvas (`#062b42` / header `#041d2e`) accented with vivid AH Bonus orange (`#ff7900`), framing crisp cool-tinted shelf-label surfaces (`#f7fafd`).

## Typography
- Display & product titles: `Bricolage Grotesque` (600, 700), self-hosted `.woff2`.
- Body, labels, and tabular figures: `Karla` (400, 500, 600, 700) with `font-variant-numeric: tabular-nums`.
- Zero `Inter`, zero monospace.

## Signal & Math Invariants
- Every `%` delta sits beside its `old → new` anchor under a single shared baseline date named in the column header (`Change vs Nov '25` / `Sep '22` / `2020`).
- Every row multiplies out on screen: `Bought / yr` (`units/yr`) × (`now − then`) = `Bill impact`, and `pack price / gross qty` = `€/kg`.
- Bonus prices sit beside the crossed-out regular price on line 1 (`~~€2.99~~ €1.50`), with the `BONUS` rule on line 2.
- Exception-only badges: only `BONUS`, verified shrinkflation (`420→348 g`), or `≥1.5× shelf floor` (on weight/volume shelves).
- Zero footer caveats or methodology walls.
