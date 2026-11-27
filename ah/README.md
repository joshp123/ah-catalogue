# ah (`ahcat`)

Strongly-typed Go + Protobuf collector, append-only SQLite store, historical backfiller, and coherence checker for the Albert Heijn product catalogue.

## Schema & design

- **Protobuf contracts** (`proto/ah/v1/catalog.proto`, `proto/ah/v1/external.proto`) generated via `buf generate` into `gen/ah/v1/`.
- **Strict API decoding:** `json.Decoder.DisallowUnknownFields()` catches AH GraphQL schema drift immediately.
- **Insert-only observation store:** `scan`, `fetch`, `payload` (content-addressed deterministic protobuf + raw JSON), `observation`, and `finish` (`accepted` / `partial` / `failed`). Partial or failed runs never overwrite `product_current`.
- **Pagination-drift rescue:** After each full sweep, previously active SKUs missing from the search sweep are batch-verified directly via `product(id)`.
- **Bonus date enrichment:** AH REST v2 enriches `bonusStartDate`, `bonusEndDate`, `bonusPeriodDescription` (separating Friday `vanaf maandag` previews from active deals), `bonusSegmentId`, and structured `discountLabels`.
- **Separate external history tables:** `external_price_intervals` and `external_offers` hold lossless run-length-encoded historical records from `data.mealieshopper.nl` (MIT), Zenodo `19220002` (CC-BY-4.0), and `supermarkt/checkjebon` (MIT), joinable by `sku`.

## Commands

```sh
go build -o bin/ahcat ./cmd/ahcat
./bin/ahcat sync-all --db ~/grocery-catalogue/ah.sqlite --images-dir ~/grocery-catalogue/images/ah
./bin/ahcat backfill --db ~/grocery-catalogue/ah.sqlite --sources all
./bin/ahcat status --db ~/grocery-catalogue/ah.sqlite
./bin/ahcat coherence --db ~/grocery-catalogue/ah.sqlite
```
