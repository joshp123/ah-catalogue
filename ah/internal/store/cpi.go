package store

import (
	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"google.golang.org/protobuf/proto"
)

// ReplaceExternalCPIMonths atomically replaces monthly CPI benchmark rows for one CBS table+category.
func (s *Store) ReplaceExternalCPIMonths(tableID, categoryCode string, rows []*ahv1.ExternalCPIMonth, detail string) (int, error) {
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
	if _, err = tx.Exec(`DELETE FROM external_cpi_monthly WHERE table_id = ? AND category_code = ?`, tableID, categoryCode); err != nil {
		return 0, err
	}
	stmt, err := tx.Prepare(`
		INSERT INTO external_cpi_monthly (table_id, category_code, month, index_value, yoy_pct, proto_bytes)
		VALUES (?, ?, ?, ?, ?, ?)
	`)
	if err != nil {
		return 0, err
	}
	defer stmt.Close()
	inserted := 0
	for _, r := range rows {
		pb, mErr := proto.MarshalOptions{Deterministic: true}.Marshal(r)
		if mErr != nil {
			err = mErr
			return 0, err
		}
		if _, err = stmt.Exec(r.TableId, r.CategoryCode, r.Month, r.IndexValue, r.YoyPct, pb); err != nil {
			return 0, err
		}
		inserted++
	}
	if _, err = tx.Exec(
		`INSERT INTO external_import_run (source, started_at, finished_at, status, files_processed, rows_inserted, detail) VALUES (?, ?, ?, 'ok', 1, ?, ?)`,
		"cbs_cpi_"+tableID, started, UTCNow(), inserted, detail,
	); err != nil {
		return 0, err
	}
	if err = tx.Commit(); err != nil {
		return 0, err
	}
	return inserted, nil
}
