package coherence

import (
	"bufio"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

type SourceSummary struct {
	Source          string `json:"source"`
	Intervals       int    `json:"intervals"`
	UniqueSKUs      int    `json:"unique_skus"`
	MinDate         string `json:"min_date"`
	MaxDate         string `json:"max_date"`
	OverlapWithLive int    `json:"overlap_with_live_skus"`
}

type PairwiseCheck struct {
	SourceA        string        `json:"source_a"`
	SourceB        string        `json:"source_b"`
	SampledPairs   int           `json:"sampled_sku_date_pairs"`
	ExactMatch     int           `json:"exact_match"`
	ExactPct       float64       `json:"exact_pct"`
	Within5Pct     int           `json:"within_5pct"`
	SourceALower   int           `json:"source_a_lower"`
	SourceBLower   int           `json:"source_b_lower"`
	MedianAbsDiffC int           `json:"median_abs_diff_cents"`
	SampleDiffs    []SampleDelta `json:"sample_diffs"`
}

type SampleDelta struct {
	SKU     int64   `json:"sku"`
	Title   string  `json:"title"`
	Date    string  `json:"date"`
	PriceA  float64 `json:"price_a"`
	PriceB  float64 `json:"price_b"`
	PackA   string  `json:"pack_a,omitempty"`
	PackB   string  `json:"pack_b,omitempty"`
	Details string  `json:"details,omitempty"`
}

type OrderOracleSourceStat struct {
	Source         string        `json:"source"`
	MatchedLines   int           `json:"matched_order_lines"`
	ExactMatch     int           `json:"exact_match"`
	ExactPct       float64       `json:"exact_pct"`
	PaidBelowSrc   int           `json:"paid_below_source_likely_bonus"`
	PaidAboveSrc   int           `json:"paid_above_source"`
	Within1Cent    int           `json:"within_1_cent"`
	SampleMismatch []SampleDelta `json:"sample_mismatches"`
}

type ShrinkflationCase struct {
	SKU           int64   `json:"sku"`
	Title         string  `json:"title"`
	OldDate       string  `json:"old_date"`
	NewDate       string  `json:"new_date"`
	OldPack       string  `json:"old_pack"`
	NewPack       string  `json:"new_pack"`
	OldPriceEur   float64 `json:"old_price_eur"`
	NewPriceEur   float64 `json:"new_price_eur"`
	OldUnitEur    float64 `json:"old_unit_eur"`
	NewUnitEur    float64 `json:"new_unit_eur"`
	UnitChangePct float64 `json:"unit_change_pct"`
	Source        string  `json:"source"`
}

type BasketChangeItem struct {
	SKU          int64   `json:"sku"`
	Title        string  `json:"title"`
	Orders       int     `json:"orders"`
	FirstDate    string  `json:"first_bought_date"`
	FirstPaidEur float64 `json:"first_paid_eur"`
	LiveRegEur   float64 `json:"live_regular_eur"`
	LiveUnitEur  float64 `json:"live_unit_eur"`
	UnitBasis    string  `json:"unit_basis"`
	PctChange    float64 `json:"pct_change"`
	OldPack      string  `json:"old_pack,omitempty"`
	LivePack     string  `json:"live_pack,omitempty"`
}

type OrdersReport struct {
	TotalOrderLines    int                     `json:"total_order_lines"`
	UniqueOrderNames   int                     `json:"unique_order_product_names"`
	MatchedNamesToSKU  int                     `json:"matched_names_to_ah_sku"`
	MatchedLinesToSKU  int                     `json:"matched_lines_to_ah_sku"`
	OrderDateMin       string                  `json:"order_date_min"`
	OrderDateMax       string                  `json:"order_date_max"`
	OracleBySource     []OrderOracleSourceStat `json:"oracle_by_source"`
	TopInflationBought []BasketChangeItem      `json:"top_inflation_on_items_bought"`
	TopDropsBought     []BasketChangeItem      `json:"top_drops_on_items_bought"`
	BoughtShrinkCases  []ShrinkflationCase     `json:"shrinkflation_on_items_bought"`
	MedianBoughtPct    float64                 `json:"median_bought_price_change_pct"`
	BoughtComparedCnt  int                     `json:"bought_items_compared_to_live"`
}

type Report struct {
	LiveActiveSKUs   int                 `json:"live_active_skus"`
	LiveOrderableAH  int                 `json:"live_orderable_ah"`
	LiveInStoreAH    int                 `json:"live_in_store_only_ah"`
	Sources          []SourceSummary     `json:"sources"`
	Pairwise         []PairwiseCheck     `json:"pairwise_coherence"`
	ShrinkflationTop []ShrinkflationCase `json:"top_shrinkflation_cases"`
	Orders           *OrdersReport       `json:"orders_oracle,omitempty"`
}

func Run(db *sql.DB, ordersTSV string) (*Report, error) {
	rep := &Report{}
	_ = db.QueryRow(`SELECT COUNT(*) FROM product_current WHERE active = 1`).Scan(&rep.LiveActiveSKUs)
	_ = db.QueryRow(`SELECT COUNT(*) FROM product_current WHERE active = 1 AND shop_type = 'AH' AND channel_state = 'ORDERABLE_ONLINE'`).Scan(&rep.LiveOrderableAH)
	_ = db.QueryRow(`SELECT COUNT(*) FROM product_current WHERE active = 1 AND shop_type = 'AH' AND channel_state = 'IN_STORE_ONLY'`).Scan(&rep.LiveInStoreAH)

	// 1. Source summaries
	sRows, err := db.Query(`
		SELECT e.source, COUNT(*), COUNT(DISTINCT e.sku), MIN(e.valid_from), MAX(e.valid_until),
		       COUNT(DISTINCT CASE WHEN pc.sku IS NOT NULL THEN e.sku END)
		FROM external_price_intervals e
		LEFT JOIN product_current pc ON pc.sku = e.sku AND pc.active = 1
		GROUP BY e.source
		ORDER BY e.source
	`)
	if err != nil {
		return nil, err
	}
	var srcNames []string
	for sRows.Next() {
		var s SourceSummary
		if err := sRows.Scan(&s.Source, &s.Intervals, &s.UniqueSKUs, &s.MinDate, &s.MaxDate, &s.OverlapWithLive); err != nil {
			sRows.Close()
			return nil, err
		}
		rep.Sources = append(rep.Sources, s)
		srcNames = append(srcNames, s.Source)
	}
	sRows.Close()

	// 2. Pairwise coherence across overlapping (sku, date) points on 6 benchmark dates across 2023-2026
	probeDates := []string{"2023-03-15", "2023-09-15", "2024-03-15", "2024-09-15", "2025-03-15", "2025-11-15", "2026-02-15"}
	for i := 0; i < len(srcNames); i++ {
		for j := i + 1; j < len(srcNames); j++ {
			pc, err := checkPairwise(db, srcNames[i], srcNames[j], probeDates)
			if err == nil && pc.SampledPairs > 0 {
				rep.Pairwise = append(rep.Pairwise, pc)
			}
		}
	}

	// 3. Also check mealieshopper_ahprijsindex latest date (2026-11) vs live product_current regular price (price_was_cents)
	liveCheck, err := checkSourceVsLive(db, "mealieshopper_ahprijsindex", "2026-11-01")
	if err == nil && liveCheck.SampledPairs > 0 {
		rep.Pairwise = append(rep.Pairwise, liveCheck)
	}

	// 4. Shrinkflation cases from checkjebon (historical pack size) vs live product_current (same SKU, same unit basis, smaller pack, higher €/unit)
	shrinks, err := findShrinkflation(db, "checkjebon", 20)
	if err == nil {
		rep.ShrinkflationTop = shrinks
	}

	// 5. Optional private orders TSV ground-truth comparison (never written into git or DB)
	if ordersTSV != "" {
		ordRep, err := compareOrdersTSV(db, ordersTSV, srcNames)
		if err != nil {
			return nil, fmt.Errorf("orders oracle: %w", err)
		}
		rep.Orders = ordRep
	}

	return rep, nil
}

func checkPairwise(db *sql.DB, srcA, srcB string, dates []string) (PairwiseCheck, error) {
	pc := PairwiseCheck{SourceA: srcA, SourceB: srcB}
	var diffs []int
	for _, d := range dates {
		rows, err := db.Query(`
			SELECT a.sku, COALESCE(pc.title, a.title, b.title, ''), a.price_cents, b.price_cents, COALESCE(a.pack_size_raw,''), COALESCE(b.pack_size_raw,'')
			FROM external_price_intervals a
			JOIN external_price_intervals b
			  ON b.sku = a.sku AND b.source = ? AND ? BETWEEN b.valid_from AND b.valid_until
			LEFT JOIN product_current pc ON pc.sku = a.sku
			WHERE a.source = ? AND ? BETWEEN a.valid_from AND a.valid_until
		`, srcB, d, srcA, d)
		if err != nil {
			return pc, err
		}
		for rows.Next() {
			var sku int64
			var title, pA, pB string
			var cA, cB int
			if err := rows.Scan(&sku, &title, &cA, &cB, &pA, &pB); err != nil {
				rows.Close()
				return pc, err
			}
			pc.SampledPairs++
			diff := cA - cB
			absDiff := diff
			if absDiff < 0 {
				absDiff = -absDiff
			}
			diffs = append(diffs, absDiff)
			if absDiff == 0 {
				pc.ExactMatch++
			} else if diff < 0 {
				pc.SourceALower++
			} else {
				pc.SourceBLower++
			}
			if cB > 0 && float64(absDiff)/float64(cB) <= 0.05 {
				pc.Within5Pct++
			}
			if absDiff >= 50 && len(pc.SampleDiffs) < 8 {
				pc.SampleDiffs = append(pc.SampleDiffs, SampleDelta{
					SKU: sku, Title: title, Date: d,
					PriceA: float64(cA) / 100.0, PriceB: float64(cB) / 100.0,
					PackA: pA, PackB: pB,
				})
			}
		}
		rows.Close()
	}
	if pc.SampledPairs > 0 {
		pc.ExactPct = math.Round(float64(pc.ExactMatch)/float64(pc.SampledPairs)*1000) / 10
		sort.Ints(diffs)
		pc.MedianAbsDiffC = diffs[len(diffs)/2]
	}
	return pc, nil
}

func checkSourceVsLive(db *sql.DB, src, minValidUntil string) (PairwiseCheck, error) {
	pc := PairwiseCheck{SourceA: src + " (latest >= " + minValidUntil + ")", SourceB: "live_ah_regular (price_was)"}
	rows, err := db.Query(`
		WITH latest AS (
			SELECT sku, price_cents, pack_size_raw, valid_until,
			       ROW_NUMBER() OVER (PARTITION BY sku ORDER BY valid_until DESC) rn
			FROM external_price_intervals
			WHERE source = ? AND valid_until >= ?
		)
		SELECT l.sku, pc.title, l.valid_until, l.price_cents, pc.price_was_cents, COALESCE(l.pack_size_raw,''), COALESCE(pc.sales_unit_size,'')
		FROM latest l
		JOIN product_current pc ON pc.sku = l.sku AND pc.active = 1
		WHERE l.rn = 1 AND pc.price_was_cents > 0
	`, src, minValidUntil)
	if err != nil {
		return pc, err
	}
	defer rows.Close()
	var diffs []int
	for rows.Next() {
		var sku int64
		var title, d, pA, pB string
		var cA, cB int
		if err := rows.Scan(&sku, &title, &d, &cA, &cB, &pA, &pB); err != nil {
			return pc, err
		}
		pc.SampledPairs++
		diff := cA - cB
		absDiff := diff
		if absDiff < 0 {
			absDiff = -absDiff
		}
		diffs = append(diffs, absDiff)
		if absDiff == 0 {
			pc.ExactMatch++
		} else if diff < 0 {
			pc.SourceALower++
		} else {
			pc.SourceBLower++
		}
		if cB > 0 && float64(absDiff)/float64(cB) <= 0.05 {
			pc.Within5Pct++
		}
		if absDiff >= 50 && len(pc.SampleDiffs) < 8 {
			pc.SampleDiffs = append(pc.SampleDiffs, SampleDelta{
				SKU: sku, Title: title, Date: d,
				PriceA: float64(cA) / 100.0, PriceB: float64(cB) / 100.0,
				PackA: pA, PackB: pB,
			})
		}
	}
	if pc.SampledPairs > 0 {
		pc.ExactPct = math.Round(float64(pc.ExactMatch)/float64(pc.SampledPairs)*1000) / 10
		sort.Ints(diffs)
		pc.MedianAbsDiffC = diffs[len(diffs)/2]
	}
	return pc, nil
}

func findShrinkflation(db *sql.DB, src string, limit int) ([]ShrinkflationCase, error) {
	rows, err := db.Query(`
		WITH earliest AS (
			SELECT sku, valid_from, price_cents, pack_size_raw, unit_basis, unit_price_eur,
			       ROW_NUMBER() OVER (PARTITION BY sku ORDER BY valid_from ASC) rn
			FROM external_price_intervals
			WHERE source = ? AND unit_basis IN ('KILOGRAM','LITRE') AND unit_price_eur > 0
		)
		SELECT e.sku, pc.title, e.valid_from, substr(pc.last_seen_at,1,10),
		       e.pack_size_raw, pc.sales_unit_size,
		       e.price_cents, pc.price_was_cents,
		       e.unit_price_eur, pc.regular_unit_price_eur
		FROM earliest e
		JOIN product_current pc ON pc.sku = e.sku AND pc.active = 1
		WHERE e.rn = 1
		  AND pc.unit_basis = e.unit_basis
		  AND pc.regular_unit_price_eur > 0
		  AND pc.unit_price_quarantined = 0
		  AND pc.is_approx_weight = 0
		  AND lower(trim(e.pack_size_raw)) != lower(trim(pc.sales_unit_size))
	`, src)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var cases []ShrinkflationCase
	for rows.Next() {
		var sku int64
		var title, oldD, newD, oldPack, newPack string
		var oldC, newC int
		var oldU, newU float64
		if err := rows.Scan(&sku, &title, &oldD, &newD, &oldPack, &newPack, &oldC, &newC, &oldU, &newU); err != nil {
			return nil, err
		}
		if oldC <= 0 || newC <= 0 || oldU <= 0 || newU <= 0 {
			continue
		}
		oldQty := (float64(oldC) / 100.0) / oldU
		newQty := (float64(newC) / 100.0) / newU
		// Strict shrink: same SKU, new pack between 50% and 95% of old pack, unit price rose >= 5%.
		if newQty < oldQty*0.95 && newQty >= oldQty*0.50 && newU > oldU*1.05 {
			pct := math.Round((newU-oldU)/oldU*1000) / 10
			cases = append(cases, ShrinkflationCase{
				SKU: sku, Title: title, OldDate: oldD, NewDate: newD,
				OldPack: oldPack, NewPack: newPack,
				OldPriceEur: float64(oldC) / 100.0, NewPriceEur: float64(newC) / 100.0,
				OldUnitEur: math.Round(oldU*100) / 100, NewUnitEur: math.Round(newU*100) / 100,
				UnitChangePct: pct, Source: src,
			})
		}
	}
	sort.Slice(cases, func(i, j int) bool { return cases[i].UnitChangePct > cases[j].UnitChangePct })
	if len(cases) > limit {
		cases = cases[:limit]
	}
	return cases, nil
}

var reNorm = regexp.MustCompile(`[^a-z0-9]+`)

func normTitle(s string) string {
	return strings.TrimSpace(reNorm.ReplaceAllString(strings.ToLower(s), " "))
}

type orderLine struct {
	date      string
	product   string
	unitCents int
}

func compareOrdersTSV(db *sql.DB, path string, sources []string) (*OrdersReport, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var lines []orderLine
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1024*1024), 4*1024*1024)
	first := true
	idxDate, idxProd, idxPrice, idxStatus := -1, -1, -1, -1
	for sc.Scan() {
		cols := strings.Split(sc.Text(), "\t")
		if first {
			first = false
			for i, h := range cols {
				switch strings.TrimSpace(h) {
				case "date":
					idxDate = i
				case "product":
					idxProd = i
				case "unit_price":
					idxPrice = i
				case "status":
					idxStatus = i
				}
			}
			continue
		}
		if idxDate < 0 || idxProd < 0 || idxPrice < 0 || len(cols) <= idxPrice {
			continue
		}
		if idxStatus >= 0 && idxStatus < len(cols) && strings.TrimSpace(cols[idxStatus]) != "delivered" {
			continue
		}
		p, err := strconv.ParseFloat(strings.TrimSpace(cols[idxPrice]), 64)
		if err != nil || p <= 0 {
			continue
		}
		lines = append(lines, orderLine{
			date:      strings.TrimSpace(cols[idxDate]),
			product:   strings.TrimSpace(cols[idxProd]),
			unitCents: int(math.Round(p * 100.0)),
		})
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}

	// Build exact normalized title -> SKU lookup from live product_current (prefer shop_type='AH', orderable) + external titles.
	titleToSKU := make(map[string]int64)
	liveInfo := make(map[int64]struct {
		title     string
		wasCents  int
		unitEur   float64
		unitBasis string
		pack      string
	})
	rows, err := db.Query(`
		SELECT sku, title, price_was_cents, COALESCE(regular_unit_price_eur, 0), COALESCE(unit_basis, ''), COALESCE(sales_unit_size, '')
		FROM product_current
		ORDER BY active DESC, CASE WHEN shop_type = 'AH' THEN 0 ELSE 1 END, is_orderable DESC, sku ASC
	`)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var sku int64
		var title, basis, pk string
		var wasC int
		var uEur float64
		if err := rows.Scan(&sku, &title, &wasC, &uEur, &basis, &pk); err != nil {
			rows.Close()
			return nil, err
		}
		nt := normTitle(title)
		if _, exists := titleToSKU[nt]; !exists {
			titleToSKU[nt] = sku
		}
		liveInfo[sku] = struct {
			title     string
			wasCents  int
			unitEur   float64
			unitBasis string
			pack      string
		}{title, wasC, uEur, basis, pk}
	}
	rows.Close()

	// Fallback title lookup from external_price_intervals for discontinued items.
	eRows, err := db.Query(`SELECT DISTINCT sku, title FROM external_price_intervals WHERE title IS NOT NULL AND title != ''`)
	if err == nil {
		for eRows.Next() {
			var sku int64
			var title string
			if eRows.Scan(&sku, &title) == nil {
				nt := normTitle(title)
				if _, exists := titleToSKU[nt]; !exists {
					titleToSKU[nt] = sku
				}
			}
		}
		eRows.Close()
	}

	rep := &OrdersReport{TotalOrderLines: len(lines)}
	uniqueNames := make(map[string]bool)
	matchedNames := make(map[string]int64)
	type matchedLine struct {
		sku       int64
		date      string
		product   string
		unitCents int
	}
	var mLines []matchedLine
	for _, l := range lines {
		if rep.OrderDateMin == "" || l.date < rep.OrderDateMin {
			rep.OrderDateMin = l.date
		}
		if rep.OrderDateMax == "" || l.date > rep.OrderDateMax {
			rep.OrderDateMax = l.date
		}
		nt := normTitle(l.product)
		uniqueNames[nt] = true
		if sku, ok := titleToSKU[nt]; ok {
			matchedNames[nt] = sku
			mLines = append(mLines, matchedLine{sku: sku, date: l.date, product: l.product, unitCents: l.unitCents})
		}
	}
	rep.UniqueOrderNames = len(uniqueNames)
	rep.MatchedNamesToSKU = len(matchedNames)
	rep.MatchedLinesToSKU = len(mLines)

	// Compare each matched purchase line against each external source on that exact date.
	for _, src := range sources {
		stat := OrderOracleSourceStat{Source: src}
		stmt, err := db.Prepare(`
			SELECT price_cents, COALESCE(pack_size_raw, '')
			FROM external_price_intervals
			WHERE source = ? AND sku = ? AND ? BETWEEN valid_from AND valid_until
			LIMIT 1
		`)
		if err != nil {
			continue
		}
		for _, ml := range mLines {
			var srcC int
			var srcPack string
			if err := stmt.QueryRow(src, ml.sku, ml.date).Scan(&srcC, &srcPack); err != nil {
				continue
			}
			stat.MatchedLines++
			diff := ml.unitCents - srcC
			if diff == 0 {
				stat.ExactMatch++
				stat.Within1Cent++
			} else {
				if diff == 1 || diff == -1 {
					stat.Within1Cent++
				}
				if diff < 0 {
					stat.PaidBelowSrc++
				} else {
					stat.PaidAboveSrc++
				}
				if (diff > 20 || diff < -20) && len(stat.SampleMismatch) < 8 {
					stat.SampleMismatch = append(stat.SampleMismatch, SampleDelta{
						SKU: ml.sku, Title: ml.product, Date: ml.date,
						PriceA: float64(ml.unitCents) / 100.0, PriceB: float64(srcC) / 100.0,
						PackB: srcPack, Details: "PriceA=paid, PriceB=" + src,
					})
				}
			}
		}
		stmt.Close()
		if stat.MatchedLines > 0 {
			stat.ExactPct = math.Round(float64(stat.ExactMatch)/float64(stat.MatchedLines)*1000) / 10
			rep.OracleBySource = append(rep.OracleBySource, stat)
		}
	}

	// Track personal basket price change: earliest purchase (2022–2024) vs live regular AH price today.
	type skuHist struct {
		orders    int
		firstDate string
		firstPaid int
	}
	bySKU := make(map[int64]*skuHist)
	for _, ml := range mLines {
		h, ok := bySKU[ml.sku]
		if !ok {
			bySKU[ml.sku] = &skuHist{orders: 1, firstDate: ml.date, firstPaid: ml.unitCents}
		} else {
			h.orders++
			if ml.date < h.firstDate {
				h.firstDate = ml.date
				h.firstPaid = ml.unitCents
			}
		}
	}

	var changes []BasketChangeItem
	var pcts []float64
	for sku, h := range bySKU {
		li, ok := liveInfo[sku]
		if !ok || li.wasCents <= 0 || h.firstPaid <= 0 {
			continue
		}
		pct := math.Round(float64(li.wasCents-h.firstPaid)/float64(h.firstPaid)*1000) / 10
		pcts = append(pcts, pct)
		changes = append(changes, BasketChangeItem{
			SKU: sku, Title: li.title, Orders: h.orders,
			FirstDate: h.firstDate, FirstPaidEur: float64(h.firstPaid) / 100.0,
			LiveRegEur: float64(li.wasCents) / 100.0, LiveUnitEur: math.Round(li.unitEur*100) / 100,
			UnitBasis: li.unitBasis, PctChange: pct, LivePack: li.pack,
		})
	}
	if len(pcts) > 0 {
		sort.Float64s(pcts)
		rep.MedianBoughtPct = pcts[len(pcts)/2]
		rep.BoughtComparedCnt = len(pcts)
	}
	// Highlight items bought >= 2 times with biggest regular price rises and drops.
	var frequent []BasketChangeItem
	for _, c := range changes {
		if c.Orders >= 2 {
			frequent = append(frequent, c)
		}
	}
	sort.Slice(frequent, func(i, j int) bool { return frequent[i].PctChange > frequent[j].PctChange })
	if len(frequent) > 12 {
		rep.TopInflationBought = append(rep.TopInflationBought, frequent[:12]...)
	} else {
		rep.TopInflationBought = append(rep.TopInflationBought, frequent...)
	}
	sort.Slice(frequent, func(i, j int) bool { return frequent[i].PctChange < frequent[j].PctChange })
	if len(frequent) > 8 {
		rep.TopDropsBought = append(rep.TopDropsBought, frequent[:8]...)
	} else {
		rep.TopDropsBought = append(rep.TopDropsBought, frequent...)
	}

	// Cross-reference shrinkflation specifically on SKUs Josh has actually bought.
	allShrink, err := findShrinkflation(db, "checkjebon", 500)
	if err == nil {
		for _, sc := range allShrink {
			if _, bought := bySKU[sc.SKU]; bought {
				rep.BoughtShrinkCases = append(rep.BoughtShrinkCases, sc)
			}
		}
	}

	return rep, nil
}

func (r *Report) ToJSON() string {
	b, _ := json.MarshalIndent(r, "", "  ")
	return string(b)
}
