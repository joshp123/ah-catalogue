package export

import (
	"database/sql"
	"fmt"
)

// history is what each product used to cost, per SKU and in date order.
type history struct {
	prices    map[int64][][3]int // [startDay, endDay, regular price in cents]
	offers    map[int64][][3]int // [startDay, endDay, Bonus price in cents], up to today, for the last year
	archive   map[int64][][3]int // [day, cents, 0 Wayback Machine or 1 Common Crawl], before 2022
	sizes     []rawSizeRow
	firstSeen map[int64]string // left out when the product was already there at the first sync
}

// loadHistory joins the imported history to what ahcat itself has seen every night since.
func loadHistory(db *sql.DB, today int) (*history, error) {
	h := &history{
		prices:    make(map[int64][][3]int, 38000),
		offers:    make(map[int64][][3]int, 16000),
		archive:   make(map[int64][][3]int, 3000),
		firstSeen: make(map[int64]string, 38000),
	}
	if err := h.addImportedPrices(db); err != nil {
		return nil, fmt.Errorf("load imported prices: %w", err)
	}
	if err := h.addImportedOffers(db, today); err != nil {
		return nil, fmt.Errorf("load imported offers: %w", err)
	}
	if err := h.addImportedSizes(db); err != nil {
		return nil, fmt.Errorf("load imported size changes: %w", err)
	}
	if err := h.addOwnScans(db, today); err != nil {
		return nil, fmt.Errorf("load own scans: %w", err)
	}
	return h, nil
}

func (h *history) addImportedPrices(db *sql.DB) error {
	rows, err := db.Query(`
		SELECT source, sku, valid_from, valid_until, price_cents
		FROM external_price_intervals
		WHERE source IN ('ahprijsindex_full', 'checkjebon', 'wayback_ah', 'commoncrawl_ah')
		  AND price_cents > 0
		ORDER BY sku ASC, valid_from ASC
	`)
	if err != nil {
		return err
	}
	defer rows.Close()
	checkjebon := make(map[int64][][3]int, 16000)
	for rows.Next() {
		var src, from, until string
		var sku int64
		var cents int
		if err := rows.Scan(&src, &sku, &from, &until, &cents); err != nil {
			return err
		}
		if _, ok := h.firstSeen[sku]; !ok {
			h.firstSeen[sku] = from
		}
		d0, ok := dayFromISO(from)
		if !ok {
			continue
		}
		d1, _ := dayFromISO(until)
		d1 = max(d0, d1)
		switch src {
		case "ahprijsindex_full":
			h.prices[sku] = appendMerged(h.prices[sku], d0, d1, cents)
		case "checkjebon":
			checkjebon[sku] = appendMerged(checkjebon[sku], d0, d1, cents)
		case "wayback_ah":
			h.archive[sku] = append(h.archive[sku], [3]int{d0, cents, 0})
		case "commoncrawl_ah":
			h.archive[sku] = append(h.archive[sku], [3]int{d0, cents, 1})
		}
	}
	for sku, ivs := range checkjebon {
		if h.prices[sku] == nil {
			h.prices[sku] = ivs
		}
	}
	return rows.Err()
}

func (h *history) addImportedOffers(db *sql.DB, today int) error {
	rows, err := db.Query(`
		SELECT sku, valid_from, valid_until, price_cents
		FROM external_offers
		WHERE source = 'ahprijsindex_discounts' AND sku > 0 AND valid_until >= ?
		ORDER BY sku ASC, valid_from ASC
	`, isoFromDay(today-365))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var sku int64
		var from, until string
		var cents int
		if err := rows.Scan(&sku, &from, &until, &cents); err != nil {
			return err
		}
		h.addOffer(sku, from, until, cents, today)
	}
	return rows.Err()
}

func (h *history) addImportedSizes(db *sql.DB) error {
	rows, err := db.Query(`
		SELECT sku, changed_date, old_size, new_size, price_at_change_cents
		FROM external_size_changes
		WHERE source IN ('ahprijsindex_full', 'checkjebon')
		ORDER BY sku ASC, changed_date ASC
	`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var r rawSizeRow
		if err := rows.Scan(&r.SKU, &r.ChangedDate, &r.OldSize, &r.NewSize, &r.PriceAtChangeCents); err != nil {
			return err
		}
		h.sizes = append(h.sizes, r)
	}
	return rows.Err()
}

func (h *history) addOwnScans(db *sql.DB, today int) error {
	var firstScan string
	if err := db.QueryRow(`SELECT COALESCE(MIN(first_day), '') FROM price_history`).Scan(&firstScan); err != nil {
		return err
	}
	rows, err := db.Query(`
		SELECT sku, first_day, last_day, price_cents, size, offer_cents, offer_from, offer_until
		FROM price_history ORDER BY sku, first_day
	`)
	if err != nil {
		return err
	}
	defer rows.Close()

	var prevSKU int64
	var prevSize string
	for rows.Next() {
		var sku int64
		var first, last, packSize, offerFrom, offerUntil string
		var cents, offerCents int
		if err := rows.Scan(&sku, &first, &last, &cents, &packSize, &offerCents, &offerFrom, &offerUntil); err != nil {
			return err
		}
		if sku != prevSKU {
			prevSKU, prevSize = sku, ""
			if h.firstSeen[sku] == "" && first > firstScan {
				h.firstSeen[sku] = first
			}
		}
		from, _ := dayFromISO(first)
		until, _ := dayFromISO(last)
		if n := len(h.prices[sku]); n > 0 {
			from = max(from, h.prices[sku][n-1][1]+1)
		}
		if cents > 0 && from <= until {
			h.prices[sku] = appendMerged(h.prices[sku], from, until, cents)
		}
		if packSize != "" {
			if prevSize != "" && prevSize != packSize {
				h.sizes = append(h.sizes, rawSizeRow{SKU: sku, ChangedDate: first, OldSize: prevSize, NewSize: packSize, PriceAtChangeCents: cents})
			}
			prevSize = packSize
		}
		if offerCents > 0 {
			h.addOffer(sku, offerFrom, offerUntil, offerCents, today)
		}
	}
	return rows.Err()
}

// addOffer adds one Bonus period, unless it has yet to start, ended over a year ago, or the
// product already has one then.
func (h *history) addOffer(sku int64, from, until string, cents, today int) {
	d0, ok0 := dayFromISO(from)
	d1, ok1 := dayFromISO(until)
	if !ok0 || !ok1 || d0 > today || d1 < today-365 {
		return
	}
	if n := len(h.offers[sku]); n > 0 && d0 <= h.offers[sku][n-1][1] {
		return
	}
	h.offers[sku] = append(h.offers[sku], [3]int{d0, d1, cents})
}

func appendMerged(list [][3]int, d0, d1, cents int) [][3]int {
	if n := len(list); n > 0 && list[n-1][2] == cents && d0 <= list[n-1][1]+8 {
		list[n-1][1] = max(list[n-1][1], d1)
		return list
	}
	return append(list, [3]int{d0, d1, cents})
}
