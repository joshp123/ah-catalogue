package backfill

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"sort"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/store"
)

type Runner struct {
	client *http.Client
	store  *store.Store
}

func NewRunner(st *store.Store) *Runner {
	return &Runner{
		client: &http.Client{Timeout: 90 * time.Second},
		store:  st,
	}
}

func (r *Runner) fetchBytes(ctx context.Context, url string) ([]byte, error) {
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(attempt) * 2 * time.Second):
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", "ah-catalogue-go/1.0")
		resp, err := r.client.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		data, rErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if rErr != nil {
			lastErr = rErr
			continue
		}
		if resp.StatusCode >= 500 {
			lastErr = fmt.Errorf("HTTP %d for %s", resp.StatusCode, url)
			continue
		}
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("HTTP %d for %s", resp.StatusCode, url)
		}
		return data, nil
	}
	return nil, lastErr
}

type rawObs struct {
	date       string
	priceCents int32
	packSize   string
	title      string
	brand      string
	category   string
}

func collapseIntervals(src ahv1.ExternalSource, mayIncludePromo bool, bySKU map[int64][]rawObs) []*ahv1.ExternalPriceInterval {
	out := make([]*ahv1.ExternalPriceInterval, 0, len(bySKU)*4)
	for sku, list := range bySKU {
		sort.Slice(list, func(i, j int) bool { return list[i].date < list[j].date })
		// Deduplicate identical dates (keep last).
		dedup := list[:0]
		for _, it := range list {
			if len(dedup) > 0 && dedup[len(dedup)-1].date == it.date {
				dedup[len(dedup)-1] = it
			} else {
				dedup = append(dedup, it)
			}
		}
		var cur *ahv1.ExternalPriceInterval
		for _, it := range dedup {
			if cur != nil && cur.PriceCents == it.priceCents && cur.PackSizeRaw == it.packSize {
				cur.ValidUntil = it.date
				cur.Observations++
				if cur.Title == "" && it.title != "" {
					cur.Title = it.title
				}
				if cur.Brand == "" && it.brand != "" {
					cur.Brand = it.brand
				}
				if cur.Category == "" && it.category != "" {
					cur.Category = it.category
				}
				continue
			}
			cur = &ahv1.ExternalPriceInterval{
				Source:          src,
				Sku:             sku,
				ValidFrom:       it.date,
				ValidUntil:      it.date,
				PriceCents:      it.priceCents,
				PackSizeRaw:     it.packSize,
				Title:           it.title,
				Brand:           it.brand,
				Category:        it.category,
				MayIncludePromo: mayIncludePromo,
				Observations:    1,
			}
			out = append(out, cur)
		}
	}
	return out
}
