# ah (`ahcat`)

Collects the Albert Heijn catalogue into SQLite and exports and serves `ah.jjpcodes.com`.

## Schema & design

- **Protobuf contracts** (`proto/ah/v1/catalog.proto`, `proto/ah/v1/external.proto`) generated via `buf generate` into `gen/ah/v1/`.
- **Insert-only observation store:** `scan`, `fetch`, `spec` (content-addressed zstd-compressed static AH JSON), `payload` (compact volatile state JSON + REST v2 Bonus enrichment), `observation`, and `finish` (`accepted` / `partial` / `failed`). Merging `spec` and `payload` reconstructs the full wire response losslessly. Partial or failed runs never overwrite `product_current`.
- **Pagination-drift rescue:** After each full sweep, previously active SKUs missing from the search sweep are batch-verified directly via `product(id)`.
- **Bonus date enrichment:** AH REST v2 enriches `bonusStartDate`, `bonusEndDate`, `bonusPeriodDescription` (separating Friday `vanaf maandag` previews from active deals), `bonusSegmentId`, and structured `discountLabels`.
- **Separate external history tables:** `external_price_intervals`, `external_offers` and `external_size_changes` hold prices from before this collector, joinable by `sku`: `ahprijsindex.nl` (weekly regular prices, Bonus offers and pack sizes since September 2022), `supermarkt/checkjebon` (MIT, for products `ahprijsindex.nl` lacks), and Common Crawl and the Wayback Machine (before 2022). `external_cpi_monthly` holds CBS food inflation.

## Commands

```sh
go test ./...
go build -o bin/ahcat ./cmd/ahcat
./bin/ahcat sync-all            # nightly: collect the catalogue and new product images
./bin/ahcat backfill --sources cbs-cpi
./bin/ahcat parse-ah-emails -h  # order emails -> TSV, for the private basket
./bin/ahcat export-site -h
./bin/ahcat serve -h
./bin/ahcat status
```

The database is `~/grocery-catalogue/ah.sqlite` unless `--db` says otherwise.
