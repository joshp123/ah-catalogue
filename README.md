# ah-catalogue

Supermarket catalogue collectors and best-value static sites (`albertwine.jjpcodes.com`, `beerculator.jjpcodes.com`, and `ah.jjpcodes.com`).

## Structure

- `ah/` — Go + Protobuf Albert Heijn append-only catalogue collector (`ahcat`)
- `stores/` — Multi-store collectors for NL wine (20 shops), NL beer (9 shops via `beer_sync.py`), and UK beer (8 supermarkets under `stores/uk/` and `stores/uk_aldi_lidl.py`)
- `vivino/` — Vivino wine catalogue collector, store matcher, and `albertwine` tiered frontier exporter
- `untappd/` — Untappd beer collector, store matcher, and `beerculator` NL/UK exporters
- `sites/shared/` — Shared base stylesheet (`base.css`) and band chart (`chart.js`) symlinked into `albertwine` and `beerculator`
- `sites/albertwine/` — Static frontend and unit tests (`test/core.test.mjs`) for `albertwine.jjpcodes.com`
- `sites/beerculator/` — Static frontend for `beerculator.jjpcodes.com`
- `sites/ah/` — Static frontend for `ah.jjpcodes.com`
- `scripts/check_tokens.py` — Automated design-token and copy contract gate for `albertwine` and `beerculator`

## Checks

```sh
python3 scripts/check_tokens.py --site albertwine --site beerculator
node --test sites/albertwine/test/core.test.mjs
```
