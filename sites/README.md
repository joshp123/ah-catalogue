# Sites layout

`sites/albertwine/` and `sites/beerculator/` share one stylesheet and one chart component from `sites/shared/`.

- **Shared (`sites/shared/`):** `base.css` (layout, component CSS, and non-colour geometry tokens) and `chart.js` (log-price SVG + HiDPI Canvas band chart with options for currency, axis labels, snapping, ticks, and tooltips).
- **Per site (`sites/<site>/`):** `styles/tokens.css` (colours, shadows, and tab-dot theme rules only), `src/core.js`, `src/app.js`, and `index.html`.
- **Wiring:** Each site keeps a committed relative symlink `sites/<site>/shared -> ../shared`, imported as `./shared/base.css` from `index.html` and `../shared/chart.js` from `src/app.js`. S3 `aws s3 sync` follows symlinks; Linux file publishers must dereference with `cp -rL`.
- **Gate:** Run `python3 scripts/check_tokens.py` (default: `albertwine`), `--site <name>`, or `--all`.

Raw steering threads:
- Albert Wine: `thread:mcp:55234e19-6550-4c23-9f75-c4485c2ee56d:bc9c0c73-c1e9-4b1b-834d-93509f54e9c1:0`
- Beerculator: `1b35d244-ba9a-4357-a6cc-85b96b58c507`
