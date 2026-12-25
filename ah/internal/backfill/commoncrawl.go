package backfill

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
)

// DefaultCommonCrawlIndexes targets pre-2022 crawls where ah.nl served SSR HTML/JSON-LD prices
// (2015-2016 schema.org itemprop="price" era, and 2020-2022 JSON-LD Product offers era).
var DefaultCommonCrawlIndexes = []string{
	"CC-MAIN-2015-48",
	"CC-MAIN-2016-18",
	"CC-MAIN-2016-30",
	"CC-MAIN-2020-29",
	"CC-MAIN-2020-45",
	"CC-MAIN-2021-21",
	"CC-MAIN-2021-31",
	"CC-MAIN-2022-05",
}

type ccCDXRecord struct {
	URL       string `json:"url"`
	Timestamp string `json:"timestamp"`
	Filename  string `json:"filename"`
	Offset    string `json:"offset"`
	Length    string `json:"length"`
	Status    string `json:"status"`
}

var (
	reProductURLSKU = regexp.MustCompile(`/product/wi(\d+)`)
	reLDJSON        = regexp.MustCompile(`(?is)<script[^>]*type=["']application/ld\+json["'][^>]*>(.*?)</script>`)
	reItempropPr    = regexp.MustCompile(`(?i)itemprop=["']price["'][^>]*content=["']([0-9]+[.,][0-9]{1,2})["']`)
	reHTMLTitle     = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)
	reUnitSizeSpan  = regexp.MustCompile(`(?i)(?:product-card-hero-price_unitSize|product-unit-size|salesUnitSize)[^">]*["'][^>]*>([^<]{1,40})<`)
	reUnitSizeJSON  = regexp.MustCompile(`"(?:salesUnitSize|unitSize)"\s*:\s*"([^"]{1,40})"`)
	reParenSize     = regexp.MustCompile(`\(([0-9]+(?:[.,][0-9]+)?\s*(?:k?g|m?l|cl|stuks?|rollen|st\.?|x\s*[0-9]+[^)]{0,15}))\)`)
	reTitleSize     = regexp.MustCompile(`(?i)\b([0-9]+(?:[.,][0-9]+)?\s*(?:k?g|m?l|cl|stuks?|rollen|liter|gram))\b`)
	reBonusBadge    = regexp.MustCompile(`(?i)product-shield|bonus-shield|"isBonus"\s*:\s*true|price-was|was-price`)
)

type parsedArchivePage struct {
	Title      string
	Brand      string
	PriceCents int32
	PackSize   string
	IsBonus    bool
}

// ParseAHArchiveHTML extracts price, title, brand, and pack size from archived ah.nl product pages
// across both the 2015-2016 schema.org microdata era and the 2020-2022 JSON-LD SSR era.
func ParseAHArchiveHTML(html string) (parsedArchivePage, bool) {
	var out parsedArchivePage
	out.IsBonus = reBonusBadge.MatchString(html)

	// 1. Try 2020-2022 JSON-LD Product block first.
	for _, m := range reLDJSON.FindAllStringSubmatch(html, -1) {
		raw := strings.TrimSpace(m[1])
		if !strings.Contains(raw, "Product") {
			continue
		}
		var obj map[string]any
		if err := json.Unmarshal([]byte(raw), &obj); err != nil {
			continue
		}
		if t, _ := obj["@type"].(string); !strings.EqualFold(t, "Product") {
			continue
		}
		if name, _ := obj["name"].(string); name != "" {
			out.Title = strings.TrimSpace(name)
		}
		if bMap, ok := obj["brand"].(map[string]any); ok {
			if bn, _ := bMap["name"].(string); bn != "" {
				out.Brand = strings.TrimSpace(bn)
			}
		} else if bn, ok := obj["brand"].(string); ok {
			out.Brand = strings.TrimSpace(bn)
		}
		if offers, ok := obj["offers"].(map[string]any); ok {
			out.PriceCents = parseAnyPriceCents(offers["price"])
		}
		if out.PriceCents > 0 {
			break
		}
	}

	// 2. Fallback to 2015-2016 schema.org itemprop="price" microdata.
	if out.PriceCents == 0 {
		if m := reItempropPr.FindStringSubmatch(html); m != nil {
			out.PriceCents = parseAnyPriceCents(m[1])
		}
	}
	if out.PriceCents <= 0 {
		return out, false
	}

	// 3. Extract title fallback from <title>.
	rawTitle := ""
	if m := reHTMLTitle.FindStringSubmatch(html); m != nil {
		rawTitle = strings.TrimSpace(strings.ReplaceAll(m[1], "\n", " "))
		if out.Title == "" {
			t := rawTitle
			if idx := strings.Index(strings.ToLower(t), " online bestellen"); idx > 0 {
				t = strings.TrimSpace(t[:idx])
			}
			if idx := strings.Index(t, " | "); idx > 0 {
				t = strings.TrimSpace(t[:idx])
			}
			out.Title = t
		}
	}

	// 4. Extract pack size from JSON/span/title.
	if m := reUnitSizeJSON.FindStringSubmatch(html); m != nil {
		out.PackSize = strings.TrimSpace(m[1])
	} else if m := reUnitSizeSpan.FindStringSubmatch(html); m != nil {
		out.PackSize = strings.TrimSpace(m[1])
	} else if m := reParenSize.FindStringSubmatch(html); m != nil {
		out.PackSize = strings.TrimSpace(m[1])
	} else if m := reTitleSize.FindStringSubmatch(rawTitle); m != nil {
		out.PackSize = strings.TrimSpace(m[1])
	}

	return out, true
}

func parseAnyPriceCents(v any) int32 {
	switch x := v.(type) {
	case float64:
		if x > 0 && x < 5000 {
			return int32(math.Round(x * 100.0))
		}
	case string:
		s := strings.TrimSpace(strings.ReplaceAll(x, ",", "."))
		f, err := strconv.ParseFloat(s, 64)
		if err == nil && f > 0 && f < 5000 {
			return int32(math.Round(f * 100.0))
		}
	}
	return 0
}

// ImportCommonCrawlAH backfills pre-2022 Albert Heijn product prices & pack sizes from Common Crawl WARC archives
// (2015-2016 and 2020-2022 SSR eras) via CDX + concurrent CloudFront byte-range fetches.
func (r *Runner) ImportCommonCrawlAH(ctx context.Context, workers int) (int, error) {
	if workers <= 0 {
		workers = 24
	}
	tStart := time.Now()

	cdxClient := &http.Client{Timeout: 45 * time.Second}
	warcClient := &http.Client{
		Timeout: 25 * time.Second,
		Transport: &http.Transport{
			MaxIdleConns:        workers * 2,
			MaxIdleConnsPerHost: workers * 2,
			IdleConnTimeout:     60 * time.Second,
		},
	}

	fetchWithRetry := func(hc *http.Client, reqFn func() (*http.Request, error), attempts int) ([]byte, int, error) {
		var lastErr error
		var lastStatus int
		for a := 0; a < attempts; a++ {
			if a > 0 {
				select {
				case <-ctx.Done():
					return nil, 0, ctx.Err()
				case <-time.After(time.Duration(a*a+1) * time.Second):
				}
			}
			req, err := reqFn()
			if err != nil {
				return nil, 0, err
			}
			req.Header.Set("User-Agent", "ah-catalogue-go/1.0")
			resp, err := hc.Do(req)
			if err != nil {
				lastErr = err
				continue
			}
			b, rErr := io.ReadAll(resp.Body)
			resp.Body.Close()
			lastStatus = resp.StatusCode
			if rErr != nil {
				lastErr = rErr
				continue
			}
			if resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusPartialContent {
				return b, resp.StatusCode, nil
			}
			if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500 {
				lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
				continue
			}
			return nil, resp.StatusCode, fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		return nil, lastStatus, lastErr
	}

	type warcJob struct {
		sku      int64
		date     string
		crawlID  string
		filename string
		offset   int64
		length   int64
	}
	var jobs []warcJob
	seenCrawlSKU := make(map[string]bool)
	crawlsOK := 0

	for _, cid := range DefaultCommonCrawlIndexes {
		baseURL := fmt.Sprintf("https://index.commoncrawl.org/%s-index?url=www.ah.nl/producten/product/wi*&output=json&filter=status:200", cid)
		pgBytes, _, err := fetchWithRetry(cdxClient, func() (*http.Request, error) {
			return http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"&showNumPages=true", nil)
		}, 4)
		if err != nil {
			fmt.Printf("[backfill:commoncrawl] WARN %s showNumPages failed: %v\n", cid, err)
			continue
		}
		var pgInfo struct {
			Pages int `json:"pages"`
		}
		if err := json.Unmarshal(pgBytes, &pgInfo); err != nil || pgInfo.Pages == 0 {
			continue
		}
		addedThisCrawl := 0
		for p := 0; p < pgInfo.Pages; p++ {
			b, _, err := fetchWithRetry(cdxClient, func() (*http.Request, error) {
				return http.NewRequestWithContext(ctx, http.MethodGet, fmt.Sprintf("%s&page=%d", baseURL, p), nil)
			}, 4)
			if err != nil {
				fmt.Printf("[backfill:commoncrawl] WARN %s page %d failed: %v\n", cid, p, err)
				continue
			}
			sc := bufio.NewScanner(bytes.NewReader(b))
			sc.Buffer(make([]byte, 256*1024), 4*1024*1024)
			for sc.Scan() {
				ln := strings.TrimSpace(sc.Text())
				if ln == "" {
					continue
				}
				var rec ccCDXRecord
				if json.Unmarshal([]byte(ln), &rec) != nil {
					continue
				}
				mSKU := reProductURLSKU.FindStringSubmatch(rec.URL)
				if mSKU == nil || len(rec.Timestamp) < 8 || rec.Filename == "" {
					continue
				}
				sku, errS := strconv.ParseInt(mSKU[1], 10, 64)
				if errS != nil || sku <= 0 {
					continue
				}
				key := fmt.Sprintf("%s:%d", cid, sku)
				if seenCrawlSKU[key] {
					continue
				}
				off, err1 := strconv.ParseInt(rec.Offset, 10, 64)
				lnB, err2 := strconv.ParseInt(rec.Length, 10, 64)
				if err1 != nil || err2 != nil || lnB <= 0 || lnB > 2*1024*1024 {
					continue
				}
				seenCrawlSKU[key] = true
				date := fmt.Sprintf("%s-%s-%s", rec.Timestamp[0:4], rec.Timestamp[4:6], rec.Timestamp[6:8])
				jobs = append(jobs, warcJob{sku: sku, date: date, crawlID: cid, filename: rec.Filename, offset: off, length: lnB})
				addedThisCrawl++
			}
		}
		if addedThisCrawl > 0 {
			crawlsOK++
		}
		fmt.Printf("[backfill:commoncrawl] indexed %s: %d pages -> %d unique AH SKUs\n", cid, pgInfo.Pages, addedThisCrawl)
	}

	if len(jobs) == 0 {
		return 0, fmt.Errorf("no Common Crawl AH records indexed")
	}
	fmt.Printf("[backfill:commoncrawl] fetching %d WARC byte ranges across %d crawls with %d workers...\n", len(jobs), crawlsOK, workers)

	jobCh := make(chan warcJob, len(jobs))
	for _, j := range jobs {
		jobCh <- j
	}
	close(jobCh)

	type obsResult struct {
		sku int64
		obs rawObs
		ok  bool
	}
	resCh := make(chan obsResult, workers*4)
	var doneCnt, okCnt, noPriceCnt, errCnt atomic.Int64
	var throttleMs atomic.Int64
	throttleMs.Store(120) // Polite CloudFront pacing (~15-20 req/s with 4 workers) to avoid 503 burst throttling.

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range jobCh {
				if ctx.Err() != nil {
					return
				}
				if ms := throttleMs.Load(); ms > 0 {
					time.Sleep(time.Duration(ms) * time.Millisecond)
				}
				rng := fmt.Sprintf("bytes=%d-%d", j.offset, j.offset+j.length-1)
				b, status, err := fetchWithRetry(warcClient, func() (*http.Request, error) {
					req, rErr := http.NewRequestWithContext(ctx, http.MethodGet, "https://data.commoncrawl.org/"+j.filename, nil)
					if rErr != nil {
						return nil, rErr
					}
					req.Header.Set("Range", rng)
					return req, nil
				}, 4)
				if err != nil {
					if status == http.StatusServiceUnavailable || status == http.StatusTooManyRequests {
						throttleMs.Store(min(throttleMs.Load()+150, 1500))
					}
					errCnt.Add(1)
					resCh <- obsResult{ok: false}
					continue
				}
				if cur := throttleMs.Load(); cur > 120 {
					throttleMs.Store(max(120, cur-10))
				}
				gr, gErr := gzip.NewReader(bytes.NewReader(b))
				if gErr != nil {
					errCnt.Add(1)
					resCh <- obsResult{ok: false}
					continue
				}
				raw, _ := io.ReadAll(gr)
				gr.Close()
				parsed, ok := ParseAHArchiveHTML(string(raw))
				if !ok {
					noPriceCnt.Add(1)
					resCh <- obsResult{ok: false}
					continue
				}
				okCnt.Add(1)
				resCh <- obsResult{
					sku: j.sku,
					ok:  true,
					obs: rawObs{
						date:       j.date,
						priceCents: parsed.PriceCents,
						packSize:   parsed.PackSize,
						title:      parsed.Title,
						brand:      parsed.Brand,
					},
				}
			}
		}()
	}
	go func() {
		wg.Wait()
		close(resCh)
	}()

	bySKU := make(map[int64][]rawObs, 12000)
	for res := range resCh {
		d := doneCnt.Add(1)
		if res.ok {
			bySKU[res.sku] = append(bySKU[res.sku], res.obs)
		}
		if d%1000 == 0 || d == int64(len(jobs)) {
			rate := float64(d) / math.Max(time.Since(tStart).Seconds(), 0.1)
			fmt.Printf("[backfill:commoncrawl] %d/%d (%.1f/s) | priced=%d no_price=%d err=%d | skus=%d\n",
				d, len(jobs), rate, okCnt.Load(), noPriceCnt.Load(), errCnt.Load(), len(bySKU))
		}
	}

	intervals := collapseIntervals(ahv1.ExternalSource_EXTERNAL_SOURCE_COMMONCRAWL_AH, true, bySKU)
	detail := fmt.Sprintf("%d crawls (%d WARC pages -> %d priced across %d SKUs -> %d intervals, %.1fs)",
		crawlsOK, len(jobs), okCnt.Load(), len(bySKU), len(intervals), time.Since(tStart).Seconds())
	n, err := r.store.ReplaceExternalIntervals("commoncrawl_ah", intervals, crawlsOK, detail)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:commoncrawl] DONE: %s\n", detail)
	return n, nil
}
