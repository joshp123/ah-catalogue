package store

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sync"

	"github.com/klauspost/compress/zstd"
	"google.golang.org/protobuf/proto"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/pack"
)

// volatileKeys are the per-scan AH GraphQL fields separated from static product specs
// so weekly price/Bonus/availability changes do not duplicate ingredients, nutrition, or images.
var volatileKeys = map[string]bool{
	"priceV2":           true,
	"availability":      true,
	"isSponsored":       true,
	"minBestBeforeDays": true,
	"isDeactivated":     true,
}

var (
	zstdEncOnce sync.Once
	zstdEnc     *zstd.Encoder
	zstdDecOnce sync.Once
	zstdDec     *zstd.Decoder
)

func getZstdEncoder() *zstd.Encoder {
	zstdEncOnce.Do(func() {
		enc, err := zstd.NewWriter(nil, zstd.WithEncoderLevel(zstd.SpeedDefault))
		if err != nil {
			panic(err)
		}
		zstdEnc = enc
	})
	return zstdEnc
}

func getZstdDecoder() *zstd.Decoder {
	zstdDecOnce.Do(func() {
		dec, err := zstd.NewReader(nil)
		if err != nil {
			panic(err)
		}
		zstdDec = dec
	})
	return zstdDec
}

// BonusEnrichJSON stores the exact AH REST v2 Bonus fields merged into a scan snapshot.
type BonusEnrichJSON struct {
	BonusStartDate         string                    `json:"bonusStartDate,omitempty"`
	BonusEndDate           string                    `json:"bonusEndDate,omitempty"`
	BonusPeriodDescription string                    `json:"bonusPeriodDescription,omitempty"`
	BonusSegmentID         int64                     `json:"bonusSegmentId,omitempty"`
	StructuredLabels       []StructuredLabelJSON     `json:"structuredLabels,omitempty"`
}

type StructuredLabelJSON struct {
	Code               string  `json:"code,omitempty"`
	DefaultDescription string  `json:"defaultDescription,omitempty"`
	Count              int32   `json:"count,omitempty"`
	FreeCount          int32   `json:"freeCount,omitempty"`
	PriceCents         int32   `json:"priceCents,omitempty"`
	Percentage         float64 `json:"percentage,omitempty"`
	Unit               string  `json:"unit,omitempty"`
}

func bonusEnrichFromSnapshot(snap *ahv1.ProductSnapshot) *BonusEnrichJSON {
	d := snap.GetPrice().GetDiscount()
	if d == nil {
		return nil
	}
	if d.BonusStartDate == "" && d.BonusEndDate == "" && d.BonusPeriodDescription == "" && len(d.StructuredLabels) == 0 {
		return nil
	}
	out := &BonusEnrichJSON{
		BonusStartDate:         d.BonusStartDate,
		BonusEndDate:           d.BonusEndDate,
		BonusPeriodDescription: d.BonusPeriodDescription,
		BonusSegmentID:         d.SegmentId,
	}
	for _, sl := range d.StructuredLabels {
		out.StructuredLabels = append(out.StructuredLabels, StructuredLabelJSON{
			Code:               sl.Code,
			DefaultDescription: sl.DefaultDescription,
			Count:              sl.Count,
			FreeCount:          sl.FreeCount,
			PriceCents:         sl.PriceCents,
			Percentage:         sl.Percentage,
			Unit:               sl.Unit,
		})
	}
	return out
}

// SplitPayload splits a raw AH GraphQL JSON object + snapshot enrichment into:
// - a content-addressed zstd-compressed static spec JSON blob, and
// - a compact plain JSON state string (volatile GraphQL fields + REST v2 Bonus enrichment).
// Merging both back reproduces the exact original GraphQL JSON + enrichment losslessly.
func SplitPayload(rawJSON string, snap *ahv1.ProductSnapshot) (specHash string, specZstd []byte, salesUnitSize string, stateHash string, stateJSON string, err error) {
	var top map[string]json.RawMessage
	if err := json.Unmarshal([]byte(rawJSON), &top); err != nil {
		return "", nil, "", "", "", fmt.Errorf("parse raw_json: %w", err)
	}
	specMap := make(map[string]json.RawMessage, len(top))
	stateMap := make(map[string]json.RawMessage, len(volatileKeys)+1)
	for k, v := range top {
		if volatileKeys[k] {
			stateMap[k] = v
		} else {
			specMap[k] = v
		}
	}
	if be := bonusEnrichFromSnapshot(snap); be != nil {
		jb, mErr := json.Marshal(be)
		if mErr != nil {
			return "", nil, "", "", "", mErr
		}
		stateMap["_bonusEnrich"] = jb
	}

	// json.Marshal sorts map keys deterministically and compacts whitespace.
	specBytes, err := json.Marshal(specMap)
	if err != nil {
		return "", nil, "", "", "", err
	}
	stateBytes, err := json.Marshal(stateMap)
	if err != nil {
		return "", nil, "", "", "", err
	}

	sSum := sha256.Sum256(specBytes)
	specHash = hex.EncodeToString(sSum[:])
	specZstd = getZstdEncoder().EncodeAll(specBytes, nil)

	salesUnitSize = snap.GetPack().GetSalesUnitSize()
	if salesUnitSize == "" {
		if rawSize, ok := specMap["salesUnitSize"]; ok {
			_ = json.Unmarshal(rawSize, &salesUnitSize)
		}
	}

	h := sha256.New()
	h.Write([]byte(specHash))
	h.Write([]byte{'\n'})
	h.Write(stateBytes)
	stateHash = hex.EncodeToString(h.Sum(nil))
	return specHash, specZstd, salesUnitSize, stateHash, string(stateBytes), nil
}

// ReconstructRawJSON losslessly rebuilds the original AH GraphQL JSON object
// and any REST v2 Bonus enrichment from a split (spec_json_zstd, state_json) pair.
func ReconstructRawJSON(specZstd []byte, stateJSON string) ([]byte, *BonusEnrichJSON, error) {
	specBytes, err := getZstdDecoder().DecodeAll(specZstd, nil)
	if err != nil {
		return nil, nil, fmt.Errorf("decompress spec: %w", err)
	}
	var merged map[string]json.RawMessage
	if err := json.Unmarshal(specBytes, &merged); err != nil {
		return nil, nil, fmt.Errorf("decode spec json: %w", err)
	}
	var stateMap map[string]json.RawMessage
	if err := json.Unmarshal([]byte(stateJSON), &stateMap); err != nil {
		return nil, nil, fmt.Errorf("decode state json: %w", err)
	}
	var enrich *BonusEnrichJSON
	for k, v := range stateMap {
		if k == "_bonusEnrich" {
			var be BonusEnrichJSON
			if err := json.Unmarshal(v, &be); err != nil {
				return nil, nil, fmt.Errorf("decode _bonusEnrich: %w", err)
			}
			enrich = &be
			continue
		}
		merged[k] = v
	}
	raw, err := json.Marshal(merged)
	if err != nil {
		return nil, nil, err
	}
	return raw, enrich, nil
}

// priceFromState decodes regular price, pack size, and public Bonus offer directly from
// compact state_json + spec.sales_unit_size without decompressing static product specs.
func priceFromState(stateJSON, salesUnitSize string) (historyRow, error) {
	var st struct {
		PriceV2 *struct {
			Now *struct {
				Amount *float64 `json:"amount"`
			} `json:"now"`
			Was *struct {
				Amount *float64 `json:"amount"`
			} `json:"was"`
			Discount *struct {
				Description   json.RawMessage `json:"description"`
				PromotionType *string         `json:"promotionType"`
				SegmentType   *string         `json:"segmentType"`
				SegmentID     *int64          `json:"segmentId"`
				TieredOffer   json.RawMessage `json:"tieredOffer"`
			} `json:"discount"`
			PromotionLabels []struct {
				TopText    *string `json:"topText"`
				CenterText *string `json:"centerText"`
				BottomText *string `json:"bottomText"`
			} `json:"promotionLabels"`
		} `json:"priceV2"`
		BonusEnrich *BonusEnrichJSON `json:"_bonusEnrich"`
	}
	if err := json.Unmarshal([]byte(stateJSON), &st); err != nil {
		return historyRow{}, err
	}
	var nowC, wasC int32
	if st.PriceV2 != nil {
		if st.PriceV2.Now != nil && st.PriceV2.Now.Amount != nil {
			nowC = int32(math.Round(*st.PriceV2.Now.Amount * 100.0))
		}
		if st.PriceV2.Was != nil && st.PriceV2.Was.Amount != nil {
			wasC = int32(math.Round(*st.PriceV2.Was.Amount * 100.0))
		}
	}
	regC := int(wasC)
	if regC <= 0 {
		regC = int(nowC)
	}
	r := historyRow{cents: regC, size: salesUnitSize}

	hasDisc := (st.PriceV2 != nil && (st.PriceV2.Discount != nil || len(st.PriceV2.PromotionLabels) > 0)) || st.BonusEnrich != nil
	if !hasDisc {
		return r, nil
	}
	d := &ahv1.Discount{}
	if st.PriceV2 != nil {
		if st.PriceV2.Discount != nil {
			d.Description = rawJSONToString(st.PriceV2.Discount.Description)
			if st.PriceV2.Discount.PromotionType != nil {
				d.PromotionType = *st.PriceV2.Discount.PromotionType
			}
			if st.PriceV2.Discount.SegmentType != nil {
				d.SegmentType = *st.PriceV2.Discount.SegmentType
			}
			if st.PriceV2.Discount.SegmentID != nil {
				d.SegmentId = *st.PriceV2.Discount.SegmentID
			}
			d.TieredOffer = rawJSONToStringSlice(st.PriceV2.Discount.TieredOffer)
		}
		for _, pl := range st.PriceV2.PromotionLabels {
			l := &ahv1.PromotionLabel{}
			if pl.TopText != nil {
				l.TopText = *pl.TopText
			}
			if pl.CenterText != nil {
				l.CenterText = *pl.CenterText
			}
			if pl.BottomText != nil {
				l.BottomText = *pl.BottomText
			}
			d.PromotionLabels = append(d.PromotionLabels, l)
		}
	}
	if be := st.BonusEnrich; be != nil {
		d.BonusStartDate = be.BonusStartDate
		d.BonusEndDate = be.BonusEndDate
		d.BonusPeriodDescription = be.BonusPeriodDescription
		if d.SegmentId == 0 && be.BonusSegmentID != 0 {
			d.SegmentId = be.BonusSegmentID
		}
		for _, sl := range be.StructuredLabels {
			d.StructuredLabels = append(d.StructuredLabels, &ahv1.StructuredDiscountLabel{
				Code:               sl.Code,
				DefaultDescription: sl.DefaultDescription,
				Count:              sl.Count,
				FreeCount:          sl.FreeCount,
				PriceCents:         sl.PriceCents,
				Percentage:         sl.Percentage,
				Unit:               sl.Unit,
			})
		}
	}
	pack.EvaluateDiscount(nowC, wasC, d)
	open := d.Eligibility == ahv1.PromoEligibility_PROMO_ELIGIBILITY_PUBLIC || d.Eligibility == ahv1.PromoEligibility_PROMO_ELIGIBILITY_ONLINE_ONLY
	if eff := int(d.EffectiveUnitPriceCents); open && eff > 0 && eff < r.cents {
		r.offerCents, r.offerFrom, r.offerEnd = eff, d.BonusStartDate, d.BonusEndDate
	}
	return r, nil
}

func rawJSONToString(raw json.RawMessage) string {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		return ""
	}
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		return s
	}
	var n json.Number
	if err := json.Unmarshal(b, &n); err == nil {
		return n.String()
	}
	var compact bytes.Buffer
	if json.Compact(&compact, b) == nil {
		return compact.String()
	}
	return string(b)
}

func rawJSONToStringSlice(raw json.RawMessage) []string {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		return nil
	}
	var ss []string
	if err := json.Unmarshal(b, &ss); err == nil {
		return ss
	}
	var arr []json.RawMessage
	if err := json.Unmarshal(b, &arr); err == nil {
		out := make([]string, 0, len(arr))
		for _, item := range arr {
			if s := rawJSONToString(item); s != "" {
				out = append(out, s)
			}
		}
		return out
	}
	if s := rawJSONToString(b); s != "" {
		return []string{s}
	}
	return nil
}

// CompactStats reports the result of migrating a legacy database to the split lossless schema.
type CompactStats struct {
	AlreadyCompacted bool `json:"already_compacted"`
	LegacyPayloads   int  `json:"legacy_payloads"`
	UniqueSpecs      int  `json:"unique_specs"`
	UniquePayloads   int  `json:"unique_payloads"`
	RemappedRevs     int  `json:"remapped_revs"`
	TieredOffersKept int  `json:"tiered_offers_kept"`
}

func tableHasColumn(db *sql.DB, table, col string) (bool, error) {
	rows, err := db.Query(fmt.Sprintf(`PRAGMA table_info("%s")`, table))
	if err != nil {
		return false, err
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, typ string
		var notnull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err != nil {
			return false, err
		}
		if name == col {
			return true, nil
		}
	}
	return false, rows.Err()
}

// Compact migrates a legacy database (uncompressed proto_bytes + raw_json in payload,
// duplicate proto_bytes in external tables) to the split lossless schema and runs VACUUM.
// Safe and idempotent to run on an already-compacted database.
func (s *Store) Compact() (CompactStats, error) {
	var stats CompactStats
	legacyPayload, err := tableHasColumn(s.DB, "payload", "proto_bytes")
	if err != nil {
		return stats, err
	}
	legacyExtPI, err := tableHasColumn(s.DB, "external_price_intervals", "proto_bytes")
	if err != nil {
		return stats, err
	}
	legacyExtOff, err := tableHasColumn(s.DB, "external_offers", "proto_bytes")
	if err != nil {
		return stats, err
	}
	legacyExtSC, err := tableHasColumn(s.DB, "external_size_changes", "proto_bytes")
	if err != nil {
		return stats, err
	}
	legacyExtCPI, err := tableHasColumn(s.DB, "external_cpi_monthly", "proto_bytes")
	if err != nil {
		return stats, err
	}

	if !legacyPayload && !legacyExtPI && !legacyExtOff && !legacyExtSC && !legacyExtCPI {
		stats.AlreadyCompacted = true
		return stats, nil
	}

	if _, err := s.DB.Exec(`PRAGMA foreign_keys = OFF`); err != nil {
		return stats, err
	}
	defer func() {
		_, _ = s.DB.Exec(`PRAGMA foreign_keys = ON`)
	}()

	tx, err := s.DB.Begin()
	if err != nil {
		return stats, err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()

	if legacyPayload {
		if err = compactPayloadTx(tx, &stats); err != nil {
			return stats, err
		}
	}

	if legacyExtPI {
		if _, err = tx.Exec(`
			CREATE TABLE external_price_intervals_new (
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
				PRIMARY KEY (source, sku, valid_from)
			) STRICT;
			INSERT INTO external_price_intervals_new (
				source, sku, valid_from, valid_until, price_cents, pack_size_raw,
				title, brand, category, may_include_promo, unit_basis, unit_price_eur, observations
			) SELECT
				source, sku, valid_from, valid_until, price_cents, pack_size_raw,
				title, brand, category, may_include_promo, unit_basis, unit_price_eur, observations
			FROM external_price_intervals;
			DROP TABLE external_price_intervals;
			ALTER TABLE external_price_intervals_new RENAME TO external_price_intervals;
			CREATE INDEX idx_ext_pi_sku_date ON external_price_intervals (sku, valid_from, valid_until);
			CREATE INDEX idx_ext_pi_source ON external_price_intervals (source);
		`); err != nil {
			return stats, fmt.Errorf("compact external_price_intervals: %w", err)
		}
	}

	if legacyExtOff {
		if err = compactExternalOffersTx(tx, &stats); err != nil {
			return stats, err
		}
	}

	if legacyExtSC {
		if _, err = tx.Exec(`
			CREATE TABLE external_size_changes_new (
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
				PRIMARY KEY (source, sku, changed_date, old_size)
			) STRICT;
			INSERT INTO external_size_changes_new (
				source, sku, replacement_sku, changed_date, old_size, new_size,
				price_at_change_cents, unit_change_pct, detection_method, title, brand
			) SELECT
				source, sku, replacement_sku, changed_date, old_size, new_size,
				price_at_change_cents, unit_change_pct, detection_method, title, brand
			FROM external_size_changes;
			DROP TABLE external_size_changes;
			ALTER TABLE external_size_changes_new RENAME TO external_size_changes;
			CREATE INDEX idx_ext_sc_sku ON external_size_changes (sku, changed_date);
		`); err != nil {
			return stats, fmt.Errorf("compact external_size_changes: %w", err)
		}
	}

	if legacyExtCPI {
		if _, err = tx.Exec(`
			CREATE TABLE external_cpi_monthly_new (
				table_id TEXT NOT NULL,
				category_code TEXT NOT NULL,
				month TEXT NOT NULL,
				index_value REAL NOT NULL,
				yoy_pct REAL,
				PRIMARY KEY (table_id, category_code, month)
			) STRICT;
			INSERT INTO external_cpi_monthly_new (table_id, category_code, month, index_value, yoy_pct)
			SELECT table_id, category_code, month, index_value, yoy_pct
			FROM external_cpi_monthly;
			DROP TABLE external_cpi_monthly;
			ALTER TABLE external_cpi_monthly_new RENAME TO external_cpi_monthly;
		`); err != nil {
			return stats, fmt.Errorf("compact external_cpi_monthly: %w", err)
		}
	}

	if err = tx.Commit(); err != nil {
		return stats, err
	}

	// Verify every foreign key before vacuuming.
	if _, err := s.DB.Exec(`PRAGMA foreign_keys = ON`); err != nil {
		return stats, err
	}
	fkRows, err := s.DB.Query(`PRAGMA foreign_key_check`)
	if err != nil {
		return stats, err
	}
	var fkCount int
	for fkRows.Next() {
		fkCount++
	}
	fkRows.Close()
	if fkCount > 0 {
		return stats, fmt.Errorf("foreign_key_check failed with %d violations", fkCount)
	}

	if _, err := s.DB.Exec(`VACUUM`); err != nil {
		return stats, fmt.Errorf("vacuum after compact: %w", err)
	}
	return stats, nil
}

func compactPayloadTx(tx *sql.Tx, stats *CompactStats) error {
	if _, err := tx.Exec(`
		CREATE TABLE IF NOT EXISTS spec (
			spec_rev INTEGER PRIMARY KEY AUTOINCREMENT,
			sku INTEGER NOT NULL,
			content_hash TEXT NOT NULL,
			first_observed_at TEXT NOT NULL,
			sales_unit_size TEXT NOT NULL,
			spec_json_zstd BLOB NOT NULL,
			UNIQUE (sku, content_hash)
		) STRICT;
		CREATE TABLE payload_new (
			rev INTEGER PRIMARY KEY AUTOINCREMENT,
			sku INTEGER NOT NULL,
			spec_rev INTEGER NOT NULL REFERENCES spec(spec_rev),
			content_hash TEXT NOT NULL,
			first_observed_at TEXT NOT NULL,
			state_json TEXT NOT NULL,
			UNIQUE (sku, content_hash)
		) STRICT;
	`); err != nil {
		return fmt.Errorf("create split payload tables: %w", err)
	}

	stmtFindSpec, err := tx.Prepare(`SELECT spec_rev FROM spec WHERE sku = ? AND content_hash = ?`)
	if err != nil {
		return err
	}
	defer stmtFindSpec.Close()

	stmtInsSpec, err := tx.Prepare(`INSERT INTO spec (sku, content_hash, first_observed_at, sales_unit_size, spec_json_zstd) VALUES (?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmtInsSpec.Close()

	stmtFindPay, err := tx.Prepare(`SELECT rev FROM payload_new WHERE sku = ? AND content_hash = ?`)
	if err != nil {
		return err
	}
	defer stmtFindPay.Close()

	stmtInsPay, err := tx.Prepare(`INSERT INTO payload_new (rev, sku, spec_rev, content_hash, first_observed_at, state_json) VALUES (?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmtInsPay.Close()

	remaps := make(map[int64]int64)
	var lastRev int64
	for {
		rows, err := tx.Query(`SELECT rev, sku, first_observed_at, proto_bytes, raw_json FROM payload WHERE rev > ? ORDER BY rev ASC LIMIT 2000`, lastRev)
		if err != nil {
			return err
		}
		type legacyRow struct {
			rev       int64
			sku       int64
			firstObs  string
			protoBlob []byte
			rawJSON   string
		}
		var batch []legacyRow
		for rows.Next() {
			var lr legacyRow
			if err := rows.Scan(&lr.rev, &lr.sku, &lr.firstObs, &lr.protoBlob, &lr.rawJSON); err != nil {
				rows.Close()
				return err
			}
			batch = append(batch, lr)
			lastRev = lr.rev
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if len(batch) == 0 {
			break
		}

		for _, lr := range batch {
			stats.LegacyPayloads++
			var snap ahv1.ProductSnapshot
			if err := proto.Unmarshal(lr.protoBlob, &snap); err != nil {
				return fmt.Errorf("unmarshal legacy payload rev=%d: %w", lr.rev, err)
			}
			specHash, specZstd, salesUnit, stateHash, stateJSON, err := SplitPayload(lr.rawJSON, &snap)
			if err != nil {
				return fmt.Errorf("split legacy payload rev=%d: %w", lr.rev, err)
			}

			var specRev int64
			qErr := stmtFindSpec.QueryRow(lr.sku, specHash).Scan(&specRev)
			if qErr == sql.ErrNoRows {
				res, err := stmtInsSpec.Exec(lr.sku, specHash, lr.firstObs, salesUnit, specZstd)
				if err != nil {
					return err
				}
				specRev, err = res.LastInsertId()
				if err != nil {
					return err
				}
				stats.UniqueSpecs++
			} else if qErr != nil {
				return qErr
			}

			var existingRev int64
			qErr = stmtFindPay.QueryRow(lr.sku, stateHash).Scan(&existingRev)
			if qErr == sql.ErrNoRows {
				if _, err := stmtInsPay.Exec(lr.rev, lr.sku, specRev, stateHash, lr.firstObs, stateJSON); err != nil {
					return err
				}
				stats.UniquePayloads++
			} else if qErr == nil {
				remaps[lr.rev] = existingRev
				stats.RemappedRevs++
			} else {
				return qErr
			}
		}
	}

	if len(remaps) > 0 {
		stmtObs, err := tx.Prepare(`UPDATE observation SET rev = ? WHERE rev = ?`)
		if err != nil {
			return err
		}
		defer stmtObs.Close()
		stmtPC, err := tx.Prepare(`UPDATE product_current SET rev = ? WHERE rev = ?`)
		if err != nil {
			return err
		}
		defer stmtPC.Close()
		stmtPH, err := tx.Prepare(`UPDATE price_history SET rev = ? WHERE rev = ?`)
		if err != nil {
			return err
		}
		defer stmtPH.Close()
		for oldRev, newRev := range remaps {
			if _, err := stmtObs.Exec(newRev, oldRev); err != nil {
				return err
			}
			if _, err := stmtPC.Exec(newRev, oldRev); err != nil {
				return err
			}
			if _, err := stmtPH.Exec(newRev, oldRev); err != nil {
				return err
			}
		}
		stmtObs.Close()
		stmtPC.Close()
		stmtPH.Close()
	}

	// Close statements before DROP/RENAME inside the same transaction.
	stmtFindSpec.Close()
	stmtInsSpec.Close()
	stmtFindPay.Close()
	stmtInsPay.Close()

	if _, err := tx.Exec(`
		DROP TABLE payload;
		ALTER TABLE payload_new RENAME TO payload;
	`); err != nil {
		return fmt.Errorf("swap payload table: %w", err)
	}
	return nil
}

func compactExternalOffersTx(tx *sql.Tx, stats *CompactStats) error {
	if _, err := tx.Exec(`
		CREATE TABLE external_offers_new (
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
			tiered_offer_json TEXT,
			PRIMARY KEY (source, offer_key, valid_from)
		) STRICT;
		INSERT INTO external_offers_new (
			source, offer_key, sku, valid_from, valid_until, price_cents, price_before_cents,
			promo_label, title, brand, unit_size
		) SELECT
			source, offer_key, sku, valid_from, valid_until, price_cents, price_before_cents,
			promo_label, title, brand, unit_size
		FROM external_offers;
	`); err != nil {
		return fmt.Errorf("copy external_offers: %w", err)
	}

	stmtUpd, err := tx.Prepare(`UPDATE external_offers_new SET tiered_offer_json = ? WHERE source = ? AND offer_key = ? AND valid_from = ?`)
	if err != nil {
		return err
	}
	defer stmtUpd.Close()

	type tieredRow struct {
		source, offerKey, validFrom string
		tieredJSON                  string
	}
	var lastOfferRowID int64
	for {
		rows, err := tx.Query(`SELECT rowid, source, offer_key, valid_from, proto_bytes FROM external_offers WHERE rowid > ? ORDER BY rowid ASC LIMIT 10000`, lastOfferRowID)
		if err != nil {
			return err
		}
		var tiered []tieredRow
		rowCount := 0
		for rows.Next() {
			rowCount++
			var rowid int64
			var src, key, vf string
			var pb []byte
			if err := rows.Scan(&rowid, &src, &key, &vf, &pb); err != nil {
				rows.Close()
				return err
			}
			lastOfferRowID = rowid
			var of ahv1.ExternalOffer
			if err := proto.Unmarshal(pb, &of); err != nil {
				rows.Close()
				return fmt.Errorf("unmarshal external_offer %s/%s: %w", src, key, err)
			}
			if len(of.TieredOffer) > 0 {
				jb, _ := json.Marshal(of.TieredOffer)
				tiered = append(tiered, tieredRow{src, key, vf, string(jb)})
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		for _, tr := range tiered {
			if _, err := stmtUpd.Exec(tr.tieredJSON, tr.source, tr.offerKey, tr.validFrom); err != nil {
				return err
			}
			stats.TieredOffersKept++
		}
		if rowCount == 0 {
			break
		}
	}

	stmtUpd.Close()

	if _, err := tx.Exec(`
		DROP TABLE external_offers;
		ALTER TABLE external_offers_new RENAME TO external_offers;
		CREATE INDEX idx_ext_offers_sku ON external_offers (sku, valid_from);
	`); err != nil {
		return fmt.Errorf("swap external_offers: %w", err)
	}
	return nil
}

// BackupStats reports the sizes of a scrubbed zstd backup.
type BackupStats struct {
	RawBytes        int64 `json:"raw_bytes"`
	CompressedBytes int64 `json:"compressed_bytes"`
	PathsScrubbed   int64 `json:"paths_scrubbed"`
}

// Backup creates an atomic, path-scrubbed zstd-compressed SQLite backup at outPath.
// Local filesystem paths in images.local_path are nulled and vacuumed away before compression.
func Backup(dbPath, outPath string) (BackupStats, error) {
	var stats BackupStats
	if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
		return stats, err
	}
	tmpDir, err := os.MkdirTemp(filepath.Dir(outPath), ".ahcat-backup-*")
	if err != nil {
		return stats, err
	}
	defer os.RemoveAll(tmpDir)

	snapPath := filepath.Join(tmpDir, "snapshot.sqlite")
	srcDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return stats, err
	}
	srcDB.SetMaxOpenConns(1)
	if _, err := srcDB.Exec(`VACUUM INTO ?`, snapPath); err != nil {
		srcDB.Close()
		return stats, fmt.Errorf("vacuum into snapshot: %w", err)
	}
	srcDB.Close()

	snapDB, err := sql.Open("sqlite", snapPath)
	if err != nil {
		return stats, err
	}
	snapDB.SetMaxOpenConns(1)
	res, err := snapDB.Exec(`UPDATE images SET local_path = NULL WHERE local_path IS NOT NULL`)
	if err != nil {
		snapDB.Close()
		return stats, fmt.Errorf("scrub images.local_path: %w", err)
	}
	stats.PathsScrubbed, _ = res.RowsAffected()

	var remaining int
	if err := snapDB.QueryRow(`SELECT COUNT(*) FROM images WHERE local_path IS NOT NULL`).Scan(&remaining); err != nil {
		snapDB.Close()
		return stats, err
	}
	if remaining != 0 {
		snapDB.Close()
		return stats, fmt.Errorf("%d local_path values remain after scrub", remaining)
	}
	// Vacuum once more so freed pages do not retain residual local path bytes.
	if _, err := snapDB.Exec(`VACUUM`); err != nil {
		snapDB.Close()
		return stats, fmt.Errorf("vacuum scrubbed snapshot: %w", err)
	}
	if err := snapDB.Close(); err != nil {
		return stats, err
	}

	fi, err := os.Stat(snapPath)
	if err != nil {
		return stats, err
	}
	stats.RawBytes = fi.Size()

	in, err := os.Open(snapPath)
	if err != nil {
		return stats, err
	}
	defer in.Close()

	tmpOut := filepath.Join(tmpDir, "out.zst")
	out, err := os.Create(tmpOut)
	if err != nil {
		return stats, err
	}
	zw, err := zstd.NewWriter(out, zstd.WithEncoderLevel(zstd.SpeedBetterCompression))
	if err != nil {
		out.Close()
		return stats, err
	}
	if _, err := io.Copy(zw, in); err != nil {
		zw.Close()
		out.Close()
		return stats, err
	}
	if err := zw.Close(); err != nil {
		out.Close()
		return stats, err
	}
	if err := out.Close(); err != nil {
		return stats, err
	}

	cfi, err := os.Stat(tmpOut)
	if err != nil {
		return stats, err
	}
	stats.CompressedBytes = cfi.Size()

	if err := os.Rename(tmpOut, outPath); err != nil {
		return stats, err
	}
	return stats, nil
}
