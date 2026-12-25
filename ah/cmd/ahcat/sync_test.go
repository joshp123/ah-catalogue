package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"github.com/joshp123/ah-catalogue/ah/internal/store"
)

// fakeAH answers the three AH endpoints and the image host from memory.
type fakeAH struct {
	products   []string // GraphQL product objects, as JSON
	totalFound int
	bonus      string // REST products array, as JSON
	restStatus int
}

func (f *fakeAH) RoundTrip(req *http.Request) (*http.Response, error) {
	status, body := http.StatusOK, ""
	switch {
	case strings.Contains(req.URL.Path, "/auth/token"):
		body = `{"access_token":"t","expires_in":3600}`
	case req.URL.Path == "/graphql":
		query, _ := io.ReadAll(req.Body)
		if strings.Contains(string(query), "BatchVerify") {
			body = `{"data":{}}`
		} else {
			body = fmt.Sprintf(`{"data":{"searchProducts":{"totalFound":%d,"products":[%s]}}}`, f.totalFound, strings.Join(f.products, ","))
		}
	case strings.Contains(req.URL.Path, "/product/search/v2"):
		status = f.restStatus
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

	if err := runSyncCatalog(ctx, db); err != nil {
		t.Fatal(err)
	}
	if err := runSyncImages(ctx, db, filepath.Join(dir, "images")); err != nil {
		t.Fatal(err)
	}

	ah.products = []string{product(1, "AH Melk", 0.50, 1.19)}
	ah.restStatus = http.StatusNotFound
	if err := runSyncCatalog(ctx, db); err == nil {
		t.Error("sync without Bonus dates succeeded")
	}
	ah.restStatus = http.StatusOK
	ah.totalFound = 22000
	if err := runSyncCatalog(ctx, db); err == nil {
		t.Error("sync that saw 1 of 22000 products succeeded")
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
