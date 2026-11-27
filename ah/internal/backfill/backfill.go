package backfill

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/ahapi"
	"github.com/joshp123/ah-catalogue/ah/internal/pack"
	"github.com/joshp123/ah-catalogue/ah/internal/store"
)

const (
	MealieShopperIndexURL = "https://data.mealieshopper.nl/index.json"
	ZenodoZipURL          = "https://zenodo.org/api/records/19220002/files/pljwissink/supermarkets-supermarket_prices.zip/content"
	CheckjebonCommitsURL  = "https://api.github.com/repos/supermarkt/checkjebon/commits?path=data/supermarkets.json&per_page=100"
	CheckjebonRawBase     = "https://raw.githubusercontent.com/supermarkt/checkjebon"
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
			p := pack.ParsePack(it.packSize, "", "", "", "")
			var unitEur float64
			if p.NetQuantity > 0 && p.UnitBasis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED && it.priceCents > 0 {
				unitEur = math.Round((float64(it.priceCents)/100.0/p.NetQuantity)*10000) / 10000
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
				UnitBasis:       p.UnitBasis,
				UnitPriceEur:    unitEur,
				Observations:    1,
			}
			out = append(out, cur)
		}
	}
	return out
}

type mealieIndex struct {
	Collections []struct {
		Name  string `json:"name"`
		Files []struct {
			Path string `json:"path"`
			URL  string `json:"url"`
		} `json:"files"`
	} `json:"collections"`
}

func (r *Runner) fetchMealieIndex(ctx context.Context) ([]string, []string, error) {
	b, err := r.fetchBytes(ctx, MealieShopperIndexURL)
	if err != nil {
		return nil, nil, err
	}
	var idx mealieIndex
	if err := json.Unmarshal(b, &idx); err != nil {
		return nil, nil, err
	}
	var priceURLs, offerURLs []string
	for _, col := range idx.Collections {
		if col.Name != "ah" {
			continue
		}
		for _, f := range col.Files {
			u := f.URL
			if u == "" {
				u = "https://data.mealieshopper.nl/" + strings.TrimPrefix(f.Path, "/")
			}
			if strings.Contains(f.Path, "prices/") {
				priceURLs = append(priceURLs, u)
			} else if strings.Contains(f.Path, "offers/") {
				offerURLs = append(offerURLs, u)
			}
		}
	}
	return priceURLs, offerURLs, nil
}

// ImportMealieShopperPrices imports all 33 ahprijsindex weekly price files (2022–2026, MIT) from data.mealieshopper.nl.
func (r *Runner) ImportMealieShopperPrices(ctx context.Context) (int, error) {
	priceURLs, _, err := r.fetchMealieIndex(ctx)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:mealieshopper-prices] fetching %d JSON files...\n", len(priceURLs))

	bySKU := make(map[int64][]rawObs, 25000)
	rawPoints := 0
	for i, u := range priceURLs {
		b, err := r.fetchBytes(ctx, u)
		if err != nil {
			return 0, fmt.Errorf("fetch %s: %w", u, err)
		}
		var rows []struct {
			ProductID string   `json:"product_id"`
			Day       string   `json:"day"`
			Title     string   `json:"title"`
			Brand     string   `json:"brand"`
			UnitSize  string   `json:"unit_size"`
			Price     *float64 `json:"price"`
		}
		if err := json.Unmarshal(b, &rows); err != nil {
			return 0, fmt.Errorf("decode %s: %w", u, err)
		}
		for _, row := range rows {
			if row.Price == nil || *row.Price <= 0 || len(row.Day) < 10 {
				continue
			}
			sku, ok := ahapi.ParseSKUFromPath(row.ProductID)
			if !ok {
				continue
			}
			cents := int32(math.Round(*row.Price * 100.0))
			bySKU[sku] = append(bySKU[sku], rawObs{
				date:       row.Day[:10],
				priceCents: cents,
				packSize:   strings.TrimSpace(row.UnitSize),
				title:      strings.TrimSpace(row.Title),
				brand:      strings.TrimSpace(row.Brand),
			})
			rawPoints++
		}
		if (i+1)%10 == 0 || i+1 == len(priceURLs) {
			fmt.Printf("[backfill:mealieshopper-prices] %d/%d files (%d raw points, %d SKUs)\n", i+1, len(priceURLs), rawPoints, len(bySKU))
		}
	}

	intervals := collapseIntervals(ahv1.ExternalSource_EXTERNAL_SOURCE_MEALIESHOPPER_AHPRIJSINDEX, false, bySKU)
	detail := fmt.Sprintf("%d raw points across %d SKUs collapsed into %d intervals", rawPoints, len(bySKU), len(intervals))
	n, err := r.store.ReplaceExternalIntervals("mealieshopper_ahprijsindex", intervals, len(priceURLs), detail)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:mealieshopper-prices] DONE: %s\n", detail)
	return n, nil
}

// ImportMealieShopperOffers imports all 19 historical AH folder/offer files (2008–2026, MIT) from data.mealieshopper.nl.
func (r *Runner) ImportMealieShopperOffers(ctx context.Context) (int, error) {
	_, offerURLs, err := r.fetchMealieIndex(ctx)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:mealieshopper-offers] fetching %d JSON files...\n", len(offerURLs))

	var offers []*ahv1.ExternalOffer
	for i, u := range offerURLs {
		b, err := r.fetchBytes(ctx, u)
		if err != nil {
			return 0, fmt.Errorf("fetch %s: %w", u, err)
		}
		var rows []struct {
			ProductID   string   `json:"product_id"`
			Title       string   `json:"title"`
			Brand       string   `json:"brand"`
			UnitSize    string   `json:"unit_size"`
			Price       *float64 `json:"price"`
			PriceBefore *float64 `json:"price_before"`
			PromoLabel  string   `json:"promo_label"`
			ValidFrom   string   `json:"valid_from"`
			ValidUntil  string   `json:"valid_until"`
		}
		if err := json.Unmarshal(b, &rows); err != nil {
			return 0, fmt.Errorf("decode %s: %w", u, err)
		}
		for _, row := range rows {
			if row.ProductID == "" || row.ValidFrom == "" {
				continue
			}
			sku, _ := ahapi.ParseSKUFromPath(row.ProductID)
			var pCents, pbCents int32
			if row.Price != nil && *row.Price > 0 {
				pCents = int32(math.Round(*row.Price * 100.0))
			}
			if row.PriceBefore != nil && *row.PriceBefore > 0 {
				pbCents = int32(math.Round(*row.PriceBefore * 100.0))
			}
			vf := row.ValidFrom
			if len(vf) > 10 {
				vf = vf[:10]
			}
			vu := row.ValidUntil
			if len(vu) > 10 {
				vu = vu[:10]
			}
			if vu == "" {
				vu = vf
			}
			offers = append(offers, &ahv1.ExternalOffer{
				Source:           ahv1.ExternalSource_EXTERNAL_SOURCE_MEALIESHOPPER_OFFERS,
				OfferKey:         row.ProductID,
				Sku:              sku,
				ValidFrom:        vf,
				ValidUntil:       vu,
				PriceCents:       pCents,
				PriceBeforeCents: pbCents,
				PromoLabel:       strings.TrimSpace(row.PromoLabel),
				Title:            strings.TrimSpace(row.Title),
				Brand:            strings.TrimSpace(row.Brand),
				UnitSize:         strings.TrimSpace(row.UnitSize),
			})
		}
		if (i+1)%5 == 0 || i+1 == len(offerURLs) {
			fmt.Printf("[backfill:mealieshopper-offers] %d/%d files (%d offers)\n", i+1, len(offerURLs), len(offers))
		}
	}

	detail := fmt.Sprintf("%d offers across %d yearly files (2008-2026)", len(offers), len(offerURLs))
	n, err := r.store.ReplaceExternalOffers("mealieshopper_offers", offers, len(offerURLs), detail)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:mealieshopper-offers] DONE: %s\n", detail)
	return n, nil
}

// ImportZenodoSupermarkets imports Zenodo 19220002 AH.csv (CC-BY-4.0, 2022-11-12 to 2026-03-14).
func (r *Runner) ImportZenodoSupermarkets(ctx context.Context) (int, error) {
	fmt.Printf("[backfill:zenodo] downloading 10.6 MB zip from Zenodo 19220002...\n")
	zb, err := r.fetchBytes(ctx, ZenodoZipURL)
	if err != nil {
		return 0, err
	}
	zr, err := zip.NewReader(bytes.NewReader(zb), int64(len(zb)))
	if err != nil {
		return 0, err
	}
	var ahFile *zip.File
	for _, f := range zr.File {
		if strings.HasSuffix(f.Name, "/AH.csv") || f.Name == "AH.csv" {
			ahFile = f
			break
		}
	}
	if ahFile == nil {
		return 0, fmt.Errorf("AH.csv not found in Zenodo zip")
	}
	rc, err := ahFile.Open()
	if err != nil {
		return 0, err
	}
	defer rc.Close()

	cr := csv.NewReader(rc)
	cr.FieldsPerRecord = -1
	header, err := cr.Read()
	if err != nil {
		return 0, err
	}

	type dateCol struct {
		idx  int
		date string
	}
	var dateCols []dateCol
	catIdx := -1
	for i, col := range header {
		c := strings.TrimPrefix(strings.TrimSpace(col), "\ufeff")
		if strings.HasPrefix(c, "D20") && len(c) == 11 {
			// D2022_11_12 -> 2022-11-12
			d := fmt.Sprintf("%s-%s-%s", c[1:5], c[6:8], c[9:11])
			dateCols = append(dateCols, dateCol{idx: i, date: d})
		}
		if strings.EqualFold(c, "category") || strings.EqualFold(c, "cat") {
			catIdx = i
		}
	}
	if len(dateCols) == 0 {
		return 0, fmt.Errorf("no DYYYY_MM_DD columns found in Zenodo AH.csv")
	}

	var intervals []*ahv1.ExternalPriceInterval
	skusSeen := 0
	rawPoints := 0

	for {
		rec, rErr := cr.Read()
		if rErr == io.EOF {
			break
		}
		if rErr != nil {
			return 0, rErr
		}
		if len(rec) < 4 {
			continue
		}
		sku, ok := ahapi.ParseSKUFromPath(rec[0])
		if !ok {
			continue
		}
		title := strings.TrimSpace(rec[1])
		unitRaw := strings.TrimSpace(rec[2])
		cat := ""
		if catIdx >= 0 && catIdx < len(rec) {
			cat = strings.TrimSpace(rec[catIdx])
		} else {
			// In AH.csv, category appears right after the trailing unit/amount columns.
			for k := dateCols[len(dateCols)-1].idx + 1; k < len(rec); k++ {
				if strings.HasPrefix(rec[k], "Home\\") {
					cat = strings.TrimSpace(rec[k])
					break
				}
			}
		}

		p := pack.ParsePack(unitRaw, "", "", "", "")
		var cur *ahv1.ExternalPriceInterval
		skuPoints := 0
		for _, dc := range dateCols {
			if dc.idx >= len(rec) {
				continue
			}
			valStr := strings.TrimSpace(rec[dc.idx])
			if valStr == "" {
				continue
			}
			var f float64
			if _, err := fmt.Sscanf(valStr, "%f", &f); err != nil || f <= 0 {
				continue
			}
			cents := int32(math.Round(f * 100.0))
			skuPoints++
			rawPoints++
			if cur != nil && cur.PriceCents == cents {
				cur.ValidUntil = dc.date
				cur.Observations++
				continue
			}
			var unitEur float64
			if p.NetQuantity > 0 && p.UnitBasis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED {
				unitEur = math.Round((float64(cents)/100.0/p.NetQuantity)*10000) / 10000
			}
			cur = &ahv1.ExternalPriceInterval{
				Source:          ahv1.ExternalSource_EXTERNAL_SOURCE_ZENODO_SUPERMARKETS,
				Sku:             sku,
				ValidFrom:       dc.date,
				ValidUntil:      dc.date,
				PriceCents:      cents,
				PackSizeRaw:     unitRaw,
				Title:           title,
				Category:        cat,
				MayIncludePromo: true,
				UnitBasis:       p.UnitBasis,
				UnitPriceEur:    unitEur,
				Observations:    1,
			}
			intervals = append(intervals, cur)
		}
		if skuPoints > 0 {
			skusSeen++
		}
	}

	detail := fmt.Sprintf("%d SKUs, %d daily cells (%s to %s) collapsed into %d intervals", skusSeen, rawPoints, dateCols[0].date, dateCols[len(dateCols)-1].date, len(intervals))
	n, err := r.store.ReplaceExternalIntervals("zenodo_supermarkets", intervals, 1, detail)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:zenodo] DONE: %s\n", detail)
	return n, nil
}

// ImportCheckjebonSnapshots fetches ~monthly historical snapshots of supermarkt/checkjebon (MIT)
// streamed directly from GitHub raw URLs (zero 805 MB git clone), preserving historical pack sizes (s) for shrinkflation.
func (r *Runner) ImportCheckjebonSnapshots(ctx context.Context) (int, error) {
	fmt.Printf("[backfill:checkjebon] listing commits for data/supermarkets.json...\n")
	type commitInfo struct {
		SHA  string
		Date string // YYYY-MM-DD
	}
	byMonth := make(map[string]commitInfo)
	for page := 1; page <= 15; page++ {
		u := fmt.Sprintf("%s&page=%d", CheckjebonCommitsURL, page)
		b, err := r.fetchBytes(ctx, u)
		if err != nil {
			if page > 1 {
				break
			}
			return 0, err
		}
		var commits []struct {
			SHA    string `json:"sha"`
			Commit struct {
				Author struct {
					Date string `json:"date"`
				} `json:"author"`
			} `json:"commit"`
		}
		if err := json.Unmarshal(b, &commits); err != nil {
			return 0, err
		}
		if len(commits) == 0 {
			break
		}
		for _, c := range commits {
			if len(c.Commit.Author.Date) < 10 {
				continue
			}
			day := c.Commit.Author.Date[:10]
			ym := day[:7]
			// Keep the first commit encountered in each YYYY-MM (latest day of that month).
			if _, exists := byMonth[ym]; !exists {
				byMonth[ym] = commitInfo{SHA: c.SHA, Date: day}
			}
		}
		if len(commits) < 100 {
			break
		}
	}

	var snaps []commitInfo
	for _, ci := range byMonth {
		snaps = append(snaps, ci)
	}
	sort.Slice(snaps, func(i, j int) bool { return snaps[i].Date < snaps[j].Date })
	fmt.Printf("[backfill:checkjebon] streaming %d monthly snapshots (%s to %s)...\n", len(snaps), snaps[0].Date, snaps[len(snaps)-1].Date)

	bySKU := make(map[int64][]rawObs, 25000)
	rawPoints := 0
	for i, sn := range snaps {
		u := fmt.Sprintf("%s/%s/data/supermarkets.json", CheckjebonRawBase, sn.SHA)
		b, err := r.fetchBytes(ctx, u)
		if err != nil {
			fmt.Printf("[backfill:checkjebon] WARN skipping %s (%s): %v\n", sn.Date, sn.SHA[:8], err)
			continue
		}
		var chains []struct {
			N string `json:"n"`
			D []struct {
				N string  `json:"n"`
				L string  `json:"l"`
				P float64 `json:"p"`
				S string  `json:"s"`
			} `json:"d"`
		}
		if err := json.Unmarshal(b, &chains); err != nil {
			fmt.Printf("[backfill:checkjebon] WARN decode %s: %v\n", sn.Date, err)
			continue
		}
		for _, ch := range chains {
			if ch.N != "ah" {
				continue
			}
			for _, item := range ch.D {
				if item.P <= 0 {
					continue
				}
				sku, ok := ahapi.ParseSKUFromPath(item.L)
				if !ok {
					continue
				}
				bySKU[sku] = append(bySKU[sku], rawObs{
					date:       sn.Date,
					priceCents: int32(math.Round(item.P * 100.0)),
					packSize:   strings.TrimSpace(item.S),
					title:      strings.TrimSpace(item.N),
				})
				rawPoints++
			}
		}
		if (i+1)%10 == 0 || i+1 == len(snaps) {
			fmt.Printf("[backfill:checkjebon] %d/%d monthly snapshots (%d raw points, %d SKUs)\n", i+1, len(snaps), rawPoints, len(bySKU))
		}
	}

	intervals := collapseIntervals(ahv1.ExternalSource_EXTERNAL_SOURCE_CHECKJEBON, true, bySKU)
	detail := fmt.Sprintf("%d monthly snapshots (%s to %s), %d raw points across %d SKUs -> %d intervals", len(snaps), snaps[0].Date, snaps[len(snaps)-1].Date, rawPoints, len(bySKU), len(intervals))
	n, err := r.store.ReplaceExternalIntervals("checkjebon", intervals, len(snaps), detail)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:checkjebon] DONE: %s\n", detail)
	return n, nil
}
