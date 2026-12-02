<!-- Written by AI on 2026.12.02 by model gemini-4-neon. -->

# AGENTS.md

This repository is public (`github.com/joshp123/ah-catalogue`). Never commit personal data, receipts, credentials, tokens, private paths, private hostnames, or raw transcripts.

## What this repo owns

Three supermarket data products sharing one collector layer and one static frontend design system:

- **Albert Wine** (`albertwine.jjpcodes.com`): `sites/albertwine/`, `vivino/`, and NL wine store collectors in `stores/`.
- **Beerculator** (`beerculator.jjpcodes.com`): `sites/beerculator/`, `untappd/`, and NL + UK beer collectors in `stores/` (`stores/beer_sync.py`, `stores/uk/`, `stores/uk_aldi_lidl.py`).
- **AH Price Tracker** (`ah.jjpcodes.com`): `ah/` (Go + Protobuf `ahcat` CLI and append-only SQLite store) and `sites/ah/`.

## Raw steering sources

Before changing UI, copy, matching, or product behaviour, read Josh's own words directly via `t3_thread_read` rather than relying on summaries:

- Albert Wine: `thread:mcp:55234e19-6550-4c23-9f75-c4485c2ee56d:bc9c0c73-c1e9-4b1b-834d-93509f54e9c1:0`
- Beerculator: `1b35d244-ba9a-4357-a6cc-85b96b58c507`
- AH Price Tracker (`ah.jjpcodes.com`): `thread:mcp:dc501571-e38d-4c52-8d40-649320c28685:cdd66a20-fe6b-47ba-bce0-9fd7d474f615:0`
- Design feedback patterns: `826674b9-bd80-4f6f-b64e-0d6f6a418f73`

## Shared frontend contract

`sites/albertwine/` and `sites/beerculator/` share `sites/shared/base.css` and `sites/shared/chart.js` through committed relative symlinks (`sites/<site>/shared -> ../shared`). See `sites/README.md` for the exact layout.

- Keep all non-colour geometry tokens (`--text-*`, `--radius-*`, `--space-*`, `--control-h`) in `sites/shared/base.css`.
- Keep per-site colours and shadows only in `sites/<site>/styles/tokens.css`.
- Keep middots (`·`) out of `sites/shared/` and site HTML/CSS/JS.
- Linux publishers must dereference symlinks (`cp -rL`); `aws s3 sync` follows symlinks directly.

## Checks

Run before committing or deploying site changes:

```sh
python3 scripts/check_tokens.py --site albertwine --site beerculator
node --test sites/albertwine/test/core.test.mjs
```

Both `sites/albertwine/deploy.sh` and `sites/beerculator/deploy.sh` run `scripts/check_tokens.py` before syncing to S3.

## Publishing and flake pin

Daily scraping and S3/CloudFront publishing for `albertwine.jjpcodes.com` and `beerculator.jjpcodes.com` run from the NixOS publisher module (`albertwine.nix`) in `nixos-config`, which pins this repo as a Nix flake input (`inputs.ah-catalogue`).

After pushing changes to `main` that affect `sites/albertwine/`, `sites/beerculator/`, `sites/shared/`, `stores/`, `vivino/`, `untappd/`, or `ah/`:

1. Update the `ah-catalogue` flake input in `nixos-config` (`nix flake update ah-catalogue`) and deploy the publisher host.
2. Otherwise the next daily publish run overwrites S3 with the older pinned commit.

Infrastructure for the S3 buckets, CloudFront distributions, and DNS lives in `opentofu-infra` (`websites/jjpcodes.com/albertwine-site.tf` and `beerculator-site.tf`).
