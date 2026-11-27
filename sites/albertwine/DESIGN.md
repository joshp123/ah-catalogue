# Albert Wine Design Contract

<!-- Written by AI on 2026.11.27 by model gemini-4-neon. -->

Single source of truth for visual tokens, typography, and interaction rules in `sites/albertwine/`.

## Surfaces & Material
- **Shell ground:** Full-bleed deep burgundy (`#4d0b1d`) with deeper burgundy header (`#340713`) and Albert Heijn Bonus orange accent rule (`#ff7900`). Never a sterile white canvas, never generic corporate grey.
- **Content surfaces:** Warm wine-label paper cards (`#f6efe2`) framed by dark wine-ink borders (`#25060e`). Recessed controls inside cards use `#ebe2d2`.

## Semantic Colours (One Colour = One Meaning)
- **Active wine type (`--wine`):** Shifts cleanly when changing colour tabs, updating the chart frontier, hatched value band, in-range dots, rating stars, and buy links:
  - Red: `#8a0e28` (tab dot `#c92444`)
  - White: `#946100` (tab dot `#e0ac2b`)
  - Rosé: `#b8224e` (tab dot `#e34f77`)
  - Sparkling: `#7a5916` (tab dot `#cfb16e`)
- **Bonus deals (`--bonus`):** Vivid Albert Heijn Bonus orange (`#ff7900`). Used exclusively for Bonus dots on the chart, `BONUS -X%` badges, and the `Bonus only` filter (plus active outer style chip on the burgundy canvas).
- **Selected price window (`--handle`):** Neutral dark wine-ink (`#2b0610`) for axis handles, range bar, and subtle 6.5% plot backdrop.
- **No pastel fills:** The 0.15★ best-value band uses a crisp diagonal hatch pattern (`#bandHatch`) beneath a solid 2.2px frontier line, never a washed-out pastel block.

## Typography (2 Families Max, 4 Weights Max)
- **Display (`--font-display`):** `Young Serif` (weight `400`, self-hosted `.woff2`) for the `Albert Wine` wordmark, bottle titles, and drawer title.
- **UI & Data (`--font-sans`):** `Karla` (weights `400`, `500`, `600`, `700`, self-hosted `.woff2`) with `font-variant-numeric: tabular-nums` for all controls, labels, ratings, and prices.
- **No monospace anywhere.**

## Radii & Spacing
- Cards: `10px` (`--radius-lg`).
- Controls, chips, inputs, badges: `6px` (`--radius-md`) or `4px` (`--radius-sm`).
- Base spacing step: `4px` (`--space-1` through `--space-6`).

## Interaction Invariants
- Chart and table always share one derived `computeViewModel()` result: solid in-range dots equal table rows 1:1.
- Default table sort inside the chosen budget is **Vivino rating descending, then lowest price** (`Vivino` and `Price` headers toggle sort).
- Dragging chart handles or brushing across the plot updates SVG attributes in-place without tearing down DOM pointer capture.
- No footer disclaimers or CYA caveats.
