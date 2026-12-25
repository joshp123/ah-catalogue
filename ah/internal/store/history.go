package store

import (
	"fmt"
	"time"

	"google.golang.org/protobuf/proto"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
)

// maxUnseenDays is how long a product may be missing before its price in between counts as unknown.
const maxUnseenDays = 8

// historyRow is one price_history row: the days on which a product cost the same.
type historyRow struct {
	sku                 int64
	firstDay, lastDay   string
	scanID, rev         int64
	cents               int
	size                string
	offerCents          int
	offerFrom, offerEnd string
}

// UpdateHistory adds the accepted scans that price_history doesn't have yet: last night's, or every
// one the first time. The scans hold a row per product per night, and any change to a product stores
// all of it again, so an export that read them would get slower every night.
func (s *Store) UpdateHistory() error {
	current, done, err := s.latestHistory()
	if err != nil {
		return fmt.Errorf("load latest history: %w", err)
	}
	type scan struct {
		id  int64
		day string
	}
	var scans []scan
	rows, err := s.DB.Query(`
		SELECT s.scan_id, substr(MIN(f.fetched_at), 1, 10)
		FROM finish s JOIN fetch f ON f.scan_id = s.scan_id
		WHERE s.outcome = 'accepted' AND s.scan_id > ?
		GROUP BY s.scan_id ORDER BY s.scan_id
	`, done)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var sc scan
		if err := rows.Scan(&sc.id, &sc.day); err != nil {
			return err
		}
		scans = append(scans, sc)
	}
	if err := rows.Err(); err != nil || len(scans) == 0 {
		return err
	}

	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	payload, err := tx.Prepare(`SELECT proto_bytes FROM payload WHERE rev = ?`)
	if err != nil {
		return err
	}
	defer payload.Close()
	save, err := tx.Prepare(`
		INSERT OR REPLACE INTO price_history
			(sku, first_day, last_day, scan_id, rev, price_cents, size, offer_cents, offer_from, offer_until)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`)
	if err != nil {
		return err
	}
	defer save.Close()
	write := func(r historyRow) error {
		_, err := save.Exec(r.sku, r.firstDay, r.lastDay, r.scanID, r.rev, r.cents, r.size, r.offerCents, r.offerFrom, r.offerEnd)
		return err
	}

	for _, sc := range scans {
		revs, err := latestRevs(tx, sc.id)
		if err != nil {
			return fmt.Errorf("scan %d: %w", sc.id, err)
		}
		for sku, rev := range revs {
			old, known := current[sku]
			next := old
			if !known || rev != old.rev {
				var raw []byte
				if err := payload.QueryRow(rev).Scan(&raw); err != nil {
					return fmt.Errorf("payload %d: %w", rev, err)
				}
				if next, err = priceOf(raw); err != nil {
					return fmt.Errorf("payload %d: %w", rev, err)
				}
			}
			next.sku, next.rev, next.scanID, next.firstDay, next.lastDay = sku, rev, sc.id, sc.day, sc.day
			if known && next.samePrice(old) && daysBetween(old.lastDay, sc.day) <= maxUnseenDays {
				next.firstDay = old.firstDay
			} else if known {
				if err := write(old); err != nil {
					return err
				}
			}
			current[sku] = next
		}
	}
	for _, r := range current {
		if r.scanID <= done {
			continue
		}
		if err := write(r); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// latestHistory returns each product's last row, and the last scan that is in the table.
func (s *Store) latestHistory() (map[int64]historyRow, int64, error) {
	rows, err := s.DB.Query(`
		SELECT sku, first_day, last_day, scan_id, rev, price_cents, size, offer_cents, offer_from, offer_until
		FROM price_history ORDER BY sku, first_day
	`)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	current := make(map[int64]historyRow, 30000)
	var done int64
	for rows.Next() {
		var r historyRow
		if err := rows.Scan(&r.sku, &r.firstDay, &r.lastDay, &r.scanID, &r.rev, &r.cents, &r.size, &r.offerCents, &r.offerFrom, &r.offerEnd); err != nil {
			return nil, 0, err
		}
		current[r.sku] = r
		done = max(done, r.scanID)
	}
	return current, done, rows.Err()
}

func (r historyRow) samePrice(o historyRow) bool {
	return r.cents == o.cents && r.size == o.size && r.offerCents == o.offerCents && r.offerFrom == o.offerFrom && r.offerEnd == o.offerEnd
}

// priceOf reads the price, pack size and public Bonus offer from a stored product.
func priceOf(raw []byte) (historyRow, error) {
	var snap ahv1.ProductSnapshot
	if err := proto.Unmarshal(raw, &snap); err != nil {
		return historyRow{}, err
	}
	price := snap.GetPrice()
	r := historyRow{cents: int(price.GetWasCents()), size: snap.GetPack().GetSalesUnitSize()}
	if r.cents <= 0 {
		r.cents = int(price.GetNowCents())
	}
	d := price.GetDiscount()
	open := d.GetEligibility() == ahv1.PromoEligibility_PROMO_ELIGIBILITY_PUBLIC || d.GetEligibility() == ahv1.PromoEligibility_PROMO_ELIGIBILITY_ONLINE_ONLY
	if eff := int(d.GetEffectiveUnitPriceCents()); open && eff > 0 && eff < r.cents {
		r.offerCents, r.offerFrom, r.offerEnd = eff, d.GetBonusStartDate(), d.GetBonusEndDate()
	}
	return r, nil
}

func daysBetween(from, to string) int {
	a, _ := time.Parse(time.DateOnly, from)
	b, _ := time.Parse(time.DateOnly, to)
	return int(b.Sub(a).Hours() / 24)
}
