package backfill

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
)

// ImportWaybackSKUs pulls targeted pre-2022 Wayback Machine snapshots (2014-2021) for a specific list of AH SKUs.
// Uses exact product URLs (`www.ah.nl/producten/product/wi<sku>*`, collapsed to 1 snapshot per year) with polite pacing.
func (r *Runner) ImportWaybackSKUs(ctx context.Context, skus []int64) (int, error) {
	if len(skus) == 0 {
		return 0, fmt.Errorf("no SKUs provided for wayback backfill")
	}
	tStart := time.Now()
	hc := &http.Client{Timeout: 25 * time.Second}

	fetch := func(u string) ([]byte, error) {
		var lastErr error
		for a := 0; a < 3; a++ {
			if a > 0 {
				time.Sleep(time.Duration(a*2) * time.Second)
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
			if err != nil {
				return nil, err
			}
			req.Header.Set("User-Agent", "ah-catalogue-go/1.0")
			resp, err := hc.Do(req)
			if err != nil {
				lastErr = err
				continue
			}
			b, rErr := io.ReadAll(resp.Body)
			resp.Body.Close()
			if rErr != nil {
				lastErr = rErr
				continue
			}
			if resp.StatusCode == http.StatusOK {
				return b, nil
			}
			lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		return nil, lastErr
	}

	bySKU := make(map[int64][]rawObs, len(skus))
	snapsFetched, snapsPriced := 0, 0
	for i, sku := range skus {
		if ctx.Err() != nil {
			break
		}
		cdxURL := fmt.Sprintf("https://web.archive.org/cdx/search/cdx?url=www.ah.nl/producten/product/wi%d/*&output=json&fl=timestamp,original&filter=statuscode:200&collapse=timestamp:4&to=20220731", sku)
		b, err := fetch(cdxURL)
		if err != nil {
			fmt.Printf("[backfill:wayback] %d/%d wi%d CDX skip: %v\n", i+1, len(skus), sku, err)
			time.Sleep(800 * time.Millisecond)
			continue
		}
		var rows [][]string
		if err := json.Unmarshal(b, &rows); err != nil || len(rows) <= 1 {
			continue
		}
		for _, row := range rows[1:] {
			if len(row) < 2 || len(row[0]) < 8 {
				continue
			}
			ts, orig := row[0], row[1]
			snapURL := fmt.Sprintf("https://web.archive.org/web/%sid_/%s", ts, orig)
			hb, err := fetch(snapURL)
			snapsFetched++
			if err != nil {
				continue
			}
			parsed, ok := ParseAHArchiveHTML(string(hb))
			if !ok {
				continue
			}
			snapsPriced++
			date := fmt.Sprintf("%s-%s-%s", ts[0:4], ts[4:6], ts[6:8])
			bySKU[sku] = append(bySKU[sku], rawObs{
				date:       date,
				priceCents: parsed.PriceCents,
				packSize:   parsed.PackSize,
				title:      parsed.Title,
				brand:      parsed.Brand,
			})
			time.Sleep(400 * time.Millisecond)
		}
		if (i+1)%5 == 0 || i+1 == len(skus) {
			fmt.Printf("[backfill:wayback] %d/%d SKUs | snaps=%d priced=%d skus_with_history=%d\n", i+1, len(skus), snapsFetched, snapsPriced, len(bySKU))
		}
	}

	intervals := collapseIntervals(ahv1.ExternalSource_EXTERNAL_SOURCE_WAYBACK_AH, true, bySKU)
	detail := fmt.Sprintf("%d target SKUs -> %d snapshots fetched, %d priced across %d SKUs -> %d intervals (%.1fs)",
		len(skus), snapsFetched, snapsPriced, len(bySKU), len(intervals), time.Since(tStart).Seconds())
	n, err := r.store.ReplaceExternalIntervals("wayback_ah", intervals, len(skus), detail)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:wayback] DONE: %s\n", detail)
	return n, nil
}

// ParseSKUList parses a comma-separated list of numeric SKUs (or wi<num>).
func ParseSKUList(raw string) []int64 {
	var out []int64
	seen := make(map[int64]bool)
	for _, part := range strings.Split(raw, ",") {
		s := strings.TrimSpace(strings.TrimPrefix(strings.ToLower(part), "wi"))
		if v, err := strconv.ParseInt(s, 10, 64); err == nil && v > 0 && !seen[v] {
			seen[v] = true
			out = append(out, v)
		}
	}
	return out
}
