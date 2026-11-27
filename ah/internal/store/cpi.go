package store

import (
	"fmt"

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

// ListExternalCPIMonths returns chronologically sorted monthly CPI rows for a table+category.
func (s *Store) ListExternalCPIMonths(tableID, categoryCode string) ([]*ahv1.ExternalCPIMonth, error) {
	rows, err := s.DB.Query(`
		SELECT month, index_value, COALESCE(yoy_pct, 0)
		FROM external_cpi_monthly
		WHERE table_id = ? AND category_code = ?
		ORDER BY month ASC
	`, tableID, categoryCode)
	if err != nil {
		return nil, fmt.Errorf("list cpi: %w", err)
	}
	defer rows.Close()
	var out []*ahv1.ExternalCPIMonth
	for rows.Next() {
		var m string
		var idx, yoy float64
		if err := rows.Scan(&m, &idx, &yoy); err != nil {
			return nil, err
		}
		out = append(out, &ahv1.ExternalCPIMonth{
			TableId:      tableID,
			CategoryCode: categoryCode,
			Month:        m,
			IndexValue:   idx,
			YoyPct:       yoy,
		})
	}
	return out, rows.Err()
}
