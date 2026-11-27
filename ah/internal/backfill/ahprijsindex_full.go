package backfill

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/pack"
	"github.com/joshp123/ah-catalogue/ah/internal/store"
)

var (
	reNextData = regexp.MustCompile(`<script id="__NEXT_DATA__"[^>]*>(.*?)</script>`)
	reNextF    = regexp.MustCompile(`(?s)self\.__next_f\.push\(\[1,"(.*?)"\]\)`)
)

func isoWeekMonday(isoYear, isoWeek int) string {
	// ISO 8601 week 1 always contains January 4.
	jan4 := time.Date(isoYear, time.January, 4, 0, 0, 0, 0, time.UTC)
	wd := int(jan4.Weekday())
	if wd == 0 {
		wd = 7 // Sunday = 7
	}
	week1Monday := jan4.AddDate(0, 0, -(wd - 1))
	return week1Monday.AddDate(0, 0, (isoWeek-1)*7).Format("2006-01-02")
}

func (r *Runner) fetchAhprijsindexBuildID(ctx context.Context) (string, error) {
	b, err := r.fetchBytes(ctx, "https://ahprijsindex.nl/product/2465")
	if err != nil {
		return "", err
	}
	m := reNextData.FindSubmatch(b)
	if m == nil {
		return "", fmt.Errorf("__NEXT_DATA__ not found on ahprijsindex.nl")
	}
	var nd struct {
		BuildID string `json:"buildId"`
	}
	if err := json.Unmarshal(m[1], &nd); err != nil {
		return "", err
	}
	if nd.BuildID == "" {
		return "", fmt.Errorf("empty buildId on ahprijsindex.nl")
	}
	return nd.BuildID, nil
}

type ahpiPageJSON struct {
	PageProps struct {
		ProductInfo *struct {
			ProductID    int64  `json:"product_id"`
			ProductTitle string `json:"product_title"`
			ProductBrand string `json:"product_brand"`
			ProductSize  string `json:"product_size"`
		} `json:"productInfo"`
		Prices []struct {
			Price          json.RawMessage `json:"price"`
			ProductID      int64           `json:"product_id"`
			ISOWeek        int             `json:"isoweek"`
			ISOYear        int             `json:"isoyear"`
			IsInterpolated bool            `json:"is_interpolated"`
		} `json:"prices"`
		Discounts []struct {
			ProductID        int64           `json:"product_id"`
			BonusRange       string          `json:"bonus_range"`
			BonusPrice       json.RawMessage `json:"bonus_price"`
			BonusShieldText  string          `json:"bonus_shieldtext"`
			BonusSubtitle    string          `json:"bonus_subtitle"`
			BonusTieredOffer []string        `json:"bonus_tieredoffer"`
		} `json:"discounts"`
		SizeHistory []struct {
			ProductID      int64  `json:"product_id"`
			ISOWeekChanged int    `json:"isoweek_changed"`
			ISOYearChanged int    `json:"isoyear_changed"`
			PrevSize       string `json:"prev_size"`
		} `json:"sizeHistory"`
	} `json:"pageProps"`
}

func parseJSONPriceCents(raw json.RawMessage) int32 {
	s := strings.TrimSpace(string(raw))
	s = strings.Trim(s, `"`)
	if s == "" || s == "null" {
		return 0
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || v <= 0 {
		return 0
	}
	return int32(math.Round(v * 100.0))
}

func parsePgDateRange(r string) (string, string) {
	// "[2026-11-09,2026-11-16)" -> ("2026-11-09", "2026-11-15")
	trimmed := strings.TrimSpace(r)
	exclusiveEnd := strings.HasSuffix(trimmed, ")")
	trimmed = strings.Trim(trimmed, "[]()")
	parts := strings.Split(trimmed, ",")
	if len(parts) != 2 {
		return "", ""
	}
	start := strings.TrimSpace(parts[0])
	end := strings.TrimSpace(parts[1])
	if len(start) < 10 || len(end) < 10 {
		return "", ""
	}
	start = start[:10]
	end = end[:10]
	if exclusiveEnd {
		if t, err := time.Parse("2006-01-02", end); err == nil {
			end = t.AddDate(0, 0, -1).Format("2006-01-02")
		}
	}
	return start, end
}

// ImportAhprijsindexFull concurrently pulls full 2022-2026 weekly regular prices, dated Bonus discounts,
// and exact pack-size change history (sizeHistory) for every pending AH SKU directly from ahprijsindex.nl.
func (r *Runner) ImportAhprijsindexFull(ctx context.Context, workers int, includeHistorical bool, maxSKUs int) error {
	if workers <= 0 {
		workers = 16
	}
	buildID, err := r.fetchAhprijsindexBuildID(ctx)
	if err != nil {
		return fmt.Errorf("fetch ahprijsindex buildId: %w", err)
	}
	pending, err := r.store.PendingAhprijsindexSKUs(includeHistorical, maxSKUs)
	if err != nil {
		return err
	}
	if len(pending) == 0 {
		fmt.Println("[backfill:ahprijsindex-full] 0 pending SKUs; already complete.")
		return nil
	}
	fmt.Printf("[backfill:ahprijsindex-full] buildId=%s | fetching %d pending SKUs with %d workers...\n", buildID, len(pending), workers)

	// Shared HTTP client with tuned connection pool for concurrent pulls.
	transport := &http.Transport{
		MaxIdleConns:        workers * 2,
		MaxIdleConnsPerHost: workers * 2,
		IdleConnTimeout:     60 * time.Second,
	}
	hc := &http.Client{Transport: transport, Timeout: 25 * time.Second}

	jobs := make(chan int64, len(pending))
	for _, sku := range pending {
		jobs <- sku
	}
	close(jobs)

	results := make(chan store.AhprijsindexResult, workers*4)
	var doneCnt, okCnt, notFoundCnt, errCnt atomic.Int64
	var throttleMs atomic.Int64
	tStart := time.Now()

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for sku := range jobs {
				if ctx.Err() != nil {
					return
				}
				if ms := throttleMs.Load(); ms > 0 {
					time.Sleep(time.Duration(ms) * time.Millisecond)
				}
				res := fetchOneAhprijsindex(ctx, hc, buildID, sku, &throttleMs)
				results <- res
			}
		}()
	}
	go func() {
		wg.Wait()
		close(results)
	}()

	batch := make([]store.AhprijsindexResult, 0, 100)
	totalIntervals, totalOffers, totalSizeChanges := 0, 0, 0
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		if err := r.store.RecordAhprijsindexBatch(batch); err != nil {
			return err
		}
		batch = batch[:0]
		return nil
	}

	for res := range results {
		d := doneCnt.Add(1)
		if res.HTTPStatus == http.StatusOK {
			okCnt.Add(1)
			totalIntervals += len(res.Intervals)
			totalOffers += len(res.Offers)
			totalSizeChanges += len(res.SizeChanges)
		} else if res.HTTPStatus == http.StatusNotFound {
			notFoundCnt.Add(1)
		} else {
			errCnt.Add(1)
		}
		batch = append(batch, res)
		if len(batch) >= 100 {
			if err := flush(); err != nil {
				return err
			}
		}
		if d%500 == 0 || d == int64(len(pending)) {
			rate := float64(d) / math.Max(time.Since(tStart).Seconds(), 0.1)
			fmt.Printf("[backfill:ahprijsindex-full] %d/%d (%.1f/s) | ok=%d 404=%d err=%d | intervals=%d offers=%d size_changes=%d\n",
				d, len(pending), rate, okCnt.Load(), notFoundCnt.Load(), errCnt.Load(), totalIntervals, totalOffers, totalSizeChanges)
		}
	}
	if err := flush(); err != nil {
		return err
	}
	detail := fmt.Sprintf("fetched %d SKUs (ok=%d 404=%d err=%d) -> %d intervals, %d offers, %d size changes",
		doneCnt.Load(), okCnt.Load(), notFoundCnt.Load(), errCnt.Load(), totalIntervals, totalOffers, totalSizeChanges)
	_, _ = r.store.DB.Exec(
		`INSERT INTO external_import_run (source, started_at, finished_at, status, files_processed, rows_inserted, detail) VALUES ('ahprijsindex_full', ?, ?, 'ok', ?, ?, ?)`,
		tStart.UTC().Format(time.RFC3339), store.UTCNow(), doneCnt.Load(), totalIntervals+totalOffers+totalSizeChanges, detail,
	)
	fmt.Printf("[backfill:ahprijsindex-full] DONE: %s\n", detail)
	return nil
}

func fetchOneAhprijsindex(ctx context.Context, hc *http.Client, buildID string, sku int64, throttleMs *atomic.Int64) store.AhprijsindexResult {
	u := fmt.Sprintf("https://ahprijsindex.nl/_next/data/%s/product/%d.json", buildID, sku)
	var lastStatus int
	var lastErr string
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt) * 1500 * time.Millisecond)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return store.AhprijsindexResult{SKU: sku, HTTPStatus: 0, Error: err.Error()}
		}
		req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")
		resp, err := hc.Do(req)
		if err != nil {
			lastErr = err.Error()
			continue
		}
		body, rErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		lastStatus = resp.StatusCode
		if rErr != nil {
			lastErr = rErr.Error()
			continue
		}
		if resp.StatusCode == http.StatusNotFound {
			return store.AhprijsindexResult{SKU: sku, HTTPStatus: 404}
		}
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
			throttleMs.Store(250)
			lastErr = fmt.Sprintf("HTTP %d", resp.StatusCode)
			time.Sleep(time.Duration(attempt+1) * 2 * time.Second)
			continue
		}
		if resp.StatusCode != http.StatusOK {
			return store.AhprijsindexResult{SKU: sku, HTTPStatus: resp.StatusCode, Error: fmt.Sprintf("HTTP %d", resp.StatusCode)}
		}
		// Gently decay backoff on success.
		if cur := throttleMs.Load(); cur > 0 {
			throttleMs.Store(max(0, cur-10))
		}

		var pj ahpiPageJSON
		if err := json.Unmarshal(body, &pj); err != nil {
			return store.AhprijsindexResult{SKU: sku, HTTPStatus: resp.StatusCode, Error: "json decode: " + err.Error()}
		}
		if pj.PageProps.ProductInfo == nil && len(pj.PageProps.Prices) == 0 {
			return store.AhprijsindexResult{SKU: sku, HTTPStatus: 404}
		}

		var title, brand, curSize string
		if pj.PageProps.ProductInfo != nil {
			title = strings.TrimSpace(pj.PageProps.ProductInfo.ProductTitle)
			brand = strings.TrimSpace(pj.PageProps.ProductInfo.ProductBrand)
			curSize = strings.TrimSpace(pj.PageProps.ProductInfo.ProductSize)
		}

		// Reconstruct pack size at any date from sizeHistory (walking backward from curSize).
		type sizeChange struct {
			date     string
			prevSize string
		}
		var scList []sizeChange
		var sizeChanges []*ahv1.ExternalSizeChange
		for _, sh := range pj.PageProps.SizeHistory {
			if sh.ISOYearChanged <= 0 || sh.ISOWeekChanged <= 0 || strings.TrimSpace(sh.PrevSize) == "" {
				continue
			}
			cd := isoWeekMonday(sh.ISOYearChanged, sh.ISOWeekChanged)
			scList = append(scList, sizeChange{date: cd, prevSize: strings.TrimSpace(sh.PrevSize)})
		}
		sort.Slice(scList, func(i, j int) bool { return scList[i].date < scList[j].date })
		// Each size change transitions from prevSize -> next size (next entry's prevSize, or curSize for the latest).
		for i, sc := range scList {
			newSize := curSize
			if i+1 < len(scList) {
				newSize = scList[i+1].prevSize
			}
			sizeChanges = append(sizeChanges, &ahv1.ExternalSizeChange{
				Source:          ahv1.ExternalSource_EXTERNAL_SOURCE_AHPRIJSINDEX_FULL,
				Sku:             sku,
				ChangedDate:     sc.date,
				OldSize:         sc.prevSize,
				NewSize:         newSize,
				DetectionMethod: "size_history",
				Title:           title,
				Brand:           brand,
			})
		}
		sizeAtDate := func(d string) string {
			// Find the earliest size change strictly after d; its prevSize was active on d.
			for _, sc := range scList {
				if d < sc.date {
					return sc.prevSize
				}
			}
			return curSize
		}

		// Weekly regular prices -> lossless intervals (covering the full Mon..Sun week!).
		type wkPoint struct {
			mon    string
			sun    string
			cents  int32
			size   string
			interp bool
		}
		var pts []wkPoint
		for _, p := range pj.PageProps.Prices {
			c := parseJSONPriceCents(p.Price)
			if c <= 0 || p.ISOYear <= 0 || p.ISOWeek <= 0 {
				continue
			}
			mon := isoWeekMonday(p.ISOYear, p.ISOWeek)
			tMon, _ := time.Parse("2006-01-02", mon)
			sun := tMon.AddDate(0, 0, 6).Format("2006-01-02")
			pts = append(pts, wkPoint{mon: mon, sun: sun, cents: c, size: sizeAtDate(mon), interp: p.IsInterpolated})
		}
		sort.Slice(pts, func(i, j int) bool { return pts[i].mon < pts[j].mon })

		var intervals []*ahv1.ExternalPriceInterval
		var cur *ahv1.ExternalPriceInterval
		for _, pt := range pts {
			if cur != nil && cur.PriceCents == pt.cents && cur.PackSizeRaw == pt.size {
				cur.ValidUntil = pt.sun
				cur.Observations++
				if !pt.interp {
					cur.IsInterpolated = false
				}
				continue
			}
			pk := pack.ParsePack(pt.size, "", "", "", "")
			var unitEur float64
			if pk.NetQuantity > 0 && pk.UnitBasis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED {
				unitEur = math.Round((float64(pt.cents)/100.0/pk.NetQuantity)*10000) / 10000
			}
			cur = &ahv1.ExternalPriceInterval{
				Source:          ahv1.ExternalSource_EXTERNAL_SOURCE_AHPRIJSINDEX_FULL,
				Sku:             sku,
				ValidFrom:       pt.mon,
				ValidUntil:      pt.sun,
				PriceCents:      pt.cents,
				PackSizeRaw:     pt.size,
				Title:           title,
				Brand:           brand,
				MayIncludePromo: false,
				UnitBasis:       pk.UnitBasis,
				UnitPriceEur:    unitEur,
				Observations:    1,
				IsInterpolated:  pt.interp,
			}
			intervals = append(intervals, cur)
		}

		// Attach price_at_change_cents to sizeChanges when known.
		for _, sc := range sizeChanges {
			for _, iv := range intervals {
				if sc.ChangedDate >= iv.ValidFrom && sc.ChangedDate <= iv.ValidUntil {
					sc.PriceAtChangeCents = iv.PriceCents
					break
				}
			}
		}

		// Discounts -> ExternalOffer protobufs
		var offers []*ahv1.ExternalOffer
		for _, d := range pj.PageProps.Discounts {
			vf, vu := parsePgDateRange(d.BonusRange)
			if vf == "" {
				continue
			}
			label := strings.TrimSpace(d.BonusShieldText)
			if label == "" {
				label = strings.TrimSpace(d.BonusSubtitle)
			}
			pCents := parseJSONPriceCents(d.BonusPrice)
			offers = append(offers, &ahv1.ExternalOffer{
				Source:           ahv1.ExternalSource_EXTERNAL_SOURCE_AHPRIJSINDEX_DISCOUNTS,
				OfferKey:         fmt.Sprintf("ahpi:%d:%s", sku, vf),
				Sku:              sku,
				ValidFrom:        vf,
				ValidUntil:       vu,
				PriceCents:       pCents,
				PriceBeforeCents: pCents,
				PromoLabel:       label,
				Title:            title,
				Brand:            brand,
				UnitSize:         sizeAtDate(vf),
				TieredOffer:      d.BonusTieredOffer,
			})
		}

		return store.AhprijsindexResult{
			SKU:         sku,
			HTTPStatus:  200,
			Intervals:   intervals,
			Offers:      offers,
			SizeChanges: sizeChanges,
		}
	}
	return store.AhprijsindexResult{SKU: sku, HTTPStatus: lastStatus, Error: lastErr}
}

// ImportAllesupersKrimpflatie parses all verified AH shrinkflation & SKU-swap records from allesupers.nl/onderzoek/krimpflatie.
func (r *Runner) ImportAllesupersKrimpflatie(ctx context.Context) (int, error) {
	fmt.Println("[backfill:allesupers] fetching https://allesupers.nl/onderzoek/krimpflatie ...")
	b, err := r.fetchBytes(ctx, "https://allesupers.nl/onderzoek/krimpflatie")
	if err != nil {
		return 0, err
	}
	html := string(b)
	chunks := reNextF.FindAllStringSubmatch(html, -1)
	var sb strings.Builder
	for _, c := range chunks {
		// Unquote JS string literal cleanly.
		if unq, uErr := strconv.Unquote(`"` + c[1] + `"`); uErr == nil {
			sb.WriteString(unq)
		}
	}
	unesc := sb.String()

	// Locate the JSON array starting with {"items":[{"id":
	marker := `{"items":[{"id":`
	idx := strings.Index(unesc, marker)
	if idx < 0 {
		return 0, fmt.Errorf("shrinkflation items payload not found on allesupers.nl")
	}
	dec := json.NewDecoder(strings.NewReader(unesc[idx:]))
	var payload struct {
		Items []struct {
			RetailerID              string   `json:"retailer_id"`
			RetailerProductID       int64    `json:"retailer_product_id"`
			SourceRetailerProductID *int64   `json:"source_retailer_product_id"`
			TargetRetailerProductID *int64   `json:"target_retailer_product_id"`
			ProductName             string   `json:"product_name"`
			Brand                   string   `json:"brand"`
			OldSizeValue            *float64 `json:"old_size_value"`
			OldSizeUnit             string   `json:"old_size_unit"`
			NewSizeValue            *float64 `json:"new_size_value"`
			NewSizeUnit             string   `json:"new_size_unit"`
			FirstObservedDate       string   `json:"first_observed_date"`
			PriceAtChangeEur        *float64 `json:"price_at_change_eur"`
			PricePerUnitChangePct   *float64 `json:"price_per_unit_change_pct"`
			DetectionMethod         string   `json:"detection_method"`
		} `json:"items"`
	}
	if err := dec.Decode(&payload); err != nil {
		return 0, fmt.Errorf("decode allesupers items: %w", err)
	}

	var changes []*ahv1.ExternalSizeChange
	for _, it := range payload.Items {
		if it.RetailerID != "albert-heijn" {
			continue
		}
		sku := it.RetailerProductID
		var replSKU int64
		if it.SourceRetailerProductID != nil && *it.SourceRetailerProductID > 0 {
			sku = *it.SourceRetailerProductID
		}
		if it.TargetRetailerProductID != nil && *it.TargetRetailerProductID > 0 && *it.TargetRetailerProductID != sku {
			replSKU = *it.TargetRetailerProductID
		}
		if sku <= 0 || it.FirstObservedDate == "" {
			continue
		}
		oldSz := ""
		if it.OldSizeValue != nil {
			oldSz = fmt.Sprintf("%g %s", *it.OldSizeValue, it.OldSizeUnit)
		}
		newSz := ""
		if it.NewSizeValue != nil {
			newSz = fmt.Sprintf("%g %s", *it.NewSizeValue, it.NewSizeUnit)
		}
		var pCents int32
		if it.PriceAtChangeEur != nil && *it.PriceAtChangeEur > 0 {
			pCents = int32(math.Round(*it.PriceAtChangeEur * 100.0))
		}
		var pct float64
		if it.PricePerUnitChangePct != nil {
			pct = *it.PricePerUnitChangePct
		}
		d := it.FirstObservedDate
		if len(d) > 10 {
			d = d[:10]
		}
		changes = append(changes, &ahv1.ExternalSizeChange{
			Source:             ahv1.ExternalSource_EXTERNAL_SOURCE_ALLESUPERS_KRIMPFLATIE,
			Sku:                sku,
			ReplacementSku:     replSKU,
			ChangedDate:        d,
			OldSize:            strings.TrimSpace(oldSz),
			NewSize:            strings.TrimSpace(newSz),
			PriceAtChangeCents: pCents,
			UnitChangePct:      pct,
			DetectionMethod:    it.DetectionMethod,
			Title:              strings.TrimSpace(it.ProductName),
			Brand:              strings.TrimSpace(it.Brand),
		})
	}
	detail := fmt.Sprintf("%d verified Albert Heijn shrinkflation records (out of %d total across NL chains)", len(changes), len(payload.Items))
	n, err := r.store.ReplaceExternalSizeChanges("allesupers_krimpflatie", changes, 1, detail)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:allesupers] DONE: %s\n", detail)
	return n, nil
}
