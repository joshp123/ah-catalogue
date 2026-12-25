package store

import (
	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"google.golang.org/protobuf/proto"
)

// ReplaceExternalCPIMonths atomically replaces monthly CPI benchmark rows for one CBS table+category.
func (s *Store) ReplaceExternalCPIMonths(tableID, categoryCode string, rows []*ahv1.ExternalCPIMonth) error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = tx.Rollback()
		}
	}()
	if _, err = tx.Exec(`DELETE FROM external_cpi_monthly WHERE table_id = ? AND category_code = ?`, tableID, categoryCode); err != nil {
		return err
	}
	stmt, err := tx.Prepare(`
		INSERT INTO external_cpi_monthly (table_id, category_code, month, index_value, yoy_pct, proto_bytes)
		VALUES (?, ?, ?, ?, ?, ?)
	`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, r := range rows {
		pb, mErr := proto.MarshalOptions{Deterministic: true}.Marshal(r)
		if mErr != nil {
			err = mErr
			return err
		}
		if _, err = stmt.Exec(r.TableId, r.CategoryCode, r.Month, r.IndexValue, r.YoyPct, pb); err != nil {
			return err
		}
	}
	return tx.Commit()
}
