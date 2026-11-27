package store

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"google.golang.org/protobuf/proto"
	_ "modernc.org/sqlite"
)

const SchemaSQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 60000;

-- Insert-only primary observation store (zero silent overwrites).
CREATE TABLE IF NOT EXISTS scan (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  scope TEXT NOT NULL,
  query_version TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS fetch (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL REFERENCES scan(id),
  method TEXT NOT NULL,
  locator TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  reported_total INTEGER,
  returned INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  UNIQUE (scan_id, method, locator)
) STRICT;

-- Content-addressed per-SKU protobuf + raw JSON snapshots.
CREATE TABLE IF NOT EXISTS payload (
  rev INTEGER PRIMARY KEY AUTOINCREMENT,
  sku INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  first_observed_at TEXT NOT NULL,
  proto_bytes BLOB NOT NULL,
  raw_json TEXT NOT NULL,
  UNIQUE (sku, content_hash)
) STRICT;

CREATE TABLE IF NOT EXISTS observation (
  fetch_id INTEGER NOT NULL REFERENCES fetch(id),
  pos INTEGER NOT NULL,
  sku INTEGER NOT NULL,
  rev INTEGER REFERENCES payload(rev),
  result TEXT NOT NULL CHECK (result IN ('found','not_found','unknown')),
  PRIMARY KEY (fetch_id, pos),
  CHECK ((result = 'found') = (rev IS NOT NULL))
) STRICT;

CREATE INDEX IF NOT EXISTS idx_observation_sku ON observation (sku, fetch_id);

CREATE TABLE IF NOT EXISTS finish (
  scan_id INTEGER PRIMARY KEY REFERENCES scan(id),
  finished_at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('accepted','partial','failed')),
  unique_skus INTEGER NOT NULL DEFAULT 0,
  new_payloads INTEGER NOT NULL DEFAULT 0,
  verified_missing INTEGER NOT NULL DEFAULT 0,
  reason TEXT
) STRICT;

-- Atomically updated ONLY when a scan reaches outcome='accepted'.
CREATE TABLE IF NOT EXISTS product_current (
  sku INTEGER PRIMARY KEY,
  scan_id INTEGER NOT NULL REFERENCES scan(id),
  rev INTEGER NOT NULL REFERENCES payload(rev),
  hq_id INTEGER,
  gtin TEXT,
  title TEXT NOT NULL,
  brand TEXT,
  category TEXT,
  web_path TEXT,
  shop_type TEXT,
  private_label INTEGER NOT NULL DEFAULT 0,
  is_orderable INTEGER NOT NULL DEFAULT 0,
  is_visible INTEGER NOT NULL DEFAULT 0,
  is_deactivated INTEGER NOT NULL DEFAULT 0,
  online_status TEXT,
  offline_status TEXT,
  availability_label TEXT,
  channel_state TEXT NOT NULL,
  sales_unit_size TEXT,
  unit_basis TEXT,
  net_quantity REAL,
  drained_quantity REAL,
  is_approx_weight INTEGER NOT NULL DEFAULT 0,
  price_now_cents INTEGER NOT NULL DEFAULT 0,
  price_was_cents INTEGER NOT NULL DEFAULT 0,
  ah_unit_desc TEXT,
  ah_unit_price_cents INTEGER NOT NULL DEFAULT 0,
  regular_unit_price_eur REAL,
  promo_unit_price_eur REAL,
  unit_price_quarantined INTEGER NOT NULL DEFAULT 0,
  discount_desc TEXT,
  discount_type TEXT,
  discount_segment TEXT,
  discount_segment_id INTEGER,
  promo_eligibility TEXT,
  min_qualifying_qty INTEGER NOT NULL DEFAULT 0,
  effective_unit_price_cents INTEGER NOT NULL DEFAULT 0,
  bonus_start_date TEXT,
  bonus_end_date TEXT,
  bonus_period_desc TEXT,
  primary_image_id TEXT,
  primary_image_url TEXT,
  summary TEXT,
  highlights_json TEXT,
  ingredients_statement TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
) STRICT;

CREATE INDEX IF NOT EXISTS idx_pc_active_shop ON product_current (active, shop_type, channel_state);
CREATE INDEX IF NOT EXISTS idx_pc_category ON product_current (category);
CREATE INDEX IF NOT EXISTS idx_pc_brand ON product_current (brand);
CREATE INDEX IF NOT EXISTS idx_pc_gtin ON product_current (gtin);

-- Canonical clean view for downstream consumers (vivino, mealplan, sites).
CREATE VIEW IF NOT EXISTS current_products AS
SELECT * FROM product_current;

-- Backwards-compatible view matching the legacy products table column names so
-- vivino_sync.py and mealplan/tools/ah-products/match.py keep reading seamlessly.
CREATE VIEW IF NOT EXISTS products AS
SELECT
  sku AS id,
  hq_id,
  gtin,
  title,
  brand,
  category,
  web_path,
  sales_unit_size,
  summary,
  highlights_json,
  private_label,
  is_deactivated,
  is_orderable,
  is_visible,
  online_status,
  offline_status,
  availability_label,
  shop_type,
  ROUND(price_now_cents / 100.0, 2) AS price_now,
  ROUND(price_was_cents / 100.0, 2) AS price_was,
  ah_unit_desc AS unit_price_desc,
  CASE WHEN ah_unit_price_cents > 0 THEN ROUND(ah_unit_price_cents / 100.0, 2) ELSE NULL END AS unit_price_amount,
  discount_desc,
  discount_type,
  discount_segment,
  primary_image_id,
  primary_image_url,
  ingredients_statement,
  first_seen_at,
  last_seen_at,
  active
FROM product_current;

CREATE TABLE IF NOT EXISTS images (
  image_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  rendition TEXT,
  local_path TEXT,
  content_type TEXT,
  byte_size INTEGER,
  sha256 TEXT,
  http_status INTEGER,
  downloaded_at TEXT,
  last_error TEXT
) STRICT;

-- Preserved legacy 2026-11-25..27 observations from the initial Python prototype.
CREATE TABLE IF NOT EXISTS legacy_ah_price_history (
  id INTEGER PRIMARY KEY,
  sku INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  price_now_cents INTEGER,
  price_was_cents INTEGER,
  discount_desc TEXT,
  promo_labels_json TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_legacy_ph_sku ON legacy_ah_price_history (sku, observed_at);

-- Separate external historical backfill tables (never mixed into primary AH observations).
CREATE TABLE IF NOT EXISTS external_import_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  files_processed INTEGER NOT NULL DEFAULT 0,
  rows_inserted INTEGER NOT NULL DEFAULT 0,
  detail TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS external_price_intervals (
  source TEXT NOT NULL,
  sku INTEGER NOT NULL,
  valid_from TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  price_cents INTEGER NOT NULL,
  pack_size_raw TEXT,
  title TEXT,
  brand TEXT,
  category TEXT,
  may_include_promo INTEGER NOT NULL DEFAULT 0,
  unit_basis TEXT,
  unit_price_eur REAL,
  observations INTEGER NOT NULL DEFAULT 1,
  proto_bytes BLOB NOT NULL,
  PRIMARY KEY (source, sku, valid_from)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_ext_pi_sku_date ON external_price_intervals (sku, valid_from, valid_until);
CREATE INDEX IF NOT EXISTS idx_ext_pi_source ON external_price_intervals (source);

CREATE TABLE IF NOT EXISTS external_offers (
  source TEXT NOT NULL,
  offer_key TEXT NOT NULL,
  sku INTEGER NOT NULL DEFAULT 0,
  valid_from TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  price_cents INTEGER NOT NULL DEFAULT 0,
  price_before_cents INTEGER NOT NULL DEFAULT 0,
  promo_label TEXT,
  title TEXT,
  brand TEXT,
  unit_size TEXT,
  proto_bytes BLOB NOT NULL,
  PRIMARY KEY (source, offer_key, valid_from)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_ext_offers_sku ON external_offers (sku, valid_from);

CREATE TABLE IF NOT EXISTS external_size_changes (
  source TEXT NOT NULL,
  sku INTEGER NOT NULL,
  replacement_sku INTEGER NOT NULL DEFAULT 0,
  changed_date TEXT NOT NULL,
  old_size TEXT NOT NULL,
  new_size TEXT NOT NULL,
  price_at_change_cents INTEGER NOT NULL DEFAULT 0,
  unit_change_pct REAL NOT NULL DEFAULT 0,
  detection_method TEXT NOT NULL,
  title TEXT,
  brand TEXT,
  proto_bytes BLOB NOT NULL,
  PRIMARY KEY (source, sku, changed_date, old_size)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_ext_sc_sku ON external_size_changes (sku, changed_date);

CREATE TABLE IF NOT EXISTS ahprijsindex_fetch_log (
  sku INTEGER PRIMARY KEY,
  fetched_at TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  prices_count INTEGER NOT NULL DEFAULT 0,
  discounts_count INTEGER NOT NULL DEFAULT 0,
  size_changes_count INTEGER NOT NULL DEFAULT 0,
  error TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS external_cpi_monthly (
  table_id TEXT NOT NULL,
  category_code TEXT NOT NULL,
  month TEXT NOT NULL,
  index_value REAL NOT NULL,
  yoy_pct REAL,
  proto_bytes BLOB NOT NULL,
  PRIMARY KEY (table_id, category_code, month)
) STRICT;
`

type Store struct {
	DB *sql.DB
}

func Open(dbPath string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(SchemaSQL); err != nil {
		db.Close()
		return nil, fmt.Errorf("init schema: %w", err)
	}
	return &Store{DB: db}, nil
}

func (s *Store) Close() error {
	return s.DB.Close()
}

func UTCNow() string {
	return time.Now().UTC().Format(time.RFC3339)
}

func (s *Store) StartScan(scope, queryVersion string) (int64, error) {
	res, err := s.DB.Exec(
		`INSERT INTO scan (started_at, scope, query_version) VALUES (?, ?, ?)`,
		UTCNow(), scope, queryVersion,
	)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

type FetchItem struct {
	Pos      int
	SKU      int64
	Result   string // "found", "not_found", "unknown"
	Snapshot *ahv1.ProductSnapshot
	RawJSON  string
}

// RecordFetch commits one fetch, its content-addressed payloads, and its observations in a single transaction.
func (s *Store) RecordFetch(scanID int64, method, locator string, reportedTotal *int, outcome string, items []FetchItem) (newPayloads int, err error) {
	tx, err := s.DB.Begin()
	if err != nil {
		return 0, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	now := UTCNow()
	var rep any
	if reportedTotal != nil {
		rep = *reportedTotal
	}
	res, err := tx.Exec(
		`INSERT INTO fetch (scan_id, method, locator, fetched_at, reported_total, returned, outcome) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		scanID, method, locator, now, rep, len(items), outcome,
	)
	if err != nil {
		return 0, err
	}
	fetchID, err := res.LastInsertId()
	if err != nil {
		return 0, err
	}

	stmtFindPayload, err := tx.Prepare(`SELECT rev FROM payload WHERE sku = ? AND content_hash = ?`)
	if err != nil {
		return 0, err
	}
	defer stmtFindPayload.Close()

	stmtInsPayload, err := tx.Prepare(`INSERT INTO payload (sku, content_hash, first_observed_at, proto_bytes, raw_json) VALUES (?, ?, ?, ?, ?)`)
	if err != nil {
		return 0, err
	}
	defer stmtInsPayload.Close()

	stmtInsObs, err := tx.Prepare(`INSERT INTO observation (fetch_id, pos, sku, rev, result) VALUES (?, ?, ?, ?, ?)`)
	if err != nil {
		return 0, err
	}
	defer stmtInsObs.Close()

	stmtInsImg, err := tx.Prepare(`INSERT INTO images (image_id, url, rendition) VALUES (?, ?, 'large') ON CONFLICT(image_id) DO NOTHING`)
	if err != nil {
		return 0, err
	}
	defer stmtInsImg.Close()

	for _, it := range items {
		if it.Result != "found" {
			if _, err = stmtInsObs.Exec(fetchID, it.Pos, it.SKU, nil, it.Result); err != nil {
				return 0, err
			}
			continue
		}
		pbBytes, mErr := proto.MarshalOptions{Deterministic: true}.Marshal(it.Snapshot)
		if mErr != nil {
			err = fmt.Errorf("marshal proto sku %d: %w", it.SKU, mErr)
			return 0, err
		}
		sum := sha256.Sum256(pbBytes)
		hashHex := hex.EncodeToString(sum[:])

		var rev int64
		qErr := stmtFindPayload.QueryRow(it.SKU, hashHex).Scan(&rev)
		if qErr == sql.ErrNoRows {
			pRes, iErr := stmtInsPayload.Exec(it.SKU, hashHex, now, pbBytes, it.RawJSON)
			if iErr != nil {
				err = iErr
				return 0, err
			}
			rev, err = pRes.LastInsertId()
			if err != nil {
				return 0, err
			}
			newPayloads++
		} else if qErr != nil {
			err = qErr
			return 0, err
		}

		if _, err = stmtInsObs.Exec(fetchID, it.Pos, it.SKU, rev, "found"); err != nil {
			return 0, err
		}
		if it.Snapshot.PrimaryImageId != "" && it.Snapshot.PrimaryImageUrl != "" {
			if _, err = stmtInsImg.Exec(it.Snapshot.PrimaryImageId, it.Snapshot.PrimaryImageUrl); err != nil {
				return 0, err
			}
		}
	}

	if err = tx.Commit(); err != nil {
		return 0, err
	}
	return newPayloads, nil
}

// KnownActiveSKUs returns SKUs currently marked active in product_current,
// falling back to legacy_ah_price_history on the first scan of a migrated DB.
func (s *Store) KnownActiveSKUs() ([]int64, error) {
	rows, err := s.DB.Query(`SELECT sku FROM product_current WHERE active = 1 ORDER BY sku`)
	if err != nil {
		return nil, err
	}
	var out []int64
	for rows.Next() {
		var sku int64
		if err := rows.Scan(&sku); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, sku)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out) > 0 {
		return out, nil
	}
	lRows, err := s.DB.Query(`SELECT DISTINCT sku FROM legacy_ah_price_history ORDER BY sku`)
	if err != nil {
		return nil, err
	}
	defer lRows.Close()
	for lRows.Next() {
		var sku int64
		if err := lRows.Scan(&sku); err != nil {
			return nil, err
		}
		out = append(out, sku)
	}
	return out, lRows.Err()
}

// FinishScan records the terminal scan outcome. When outcome=='accepted', atomically updates product_current.
func (s *Store) FinishScan(scanID int64, outcome string, uniqueSKUs, newPayloads, verifiedMissing int, reason string, accepted map[int64]*ahv1.ProductSnapshot, acceptedRevs map[int64]int64, confirmedNotFound map[int64]bool) error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	now := UTCNow()
	if _, err = tx.Exec(
		`INSERT INTO finish (scan_id, finished_at, outcome, unique_skus, new_payloads, verified_missing, reason) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		scanID, now, outcome, uniqueSKUs, newPayloads, verifiedMissing, reason,
	); err != nil {
		return err
	}

	if outcome == "accepted" {
		// Preserve earliest first_seen_at across legacy & existing product_current rows.
		firstSeen := make(map[int64]string)
		rows, qErr := tx.Query(`SELECT sku, first_seen_at FROM product_current`)
		if qErr != nil {
			err = qErr
			return err
		}
		for rows.Next() {
			var sku int64
			var fs string
			if err = rows.Scan(&sku, &fs); err != nil {
				rows.Close()
				return err
			}
			firstSeen[sku] = fs
		}
		rows.Close()

		// Also check legacy_ah_price_history for earliest observed_at if product_current didn't have it.
		lRows, lErr := tx.Query(`SELECT sku, MIN(observed_at) FROM legacy_ah_price_history GROUP BY sku`)
		if lErr == nil {
			for lRows.Next() {
				var sku int64
				var fs string
				if lRows.Scan(&sku, &fs) == nil {
					if cur, ok := firstSeen[sku]; !ok || fs < cur {
						firstSeen[sku] = fs
					}
				}
			}
			lRows.Close()
		}

		stmtUpsert, pErr := tx.Prepare(`
			INSERT INTO product_current (
				sku, scan_id, rev, hq_id, gtin, title, brand, category, web_path, shop_type,
				private_label, is_orderable, is_visible, is_deactivated, online_status, offline_status,
				availability_label, channel_state, sales_unit_size, unit_basis, net_quantity, drained_quantity,
				is_approx_weight, price_now_cents, price_was_cents, ah_unit_desc, ah_unit_price_cents,
				regular_unit_price_eur, promo_unit_price_eur, unit_price_quarantined,
				discount_desc, discount_type, discount_segment, discount_segment_id, promo_eligibility,
				min_qualifying_qty, effective_unit_price_cents, bonus_start_date, bonus_end_date, bonus_period_desc,
				primary_image_id, primary_image_url, summary, highlights_json, ingredients_statement,
				first_seen_at, last_seen_at, active
			) VALUES (
				?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
				?, ?, ?, ?, ?, ?,
				?, ?, ?, ?, ?, ?,
				?, ?, ?, ?, ?,
				?, ?, ?,
				?, ?, ?, ?, ?,
				?, ?, ?, ?, ?,
				?, ?, ?, ?, ?,
				?, ?, ?
			)
			ON CONFLICT(sku) DO UPDATE SET
				scan_id=excluded.scan_id, rev=excluded.rev, hq_id=excluded.hq_id, gtin=excluded.gtin,
				title=excluded.title, brand=excluded.brand, category=excluded.category, web_path=excluded.web_path,
				shop_type=excluded.shop_type, private_label=excluded.private_label,
				is_orderable=excluded.is_orderable, is_visible=excluded.is_visible, is_deactivated=excluded.is_deactivated,
				online_status=excluded.online_status, offline_status=excluded.offline_status,
				availability_label=excluded.availability_label, channel_state=excluded.channel_state,
				sales_unit_size=excluded.sales_unit_size, unit_basis=excluded.unit_basis,
				net_quantity=excluded.net_quantity, drained_quantity=excluded.drained_quantity,
				is_approx_weight=excluded.is_approx_weight,
				price_now_cents=excluded.price_now_cents, price_was_cents=excluded.price_was_cents,
				ah_unit_desc=excluded.ah_unit_desc, ah_unit_price_cents=excluded.ah_unit_price_cents,
				regular_unit_price_eur=excluded.regular_unit_price_eur, promo_unit_price_eur=excluded.promo_unit_price_eur,
				unit_price_quarantined=excluded.unit_price_quarantined,
				discount_desc=excluded.discount_desc, discount_type=excluded.discount_type,
				discount_segment=excluded.discount_segment, discount_segment_id=excluded.discount_segment_id,
				promo_eligibility=excluded.promo_eligibility, min_qualifying_qty=excluded.min_qualifying_qty,
				effective_unit_price_cents=excluded.effective_unit_price_cents,
				bonus_start_date=excluded.bonus_start_date, bonus_end_date=excluded.bonus_end_date,
				bonus_period_desc=excluded.bonus_period_desc,
				primary_image_id=excluded.primary_image_id, primary_image_url=excluded.primary_image_url,
				summary=excluded.summary, highlights_json=excluded.highlights_json,
				ingredients_statement=excluded.ingredients_statement,
				last_seen_at=excluded.last_seen_at, active=excluded.active
		`)
		if pErr != nil {
			err = pErr
			return err
		}
		defer stmtUpsert.Close()

		for sku, snap := range accepted {
			rev := acceptedRevs[sku]
			fs := firstSeen[sku]
			if fs == "" {
				fs = now
			}
			var gtin, ing string
			if snap.TradeItem != nil {
				gtin = snap.TradeItem.Gtin
				ing = snap.TradeItem.IngredientsStatement
			}
			var isOrderable, isVisible, isDeact int
			var onlineSt, offlineSt, availLbl, chanSt string
			if snap.Availability != nil {
				isOrderable = b2i(snap.Availability.IsOrderable)
				isVisible = b2i(snap.Availability.IsVisible)
				isDeact = b2i(snap.Availability.IsDeactivated)
				onlineSt = strings.TrimPrefix(snap.Availability.OnlineStatus.String(), "AVAILABILITY_STATUS_")
				offlineSt = strings.TrimPrefix(snap.Availability.OfflineStatus.String(), "AVAILABILITY_STATUS_")
				availLbl = snap.Availability.AvailabilityLabel
				chanSt = strings.TrimPrefix(snap.Availability.ChannelState.String(), "CHANNEL_STATE_")
			}
			var salesUnit, unitBasis string
			var netQty, drainedQty any
			var isApprox int
			if snap.Pack != nil {
				salesUnit = snap.Pack.SalesUnitSize
				if snap.Pack.NetQuantity > 0 {
					netQty = snap.Pack.NetQuantity
				}
				if snap.Pack.DrainedQuantity > 0 {
					drainedQty = snap.Pack.DrainedQuantity
				}
				isApprox = b2i(snap.Pack.IsApproximateWeight)
			}
			var nowCents, wasCents, ahUnitCents, minQty, effCents int32
			var ahUnitDesc, discDesc, discType, discSeg, promoElig, bStart, bEnd, bPeriod string
			var discSegID any
			var regUnit, promoUnit any
			var quarantined int
			if snap.Price != nil {
				nowCents = snap.Price.NowCents
				wasCents = snap.Price.WasCents
				ahUnitDesc = snap.Price.AhUnitDesc
				ahUnitCents = snap.Price.AhUnitPriceCents
				if snap.Price.UnitBasis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED {
					unitBasis = strings.TrimPrefix(snap.Price.UnitBasis.String(), "UNIT_BASIS_")
				}
				if snap.Price.RegularUnitPriceEur > 0 {
					regUnit = snap.Price.RegularUnitPriceEur
				}
				if snap.Price.PromoUnitPriceEur > 0 {
					promoUnit = snap.Price.PromoUnitPriceEur
				}
				quarantined = b2i(snap.Price.UnitPriceQuarantined)
				if d := snap.Price.Discount; d != nil {
					discDesc = d.Description
					discType = d.PromotionType
					discSeg = d.SegmentType
					if d.SegmentId != 0 {
						discSegID = d.SegmentId
					}
					if d.Eligibility != ahv1.PromoEligibility_PROMO_ELIGIBILITY_UNSPECIFIED {
						promoElig = strings.TrimPrefix(d.Eligibility.String(), "PROMO_ELIGIBILITY_")
					}
					minQty = d.MinQualifyingQty
					effCents = d.EffectiveUnitPriceCents
					bStart = d.BonusStartDate
					bEnd = d.BonusEndDate
					bPeriod = d.BonusPeriodDescription
				}
			}
			var hlJSON any
			if len(snap.Highlights) > 0 {
				jb, _ := json.Marshal(snap.Highlights)
				hlJSON = string(jb)
			}
			active := 1
			if isDeact == 1 {
				active = 0
			}
			if _, err = stmtUpsert.Exec(
				sku, scanID, rev, nullInt64(snap.HqId), nullStr(gtin), snap.Title, nullStr(snap.Brand),
				nullStr(snap.Category), nullStr(snap.WebPath), nullStr(snap.ShopTypeRaw),
				b2i(snap.PrivateLabel), isOrderable, isVisible, isDeact, nullStr(onlineSt), nullStr(offlineSt),
				nullStr(availLbl), chanSt, nullStr(salesUnit), nullStr(unitBasis), netQty, drainedQty,
				isApprox, nowCents, wasCents, nullStr(ahUnitDesc), ahUnitCents,
				regUnit, promoUnit, quarantined,
				nullStr(discDesc), nullStr(discType), nullStr(discSeg), discSegID, nullStr(promoElig),
				minQty, effCents, nullStr(bStart), nullStr(bEnd), nullStr(bPeriod),
				nullStr(snap.PrimaryImageId), nullStr(snap.PrimaryImageUrl), nullStr(snap.Summary),
				hlJSON, nullStr(ing),
				fs, now, active,
			); err != nil {
				return err
			}
		}

		// Only mark a previously active SKU inactive if direct verification confirmed not_found/deactivated.
		for sku := range confirmedNotFound {
			if _, err = tx.Exec(`UPDATE product_current SET active = 0, channel_state = 'DEACTIVATED' WHERE sku = ?`, sku); err != nil {
				return err
			}
		}
	}

	return tx.Commit()
}

// LatestRevForSKU looks up the latest payload rev written during scanID for sku.
func (s *Store) LatestRevsForScan(scanID int64) (map[int64]int64, error) {
	rows, err := s.DB.Query(`
		SELECT o.sku, o.rev
		FROM observation o
		JOIN fetch f ON f.id = o.fetch_id
		WHERE f.scan_id = ? AND o.result = 'found'
		ORDER BY f.id ASC, o.pos ASC
	`, scanID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[int64]int64)
	for rows.Next() {
		var sku, rev int64
		if err := rows.Scan(&sku, &rev); err != nil {
			return nil, err
		}
		out[sku] = rev
	}
	return out, rows.Err()
}

// MigrateLegacyDB copies existing images (so 22k+ downloaded files are preserved) and legacy price_history
// from the initial Python SQLite database without modifying the old file.
func (s *Store) MigrateLegacyDB(oldDBPath string) (imagesCopied, priceRowsCopied int, err error) {
	oldDB, err := sql.Open("sqlite", oldDBPath+"?mode=ro")
	if err != nil {
		return 0, 0, err
	}
	defer oldDB.Close()

	tx, err := s.DB.Begin()
	if err != nil {
		return 0, 0, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	// Copy images
	imgRows, err := oldDB.Query(`SELECT image_id, url, rendition, local_path, content_type, byte_size, sha256, http_status, downloaded_at, last_error FROM images`)
	if err != nil {
		return 0, 0, fmt.Errorf("read legacy images: %w", err)
	}
	stmtImg, err := tx.Prepare(`
		INSERT INTO images (image_id, url, rendition, local_path, content_type, byte_size, sha256, http_status, downloaded_at, last_error)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(image_id) DO NOTHING
	`)
	if err != nil {
		imgRows.Close()
		return 0, 0, err
	}
	for imgRows.Next() {
		var id, url string
		var rend, lpath, ct, sha, dlAt, lerr sql.NullString
		var bsize, hstatus sql.NullInt64
		if err = imgRows.Scan(&id, &url, &rend, &lpath, &ct, &bsize, &sha, &hstatus, &dlAt, &lerr); err != nil {
			imgRows.Close()
			stmtImg.Close()
			return 0, 0, err
		}
		if _, err = stmtImg.Exec(id, url, rend, lpath, ct, bsize, sha, hstatus, dlAt, lerr); err != nil {
			imgRows.Close()
			stmtImg.Close()
			return 0, 0, err
		}
		imagesCopied++
	}
	imgRows.Close()
	stmtImg.Close()

	// Copy legacy price_history
	phRows, err := oldDB.Query(`SELECT id, product_id, observed_at, price_now, price_was, discount_desc, promo_labels_json FROM price_history`)
	if err != nil {
		return 0, 0, fmt.Errorf("read legacy price_history: %w", err)
	}
	stmtPH, err := tx.Prepare(`
		INSERT INTO legacy_ah_price_history (id, sku, observed_at, price_now_cents, price_was_cents, discount_desc, promo_labels_json)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO NOTHING
	`)
	if err != nil {
		phRows.Close()
		return 0, 0, err
	}
	for phRows.Next() {
		var id, sku int64
		var obsAt string
		var pNow, pWas sql.NullFloat64
		var dDesc, pLbls sql.NullString
		if err = phRows.Scan(&id, &sku, &obsAt, &pNow, &pWas, &dDesc, &pLbls); err != nil {
			phRows.Close()
			stmtPH.Close()
			return 0, 0, err
		}
		var nowC, wasC any
		if pNow.Valid {
			nowC = int64(pNow.Float64*100.0 + 0.5)
		}
		if pWas.Valid {
			wasC = int64(pWas.Float64*100.0 + 0.5)
		}
		if _, err = stmtPH.Exec(id, sku, obsAt, nowC, wasC, dDesc, pLbls); err != nil {
			phRows.Close()
			stmtPH.Close()
			return 0, 0, err
		}
		priceRowsCopied++
	}
	phRows.Close()
	stmtPH.Close()

	if err = tx.Commit(); err != nil {
		return 0, 0, err
	}
	return imagesCopied, priceRowsCopied, nil
}

// ReplaceExternalIntervals atomically replaces all intervals for one external source.
func (s *Store) ReplaceExternalIntervals(source string, intervals []*ahv1.ExternalPriceInterval, filesProcessed int, detail string) (int, error) {
	tx, err := s.DB.Begin()
	if err != nil {
		return 0, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	started := UTCNow()
	if _, err = tx.Exec(`DELETE FROM external_price_intervals WHERE source = ?`, source); err != nil {
		return 0, err
	}
	stmt, err := tx.Prepare(`
		INSERT INTO external_price_intervals (
			source, sku, valid_from, valid_until, price_cents, pack_size_raw,
			title, brand, category, may_include_promo, unit_basis, unit_price_eur, observations, proto_bytes
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(source, sku, valid_from) DO UPDATE SET
			valid_until=excluded.valid_until, price_cents=excluded.price_cents,
			pack_size_raw=excluded.pack_size_raw, title=excluded.title, brand=excluded.brand,
			category=excluded.category, may_include_promo=excluded.may_include_promo,
			unit_basis=excluded.unit_basis, unit_price_eur=excluded.unit_price_eur,
			observations=excluded.observations, proto_bytes=excluded.proto_bytes
	`)
	if err != nil {
		return 0, err
	}
	defer stmt.Close()

	inserted := 0
	for _, iv := range intervals {
		pb, mErr := proto.MarshalOptions{Deterministic: true}.Marshal(iv)
		if mErr != nil {
			err = mErr
			return 0, err
		}
		var basis any
		if iv.UnitBasis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED {
			basis = strings.TrimPrefix(iv.UnitBasis.String(), "UNIT_BASIS_")
		}
		var up any
		if iv.UnitPriceEur > 0 {
			up = iv.UnitPriceEur
		}
		if _, err = stmt.Exec(
			source, iv.Sku, iv.ValidFrom, iv.ValidUntil, iv.PriceCents, nullStr(iv.PackSizeRaw),
			nullStr(iv.Title), nullStr(iv.Brand), nullStr(iv.Category), b2i(iv.MayIncludePromo),
			basis, up, iv.Observations, pb,
		); err != nil {
			return 0, err
		}
		inserted++
	}

	if _, err = tx.Exec(
		`INSERT INTO external_import_run (source, started_at, finished_at, status, files_processed, rows_inserted, detail) VALUES (?, ?, ?, 'ok', ?, ?, ?)`,
		source, started, UTCNow(), filesProcessed, inserted, detail,
	); err != nil {
		return 0, err
	}
	if err = tx.Commit(); err != nil {
		return 0, err
	}
	return inserted, nil
}

// ReplaceExternalOffers atomically replaces all offers for one external source.
func (s *Store) ReplaceExternalOffers(source string, offers []*ahv1.ExternalOffer, filesProcessed int, detail string) (int, error) {
	tx, err := s.DB.Begin()
	if err != nil {
		return 0, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	started := UTCNow()
	if _, err = tx.Exec(`DELETE FROM external_offers WHERE source = ?`, source); err != nil {
		return 0, err
	}
	stmt, err := tx.Prepare(`
		INSERT INTO external_offers (
			source, offer_key, sku, valid_from, valid_until, price_cents, price_before_cents,
			promo_label, title, brand, unit_size, proto_bytes
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(source, offer_key, valid_from) DO UPDATE SET
			valid_until=excluded.valid_until, price_cents=excluded.price_cents,
			price_before_cents=excluded.price_before_cents, promo_label=excluded.promo_label,
			title=excluded.title, brand=excluded.brand, unit_size=excluded.unit_size, proto_bytes=excluded.proto_bytes
	`)
	if err != nil {
		return 0, err
	}
	defer stmt.Close()

	inserted := 0
	for _, of := range offers {
		pb, mErr := proto.MarshalOptions{Deterministic: true}.Marshal(of)
		if mErr != nil {
			err = mErr
			return 0, err
		}
		if _, err = stmt.Exec(
			source, of.OfferKey, of.Sku, of.ValidFrom, of.ValidUntil, of.PriceCents, of.PriceBeforeCents,
			nullStr(of.PromoLabel), nullStr(of.Title), nullStr(of.Brand), nullStr(of.UnitSize), pb,
		); err != nil {
			return 0, err
		}
		inserted++
	}

	if _, err = tx.Exec(
		`INSERT INTO external_import_run (source, started_at, finished_at, status, files_processed, rows_inserted, detail) VALUES (?, ?, ?, 'ok', ?, ?, ?)`,
		source, started, UTCNow(), filesProcessed, inserted, detail,
	); err != nil {
		return 0, err
	}
	if err = tx.Commit(); err != nil {
		return 0, err
	}
	return inserted, nil
}

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func nullInt64(v int64) any {
	if v == 0 {
		return nil
	}
	return v
}

// AhprijsindexResult holds one SKU's parsed ahprijsindex.nl payload for batched transactional writes.
type AhprijsindexResult struct {
	SKU         int64
	HTTPStatus  int
	Error       string
	Intervals   []*ahv1.ExternalPriceInterval
	Offers      []*ahv1.ExternalOffer
	SizeChanges []*ahv1.ExternalSizeChange
}

// PendingAhprijsindexSKUs returns SKUs not yet recorded in ahprijsindex_fetch_log.
// Active SKUs are returned first (ordered by shop_type='AH' first), followed by historical SKUs when includeHistorical is true.
func (s *Store) PendingAhprijsindexSKUs(includeHistorical bool, limit int) ([]int64, error) {
	q := `
		SELECT pc.sku
		FROM product_current pc
		LEFT JOIN ahprijsindex_fetch_log l ON l.sku = pc.sku
		WHERE l.sku IS NULL OR (l.http_status NOT IN (200, 404))
		ORDER BY CASE WHEN pc.shop_type = 'AH' THEN 0 ELSE 1 END, pc.active DESC, pc.sku ASC
	`
	rows, err := s.DB.Query(q)
	if err != nil {
		return nil, err
	}
	seen := make(map[int64]bool)
	var out []int64
	for rows.Next() {
		var sku int64
		if err := rows.Scan(&sku); err != nil {
			rows.Close()
			return nil, err
		}
		seen[sku] = true
		out = append(out, sku)
		if limit > 0 && len(out) >= limit {
			rows.Close()
			return out, nil
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if !includeHistorical {
		return out, nil
	}
	hRows, err := s.DB.Query(`
		SELECT DISTINCT e.sku
		FROM external_price_intervals e
		LEFT JOIN ahprijsindex_fetch_log l ON l.sku = e.sku
		WHERE l.sku IS NULL OR (l.http_status NOT IN (200, 404))
		ORDER BY e.sku ASC
	`)
	if err != nil {
		return nil, err
	}
	defer hRows.Close()
	for hRows.Next() {
		var sku int64
		if err := hRows.Scan(&sku); err != nil {
			return nil, err
		}
		if seen[sku] {
			continue
		}
		seen[sku] = true
		out = append(out, sku)
		if limit > 0 && len(out) >= limit {
			return out, nil
		}
	}
	return out, hRows.Err()
}

// RecordAhprijsindexBatch writes a batch of fetched ahprijsindex.nl SKUs (intervals, offers, size changes, fetch log) in one transaction.
func (s *Store) RecordAhprijsindexBatch(batch []AhprijsindexResult) error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	now := UTCNow()
	stmtLog, err := tx.Prepare(`
		INSERT INTO ahprijsindex_fetch_log (sku, fetched_at, http_status, prices_count, discounts_count, size_changes_count, error)
		VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(sku) DO UPDATE SET
			fetched_at=excluded.fetched_at, http_status=excluded.http_status,
			prices_count=excluded.prices_count, discounts_count=excluded.discounts_count,
			size_changes_count=excluded.size_changes_count, error=excluded.error
	`)
	if err != nil {
		return err
	}
	defer stmtLog.Close()

	stmtDelIv, err := tx.Prepare(`DELETE FROM external_price_intervals WHERE source = 'ahprijsindex_full' AND sku = ?`)
	if err != nil {
		return err
	}
	defer stmtDelIv.Close()

	stmtInsIv, err := tx.Prepare(`
		INSERT INTO external_price_intervals (
			source, sku, valid_from, valid_until, price_cents, pack_size_raw,
			title, brand, category, may_include_promo, unit_basis, unit_price_eur, observations, proto_bytes
		) VALUES ('ahprijsindex_full', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
		ON CONFLICT(source, sku, valid_from) DO UPDATE SET
			valid_until=excluded.valid_until, price_cents=excluded.price_cents,
			pack_size_raw=excluded.pack_size_raw, title=excluded.title, brand=excluded.brand,
			unit_basis=excluded.unit_basis, unit_price_eur=excluded.unit_price_eur,
			observations=excluded.observations, proto_bytes=excluded.proto_bytes
	`)
	if err != nil {
		return err
	}
	defer stmtInsIv.Close()

	stmtDelOff, err := tx.Prepare(`DELETE FROM external_offers WHERE source = 'ahprijsindex_discounts' AND sku = ?`)
	if err != nil {
		return err
	}
	defer stmtDelOff.Close()

	stmtInsOff, err := tx.Prepare(`
		INSERT INTO external_offers (
			source, offer_key, sku, valid_from, valid_until, price_cents, price_before_cents,
			promo_label, title, brand, unit_size, proto_bytes
		) VALUES ('ahprijsindex_discounts', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(source, offer_key, valid_from) DO UPDATE SET
			valid_until=excluded.valid_until, price_cents=excluded.price_cents,
			promo_label=excluded.promo_label, unit_size=excluded.unit_size, proto_bytes=excluded.proto_bytes
	`)
	if err != nil {
		return err
	}
	defer stmtInsOff.Close()

	stmtDelSC, err := tx.Prepare(`DELETE FROM external_size_changes WHERE source = 'ahprijsindex_full' AND sku = ?`)
	if err != nil {
		return err
	}
	defer stmtDelSC.Close()

	stmtInsSC, err := tx.Prepare(`
		INSERT INTO external_size_changes (
			source, sku, replacement_sku, changed_date, old_size, new_size,
			price_at_change_cents, unit_change_pct, detection_method, title, brand, proto_bytes
		) VALUES ('ahprijsindex_full', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(source, sku, changed_date, old_size) DO UPDATE SET
			new_size=excluded.new_size, price_at_change_cents=excluded.price_at_change_cents,
			proto_bytes=excluded.proto_bytes
	`)
	if err != nil {
		return err
	}
	defer stmtInsSC.Close()

	for _, r := range batch {
		if _, err = stmtLog.Exec(r.SKU, now, r.HTTPStatus, len(r.Intervals), len(r.Offers), len(r.SizeChanges), nullStr(r.Error)); err != nil {
			return err
		}
		if r.HTTPStatus != 200 {
			continue
		}
		if _, err = stmtDelIv.Exec(r.SKU); err != nil {
			return err
		}
		for _, iv := range r.Intervals {
			pb, mErr := proto.MarshalOptions{Deterministic: true}.Marshal(iv)
			if mErr != nil {
				err = mErr
				return err
			}
			var basis any
			if iv.UnitBasis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED {
				basis = strings.TrimPrefix(iv.UnitBasis.String(), "UNIT_BASIS_")
			}
			var up any
			if iv.UnitPriceEur > 0 {
				up = iv.UnitPriceEur
			}
			if _, err = stmtInsIv.Exec(
				iv.Sku, iv.ValidFrom, iv.ValidUntil, iv.PriceCents, nullStr(iv.PackSizeRaw),
				nullStr(iv.Title), nullStr(iv.Brand), nullStr(iv.Category), basis, up, iv.Observations, pb,
			); err != nil {
				return err
			}
		}
		if _, err = stmtDelOff.Exec(r.SKU); err != nil {
			return err
		}
		for _, of := range r.Offers {
			pb, mErr := proto.MarshalOptions{Deterministic: true}.Marshal(of)
			if mErr != nil {
				err = mErr
				return err
			}
			if _, err = stmtInsOff.Exec(
				of.OfferKey, of.Sku, of.ValidFrom, of.ValidUntil, of.PriceCents, of.PriceBeforeCents,
				nullStr(of.PromoLabel), nullStr(of.Title), nullStr(of.Brand), nullStr(of.UnitSize), pb,
			); err != nil {
				return err
			}
		}
		if _, err = stmtDelSC.Exec(r.SKU); err != nil {
			return err
		}
		for _, sc := range r.SizeChanges {
			pb, mErr := proto.MarshalOptions{Deterministic: true}.Marshal(sc)
			if mErr != nil {
				err = mErr
				return err
			}
			if _, err = stmtInsSC.Exec(
				sc.Sku, sc.ReplacementSku, sc.ChangedDate, sc.OldSize, sc.NewSize,
				sc.PriceAtChangeCents, sc.UnitChangePct, sc.DetectionMethod, nullStr(sc.Title), nullStr(sc.Brand), pb,
			); err != nil {
				return err
			}
		}
	}

	return tx.Commit()
}

// ReplaceExternalSizeChanges atomically replaces all size-change rows for one external source.
func (s *Store) ReplaceExternalSizeChanges(source string, changes []*ahv1.ExternalSizeChange, filesProcessed int, detail string) (int, error) {
	tx, err := s.DB.Begin()
	if err != nil {
		return 0, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	started := UTCNow()
	if _, err = tx.Exec(`DELETE FROM external_size_changes WHERE source = ?`, source); err != nil {
		return 0, err
	}
	stmt, err := tx.Prepare(`
		INSERT INTO external_size_changes (
			source, sku, replacement_sku, changed_date, old_size, new_size,
			price_at_change_cents, unit_change_pct, detection_method, title, brand, proto_bytes
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(source, sku, changed_date, old_size) DO UPDATE SET
			replacement_sku=excluded.replacement_sku, new_size=excluded.new_size,
			price_at_change_cents=excluded.price_at_change_cents, unit_change_pct=excluded.unit_change_pct,
			detection_method=excluded.detection_method, title=excluded.title, brand=excluded.brand,
			proto_bytes=excluded.proto_bytes
	`)
	if err != nil {
		return 0, err
	}
	defer stmt.Close()

	inserted := 0
	for _, sc := range changes {
		pb, mErr := proto.MarshalOptions{Deterministic: true}.Marshal(sc)
		if mErr != nil {
			err = mErr
			return 0, err
		}
		if _, err = stmt.Exec(
			source, sc.Sku, sc.ReplacementSku, sc.ChangedDate, sc.OldSize, sc.NewSize,
			sc.PriceAtChangeCents, sc.UnitChangePct, sc.DetectionMethod, nullStr(sc.Title), nullStr(sc.Brand), pb,
		); err != nil {
			return 0, err
		}
		inserted++
	}

	if _, err = tx.Exec(
		`INSERT INTO external_import_run (source, started_at, finished_at, status, files_processed, rows_inserted, detail) VALUES (?, ?, ?, 'ok', ?, ?, ?)`,
		source, started, UTCNow(), filesProcessed, inserted, detail,
	); err != nil {
		return 0, err
	}
	if err = tx.Commit(); err != nil {
		return 0, err
	}
	return inserted, nil
}
