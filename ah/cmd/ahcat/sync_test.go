package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/export"
	"github.com/joshp123/ah-catalogue/ah/internal/store"
)

// fakeAH answers the three AH endpoints and the image host from memory.
type fakeAH struct {
	products          []string // GraphQL product objects, as JSON
	totalFound        int
	bonus             string // REST products array, as JSON
	restStatus        int
	expireAfterSearch bool // the token stops working once the search is done
	expired           bool
}

func (f *fakeAH) RoundTrip(req *http.Request) (*http.Response, error) {
	status, body := http.StatusOK, ""
	switch {
	case strings.Contains(req.URL.Path, "/auth/token"):
		f.expired = false
		body = `{"access_token":"t","expires_in":3600}`
	case req.URL.Path == "/graphql":
		query, _ := io.ReadAll(req.Body)
		f.expired = f.expireAfterSearch
		if strings.Contains(string(query), "BatchVerify") {
			body = `{"data":{}}`
		} else {
			body = fmt.Sprintf(`{"data":{"searchProducts":{"totalFound":%d,"products":[%s]}}}`, f.totalFound, strings.Join(f.products, ","))
		}
	case strings.Contains(req.URL.Path, "/product/search/v2"):
		status = f.restStatus
		if f.expired {
			status = http.StatusUnauthorized
		}
		body = fmt.Sprintf(`{"page":{"totalPages":1},"products":%s}`, f.bonus)
	case strings.Contains(req.URL.Path, "/dam/product/"):
		body = "\x89PNG\r\n\x1a\n"
	default:
		return nil, fmt.Errorf("unexpected request to %s", req.URL)
	}
	return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body)), Request: req}, nil
}

func product(sku int, title string, now, was float64) string {
	b, _ := json.Marshal(map[string]any{
		"id": sku, "title": title, "category": "Zuivel/Melk", "salesUnitSize": "1 l", "shopType": "AH",
		"taxonomies":   []any{map[string]any{"id": 7, "name": "Zuivel"}},
		"priceV2":      map[string]any{"now": map[string]any{"amount": now}, "was": map[string]any{"amount": was}, "discount": map[string]any{"description": "Bonus", "segmentType": "AH"}},
		"availability": map[string]any{"isOrderable": true, "isVisible": true},
		"imagePack":    []any{map[string]any{"large": map[string]any{"url": fmt.Sprintf("https://static.ah.nl/dam/product/AHI_%d?revLabel=1", sku)}}},
	})
	return string(b)
}

func useFakeAH(t *testing.T, f *fakeAH) {
	real := http.DefaultTransport
	http.DefaultTransport = f
	t.Cleanup(func() { http.DefaultTransport = real })
}

func TestSyncFailsAndKeepsLastCatalogueWhenAHIsIncomplete(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "ah.sqlite")
	ah := &fakeAH{products: []string{product(1, "AH Melk", 1.19, 1.19)}, totalFound: 1, bonus: "[]", restStatus: 200}
	useFakeAH(t, ah)
	ctx := context.Background()

	if err := runSyncCatalog(ctx, db, 0, 0); err != nil {
		t.Fatal(err)
	}
	if err := runSyncImages(ctx, db, filepath.Join(dir, "images")); err != nil {
		t.Fatal(err)
	}

	ah.products = []string{product(1, "AH Melk", 0.50, 1.19)}
	ah.restStatus = http.StatusNotFound
	if err := runSyncCatalog(ctx, db, 0, 0); err == nil {
		t.Error("sync without Bonus dates succeeded")
	}
	ah.restStatus = http.StatusOK
	ah.totalFound = 22000
	if err := runSyncCatalog(ctx, db, 0, 0); err == nil {
		t.Error("sync that saw 1 of 22000 products succeeded")
	}
	ah.products, ah.totalFound = []string{product(1, "AH Melk", 1.19, 1.19)}, 1
	ah.expireAfterSearch = true
	if err := runSyncCatalog(ctx, db, 0, 0); err != nil {
		t.Errorf("sync did not renew its token during the Bonus dates: %v", err)
	}
	ah.products, ah.totalFound = nil, 0
	if err := runSyncCatalog(ctx, db, 0, 0); err == nil {
		t.Error("sync succeeded when the search returned nothing")
	}

	st, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	var now int
	var image string
	if err := st.DB.QueryRow(`SELECT price_now_cents, local_path FROM product_current JOIN images ON image_id = primary_image_id`).Scan(&now, &image); err != nil {
		t.Fatal(err)
	}
	if now != 119 || !strings.HasSuffix(image, "/AHI_1_r1_large.png") {
		t.Errorf("got price %d and image %s", now, image)
	}
}

// Prices imported up to three days ago must run on into the prices ahcat has collected since.
func TestExportContinuesImportedHistoryWithOwnPrices(t *testing.T) {
	db := filepath.Join(t.TempDir(), "ah.sqlite")
	ah := &fakeAH{products: []string{product(1, "AH Melk", 1.19, 1.19)}, totalFound: 1, bonus: "[]", restStatus: 200}
	useFakeAH(t, ah)
	ctx := context.Background()
	now := time.Now()
	day := func(n int) string { return now.AddDate(0, 0, n).UTC().Format("2006-01-02") }

	if err := runSyncCatalog(ctx, db, 0, 0); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB.Exec(`UPDATE fetch SET fetched_at = ?`, day(-1)+"T04:15:00Z"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ReplaceExternalIntervals("ahprijsindex_full", []*ahv1.ExternalPriceInterval{
		{Sku: 1, ValidFrom: day(-400), ValidUntil: day(-3), PriceCents: 109, Title: "AH Melk"},
	}); err != nil {
		t.Fatal(err)
	}
	st.Close()

	// Tonight the milk costs more and is on Bonus until next week, and there is a new product.
	ah.products = []string{product(1, "AH Melk", 0.99, 1.29), product(2, "AH Karnemelk", 1.49, 1.49)}
	ah.totalFound = 2
	ah.bonus = fmt.Sprintf(`[{"webshopId":1,"isBonus":true,"bonusStartDate":%q,"bonusEndDate":%q}]`, day(0), day(6))
	if err := runSyncCatalog(ctx, db, 0, 0); err != nil {
		t.Fatal(err)
	}

	st, err = store.Open(db)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	// Loose milk from a shop, bought when a pack cost 1.09.
	receipts := filepath.Join(filepath.Dir(db), "receipts.json")
	if err := os.WriteFile(receipts, []byte(fmt.Sprintf(`{"posToSku":{"7":1},"details":[{"id":"r","dateTime":%q,
		"products":[{"id":7,"name":"MELK","quantity":2.5,"amount":{"amount":5.45}}]}]}`, day(-200)+"T12:00:00")), 0o600); err != nil {
		t.Fatal(err)
	}
	pub, personal, err := export.ExportSite(st, export.Options{Today: now, POSReceiptsJSON: receipts, PersonalOut: filepath.Join(filepath.Dir(db), "personal.json")})
	if err != nil {
		t.Fatal(err)
	}
	melk, karnemelk := pub.Items[0], pub.Items[1]
	var prices []int
	for _, iv := range melk.Intervals {
		prices = append(prices, iv[2])
	}
	if !slices.Equal(prices, []int{109, 119, 129}) {
		t.Errorf("price history is %v", melk.Intervals)
	}
	if melk.Bonus == nil || melk.Bonus.EffCents != 99 || melk.IsNew {
		t.Errorf("melk: bonus %+v, new %v", melk.Bonus, melk.IsNew)
	}
	if got := personal.Entries[0].Purchases[0]; got.Qty != 5 || got.PaidC != 109 {
		t.Errorf("weighed purchase is %+v, want 5 packs at 109", got)
	}
	if !karnemelk.IsNew || karnemelk.FirstSeen != day(0) {
		t.Errorf("karnemelk: new %v, first seen %q", karnemelk.IsNew, karnemelk.FirstSeen)
	}

	// Verify Bonus enrichment merged in memory (no Phase 1 + Phase 3 duplicate payloads)
	// and price change on SKU 1 reused its single static spec.
	var specCount, payloadCount int
	if err := st.DB.QueryRow(`SELECT COUNT(*) FROM spec`).Scan(&specCount); err != nil {
		t.Fatal(err)
	}
	if err := st.DB.QueryRow(`SELECT COUNT(*) FROM payload`).Scan(&payloadCount); err != nil {
		t.Fatal(err)
	}
	if specCount != 2 || payloadCount != 3 {
		t.Errorf("got specs=%d payloads=%d, want 2 specs and 3 payloads (no Phase 3 duplicates)", specCount, payloadCount)
	}

	if _, _, err := export.ExportSite(st, export.Options{Today: now.AddDate(0, 0, 2)}); err == nil {
		t.Error("two days without a sync, and the old prices were exported as today's")
	}
}
