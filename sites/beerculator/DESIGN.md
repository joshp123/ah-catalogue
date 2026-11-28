# Beerculator Design Contract

<!-- Written by AI on 2026.11.28 by model gemini-4-neon. -->

Single source of truth for visual tokens, typography, and interaction rules in `sites/beerculator/`.

## Surfaces & Material
- **Shell ground:** Full-bleed deep hop-bottle green (`#132a1c`) with darker pine header (`#0b1c12`) and Albert Heijn Bonus orange accent rule (`#ff7900`).
- **Content surfaces:** Warm beer-label paper cards (`#f6efe2`) framed by dark pine-ink borders (`#0a1810`). Recessed controls use `#ebe2d2`.

## Semantic Colours (One Colour = One Meaning)
- **Active tab accent (`--accent`):** Hop green (`#1b5e38`, tab dot `#3ea86b`) on `Beer`; slate teal (`#225c6e`, tab dot `#58a6bd`) on `0.0`.
- **Bonus deals (`--bonus`):** Vivid Albert Heijn Bonus orange (`#ff7900`). Used exclusively for Bonus dots, `BONUS −X%` / `ONLINE −X%` badges, `Bonus only` filter, and the active style chip on the dark canvas.
- **Selected price window (`--handle`):** Neutral dark pine-ink (`#102418`) for axis handles, range bar, and subtle 6.5% plot backdrop.

## Typography (2 Families Max, 4 Weights Max)
- **Display (`--font-display`):** `Young Serif` (weight `400`, self-hosted `.woff2`) for the `Beerculator` wordmark, beer titles, and drawer title.
- **UI & Data (`--font-sans`):** `Karla` (weights `400`, `500`, `600`, `700`, self-hosted `.woff2`) with `font-variant-numeric: tabular-nums`.
- **No monospace anywhere.**

## Interaction & Mobile Invariants
- Primary axis is **Price per litre (`€/L`)**, labelled directly below the X-axis ticks. On the `Beer` tab only, a quiet inline link lets users switch to `€/unit` without cluttering the header.
- Style chips sit on a single horizontal snap-scrolling rail on mobile (`<= 700px`) with an edge fade so the chart and top beers stay above the fold.
- Chart and table share one `computeViewModel()` result: solid in-range dots equal table rows 1:1.
- Each table column holds one fact; clicking any beer opens the drawer with an aligned comparison table of every AH pack format for that beer.
- Future Monday bonuses stay at today's shelf price with a quiet `€X from Mon` note until midnight Monday Amsterdam time.
