package main

import (
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/ahapi"
	"github.com/joshp123/ah-catalogue/ah/internal/backfill"
	"github.com/joshp123/ah-catalogue/ah/internal/coherence"
	"github.com/joshp123/ah-catalogue/ah/internal/export"
	"github.com/joshp123/ah-catalogue/ah/internal/receipts"
	"github.com/joshp123/ah-catalogue/ah/internal/store"
)

func defaultBaseDir() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "grocery-catalogue")
}

func acquireLock(lockPath string) (*os.File, error) {
	if err := os.MkdirAll(filepath.Dir(lockPath), 0o755); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: ahcat <sync-catalog|sync-images|sync-all|migrate-legacy|backfill|status|coherence|parse-ah-emails|export-site|serve> [flags]")
		os.Exit(2)
	}
	cmd := os.Args[1]
	args := os.Args[2:]
	base := defaultBaseDir()
	defaultDB := filepath.Join(base, "ah.sqlite")
	defaultImages := filepath.Join(base, "images", "ah")

	ctx := context.Background()
	var err error

	switch cmd {
	case "sync-catalog":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		delayMs := fs.Int("delay-ms", 400, "Delay between GraphQL pages (ms)")
		restDelayMs := fs.Int("rest-delay-ms", 150, "Delay between REST v2 bonus enrichment pages (ms)")
		skipBonusDates := fs.Bool("skip-bonus-dates", false, "Skip REST v2 bonus date enrichment")
		maxPages := fs.Int("max-pages", 0, "Max GraphQL pages (0 = full sweep)")
		_ = fs.Parse(args)
		err = runSyncCatalog(ctx, *dbPath, time.Duration(*delayMs)*time.Millisecond, time.Duration(*restDelayMs)*time.Millisecond, *skipBonusDates, *maxPages)

	case "sync-images":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		imagesDir := fs.String("images-dir", defaultImages, "Local images directory")
		workers := fs.Int("workers", 4, "Concurrent image download workers")
		rateLimit := fs.Float64("rate-limit", 8.0, "Max image requests/second")
		maxImages := fs.Int("max-images", 0, "Max images to download (0 = all pending)")
		_ = fs.Parse(args)
		err = runSyncImages(ctx, *dbPath, *imagesDir, *workers, *rateLimit, *maxImages)

	case "sync-all":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		imagesDir := fs.String("images-dir", defaultImages, "Local images directory")
		delayMs := fs.Int("delay-ms", 400, "Delay between GraphQL pages (ms)")
		restDelayMs := fs.Int("rest-delay-ms", 150, "Delay between REST v2 bonus enrichment pages (ms)")
		workers := fs.Int("workers", 4, "Image workers")
		rateLimit := fs.Float64("rate-limit", 8.0, "Image rate limit (req/s)")
		_ = fs.Parse(args)
		if err = runSyncCatalog(ctx, *dbPath, time.Duration(*delayMs)*time.Millisecond, time.Duration(*restDelayMs)*time.Millisecond, false, 0); err == nil {
			err = runSyncImages(ctx, *dbPath, *imagesDir, *workers, *rateLimit, 0)
		}

	case "migrate-legacy":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		oldDB := fs.String("old-db", "", "Legacy Python ah.sqlite path")
		dbPath := fs.String("db", defaultDB, "New Go insert-only ah.sqlite path")
		_ = fs.Parse(args)
		if *oldDB == "" {
			fmt.Fprintln(os.Stderr, "--old-db is required")
			os.Exit(2)
		}
		err = runMigrateLegacy(*oldDB, *dbPath)

	case "backfill":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		sources := fs.String("sources", "all", "Comma-separated: all | mealieshopper-prices,mealieshopper-offers,zenodo,checkjebon,checkjebon-daily,commoncrawl,wayback,ahprijsindex-full,allesupers")
		workers := fs.Int("workers", 16, "Concurrent workers for ahprijsindex-full / commoncrawl")
		includeHistorical := fs.Bool("include-historical", false, "Also fetch historical/discontinued SKUs in ahprijsindex-full")
		maxSKUs := fs.Int("max-skus", 0, "Optional cap on ahprijsindex-full SKUs (0 = all pending)")
		skusArg := fs.String("skus", "", "Comma-separated SKU list for targeted wayback backfill")
		_ = fs.Parse(args)
		err = runBackfill(ctx, *dbPath, *sources, *workers, *includeHistorical, *maxSKUs, *skusArg)

	case "status":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		_ = fs.Parse(args)
		err = runStatus(*dbPath)

	case "coherence":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		ordersTSV := fs.String("orders-tsv", "", "Optional local order-lines.tsv path for ground-truth comparison")
		ordersSummaryTSV := fs.String("orders-summary-tsv", "", "Optional order summaries TSV (with Bonusvoordeel) from parse-ah-emails")
		posReceiptsJSON := fs.String("pos-receipts-json", "", "Optional local AH in-store POS kassabonnen JSON (posReceiptsPage + posReceiptDetails + posToSku)")
		_ = fs.Parse(args)
		err = runCoherence(*dbPath, *ordersTSV, *ordersSummaryTSV, *posReceiptsJSON)

	case "parse-ah-emails":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		gmailDB := fs.String("gmail-sqlite", "", "Read-only SQLite messages DB path (columns: id, time, from_address, subject, body)")
		outLines := fs.String("out-lines", "", "Output TSV path for item lines")
		outOrders := fs.String("out-orders", "", "Output TSV path for order summaries (including Bonusvoordeel)")
		outBonus := fs.String("out-bonus", "", "Output TSV path for itemized Bonus/Premium/Miles lines")
		_ = fs.Parse(args)
		if *gmailDB == "" {
			fmt.Fprintln(os.Stderr, "--gmail-sqlite is required")
			os.Exit(2)
		}
		err = runParseAHEmails(*gmailDB, *outLines, *outOrders, *outBonus)

	case "export-site":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		publicOut := fs.String("public-out", "", "Output path for public site JSON (zero PII)")
		personalOut := fs.String("personal-out", "", "Optional output path for private personal basket JSON (strictly outside git)")
		linesTSV := fs.String("lines-tsv", "", "Optional parsed delivery lines TSV")
		ordersTSV := fs.String("orders-tsv", "", "Optional parsed delivery orders TSV")
		bonusTSV := fs.String("bonus-tsv", "", "Optional parsed delivery bonus TSV")
		posJSON := fs.String("pos-receipts-json", "", "Optional in-store POS kassabonnen JSON")
		needsTSV := fs.String("needs-tsv", "", "Optional household staple needs TSV")
		productsTSV := fs.String("products-tsv", "", "Optional household staple SKU mapping TSV")
		todayISO := fs.String("today", "", "Override today ISO date (YYYY-MM-DD)")
		_ = fs.Parse(args)
		err = runExportSite(export.Options{
			DBPath:          *dbPath,
			PublicOut:       *publicOut,
			PersonalOut:     *personalOut,
			LinesTSV:        *linesTSV,
			OrdersTSV:       *ordersTSV,
			BonusTSV:        *bonusTSV,
			POSReceiptsJSON: *posJSON,
			NeedsTSV:        *needsTSV,
			ProductsTSV:     *productsTSV,
			TodayISO:        *todayISO,
		})

	case "serve":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		listen := fs.String("listen", "127.0.0.1:8790", "HTTP listen address")
		siteDir := fs.String("site-dir", "", "Static site directory (e.g. sites/ah)")
		publicJSON := fs.String("public-json", "", "Path to ah-public.json served at /data/ah-public.json")
		personalJSON := fs.String("personal-json", "", "Optional path to personal-basket.json served at /local/personal-basket.json")
		_ = fs.Parse(args)
		if *siteDir == "" {
			fmt.Fprintln(os.Stderr, "--site-dir is required")
			os.Exit(2)
		}
		err = runServe(*listen, *siteDir, *publicJSON, *personalJSON)

	default:
		fmt.Fprintf(os.Stderr, "unknown command: %s\n", cmd)
		os.Exit(2)
	}

	if err != nil {
		fmt.Fprintf(os.Stderr, "ERROR: %v\n", err)
		if errors.Is(err, ahapi.ErrRateLimited) {
			os.Exit(2)
		}
		os.Exit(1)
	}
}

func runSyncCatalog(ctx context.Context, dbPath string, delay, restDelay time.Duration, skipBonusDates bool, maxPages int) error {
	lock, err := acquireLock(filepath.Join(filepath.Dir(dbPath), ".sync.lock"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "Another ahcat sync is already active; exiting.")
		return nil
	}
	defer lock.Close()

	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	knownActive, err := st.KnownActiveSKUs()
	if err != nil {
		return err
	}
	scanID, err := st.StartScan("ah-anonymous-nl", ahapi.QueryVersion)
	if err != nil {
		return err
	}

	client := ahapi.NewClient()
	seen := make(map[int64]ahapi.DecodedProduct, 23000)
	topTaxonomies := make(map[int64]bool)
	totalFound := 0
	pagesFetched := 0
	newPayloads := 0
	completeSweep := false

	failScan := func(outcome, reason string) error {
		_ = st.FinishScan(scanID, outcome, len(seen), newPayloads, 0, reason, nil, nil, nil)
		return errors.New(reason)
	}

	// Phase 1: GraphQL search sweep
	for page := 0; ; page++ {
		if maxPages > 0 && pagesFetched >= maxPages {
			break
		}
		res, err := client.FetchSearchPage(ctx, page, ahapi.PageSize)
		if err != nil {
			return failScan("failed", fmt.Sprintf("page %d: %v", page, err))
		}
		if page == 0 {
			totalFound = res.TotalFound
		}
		if len(res.Products) == 0 {
			if maxPages == 0 {
				completeSweep = true
			}
			break
		}
		items := make([]store.FetchItem, 0, len(res.Products))
		for pos, dp := range res.Products {
			seen[dp.Snapshot.Sku] = dp
			if len(dp.Snapshot.Taxonomies) > 0 {
				topTaxonomies[dp.Snapshot.Taxonomies[0].Id] = true
			}
			items = append(items, store.FetchItem{
				Pos: pos, SKU: dp.Snapshot.Sku, Result: "found", Snapshot: dp.Snapshot, RawJSON: dp.RawJSON,
			})
		}
		rf := res.TotalFound
		np, err := st.RecordFetch(scanID, "gql_search", fmt.Sprintf("page=%d&size=%d", page, ahapi.PageSize), &rf, "ok", items)
		if err != nil {
			return failScan("failed", fmt.Sprintf("record page %d: %v", page, err))
		}
		newPayloads += np
		pagesFetched++
		if pagesFetched == 1 || pagesFetched%50 == 0 {
			estPages := (totalFound + ahapi.PageSize - 1) / ahapi.PageSize
			fmt.Printf("[catalog] page %d/%d | unique=%d | new_payloads=%d\n", page+1, estPages, len(seen), newPayloads)
		}
		if len(res.Products) < ahapi.PageSize {
			if maxPages == 0 {
				completeSweep = true
			}
			break
		}
		if delay > 0 {
			time.Sleep(delay)
		}
	}

	// Phase 2: Batch-verify any previously active SKUs missed by pagination drift (25 SKUs/call).
	var missing []int64
	if completeSweep && len(knownActive) > 0 {
		for _, sku := range knownActive {
			if _, ok := seen[sku]; !ok {
				missing = append(missing, sku)
			}
		}
	}
	confirmedNotFound := make(map[int64]bool)
	verifiedMissing := 0
	if len(missing) > 0 {
		fmt.Printf("[catalog] verifying %d previously-active SKUs absent from search sweep...\n", len(missing))
		for i := 0; i < len(missing); i += 25 {
			end := min(i+25, len(missing))
			chunk := missing[i:end]
			resMap, err := client.BatchFetchProducts(ctx, chunk)
			if err != nil {
				return failScan("partial", fmt.Sprintf("batch verify failed at offset %d: %v", i, err))
			}
			items := make([]store.FetchItem, 0, len(chunk))
			for pos, sku := range chunk {
				dp := resMap[sku]
				if dp == nil {
					confirmedNotFound[sku] = true
					items = append(items, store.FetchItem{Pos: pos, SKU: sku, Result: "not_found"})
				} else {
					seen[sku] = *dp
					items = append(items, store.FetchItem{Pos: pos, SKU: sku, Result: "found", Snapshot: dp.Snapshot, RawJSON: dp.RawJSON})
				}
				verifiedMissing++
			}
			np, err := st.RecordFetch(scanID, "gql_batch_verify", fmt.Sprintf("batch=%d..%d", i, end-1), nil, "ok", items)
			if err != nil {
				return failScan("partial", fmt.Sprintf("record batch verify: %v", err))
			}
			newPayloads += np
			if delay > 0 {
				time.Sleep(delay / 2)
			}
		}
		fmt.Printf("[catalog] verified %d missing SKUs: %d still live (pagination drift rescued), %d confirmed gone\n",
			verifiedMissing, verifiedMissing-len(confirmedNotFound), len(confirmedNotFound))
	}

	// Phase 3: Enrich active/upcoming Bonus dates & structured discountLabels via AH REST v2.
	if !skipBonusDates && len(topTaxonomies) > 0 {
		taxList := make([]int64, 0, len(topTaxonomies))
		for id := range topTaxonomies {
			taxList = append(taxList, id)
		}
		sort.Slice(taxList, func(i, j int) bool { return taxList[i] < taxList[j] })
		fmt.Printf("[catalog] enriching Bonus dates via REST v2 across %d top-level taxonomies...\n", len(taxList))
		enrichMap, reqs, err := client.FetchBonusEnrichmentsByTaxonomies(ctx, taxList, restDelay)
		if err != nil {
			fmt.Printf("[catalog] WARN REST v2 enrichment stopped early after %d reqs (%d enriched): %v\n", reqs, len(enrichMap), err)
		} else {
			fmt.Printf("[catalog] REST v2 enrichment complete: %d reqs, %d Bonus SKUs enriched\n", reqs, len(enrichMap))
		}
		if len(enrichMap) > 0 {
			var enrichedItems []store.FetchItem
			pos := 0
			for sku, enr := range enrichMap {
				dp, ok := seen[sku]
				if !ok {
					continue
				}
				ahapi.ApplyBonusEnrichment(dp.Snapshot, enr)
				seen[sku] = dp
				enrichedItems = append(enrichedItems, store.FetchItem{
					Pos: pos, SKU: sku, Result: "found", Snapshot: dp.Snapshot, RawJSON: dp.RawJSON,
				})
				pos++
			}
			if len(enrichedItems) > 0 {
				np, err := st.RecordFetch(scanID, "rest_v2_bonus_enrich", fmt.Sprintf("taxonomies=%d", len(taxList)), nil, "ok", enrichedItems)
				if err != nil {
					return failScan("partial", fmt.Sprintf("record bonus enrichment: %v", err))
				}
				newPayloads += np
			}
		}
	}

	// Acceptance gate: partial/capped runs NEVER overwrite product_current.
	if !completeSweep || (totalFound > 1000 && float64(len(seen)) < float64(totalFound)*0.95) {
		reason := fmt.Sprintf("incomplete scan: seen=%d totalFound=%d maxPages=%d", len(seen), totalFound, maxPages)
		_ = st.FinishScan(scanID, "partial", len(seen), newPayloads, verifiedMissing, reason, nil, nil, nil)
		fmt.Printf("[catalog] PARTIAL (not promoted to product_current): %s\n", reason)
		return nil
	}

	revs, err := st.LatestRevsForScan(scanID)
	if err != nil {
		return failScan("failed", fmt.Sprintf("load scan revs: %v", err))
	}
	snaps := make(map[int64]*ahv1.ProductSnapshot, len(seen))
	for sku, dp := range seen {
		snaps[sku] = dp.Snapshot
	}
	if err := st.FinishScan(scanID, "accepted", len(seen), newPayloads, verifiedMissing, "", snaps, revs, confirmedNotFound); err != nil {
		return fmt.Errorf("finish accepted scan: %w", err)
	}
	fmt.Printf("[catalog] ACCEPTED scan=%d unique=%d totalFound=%d new_payloads=%d verified_missing=%d confirmed_gone=%d\n",
		scanID, len(seen), totalFound, newPayloads, verifiedMissing, len(confirmedNotFound))
	return nil
}

func runSyncImages(ctx context.Context, dbPath, imagesDir string, workers int, rateLimit float64, maxImages int) error {
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	q := `SELECT image_id, url FROM images WHERE downloaded_at IS NULL AND (http_status IS NULL OR http_status != 404) ORDER BY image_id`
	if maxImages > 0 {
		q += fmt.Sprintf(" LIMIT %d", maxImages)
	}
	rows, err := st.DB.Query(q)
	if err != nil {
		return err
	}
	type imgJob struct {
		id, url string
	}
	var jobs []imgJob
	for rows.Next() {
		var j imgJob
		if err := rows.Scan(&j.id, &j.url); err != nil {
			rows.Close()
			return err
		}
		jobs = append(jobs, j)
	}
	rows.Close()
	if len(jobs) == 0 {
		fmt.Println("[images] 0 pending images; nothing to do.")
		return nil
	}
	fmt.Printf("[images] downloading %d pending images (workers=%d rate=%.1f/s)...\n", len(jobs), workers, rateLimit)

	client := ahapi.NewClient()
	jobCh := make(chan imgJob, len(jobs))
	for _, j := range jobs {
		jobCh <- j
	}
	close(jobCh)

	type imgRes struct {
		id, path, ct, sha, errStr string
		size, status              int
	}
	resCh := make(chan imgRes, len(jobs))
	var stopFlag atomic.Bool
	ticker := time.NewTicker(time.Duration(float64(time.Second) / rateLimit))
	defer ticker.Stop()

	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := range jobCh {
				if stopFlag.Load() {
					return
				}
				<-ticker.C
				if stopFlag.Load() {
					return
				}
				status, ct, data, dlErr := client.DownloadImage(ctx, j.url)
				if errors.Is(dlErr, ahapi.ErrRateLimited) {
					stopFlag.Store(true)
					resCh <- imgRes{id: j.id, status: status, errStr: dlErr.Error()}
					return
				}
				if dlErr != nil || len(data) == 0 {
					es := ""
					if dlErr != nil {
						es = dlErr.Error()
					}
					resCh <- imgRes{id: j.id, status: status, errStr: es}
					continue
				}
				ext := extForImage(data, ct)
				shard := strings.ToLower(j.id[:min(2, len(j.id))])
				dir := filepath.Join(imagesDir, shard)
				_ = os.MkdirAll(dir, 0o755)
				finalPath := filepath.Join(dir, j.id+ext)
				tmpPath := filepath.Join(dir, "."+j.id+".tmp")
				if wErr := os.WriteFile(tmpPath, data, 0o644); wErr != nil {
					resCh <- imgRes{id: j.id, status: status, errStr: wErr.Error()}
					continue
				}
				_ = os.Rename(tmpPath, finalPath)
				sum := sha256.Sum256(data)
				resCh <- imgRes{id: j.id, path: finalPath, ct: ct, sha: hex.EncodeToString(sum[:]), size: len(data), status: status}
			}
		}()
	}
	go func() {
		wg.Wait()
		close(resCh)
	}()

	okCnt, failCnt := 0, 0
	for r := range resCh {
		if r.path != "" {
			_, _ = st.DB.Exec(
				`UPDATE images SET local_path=?, content_type=?, byte_size=?, sha256=?, http_status=?, downloaded_at=?, last_error=NULL WHERE image_id=?`,
				r.path, r.ct, r.size, r.sha, r.status, store.UTCNow(), r.id,
			)
			okCnt++
		} else {
			_, _ = st.DB.Exec(
				`UPDATE images SET http_status=?, last_error=? WHERE image_id=?`,
				r.status, r.errStr, r.id,
			)
			failCnt++
		}
	}
	fmt.Printf("[images] DONE: ok=%d failed=%d stopped=%v\n", okCnt, failCnt, stopFlag.Load())
	if stopFlag.Load() {
		return ahapi.ErrRateLimited
	}
	return nil
}

func extForImage(data []byte, ct string) string {
	if len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return ".webp"
	}
	if len(data) >= 4 && data[0] == 0x89 && string(data[1:4]) == "PNG" {
		return ".png"
	}
	if len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff {
		return ".jpg"
	}
	if strings.Contains(strings.ToLower(ct), "webp") {
		return ".webp"
	}
	return ".jpg"
}

func runMigrateLegacy(oldDB, dbPath string) error {
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()
	imgs, phs, err := st.MigrateLegacyDB(oldDB)
	if err != nil {
		return err
	}
	fmt.Printf("[migrate-legacy] copied %d images and %d legacy price_history rows from %s -> %s\n", imgs, phs, oldDB, dbPath)
	return nil
}

func runBackfill(ctx context.Context, dbPath, sourcesArg string, workers int, includeHistorical bool, maxSKUs int, skusArg string) error {
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	runner := backfill.NewRunner(st)
	var list []string
	if sourcesArg == "all" {
		list = []string{"mealieshopper-prices", "mealieshopper-offers", "zenodo", "checkjebon", "allesupers", "ahprijsindex-full"}
	} else {
		for _, s := range strings.Split(sourcesArg, ",") {
			if t := strings.TrimSpace(s); t != "" {
				list = append(list, t)
			}
		}
	}
	for _, s := range list {
		switch s {
		case "mealieshopper-prices":
			if _, err := runner.ImportMealieShopperPrices(ctx); err != nil {
				return err
			}
		case "mealieshopper-offers":
			if _, err := runner.ImportMealieShopperOffers(ctx); err != nil {
				return err
			}
		case "zenodo":
			if _, err := runner.ImportZenodoSupermarkets(ctx); err != nil {
				return err
			}
		case "checkjebon":
			if _, err := runner.ImportCheckjebonSnapshots(ctx); err != nil {
				return err
			}
		case "checkjebon-daily":
			if _, err := runner.ImportCheckjebonDaily(ctx); err != nil {
				return err
			}
		case "allesupers":
			if _, err := runner.ImportAllesupersKrimpflatie(ctx); err != nil {
				return err
			}
		case "commoncrawl":
			if _, err := runner.ImportCommonCrawlAH(ctx, workers); err != nil {
				return err
			}
		case "wayback":
			skus := backfill.ParseSKUList(skusArg)
			if _, err := runner.ImportWaybackSKUs(ctx, skus); err != nil {
				return err
			}
		case "cbs-cpi":
			if _, err := runner.ImportCBSFoodCPI(ctx); err != nil {
				return err
			}
		case "ahprijsindex-full":
			if err := runner.ImportAhprijsindexFull(ctx, workers, includeHistorical, maxSKUs); err != nil {
				return err
			}
		default:
			return fmt.Errorf("unknown backfill source: %s", s)
		}
	}
	return nil
}

func runStatus(dbPath string) error {
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	fi, _ := os.Stat(dbPath)
	sizeMB := 0.0
	if fi != nil {
		sizeMB = float64(fi.Size()) / (1024 * 1024)
	}
	count := func(q string) int {
		var n int
		_ = st.DB.QueryRow(q).Scan(&n)
		return n
	}
	out := map[string]any{
		"db_path":               dbPath,
		"db_size_mb":            fmt.Sprintf("%.2f", sizeMB),
		"scans_total":           count(`SELECT COUNT(*) FROM scan`),
		"scans_accepted":        count(`SELECT COUNT(*) FROM finish WHERE outcome = 'accepted'`),
		"payload_revisions":     count(`SELECT COUNT(*) FROM payload`),
		"observations":          count(`SELECT COUNT(*) FROM observation`),
		"products_active":       count(`SELECT COUNT(*) FROM product_current WHERE active = 1`),
		"ah_orderable_online":   count(`SELECT COUNT(*) FROM product_current WHERE active = 1 AND shop_type = 'AH' AND channel_state = 'ORDERABLE_ONLINE'`),
		"ah_in_store_only":      count(`SELECT COUNT(*) FROM product_current WHERE active = 1 AND shop_type = 'AH' AND channel_state = 'IN_STORE_ONLY'`),
		"ah_coming_soon":        count(`SELECT COUNT(*) FROM product_current WHERE active = 1 AND shop_type = 'AH' AND channel_state = 'COMING_SOON'`),
		"bonus_dates_enriched":  count(`SELECT COUNT(*) FROM product_current WHERE active = 1 AND bonus_start_date IS NOT NULL`),
		"unit_price_covered":    count(`SELECT COUNT(*) FROM product_current WHERE active = 1 AND regular_unit_price_eur IS NOT NULL`),
		"unit_price_quarantine": count(`SELECT COUNT(*) FROM product_current WHERE active = 1 AND unit_price_quarantined = 1`),
		"images_downloaded":     count(`SELECT COUNT(*) FROM images WHERE downloaded_at IS NOT NULL`),
		"legacy_price_rows":     count(`SELECT COUNT(*) FROM legacy_ah_price_history`),
		"external_intervals":    count(`SELECT COUNT(*) FROM external_price_intervals`),
		"external_offers":       count(`SELECT COUNT(*) FROM external_offers`),
		"external_size_changes": count(`SELECT COUNT(*) FROM external_size_changes`),
		"ahprijsindex_fetched":  count(`SELECT COUNT(*) FROM ahprijsindex_fetch_log WHERE http_status = 200`),
	}
	jb, _ := json.MarshalIndent(out, "", "  ")
	fmt.Println(string(jb))
	return nil
}

func runCoherence(dbPath, ordersTSV, ordersSummaryTSV, posReceiptsJSON string) error {
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()
	rep, err := coherence.Run(st.DB, ordersTSV, ordersSummaryTSV, posReceiptsJSON)
	if err != nil {
		return err
	}
	fmt.Println(rep.ToJSON())
	return nil
}

func runParseAHEmails(gmailDB, outLines, outOrders, outBonus string) error {
	orders, stats, err := receipts.ParseFromGmailSQLite(gmailDB)
	if err != nil {
		return err
	}
	if outLines != "" || outOrders != "" {
		if err := receipts.WriteTSVs(orders, outLines, outOrders); err != nil {
			return err
		}
	}
	if outBonus != "" {
		if err := receipts.WriteBonusTSV(orders, outBonus); err != nil {
			return err
		}
	}
	jb, _ := json.MarshalIndent(stats, "", "  ")
	fmt.Println(string(jb))
	return nil
}

func runExportSite(opts export.Options) error {
	st, err := store.Open(opts.DBPath)
	if err != nil {
		return err
	}
	defer st.Close()
	pub, pers, err := export.ExportSite(st.DB, opts)
	if err != nil {
		return err
	}
	summary := map[string]any{
		"live_items":     pub.LiveCount,
		"shelves":        len(pub.Shelves),
		"cpi_months":     len(pub.CPI),
		"default_basket": len(pub.DefaultBasket),
	}
	if pers != nil {
		summary["personal_active"] = pers.ActiveCount
		summary["personal_former"] = pers.FormerCount
		summary["personal_windows"] = pers.Windows
		summary["personal_yoy"] = pers.YoY
		summary["personal_switches"] = len(pers.Switches)
	}
	jb, _ := json.MarshalIndent(summary, "", "  ")
	fmt.Println(string(jb))
	return nil
}

func newSiteHandler(siteDir, publicJSON, personalJSON string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte("ok\n"))
	})
	if publicJSON != "" {
		mux.HandleFunc("/data/ah-public.json", serveJSONFile(publicJSON, "public, max-age=0, must-revalidate"))
	}
	if personalJSON != "" {
		mux.HandleFunc("/local/personal-basket.json", serveJSONFile(personalJSON, "private, no-store"))
	} else {
		mux.HandleFunc("/local/", func(w http.ResponseWriter, r *http.Request) {
			http.NotFound(w, r)
		})
	}
	fs := http.FileServer(http.Dir(siteDir))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/fonts/") {
			w.Header().Set("Cache-Control", "public, max-age=604800, immutable")
		} else {
			w.Header().Set("Cache-Control", "no-cache")
		}
		fs.ServeHTTP(w, r)
	})
	return mux
}

func serveJSONFile(path, cacheControl string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		f, err := os.Open(path)
		if err != nil {
			if os.IsNotExist(err) {
				http.NotFound(w, r)
				return
			}
			http.Error(w, "failed to open data file", http.StatusInternalServerError)
			return
		}
		defer f.Close()
		fi, err := f.Stat()
		if err != nil {
			http.Error(w, "failed to stat data file", http.StatusInternalServerError)
			return
		}
		etag := fmt.Sprintf(`"%x-%x"`, fi.Size(), fi.ModTime().UnixNano())
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", cacheControl)
		w.Header().Set("ETag", etag)
		w.Header().Set("Vary", "Accept-Encoding")
		if inm := r.Header.Get("If-None-Match"); inm != "" && strings.Contains(inm, etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusOK)
			return
		}
		if strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			w.Header().Set("Content-Encoding", "gzip")
			gz, _ := gzip.NewWriterLevel(w, gzip.BestSpeed)
			defer gz.Close()
			_, _ = io.Copy(gz, f)
			return
		}
		w.Header().Set("Content-Length", fmt.Sprintf("%d", fi.Size()))
		_, _ = io.Copy(w, f)
	}
}

func runServe(listen, siteDir, publicJSON, personalJSON string) error {
	srv := &http.Server{
		Addr:              listen,
		Handler:           newSiteHandler(siteDir, publicJSON, personalJSON),
		ReadHeaderTimeout: 10 * time.Second,
	}
	fmt.Printf("[serve] listening on http://%s (site=%s public=%s personal=%s)\n", listen, siteDir, publicJSON, personalJSON)
	return srv.ListenAndServe()
}
