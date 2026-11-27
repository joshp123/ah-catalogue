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

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/pack"
)

type SourceSummary struct {
	Source          string `json:"source"`
	Intervals       int    `json:"intervals"`
	UniqueSKUs      int    `json:"unique_skus"`
	MinDate         string `json:"min_date"`
	MaxDate         string `json:"max_date"`
	OverlapWithLive int    `json:"overlap_with_live_skus"`
}

type SizeChangeSummary struct {
	Source string `json:"source"`
	Total  int    `json:"total_events"`
	ByYear map[string]int `json:"by_year"`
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
	Within5Pct     int           `json:"within_5pct"`
	Within5PctRate float64       `json:"within_5pct_rate"`
	PaidBelowSrc   int           `json:"paid_below_source_likely_bonus"`
	PaidAboveSrc   int           `json:"paid_above_source"`
	SampleMismatch []SampleDelta `json:"sample_mismatches"`
}

type DatedShrinkCase struct {
	SKU            int64   `json:"sku"`
	Title          string  `json:"title"`
	ChangedDate    string  `json:"changed_date"`
	Year           string  `json:"year"`
	OldPack        string  `json:"old_pack"`
	NewPack        string  `json:"new_pack"`
	PackShrinkPct  float64 `json:"pack_shrink_pct"`
	PriceBeforeEur float64 `json:"price_before_eur,omitempty"`
	PriceAfterEur  float64 `json:"price_after_eur,omitempty"`
	UnitBeforeEur  float64 `json:"unit_before_eur,omitempty"`
	UnitAfterEur   float64 `json:"unit_after_eur,omitempty"`
	UnitJumpPct    float64 `json:"unit_jump_pct,omitempty"`
	Source         string  `json:"source"`
	OrdersBought   int     `json:"orders_bought,omitempty"`
	SpendEur       float64 `json:"spend_eur,omitempty"`
}

type MonthlyIndexPoint struct {
	Month        string  `json:"month"` // YYYY-MM
	Index        float64 `json:"index"` // Base 100 at first valid month
	BasketEur    float64 `json:"basket_eur"`
	CoveredSKUs  int     `json:"covered_skus"`
	WeightCovPct float64 `json:"weight_coverage_pct"`
}

type SpendImpactItem struct {
	SKU            int64   `json:"sku"`
	Title          string  `json:"title"`
	Orders         int     `json:"orders"`
	Units          int     `json:"units"`
	TotalSpendEur  float64 `json:"total_spend_eur"`
	Price2022Eur   float64 `json:"price_earliest_eur"`
	EarliestDate   string  `json:"earliest_date"`
	LiveRegEur     float64 `json:"live_regular_eur"`
	LivePack       string  `json:"live_pack"`
	LiveUnitEur    float64 `json:"live_unit_eur"`
	UnitBasis      string  `json:"unit_basis"`
	PctChange      float64 `json:"pct_change"`
	AnnualDeltaEur float64 `json:"annual_budget_impact_eur"`
}

type YearlyOrderSummary struct {
	Year          string  `json:"year"`
	Orders        int     `json:"orders"`
	Lines         int     `json:"lines"`
	GrossShelfEur float64 `json:"gross_shelf_eur"`
	BonusSavedEur float64 `json:"bonus_saved_eur"`
	BonusPct      float64 `json:"bonus_pct"`
	NetPaidEur    float64 `json:"net_paid_eur"`
}

type CategoryInflation struct {
	Category         string  `json:"category"`
	SKUs             int     `json:"skus"`
	TotalSpendEur    float64 `json:"total_spend_eur"`
	AnnualBaseEur    float64 `json:"annual_base_2022_eur"`
	AnnualCurrentEur float64 `json:"annual_current_2026_eur"`
	PctChange        float64 `json:"pct_change"`
	AnnualDeltaEur   float64 `json:"annual_delta_eur"`
}

type MultiYearIndexPoint struct {
	Year         string  `json:"year"`
	Index        float64 `json:"index"` // Base 100 at 2020 (or earliest year)
	OverlapPairs int     `json:"chained_sku_pairs"`
	YoYPct       float64 `json:"yoy_pct"`
}

type RecurringItemTrajectory struct {
	SKU            int64              `json:"sku"`
	Title          string             `json:"title"`
	Category       string             `json:"category"`
	Orders         int                `json:"orders"`
	Units          int                `json:"units"`
	TotalSpendEur  float64            `json:"total_spend_eur"`
	YearlyAvgEur   map[string]float64 `json:"yearly_avg_receipt_eur"`
	LiveRegEur     float64            `json:"live_regular_eur"`
	LivePack       string             `json:"live_pack"`
	LiveUnitEur    float64            `json:"live_unit_eur"`
	UnitBasis      string             `json:"unit_basis"`
	FirstYear      string             `json:"first_year"`
	FirstPriceEur  float64            `json:"first_price_eur"`
	TotalPctChange float64            `json:"total_pct_change"`
	AnnualDeltaEur float64            `json:"annual_budget_impact_eur"`
}

type LongTermAnchorItem struct {
	SKU           int64   `json:"sku"`
	Title         string  `json:"title"`
	Orders        int     `json:"orders"`
	TotalSpendEur float64 `json:"total_spend_eur"`
	EarliestDate  string  `json:"earliest_archive_date"`
	EarliestEur   float64 `json:"earliest_archive_eur"`
	EarliestPack  string  `json:"earliest_pack,omitempty"`
	Price2020Eur  float64 `json:"price_2020_eur,omitempty"`
	Price2022Eur  float64 `json:"price_2022_eur,omitempty"`
	LiveRegEur    float64 `json:"live_regular_eur"`
	LivePack      string  `json:"live_pack"`
	PctChange     float64 `json:"long_term_pct_change"`
}

type OrdersReport struct {
	TotalOrderLines       int                       `json:"total_order_lines"`
	InStoreReceiptsMerged int                       `json:"in_store_receipts_merged,omitempty"`
	InStoreLinesMerged    int                       `json:"in_store_lines_merged,omitempty"`
	InStoreSpendEur       float64                   `json:"in_store_spend_eur,omitempty"`
	InStoreDiscountsEur   float64                   `json:"in_store_discounts_eur,omitempty"`
	UniqueOrderNames      int                       `json:"unique_order_product_names"`
	MatchedNamesToSKU     int                       `json:"matched_names_to_ah_sku"`
	MatchedLinesToSKU     int                       `json:"matched_lines_to_ah_sku"`
	MatchedSpendPct       float64                   `json:"matched_spend_pct"`
	BasketSpendCovPct     float64                   `json:"fixed_basket_spend_coverage_pct"`
	HomonymsDisambiguated int                       `json:"homonyms_disambiguated"`
	OrderDateMin          string                    `json:"order_date_min"`
	OrderDateMax          string                    `json:"order_date_max"`
	TotalSpendEur         float64                   `json:"total_spend_eur"`
	TotalBonusSavedEur    float64                   `json:"total_bonus_saved_eur"`
	OverallBonusPct       float64                   `json:"overall_bonus_pct"`
	YearlySummary         []YearlyOrderSummary      `json:"yearly_summary,omitempty"`
	OracleBySource        []OrderOracleSourceStat   `json:"oracle_by_source"`
	MonthlyBasketIndex    []MonthlyIndexPoint       `json:"monthly_basket_index"`
	MultiYearReceiptIndex []MultiYearIndexPoint     `json:"multiyear_receipt_index"`
	CategoryBreakdown     []CategoryInflation       `json:"category_breakdown"`
	YoYChangesPct         map[string]float64        `json:"yoy_basket_changes_pct"`
	TopSpendImpactUp      []SpendImpactItem         `json:"top_spend_impact_rises"`
	TopSpendImpactDown    []SpendImpactItem         `json:"top_spend_impact_drops"`
	TopRecurringItems     []RecurringItemTrajectory `json:"top_recurring_items"`
	LongTerm10YrAnchors   []LongTermAnchorItem      `json:"long_term_pre2022_anchors,omitempty"`
	BoughtShrinkCases     []DatedShrinkCase         `json:"dated_shrinkflation_on_items_bought"`
}

type Report struct {
	LiveActiveSKUs   int                 `json:"live_active_skus"`
	LiveOrderableAH  int                 `json:"live_orderable_ah"`
	LiveInStoreAH    int                 `json:"live_in_store_only_ah"`
	Sources          []SourceSummary     `json:"sources"`
	SizeChanges      []SizeChangeSummary `json:"size_change_sources"`
	Pairwise         []PairwiseCheck     `json:"pairwise_coherence"`
	RecentShrink2026 []DatedShrinkCase   `json:"recent_shrinkflation_2025_2026"`
	Orders           *OrdersReport       `json:"orders_oracle,omitempty"`
}

func Run(db *sql.DB, ordersTSV, ordersSummaryTSV, posReceiptsJSON string) (*Report, error) {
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

	// Size change sources summary
	scRows, err := db.Query(`
		SELECT source, substr(changed_date,1,4) yr, COUNT(*)
		FROM external_size_changes
		GROUP BY source, yr
		ORDER BY source, yr
	`)
	if err == nil {
		bySrc := make(map[string]*SizeChangeSummary)
		for scRows.Next() {
			var src, yr string
			var c int
			if scRows.Scan(&src, &yr, &c) == nil {
				s, ok := bySrc[src]
				if !ok {
					s = &SizeChangeSummary{Source: src, ByYear: make(map[string]int)}
					bySrc[src] = s
				}
				s.Total += c
				s.ByYear[yr] = c
			}
		}
		scRows.Close()
		for _, s := range bySrc {
			rep.SizeChanges = append(rep.SizeChanges, *s)
		}
		sort.Slice(rep.SizeChanges, func(i, j int) bool { return rep.SizeChanges[i].Source < rep.SizeChanges[j].Source })
	}

	// 2. Pairwise coherence across overlapping (sku, date) points on benchmark dates
	probeDates := []string{"2023-03-15", "2023-09-15", "2024-03-15", "2024-09-15", "2025-03-15", "2025-11-15", "2026-02-15"}
	// Prefer comparing primary full sources against each other
	primarySrcs := []string{"ahprijsindex_full", "zenodo_supermarkets", "checkjebon"}
	var presentPrimary []string
	srcSet := make(map[string]bool)
	for _, s := range srcNames {
		srcSet[s] = true
	}
	for _, s := range primarySrcs {
		if srcSet[s] {
			presentPrimary = append(presentPrimary, s)
		}
	}
	for i := 0; i < len(presentPrimary); i++ {
		for j := i + 1; j < len(presentPrimary); j++ {
			pc, err := checkPairwise(db, presentPrimary[i], presentPrimary[j], probeDates)
			if err == nil && pc.SampledPairs > 0 {
				rep.Pairwise = append(rep.Pairwise, pc)
			}
		}
	}

	// 3. Compare ahprijsindex_full latest (2026-11) vs live product_current regular price (price_was_cents)
	if srcSet["ahprijsindex_full"] {
		if lc, err := checkSourceVsLive(db, "ahprijsindex_full", "2026-11-01"); err == nil && lc.SampledPairs > 0 {
			rep.Pairwise = append(rep.Pairwise, lc)
		}
	}

	// 4. Dated shrinkflation from external_size_changes (2025–2026, gross-vs-gross weight basis!)
	if shrinks, err := loadDatedShrinkflation(db, "2025-01-01", 20); err == nil {
		rep.RecentShrink2026 = shrinks
	}

	// 5. Optional private orders TSV + in-store POS kassabonnen ground-truth comparison + holistic blended basket
	if ordersTSV != "" {
		ordRep, err := compareOrdersTSV(db, ordersTSV, ordersSummaryTSV, posReceiptsJSON, srcNames)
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
			if absDiff >= 50 && len(pc.SampleDiffs) < 6 {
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
		if absDiff >= 50 && len(pc.SampleDiffs) < 6 {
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

// loadDatedShrinkflation reads dated size changes from external_size_changes using consistent gross-vs-gross weight basis.
func loadDatedShrinkflation(db *sql.DB, minDate string, limit int) ([]DatedShrinkCase, error) {
	rows, err := db.Query(`
		SELECT sc.source, sc.sku, COALESCE(pc.title, sc.title, ''), sc.changed_date, sc.old_size, sc.new_size,
		       sc.price_at_change_cents, sc.unit_change_pct
		FROM external_size_changes sc
		LEFT JOIN product_current pc ON pc.sku = sc.sku
		WHERE sc.changed_date >= ?
		ORDER BY sc.changed_date DESC
	`, minDate)
	if err != nil {
		return nil, err
	}
	type rawSC struct {
		src, title, cdate, oldS, newS string
		sku                           int64
		pChange                       int
		uPct                          float64
	}
	var rawList []rawSC
	for rows.Next() {
		var r rawSC
		if err := rows.Scan(&r.src, &r.sku, &r.title, &r.cdate, &r.oldS, &r.newS, &r.pChange, &r.uPct); err != nil {
			rows.Close()
			return nil, err
		}
		rawList = append(rawList, r)
	}
	rows.Close()

	stmtBefore, _ := db.Prepare(`SELECT price_cents FROM external_price_intervals WHERE source = 'ahprijsindex_full' AND sku = ? AND valid_from < ? ORDER BY valid_until DESC LIMIT 1`)
	defer func() {
		if stmtBefore != nil {
			stmtBefore.Close()
		}
	}()
	stmtAfter, _ := db.Prepare(`SELECT price_cents FROM external_price_intervals WHERE source = 'ahprijsindex_full' AND sku = ? AND valid_until >= ? ORDER BY valid_from ASC LIMIT 1`)
	defer func() {
		if stmtAfter != nil {
			stmtAfter.Close()
		}
	}()

	var out []DatedShrinkCase
	for _, r := range rawList {
		src, sku, title, cdate, oldS, newS, pChange, uPct := r.src, r.sku, r.title, r.cdate, r.oldS, r.newS, r.pChange, r.uPct
		pOld := pack.ParsePack(oldS, "", "", "", "")
		pNew := pack.ParsePack(newS, "", "", "", "")
		if pOld.UnitBasis == ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED || pOld.UnitBasis != pNew.UnitBasis || pOld.NetQuantity <= 0 || pNew.NetQuantity <= 0 {
			continue
		}
		if pOld.IsApproximateWeight || pNew.IsApproximateWeight {
			continue
		}
		// Genuine shrink: new gross size between 50% and 95% of old gross size.
		if pNew.NetQuantity >= pOld.NetQuantity*0.95 || pNew.NetQuantity < pOld.NetQuantity*0.50 {
			continue
		}
		shrinkPct := math.Round((1.0-pNew.NetQuantity/pOld.NetQuantity)*1000) / 10
		c := DatedShrinkCase{
			SKU: sku, Title: title, ChangedDate: cdate, Year: cdate[:4],
			OldPack: oldS, NewPack: newS, PackShrinkPct: shrinkPct, Source: src,
		}
		var bCents, aCents int
		if stmtBefore != nil {
			_ = stmtBefore.QueryRow(sku, cdate).Scan(&bCents)
		}
		if stmtAfter != nil {
			_ = stmtAfter.QueryRow(sku, cdate).Scan(&aCents)
		}
		if aCents == 0 && pChange > 0 {
			aCents = pChange
		}
		if bCents == 0 && aCents > 0 {
			bCents = aCents
		}
		if bCents > 0 && aCents > 0 {
			c.PriceBeforeEur = float64(bCents) / 100.0
			c.PriceAfterEur = float64(aCents) / 100.0
			uB := c.PriceBeforeEur / pOld.NetQuantity
			uA := c.PriceAfterEur / pNew.NetQuantity
			c.UnitBeforeEur = math.Round(uB*100) / 100
			c.UnitAfterEur = math.Round(uA*100) / 100
			c.UnitJumpPct = math.Round((uA-uB)/uB*1000) / 10
		} else if uPct > 0 {
			c.UnitJumpPct = uPct
		}
		if c.UnitJumpPct >= 4.0 {
			out = append(out, c)
		}
	}
	// Deduplicate across sources by (sku, year, old_size, new_size), preferring ahprijsindex_full > allesupers > checkjebon.
	srcRank := map[string]int{"ahprijsindex_full": 0, "allesupers_krimpflatie": 1, "checkjebon": 2}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Year != out[j].Year {
			return out[i].Year > out[j].Year
		}
		if out[i].SKU != out[j].SKU {
			return out[i].UnitJumpPct > out[j].UnitJumpPct
		}
		return srcRank[out[i].Source] < srcRank[out[j].Source]
	})
	seenKey := make(map[string]bool)
	dedup := out[:0]
	for _, c := range out {
		k := fmt.Sprintf("%d|%s|%s|%s", c.SKU, c.Year, normTitle(c.OldPack), normTitle(c.NewPack))
		if seenKey[k] {
			continue
		}
		seenKey[k] = true
		dedup = append(dedup, c)
	}
	out = dedup
	sort.Slice(out, func(i, j int) bool {
		if out[i].Year != out[j].Year {
			return out[i].Year > out[j].Year
		}
		return out[i].UnitJumpPct > out[j].UnitJumpPct
	})
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

var reNorm = regexp.MustCompile(`[^a-z0-9]+`)

func normTitle(s string) string {
	return strings.TrimSpace(reNorm.ReplaceAllString(strings.ToLower(s), " "))
}

type orderLine struct {
	date      string
	product   string
	qty       int
	unitCents int
	lineCents int
}

func compareOrdersTSV(db *sql.DB, path, summaryPath, posReceiptsPath string, sources []string) (*OrdersReport, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	var lines []orderLine
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1024*1024), 4*1024*1024)
	first := true
	idxDate, idxProd, idxQty, idxPrice, idxTotal, idxStatus := -1, -1, -1, -1, -1, -1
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
				case "quantity":
					idxQty = i
				case "unit_price":
					idxPrice = i
				case "line_total":
					idxTotal = i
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
		qty := 1
		if idxQty >= 0 && idxQty < len(cols) {
			if q, qErr := strconv.Atoi(strings.TrimSpace(cols[idxQty])); qErr == nil && q > 0 {
				qty = q
			}
		}
		uc := int(math.Round(p * 100.0))
		lc := uc * qty
		if idxTotal >= 0 && idxTotal < len(cols) {
			if lt, lErr := strconv.ParseFloat(strings.TrimSpace(cols[idxTotal]), 64); lErr == nil && lt > 0 {
				lc = int(math.Round(lt * 100.0))
			}
		}
		lines = append(lines, orderLine{
			date:      strings.TrimSpace(cols[idxDate]),
			product:   strings.TrimSpace(cols[idxProd]),
			qty:       qty,
			unitCents: uc,
			lineCents: lc,
		})
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}

	// Build ALL candidate SKUs per normalized title (to disambiguate homonyms like 500ml vs 1L olive oil by price!).
	type liveMeta struct {
		title     string
		category  string
		wasCents  int
		unitEur   float64
		unitBasis string
		pack      string
	}
	titleCandidates := make(map[string][]int64)
	seenCand := make(map[string]map[int64]bool)
	liveInfo := make(map[int64]liveMeta)
	addCand := func(nt string, sku int64) {
		if nt == "" || sku <= 0 {
			return
		}
		if seenCand[nt] == nil {
			seenCand[nt] = make(map[int64]bool)
		}
		if !seenCand[nt][sku] {
			seenCand[nt][sku] = true
			titleCandidates[nt] = append(titleCandidates[nt], sku)
		}
	}

	rows, err := db.Query(`
		SELECT sku, title, COALESCE(category, ''), price_was_cents, COALESCE(regular_unit_price_eur, 0), COALESCE(unit_basis, ''), COALESCE(sales_unit_size, '')
		FROM product_current
		ORDER BY active DESC, CASE WHEN shop_type = 'AH' THEN 0 ELSE 1 END, is_orderable DESC, sku ASC
	`)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var sku int64
		var title, cat, basis, pk string
		var wasC int
		var uEur float64
		if err := rows.Scan(&sku, &title, &cat, &wasC, &uEur, &basis, &pk); err != nil {
			rows.Close()
			return nil, err
		}
		addCand(normTitle(title), sku)
		liveInfo[sku] = liveMeta{title, cat, wasC, uEur, basis, pk}
	}
	rows.Close()

	eRows, err := db.Query(`SELECT DISTINCT sku, title FROM external_price_intervals WHERE title IS NOT NULL AND title != ''`)
	if err == nil {
		for eRows.Next() {
			var sku int64
			var title string
			if eRows.Scan(&sku, &title) == nil {
				addCand(normTitle(title), sku)
			}
		}
		eRows.Close()
	}

	// Price lookup statement for homonym disambiguation (prefer ahprijsindex_full, then zenodo, then checkjebon).
	stmtHistPrice, err := db.Prepare(`
		SELECT price_cents
		FROM external_price_intervals
		WHERE sku = ? AND ? BETWEEN valid_from AND valid_until
		ORDER BY CASE source
			WHEN 'ahprijsindex_full' THEN 0
			WHEN 'mealieshopper_ahprijsindex' THEN 1
			WHEN 'zenodo_supermarkets' THEN 2
			WHEN 'checkjebon' THEN 3
			ELSE 4 END
		LIMIT 1
	`)
	if err != nil {
		return nil, err
	}
	defer stmtHistPrice.Close()

	rep := &OrdersReport{TotalOrderLines: len(lines), YoYChangesPct: make(map[string]float64)}
	uniqueNames := make(map[string]bool)
	matchedNames := make(map[string]bool)
	type matchedLine struct {
		sku       int64
		date      string
		product   string
		qty       int
		unitCents int
		lineCents int
	}
	var mLines []matchedLine
	totalSpendCents := 0
	for _, l := range lines {
		totalSpendCents += l.lineCents
		if rep.OrderDateMin == "" || l.date < rep.OrderDateMin {
			rep.OrderDateMin = l.date
		}
		if rep.OrderDateMax == "" || l.date > rep.OrderDateMax {
			rep.OrderDateMax = l.date
		}
		nt := normTitle(l.product)
		uniqueNames[nt] = true
		cands := titleCandidates[nt]
		if len(cands) == 0 {
			continue
		}
		chosen := cands[0]
		if len(cands) > 1 {
			bestSKU := cands[0]
			bestDiff := math.MaxInt32
			for _, cand := range cands {
				var pc int
				if err := stmtHistPrice.QueryRow(cand, l.date).Scan(&pc); err != nil {
					if li, ok := liveInfo[cand]; ok && li.wasCents > 0 {
						pc = li.wasCents
					}
				}
				if pc > 0 {
					diff := l.unitCents - pc
					if diff < 0 {
						diff = -diff
					}
					if diff < bestDiff {
						bestDiff = diff
						bestSKU = cand
					}
				}
			}
			if bestSKU != chosen {
				rep.HomonymsDisambiguated++
			}
			chosen = bestSKU
		}
		matchedNames[nt] = true
		mLines = append(mLines, matchedLine{sku: chosen, date: l.date, product: l.product, qty: l.qty, unitCents: l.unitCents, lineCents: l.lineCents})
	}
	rep.UniqueOrderNames = len(uniqueNames)
	rep.MatchedNamesToSKU = len(matchedNames)

	// Merge optional AH in-store POS kassabonnen JSON (exact POS ID -> AH webshop SKU mapping!).
	if posReceiptsPath != "" {
		if raw, err := os.ReadFile(posReceiptsPath); err == nil {
			var posDump struct {
				PosToSku map[string]int64 `json:"posToSku"`
				Details  []struct {
					DateTime string `json:"dateTime"`
					Products []struct {
						ID       int64  `json:"id"`
						Quantity int    `json:"quantity"`
						Name     string `json:"name"`
						Amount   struct {
							Amount float64 `json:"amount"`
						} `json:"amount"`
					} `json:"products"`
					Discounts []struct {
						Name   string `json:"name"`
						Amount struct {
							Amount float64 `json:"amount"`
						} `json:"amount"`
					} `json:"discounts"`
				} `json:"details"`
			}
			if json.Unmarshal(raw, &posDump) == nil {
				rep.InStoreReceiptsMerged = len(posDump.Details)
				posSpendC := 0
				posDiscC := 0
				for _, r := range posDump.Details {
					dt := r.DateTime
					if len(dt) >= 10 {
						dt = dt[:10]
					}
					for _, d := range r.Discounts {
						posDiscC += int(math.Round(math.Abs(d.Amount.Amount) * 100.0))
					}
					for _, p := range r.Products {
						lc := int(math.Round(p.Amount.Amount * 100.0))
						if lc <= 0 || p.Quantity <= 0 {
							continue
						}
						rep.InStoreLinesMerged++
						rep.TotalOrderLines++
						totalSpendCents += lc
						posSpendC += lc
						sku := posDump.PosToSku[strconv.FormatInt(p.ID, 10)]
						if sku > 0 {
							uc := int(math.Round(float64(lc) / float64(p.Quantity)))
							mLines = append(mLines, matchedLine{
								sku: sku, date: dt, product: p.Name,
								qty: p.Quantity, unitCents: uc, lineCents: lc,
							})
						}
					}
				}
				rep.InStoreSpendEur = math.Round(float64(posSpendC)) / 100.0
				rep.InStoreDiscountsEur = math.Round(float64(posDiscC)) / 100.0
			}
		}
	}

	rep.MatchedLinesToSKU = len(mLines)
	rep.TotalSpendEur = math.Round(float64(totalSpendCents)) / 100.0
	matchedSpendCents := 0
	for _, ml := range mLines {
		matchedSpendCents += ml.lineCents
	}
	if totalSpendCents > 0 {
		rep.MatchedSpendPct = math.Round(float64(matchedSpendCents)/float64(totalSpendCents)*1000) / 10
	}

	// Optional yearly order summary + Bonusvoordeel from orders-summary-tsv.
	if summaryPath != "" {
		if sf, sErr := os.Open(summaryPath); sErr == nil {
			ssc := bufio.NewScanner(sf)
			firstS := true
			iDate, iLines, iSub, iBonus := -1, -1, -1, -1
			byYr := make(map[string]*YearlyOrderSummary)
			for ssc.Scan() {
				cols := strings.Split(ssc.Text(), "\t")
				if firstS {
					firstS = false
					for i, h := range cols {
						switch strings.TrimSpace(h) {
						case "date":
							iDate = i
						case "lines":
							iLines = i
						case "computed_subtotal":
							iSub = i
						case "bonus_total":
							iBonus = i
						}
					}
					continue
				}
				if iDate < 0 || iSub < 0 || len(cols) <= iSub {
					continue
				}
				d := strings.TrimSpace(cols[iDate])
				if len(d) < 4 {
					continue
				}
				yr := d[:4]
				ys, ok := byYr[yr]
				if !ok {
					ys = &YearlyOrderSummary{Year: yr}
					byYr[yr] = ys
				}
				ys.Orders++
				if iLines >= 0 && iLines < len(cols) {
					n, _ := strconv.Atoi(strings.TrimSpace(cols[iLines]))
					ys.Lines += n
				}
				sub, _ := strconv.ParseFloat(strings.TrimSpace(cols[iSub]), 64)
				bon := 0.0
				if iBonus >= 0 && iBonus < len(cols) {
					bon, _ = strconv.ParseFloat(strings.TrimSpace(cols[iBonus]), 64)
				}
				ys.GrossShelfEur += sub
				ys.BonusSavedEur += bon
				ys.NetPaidEur += sub - bon
			}
			sf.Close()
			var totGross, totBon float64
			for _, ys := range byYr {
				totGross += ys.GrossShelfEur
				totBon += ys.BonusSavedEur
				if ys.GrossShelfEur > 0 {
					ys.BonusPct = math.Round(ys.BonusSavedEur/ys.GrossShelfEur*1000) / 10
				}
				ys.GrossShelfEur = math.Round(ys.GrossShelfEur*100) / 100
				ys.BonusSavedEur = math.Round(ys.BonusSavedEur*100) / 100
				ys.NetPaidEur = math.Round(ys.NetPaidEur*100) / 100
				rep.YearlySummary = append(rep.YearlySummary, *ys)
			}
			sort.Slice(rep.YearlySummary, func(i, j int) bool { return rep.YearlySummary[i].Year < rep.YearlySummary[j].Year })
			rep.TotalBonusSavedEur = math.Round(totBon*100) / 100
			if totGross > 0 {
				rep.OverallBonusPct = math.Round(totBon/totGross*1000) / 10
			}
		}
	}

	// Oracle comparison by source (using disambiguated SKUs!).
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
			absDiff := diff
			if absDiff < 0 {
				absDiff = -absDiff
			}
			if absDiff == 0 {
				stat.ExactMatch++
			} else if diff < 0 {
				stat.PaidBelowSrc++
			} else {
				stat.PaidAboveSrc++
			}
			if srcC > 0 && float64(absDiff)/float64(srcC) <= 0.05 {
				stat.Within5Pct++
			}
			if absDiff >= 25 && len(stat.SampleMismatch) < 6 {
				stat.SampleMismatch = append(stat.SampleMismatch, SampleDelta{
					SKU: ml.sku, Title: ml.product, Date: ml.date,
					PriceA: float64(ml.unitCents) / 100.0, PriceB: float64(srcC) / 100.0,
					PackB: srcPack, Details: "PriceA=receipt_regular, PriceB=" + src,
				})
			}
		}
		stmt.Close()
		if stat.MatchedLines > 0 {
			stat.ExactPct = math.Round(float64(stat.ExactMatch)/float64(stat.MatchedLines)*1000) / 10
			stat.Within5PctRate = math.Round(float64(stat.Within5Pct)/float64(stat.MatchedLines)*1000) / 10
			rep.OracleBySource = append(rep.OracleBySource, stat)
		}
	}

	// Aggregate per-SKU spend, order count, and per-year receipt averages for holistic basket & multi-year analysis.
	type yrAgg struct {
		units      int
		spendCents int
		unitSum    int
		lineCount  int
	}
	type skuSpend struct {
		orders     int
		units      int
		spendCents int
		firstDate  string
		firstCents int
		byYear     map[string]*yrAgg
	}
	bySKU := make(map[int64]*skuSpend)
	for _, ml := range mLines {
		yr := ""
		if len(ml.date) >= 4 {
			yr = ml.date[:4]
		}
		s, ok := bySKU[ml.sku]
		if !ok {
			s = &skuSpend{
				orders: 1, units: ml.qty, spendCents: ml.lineCents,
				firstDate: ml.date, firstCents: ml.unitCents,
				byYear: make(map[string]*yrAgg),
			}
			bySKU[ml.sku] = s
		} else {
			s.orders++
			s.units += ml.qty
			s.spendCents += ml.lineCents
			if ml.date < s.firstDate {
				s.firstDate = ml.date
				s.firstCents = ml.unitCents
			}
		}
		if yr != "" {
			ya, ok := s.byYear[yr]
			if !ok {
				ya = &yrAgg{}
				s.byYear[yr] = ya
			}
			ya.units += ml.qty
			ya.spendCents += ml.lineCents
			ya.unitSum += ml.unitCents
			ya.lineCount++
		}
	}

	// Dynamic span in years from earliest active delivery era (2020-06 if orders start earlier, else OrderDateMin) to OrderDateMax.
	yearsSpan := 4.4
	if len(rep.OrderDateMin) >= 7 && len(rep.OrderDateMax) >= 7 {
		y1, _ := strconv.Atoi(rep.OrderDateMin[:4])
		m1, _ := strconv.Atoi(rep.OrderDateMin[5:7])
		y2, _ := strconv.Atoi(rep.OrderDateMax[:4])
		m2, _ := strconv.Atoi(rep.OrderDateMax[5:7])
		// Use 2020-06 as effective regular-ordering start if only sparse 2017-2019 orders exist.
		if y1 < 2020 {
			y1, m1 = 2020, 6
		}
		span := float64((y2-y1)*12+(m2-m1)) / 12.0
		if span >= 1.0 {
			yearsSpan = span
		}
	}

	// Chained multi-year personal receipt index (2020 -> 2026) directly from actual receipt unit prices on overlapping SKUs!
	chainYears := []string{"2020", "2021", "2022", "2023", "2024", "2025", "2026"}
	chainIdx := 100.0
	for i, yr := range chainYears {
		if i == 0 {
			rep.MultiYearReceiptIndex = append(rep.MultiYearReceiptIndex, MultiYearIndexPoint{Year: yr, Index: 100.0})
			continue
		}
		prevYr := chainYears[i-1]
		var prevCost, currCost float64
		pairs := 0
		for _, sp := range bySKU {
			a, okA := sp.byYear[prevYr]
			b, okB := sp.byYear[yr]
			if !okA || !okB || a.lineCount == 0 || b.lineCount == 0 {
				continue
			}
			avgA := float64(a.unitSum) / float64(a.lineCount)
			avgB := float64(b.unitSum) / float64(b.lineCount)
			// Guard against extreme pack/homonym noise (>2.2x single-year jump).
			if avgA <= 0 || avgB/avgA > 2.2 || avgB/avgA < 0.45 {
				continue
			}
			w := float64(a.units+b.units) / 2.0
			prevCost += w * avgA
			currCost += w * avgB
			pairs++
		}
		if prevCost > 0 && pairs > 0 {
			ratio := currCost / prevCost
			chainIdx = chainIdx * ratio
			rep.MultiYearReceiptIndex = append(rep.MultiYearReceiptIndex, MultiYearIndexPoint{
				Year: yr, Index: math.Round(chainIdx*10) / 10, OverlapPairs: pairs,
				YoYPct: math.Round((ratio-1.0)*1000) / 10,
			})
		}
	}

	// Build monthly spend-weighted blended basket index (2022-08 through 2026-11) using ahprijsindex_full clean regular prices.
	// Use every SKU bought >= 2 times with live price + historical coverage; weight each SKU by annual units bought.
	var months []string
	for y := 2022; y <= 2026; y++ {
		mStart, mEnd := 1, 12
		if y == 2022 {
			mStart = 8
		}
		if y == 2026 {
			mEnd = 11
		}
		for m := mStart; m <= mEnd; m++ {
			months = append(months, fmt.Sprintf("%04d-%02d", y, m))
		}
	}

	stmtAhpiMonth, _ := db.Prepare(`
		SELECT price_cents
		FROM external_price_intervals
		WHERE source = 'ahprijsindex_full' AND sku = ? AND ? BETWEEN valid_from AND valid_until
		LIMIT 1
	`)
	defer func() {
		if stmtAhpiMonth != nil {
			stmtAhpiMonth.Close()
		}
	}()

	// Pick core recurring basket: SKUs bought >= 2 times that have a price in late 2022 (2022-08..2022-12) AND today (2026-11).
	type basketSKU struct {
		sku          int64
		annualUnits  float64
		totalSpend   float64
		baseCents    int
		baseDate     string
		monthlyCents map[string]int
	}
	var basket []basketSKU
	totalBasketBaseCost := 0.0
	basketSpendCents := 0
	for sku, sp := range bySKU {
		if sp.orders < 2 {
			continue
		}
		li, ok := liveInfo[sku]
		if !ok || li.wasCents <= 0 {
			continue
		}
		mc := make(map[string]int)
		for _, ym := range months {
			probeDate := ym + "-15"
			if ym == "2026-11" {
				mc[ym] = li.wasCents
				continue
			}
			var c int
			if stmtAhpiMonth != nil && stmtAhpiMonth.QueryRow(sku, probeDate).Scan(&c) == nil && c > 0 {
				mc[ym] = c
			}
		}
		// Require price in 2022-09 (or 2022-08 / 2022-10) AND 2026-11 so basket composition is strictly fixed.
		baseC := mc["2022-09"]
		baseD := "2022-09"
		if baseC == 0 {
			baseC = mc["2022-08"]
			baseD = "2022-08"
		}
		if baseC == 0 {
			baseC = mc["2022-10"]
			baseD = "2022-10"
		}
		if baseC == 0 {
			continue
		}
		lastC := baseC
		for _, ym := range months {
			if c, ok := mc[ym]; ok && c > 0 {
				lastC = c
			} else {
				mc[ym] = lastC
			}
		}
		annUnits := float64(sp.units) / yearsSpan
		basket = append(basket, basketSKU{
			sku: sku, annualUnits: annUnits, totalSpend: float64(sp.spendCents) / 100.0,
			baseCents: baseC, baseDate: baseD, monthlyCents: mc,
		})
		totalBasketBaseCost += annUnits * (float64(baseC) / 100.0)
		basketSpendCents += sp.spendCents
	}
	if totalSpendCents > 0 {
		rep.BasketSpendCovPct = math.Round(float64(basketSpendCents)/float64(totalSpendCents)*1000) / 10
	}

	if totalBasketBaseCost > 0 {
		idxByMonth := make(map[string]float64)
		for _, ym := range months {
			cost := 0.0
			for _, b := range basket {
				cost += b.annualUnits * (float64(b.monthlyCents[ym]) / 100.0)
			}
			idx := math.Round((cost/totalBasketBaseCost)*1000) / 10
			idxByMonth[ym] = idx
			rep.MonthlyBasketIndex = append(rep.MonthlyBasketIndex, MonthlyIndexPoint{
				Month: ym, Index: idx, BasketEur: math.Round(cost*100) / 100,
				CoveredSKUs: len(basket), WeightCovPct: rep.BasketSpendCovPct,
			})
		}
		for _, pair := range [][2]string{
			{"2022-09", "2023-09"},
			{"2023-09", "2024-09"},
			{"2024-09", "2025-09"},
			{"2025-09", "2026-09"},
			{"2025-11", "2026-11"},
			{"2022-09", "2026-11"},
		} {
			a, okA := idxByMonth[pair[0]]
			b, okB := idxByMonth[pair[1]]
			if okA && okB && a > 0 {
				rep.YoYChangesPct[pair[0]+"_to_"+pair[1]] = math.Round((b-a)/a*1000) / 10
			}
		}

		// Category-level spend-weighted inflation breakdown across the fixed 2022->2026 basket.
		catMap := make(map[string]*CategoryInflation)
		for _, b := range basket {
			li := liveInfo[b.sku]
			cat := li.category
			if cat == "" {
				cat = "Overig"
			}
			ci, ok := catMap[cat]
			if !ok {
				ci = &CategoryInflation{Category: cat}
				catMap[cat] = ci
			}
			ci.SKUs++
			ci.TotalSpendEur += b.totalSpend
			ci.AnnualBaseEur += b.annualUnits * (float64(b.baseCents) / 100.0)
			ci.AnnualCurrentEur += b.annualUnits * (float64(li.wasCents) / 100.0)
		}
		for _, ci := range catMap {
			ci.AnnualDeltaEur = math.Round((ci.AnnualCurrentEur-ci.AnnualBaseEur)*100) / 100
			if ci.AnnualBaseEur > 0 {
				ci.PctChange = math.Round((ci.AnnualCurrentEur-ci.AnnualBaseEur)/ci.AnnualBaseEur*1000) / 10
			}
			ci.TotalSpendEur = math.Round(ci.TotalSpendEur*100) / 100
			ci.AnnualBaseEur = math.Round(ci.AnnualBaseEur*100) / 100
			ci.AnnualCurrentEur = math.Round(ci.AnnualCurrentEur*100) / 100
			rep.CategoryBreakdown = append(rep.CategoryBreakdown, *ci)
		}
		sort.Slice(rep.CategoryBreakdown, func(i, j int) bool { return rep.CategoryBreakdown[i].TotalSpendEur > rep.CategoryBreakdown[j].TotalSpendEur })
	}

	// Top spend-weighted annual budget impact (rises & drops) — eliminates low-spend flukes!
	var impacts []SpendImpactItem
	for _, b := range basket {
		li := liveInfo[b.sku]
		sp := bySKU[b.sku]
		liveEur := float64(li.wasCents) / 100.0
		baseEur := float64(b.baseCents) / 100.0
		pct := math.Round((liveEur-baseEur)/baseEur*1000) / 10
		annDelta := math.Round(b.annualUnits*(liveEur-baseEur)*100) / 100
		impacts = append(impacts, SpendImpactItem{
			SKU: b.sku, Title: li.title, Orders: sp.orders, Units: sp.units,
			TotalSpendEur: math.Round(b.totalSpend*100) / 100,
			Price2022Eur: baseEur, EarliestDate: b.baseDate,
			LiveRegEur: liveEur, LivePack: li.pack,
			LiveUnitEur: math.Round(li.unitEur*100) / 100, UnitBasis: li.unitBasis,
			PctChange: pct, AnnualDeltaEur: annDelta,
		})
	}
	sort.Slice(impacts, func(i, j int) bool { return impacts[i].AnnualDeltaEur > impacts[j].AnnualDeltaEur })
	if len(impacts) > 12 {
		rep.TopSpendImpactUp = append(rep.TopSpendImpactUp, impacts[:12]...)
	} else {
		rep.TopSpendImpactUp = append(rep.TopSpendImpactUp, impacts...)
	}
	sort.Slice(impacts, func(i, j int) bool { return impacts[i].AnnualDeltaEur < impacts[j].AnnualDeltaEur })
	if len(impacts) > 8 {
		rep.TopSpendImpactDown = append(rep.TopSpendImpactDown, impacts[:8]...)
	} else {
		rep.TopSpendImpactDown = append(rep.TopSpendImpactDown, impacts...)
	}

	// Top 30 recurring staples (bought >= 4 orders) with full 2020..2026 yearly receipt trajectories!
	var recurring []RecurringItemTrajectory
	for sku, sp := range bySKU {
		if sp.orders < 4 {
			continue
		}
		li, ok := liveInfo[sku]
		if !ok || li.wasCents <= 0 {
			continue
		}
		yrAvg := make(map[string]float64)
		firstYr := ""
		firstEur := 0.0
		for _, yr := range []string{"2017", "2018", "2019", "2020", "2021", "2022", "2023", "2024", "2025", "2026"} {
			if ya, ok := sp.byYear[yr]; ok && ya.lineCount > 0 {
				avg := math.Round(float64(ya.unitSum)/float64(ya.lineCount)) / 100.0
				yrAvg[yr] = avg
				if firstYr == "" {
					firstYr = yr
					firstEur = avg
				}
			}
		}
		liveEur := float64(li.wasCents) / 100.0
		totPct := 0.0
		annDelta := 0.0
		if firstEur > 0 {
			totPct = math.Round((liveEur-firstEur)/firstEur*1000) / 10
			annDelta = math.Round((float64(sp.units)/yearsSpan)*(liveEur-firstEur)*100) / 100
		}
		recurring = append(recurring, RecurringItemTrajectory{
			SKU: sku, Title: li.title, Category: li.category,
			Orders: sp.orders, Units: sp.units, TotalSpendEur: math.Round(float64(sp.spendCents)) / 100.0,
			YearlyAvgEur: yrAvg, LiveRegEur: liveEur, LivePack: li.pack,
			LiveUnitEur: math.Round(li.unitEur*100) / 100, UnitBasis: li.unitBasis,
			FirstYear: firstYr, FirstPriceEur: firstEur, TotalPctChange: totPct, AnnualDeltaEur: annDelta,
		})
	}
	sort.Slice(recurring, func(i, j int) bool { return recurring[i].TotalSpendEur > recurring[j].TotalSpendEur })
	if len(recurring) > 30 {
		recurring = recurring[:30]
	}
	rep.TopRecurringItems = recurring

	// Long-term pre-2022 archive anchors (Common Crawl 2015-2022 + Wayback) on items Josh actually bought!
	stmtCC, _ := db.Prepare(`
		SELECT valid_from, price_cents, COALESCE(pack_size_raw, '')
		FROM external_price_intervals
		WHERE source IN ('commoncrawl_ah', 'wayback_ah') AND sku = ? AND valid_from < '2022-07-01'
		ORDER BY valid_from ASC
	`)
	if stmtCC != nil {
		var anchors []LongTermAnchorItem
		for sku, sp := range bySKU {
			if sp.orders < 2 {
				continue
			}
			li, ok := liveInfo[sku]
			if !ok || li.wasCents <= 0 {
				continue
			}
			cRows, qErr := stmtCC.Query(sku)
			if qErr != nil {
				continue
			}
			var earlyD, earlyPk string
			var earlyC, c2020 int
			for cRows.Next() {
				var d, pk string
				var c int
				if cRows.Scan(&d, &c, &pk) == nil && c > 0 {
					if earlyC == 0 {
						earlyD, earlyC, earlyPk = d, c, pk
					}
					if strings.HasPrefix(d, "2020-") && c2020 == 0 {
						c2020 = c
					}
				}
			}
			cRows.Close()
			if earlyC == 0 {
				continue
			}
			var c2022 int
			if stmtAhpiMonth != nil {
				_ = stmtAhpiMonth.QueryRow(sku, "2022-09-15").Scan(&c2022)
			}
			earlyEur := float64(earlyC) / 100.0
			liveEur := float64(li.wasCents) / 100.0
			pct := math.Round((liveEur-earlyEur)/earlyEur*1000) / 10
			anchors = append(anchors, LongTermAnchorItem{
				SKU: sku, Title: li.title, Orders: sp.orders,
				TotalSpendEur: math.Round(float64(sp.spendCents)) / 100.0,
				EarliestDate: earlyD, EarliestEur: earlyEur, EarliestPack: earlyPk,
				Price2020Eur: float64(c2020) / 100.0, Price2022Eur: float64(c2022) / 100.0,
				LiveRegEur: liveEur, LivePack: li.pack, PctChange: pct,
			})
		}
		stmtCC.Close()
		sort.Slice(anchors, func(i, j int) bool {
			if anchors[i].EarliestDate[:4] != anchors[j].EarliestDate[:4] {
				return anchors[i].EarliestDate[:4] < anchors[j].EarliestDate[:4]
			}
			return anchors[i].TotalSpendEur > anchors[j].TotalSpendEur
		})
		if len(anchors) > 40 {
			anchors = anchors[:40]
		}
		rep.LongTerm10YrAnchors = anchors
	}

	// Exact dated shrinkflation on items Josh actually bought (from external_size_changes, gross-vs-gross basis!).
	allDatedShrink, err := loadDatedShrinkflation(db, "2022-01-01", 0)
	if err == nil {
		for _, sc := range allDatedShrink {
			if sp, bought := bySKU[sc.SKU]; bought {
				sc.OrdersBought = sp.orders
				sc.SpendEur = math.Round(float64(sp.spendCents)) / 100.0
				rep.BoughtShrinkCases = append(rep.BoughtShrinkCases, sc)
			}
		}
		sort.Slice(rep.BoughtShrinkCases, func(i, j int) bool {
			if rep.BoughtShrinkCases[i].ChangedDate != rep.BoughtShrinkCases[j].ChangedDate {
				return rep.BoughtShrinkCases[i].ChangedDate > rep.BoughtShrinkCases[j].ChangedDate
			}
			return rep.BoughtShrinkCases[i].SpendEur > rep.BoughtShrinkCases[j].SpendEur
		})
	}

	return rep, nil
}

func (r *Report) ToJSON() string {
	b, _ := json.MarshalIndent(r, "", "  ")
	return string(b)
}
