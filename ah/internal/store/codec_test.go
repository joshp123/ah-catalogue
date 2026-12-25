package store

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/klauspost/compress/zstd"
	"google.golang.org/protobuf/proto"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
)

func TestSplitAndReconstructLossless(t *testing.T) {
	orig := map[string]any{
		"id":            12345,
		"title":         "AH Biologisch Volle yoghurt",
		"salesUnitSize": "1 l",
		"tradeItem": map[string]any{
			"gtin":        "8710400000001",
			"ingredients": map[string]any{"statement": "Volle melk*, yoghurtculturen."},
		},
		"priceV2": map[string]any{
			"now": map[string]any{"amount": 1.49},
			"was": map[string]any{"amount": 1.89},
			"discount": map[string]any{
				"description": "1 + 1 gratis",
				"segmentType": "AH",
			},
		},
		"availability": map[string]any{
			"isOrderable": true,
			"online":      map[string]any{"status": "FUTURE_CUSTOM_STATUS"},
		},
		"isSponsored":       false,
		"minBestBeforeDays": 7,
		"isDeactivated":     false,
	}
	origBytes, _ := json.Marshal(orig)

	snap := &ahv1.ProductSnapshot{
		Sku:  12345,
		Pack: &ahv1.PackInfo{SalesUnitSize: "1 l"},
		Price: &ahv1.Price{
			NowCents: 149,
			WasCents: 189,
			Discount: &ahv1.Discount{
				Description:            "1 + 1 gratis",
				SegmentType:            "AH",
				BonusStartDate:         "2026-12-22",
				BonusEndDate:           "2026-12-28",
				BonusPeriodDescription: "deze week",
				StructuredLabels: []*ahv1.StructuredDiscountLabel{
					{Code: "DISCOUNT_X_PLUS_Y_FREE", Count: 1, FreeCount: 1},
				},
			},
		},
	}

	_, specZstd, salesUnit, _, stateJSON, err := SplitPayload(string(origBytes), snap)
	if err != nil {
		t.Fatal(err)
	}
	if salesUnit != "1 l" {
		t.Fatalf("salesUnit=%q, want 1 l", salesUnit)
	}

	rebuilt, enrich, err := ReconstructRawJSON(specZstd, stateJSON)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(rebuilt, origBytes) {
		t.Fatalf("reconstructed JSON differs:\ngot:  %s\nwant: %s", rebuilt, origBytes)
	}
	if enrich == nil || enrich.BonusStartDate != "2026-12-22" || enrich.BonusEndDate != "2026-12-28" || len(enrich.StructuredLabels) != 1 {
		t.Fatalf("unexpected enrich: %+v", enrich)
	}

	// Verify priceFromState extracts the exact same regular price and Bonus offer.
	hr, err := priceFromState(stateJSON, salesUnit)
	if err != nil {
		t.Fatal(err)
	}
	// 1+1 gratis on 189 cents = 95 cents effective
	if hr.cents != 189 || hr.size != "1 l" || hr.offerCents != 95 || hr.offerFrom != "2026-12-22" || hr.offerEnd != "2026-12-28" {
		t.Fatalf("unexpected historyRow: %+v", hr)
	}
}

func TestCompactMigratesLegacyDBAndBackupScrubsPaths(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "legacy.sqlite")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	// Build a minimal legacy database with proto_bytes + raw_json in payload and external tables.
	_, err = db.Exec(`
		PRAGMA foreign_keys = ON;
		CREATE TABLE scan (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, scope TEXT NOT NULL, query_version TEXT NOT NULL) STRICT;
		CREATE TABLE fetch (id INTEGER PRIMARY KEY AUTOINCREMENT, scan_id INTEGER NOT NULL REFERENCES scan(id), method TEXT NOT NULL, locator TEXT NOT NULL, fetched_at TEXT NOT NULL, reported_total INTEGER, returned INTEGER NOT NULL, outcome TEXT NOT NULL) STRICT;
		CREATE TABLE payload (rev INTEGER PRIMARY KEY AUTOINCREMENT, sku INTEGER NOT NULL, content_hash TEXT NOT NULL, first_observed_at TEXT NOT NULL, proto_bytes BLOB NOT NULL, raw_json TEXT NOT NULL, UNIQUE (sku, content_hash)) STRICT;
		CREATE TABLE observation (fetch_id INTEGER NOT NULL REFERENCES fetch(id), pos INTEGER NOT NULL, sku INTEGER NOT NULL, rev INTEGER REFERENCES payload(rev), result TEXT NOT NULL, PRIMARY KEY (fetch_id, pos)) STRICT;
		CREATE TABLE finish (scan_id INTEGER PRIMARY KEY REFERENCES scan(id), finished_at TEXT NOT NULL, outcome TEXT NOT NULL, unique_skus INTEGER NOT NULL DEFAULT 0, new_payloads INTEGER NOT NULL DEFAULT 0, verified_missing INTEGER NOT NULL DEFAULT 0, reason TEXT) STRICT;
		CREATE TABLE product_current (
			sku INTEGER PRIMARY KEY, scan_id INTEGER NOT NULL, rev INTEGER NOT NULL REFERENCES payload(rev),
			hq_id INTEGER, gtin TEXT, title TEXT NOT NULL, brand TEXT, category TEXT, web_path TEXT, shop_type TEXT,
			private_label INTEGER NOT NULL DEFAULT 0, is_orderable INTEGER NOT NULL DEFAULT 0, is_visible INTEGER NOT NULL DEFAULT 0,
			is_deactivated INTEGER NOT NULL DEFAULT 0, online_status TEXT, offline_status TEXT, availability_label TEXT,
			channel_state TEXT NOT NULL DEFAULT 'ORDERABLE_ONLINE', sales_unit_size TEXT, unit_basis TEXT, net_quantity REAL,
			drained_quantity REAL, is_approx_weight INTEGER NOT NULL DEFAULT 0, price_now_cents INTEGER, price_was_cents INTEGER,
			ah_unit_desc TEXT, ah_unit_price_cents INTEGER, regular_unit_price_eur REAL, promo_unit_price_eur REAL,
			unit_price_quarantined INTEGER NOT NULL DEFAULT 0, discount_desc TEXT, discount_type TEXT, discount_segment TEXT,
			discount_segment_id INTEGER, promo_eligibility TEXT, min_qualifying_qty INTEGER NOT NULL DEFAULT 1,
			effective_unit_price_cents INTEGER, bonus_start_date TEXT, bonus_end_date TEXT, bonus_period_desc TEXT,
			primary_image_id TEXT, primary_image_url TEXT, summary TEXT, highlights_json TEXT, ingredients_statement TEXT,
			first_seen_at TEXT NOT NULL DEFAULT '2026-12-20', last_seen_at TEXT NOT NULL DEFAULT '2026-12-22', active INTEGER NOT NULL DEFAULT 1
		) STRICT;
		CREATE TABLE price_history (sku INTEGER NOT NULL, first_day TEXT NOT NULL, last_day TEXT NOT NULL, scan_id INTEGER NOT NULL, rev INTEGER NOT NULL, price_cents INTEGER NOT NULL, size TEXT NOT NULL, offer_cents INTEGER NOT NULL, offer_from TEXT NOT NULL, offer_until TEXT NOT NULL, PRIMARY KEY (sku, first_day)) STRICT, WITHOUT ROWID;
		CREATE TABLE images (image_id TEXT PRIMARY KEY, url TEXT NOT NULL, local_path TEXT) STRICT;
		CREATE TABLE external_price_intervals (source TEXT NOT NULL, sku INTEGER NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL, price_cents INTEGER NOT NULL, pack_size_raw TEXT, title TEXT, brand TEXT, category TEXT, may_include_promo INTEGER NOT NULL DEFAULT 0, unit_basis TEXT, unit_price_eur REAL, observations INTEGER NOT NULL DEFAULT 1, proto_bytes BLOB NOT NULL, PRIMARY KEY (source, sku, valid_from)) STRICT;
		CREATE TABLE external_offers (source TEXT NOT NULL, offer_key TEXT NOT NULL, sku INTEGER NOT NULL DEFAULT 0, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL, price_cents INTEGER NOT NULL DEFAULT 0, price_before_cents INTEGER NOT NULL DEFAULT 0, promo_label TEXT, title TEXT, brand TEXT, unit_size TEXT, proto_bytes BLOB NOT NULL, PRIMARY KEY (source, offer_key, valid_from)) STRICT;
		CREATE TABLE external_size_changes (source TEXT NOT NULL, sku INTEGER NOT NULL, replacement_sku INTEGER NOT NULL DEFAULT 0, changed_date TEXT NOT NULL, old_size TEXT NOT NULL, new_size TEXT NOT NULL, price_at_change_cents INTEGER NOT NULL DEFAULT 0, unit_change_pct REAL NOT NULL DEFAULT 0, detection_method TEXT NOT NULL, title TEXT, brand TEXT, proto_bytes BLOB NOT NULL, PRIMARY KEY (source, sku, changed_date, old_size)) STRICT;
		CREATE TABLE external_cpi_monthly (table_id TEXT NOT NULL, category_code TEXT NOT NULL, month TEXT NOT NULL, index_value REAL NOT NULL, yoy_pct REAL, proto_bytes BLOB NOT NULL, PRIMARY KEY (table_id, category_code, month)) STRICT;
	`)
	if err != nil {
		t.Fatal(err)
	}

	raw1 := `{"availability":{"isOrderable":true},"id":1,"priceV2":{"now":{"amount":1.19},"was":{"amount":1.19}},"salesUnitSize":"1 l","title":"AH Melk","tradeItem":{"gtin":"123"}}`
	raw2 := `{"availability":{"isOrderable":true},"id":1,"priceV2":{"now":{"amount":0.99},"was":{"amount":1.19}},"salesUnitSize":"1 l","title":"AH Melk","tradeItem":{"gtin":"123"}}`
	pb1, _ := proto.Marshal(&ahv1.ProductSnapshot{Sku: 1, Pack: &ahv1.PackInfo{SalesUnitSize: "1 l"}, Price: &ahv1.Price{NowCents: 119, WasCents: 119}})
	pb2, _ := proto.Marshal(&ahv1.ProductSnapshot{Sku: 1, Pack: &ahv1.PackInfo{SalesUnitSize: "1 l"}, Price: &ahv1.Price{NowCents: 99, WasCents: 119, Discount: &ahv1.Discount{BonusStartDate: "2026-12-22", BonusEndDate: "2026-12-28"}}})
	// Duplicate proto (different derived field, identical raw+enrichment) to test rev remapping!
	pb1Dup, _ := proto.Marshal(&ahv1.ProductSnapshot{Sku: 1, Pack: &ahv1.PackInfo{SalesUnitSize: "1 l", NetQuantity: 1.0}, Price: &ahv1.Price{NowCents: 119, WasCents: 119}})

	offPB, _ := proto.Marshal(&ahv1.ExternalOffer{OfferKey: "k1", Sku: 1, ValidFrom: "2026-01-01", ValidUntil: "2026-01-07", PriceCents: 99, TieredOffer: []string{"2 voor 1.98", "3 voor 2.70"}})
	piPB, _ := proto.Marshal(&ahv1.ExternalPriceInterval{Sku: 1, ValidFrom: "2026-01-01", ValidUntil: "2026-01-07", PriceCents: 119})
	scPB, _ := proto.Marshal(&ahv1.ExternalSizeChange{Sku: 1, ChangedDate: "2026-01-01", OldSize: "1 l", NewSize: "900 ml"})
	cpiPB, _ := proto.Marshal(&ahv1.ExternalCPIMonth{TableId: "86141NED", CategoryCode: "CPI011000", Month: "2026-01", IndexValue: 105.0})

	_, err = db.Exec(`
		INSERT INTO scan VALUES (1, '2026-12-20T04:00:00Z', 'ah', 'v1'), (2, '2026-12-22T04:00:00Z', 'ah', 'v1');
		INSERT INTO fetch VALUES (1, 1, 'gql_search', 'p0', '2026-12-20T04:00:00Z', 1, 1, 'ok'), (2, 2, 'gql_search', 'p0', '2026-12-22T04:00:00Z', 1, 1, 'ok');
		INSERT INTO finish VALUES (1, '2026-12-20T04:10:00Z', 'accepted', 1, 1, 0, ''), (2, '2026-12-22T04:10:00Z', 'accepted', 1, 1, 0, '');
		INSERT INTO images VALUES ('img1', 'https://static.ah.nl/img1', '/Users/private-user/grocery-catalogue/images/ah/im/img1.jpg');
	`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO payload VALUES (1, 1, 'h1', '2026-12-20', ?, ?), (2, 1, 'h1dup', '2026-12-20', ?, ?), (3, 1, 'h2', '2026-12-22', ?, ?)`, pb1, raw1, pb1Dup, raw1, pb2, raw2); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO observation VALUES (1, 0, 1, 2, 'found'), (2, 0, 1, 3, 'found')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO product_current (sku, scan_id, rev, title) VALUES (1, 2, 3, 'AH Melk')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO external_offers VALUES ('ahprijsindex_discounts', 'k1', 1, '2026-01-01', '2026-01-07', 99, 119, '2 voor 1.98', 'AH Melk', 'AH', '1 l', ?)`, offPB); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO external_price_intervals VALUES ('ahprijsindex_full', 1, '2026-01-01', '2026-01-07', 119, '1 l', 'AH Melk', 'AH', 'Zuivel', 0, 'L', 1.19, 1, ?)`, piPB); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO external_size_changes VALUES ('ahprijsindex_full', 1, 0, '2026-01-01', '1 l', '900 ml', 119, 11.1, 'size_history', 'AH Melk', 'AH', ?)`, scPB); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO external_cpi_monthly VALUES ('86141NED', 'CPI011000', '2026-01', 105.0, 2.1, ?)`, cpiPB); err != nil {
		t.Fatal(err)
	}
	db.Close()

	st, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	stats, err := st.Compact()
	if err != nil {
		t.Fatal(err)
	}
	if stats.AlreadyCompacted || stats.LegacyPayloads != 3 || stats.UniqueSpecs != 1 || stats.UniquePayloads != 2 || stats.RemappedRevs != 1 || stats.TieredOffersKept != 1 {
		t.Fatalf("unexpected compact stats: %+v", stats)
	}

	// Idempotent second call.
	stats2, err := st.Compact()
	if err != nil || !stats2.AlreadyCompacted {
		t.Fatalf("second Compact: stats=%+v err=%v", stats2, err)
	}

	// Check observation remapped rev 2 -> rev 1 and tiered_offer_json preserved.
	var obsRev int64
	if err := st.DB.QueryRow(`SELECT rev FROM observation WHERE fetch_id = 1`).Scan(&obsRev); err != nil || obsRev != 1 {
		t.Fatalf("obs rev=%d err=%v, want 1", obsRev, err)
	}
	var tiered string
	if err := st.DB.QueryRow(`SELECT tiered_offer_json FROM external_offers WHERE offer_key = 'k1'`).Scan(&tiered); err != nil || tiered != `["2 voor 1.98","3 voor 2.70"]` {
		t.Fatalf("tiered_offer_json=%q err=%v", tiered, err)
	}

	// Verify UpdateHistory works on compacted DB and extracts both scans + Bonus dates.
	if err := st.UpdateHistory(); err != nil {
		t.Fatal(err)
	}
	var offerCents int
	var offerFrom string
	if err := st.DB.QueryRow(`SELECT offer_cents, offer_from FROM price_history WHERE sku = 1 AND first_day = '2026-12-22'`).Scan(&offerCents, &offerFrom); err != nil {
		t.Fatal(err)
	}
	if offerCents != 99 || offerFrom != "2026-12-22" {
		t.Fatalf("got offerCents=%d offerFrom=%q, want 99 / 2026-12-22", offerCents, offerFrom)
	}
	st.Close()

	// Verify Backup creates a scrubbed zstd archive with zero local_path leaks.
	zstPath := filepath.Join(dir, "backup.sqlite.zst")
	bStats, err := Backup(dbPath, zstPath)
	if err != nil {
		t.Fatal(err)
	}
	if bStats.PathsScrubbed != 1 || bStats.CompressedBytes <= 0 {
		t.Fatalf("unexpected backup stats: %+v", bStats)
	}
	zstBytes, err := os.ReadFile(zstPath)
	if err != nil {
		t.Fatal(err)
	}
	dec, _ := zstd.NewReader(nil)
	defer dec.Close()
	rawDB, err := dec.DecodeAll(zstBytes, nil)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(rawDB, []byte("private-user")) {
		t.Fatal("scrubbed backup still contains private local_path bytes")
	}
	restoredPath := filepath.Join(dir, "restored.sqlite")
	if err := os.WriteFile(restoredPath, rawDB, 0o600); err != nil {
		t.Fatal(err)
	}
	rdb, err := sql.Open("sqlite", restoredPath)
	if err != nil {
		t.Fatal(err)
	}
	defer rdb.Close()
	var ic string
	if err := rdb.QueryRow(`PRAGMA integrity_check`).Scan(&ic); err != nil || ic != "ok" {
		t.Fatalf("restored integrity_check=%q err=%v", ic, err)
	}
}
