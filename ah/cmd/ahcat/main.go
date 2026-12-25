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
	"github.com/joshp123/ah-catalogue/ah/internal/export"
	"github.com/joshp123/ah-catalogue/ah/internal/receipts"
	"github.com/joshp123/ah-catalogue/ah/internal/store"
)

// Pacing of the image downloads, so that AH doesn't block them.
const (
	imageDelay   = time.Second / 8
	imageWorkers = 4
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
		fmt.Fprintln(os.Stderr, "usage: ahcat <sync-all|backfill|status|compact|backup|parse-ah-emails|export-site|serve> [flags]")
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
	case "sync-all":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		imagesDir := fs.String("images-dir", defaultImages, "Local images directory")
		// The nightly job on the host passes both delays. Removing either flag would stop it.
		delayMs := fs.Int("delay-ms", 400, "Delay between GraphQL pages (ms)")
		restDelayMs := fs.Int("rest-delay-ms", 150, "Delay between REST v2 Bonus pages (ms)")
		_ = fs.Parse(args)
		if err = runSyncCatalog(ctx, *dbPath, time.Duration(*delayMs)*time.Millisecond, time.Duration(*restDelayMs)*time.Millisecond); err == nil {
			err = runSyncImages(ctx, *dbPath, *imagesDir)
		}

	case "backfill":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		sources := fs.String("sources", "", "Comma-separated: cbs-cpi (nightly), ahprijsindex-full, checkjebon, commoncrawl, wayback")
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

	case "compact":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		_ = fs.Parse(args)
		err = runCompact(*dbPath)

	case "backup":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		outPath := fs.String("out", "", "Output .sqlite.zst path")
		_ = fs.Parse(args)
		if *outPath == "" {
			fmt.Fprintln(os.Stderr, "--out is required")
			os.Exit(2)
		}
		err = runBackup(*dbPath, *outPath)

	case "parse-ah-emails":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		gmailDB := fs.String("gmail-sqlite", "", "Read-only SQLite messages DB path (columns: id, time, from_address, subject, body)")
		outLines := fs.String("out-lines", "", "Output TSV path for item lines")
		_ = fs.Parse(args)
		if *gmailDB == "" {
			fmt.Fprintln(os.Stderr, "--gmail-sqlite is required")
			os.Exit(2)
		}
		err = runParseAHEmails(*gmailDB, *outLines)

	case "export-site":
		fs := flag.NewFlagSet(cmd, flag.ExitOnError)
		dbPath := fs.String("db", defaultDB, "SQLite DB path")
		publicOut := fs.String("public-out", "", "Output path for public site JSON (zero PII)")
		personalOut := fs.String("personal-out", "", "Optional output path for private personal basket JSON (strictly outside git)")
		linesTSV := fs.String("lines-tsv", "", "Optional parsed delivery lines TSV")
		posJSON := fs.String("pos-receipts-json", "", "Optional in-store POS kassabonnen JSON")
		productsTSV := fs.String("products-tsv", "", "Optional household staple SKU mapping TSV")
		_ = fs.Parse(args)
		err = runExportSite(*dbPath, export.Options{
			PublicOut:       *publicOut,
			PersonalOut:     *personalOut,
			LinesTSV:        *linesTSV,
			POSReceiptsJSON: *posJSON,
			ProductsTSV:     *productsTSV,
			Today:           time.Now(),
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
		os.Exit(1)
	}
}

func runSyncCatalog(ctx context.Context, dbPath string, graphQLDelay, restDelay time.Duration) error {
	lock, err := acquireLock(filepath.Join(filepath.Dir(dbPath), ".sync.lock"))
	if err != nil {
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			return fmt.Errorf("take sync lock: %w", err)
		}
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
	var buffered []store.PendingFetch

	failScan := func(outcome, reason string) error {
		_ = st.FinishScan(scanID, outcome, len(seen), 0, 0, reason, nil, nil, nil)
		return errors.New(reason)
	}

	// Phase 1: GraphQL search sweep (buffered in memory so Phase 3 Bonus dates merge before persisting).
	for page := 0; ; page++ {
		res, err := client.FetchSearchPage(ctx, page, ahapi.PageSize)
		if err != nil {
			return failScan("failed", fmt.Sprintf("page %d: %v", page, err))
		}
		if page == 0 {
			totalFound = res.TotalFound
		}
		if len(res.Products) == 0 {
			if page == 0 {
				return failScan("failed", "AH's search returned no products")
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
				Pos: pos, SKU: dp.Snapshot.Sku, Result: "found",
			})
		}
		rf := res.TotalFound
		buffered = append(buffered, store.PendingFetch{
			Method:        "gql_search",
			Locator:       fmt.Sprintf("page=%d&size=%d", page, ahapi.PageSize),
			FetchedAt:     store.UTCNow(),
			ReportedTotal: &rf,
			Items:         items,
		})
		pagesFetched++
		if pagesFetched == 1 || pagesFetched%50 == 0 {
			estPages := (totalFound + ahapi.PageSize - 1) / ahapi.PageSize
			fmt.Printf("[catalog] page %d/%d | unique=%d\n", page+1, estPages, len(seen))
		}
		if len(res.Products) < ahapi.PageSize {
			break
		}
		time.Sleep(graphQLDelay)
	}

	// Phase 2: Batch-verify any previously active SKUs missed by pagination drift (25 SKUs/call).
	var missing []int64
	for _, sku := range knownActive {
		if _, ok := seen[sku]; !ok {
			missing = append(missing, sku)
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
					items = append(items, store.FetchItem{Pos: pos, SKU: sku, Result: "found"})
				}
				verifiedMissing++
			}
			buffered = append(buffered, store.PendingFetch{
				Method:    "gql_batch_verify",
				Locator:   fmt.Sprintf("batch=%d..%d", i, end-1),
				FetchedAt: store.UTCNow(),
				Items:     items,
			})
			time.Sleep(graphQLDelay / 2)
		}
		fmt.Printf("[catalog] verified %d missing SKUs: %d still live (pagination drift rescued), %d confirmed gone\n",
			verifiedMissing, verifiedMissing-len(confirmedNotFound), len(confirmedNotFound))
	}

	// Phase 3: Enrich active/upcoming Bonus dates & structured discountLabels via AH REST v2 in memory.
	if len(topTaxonomies) > 0 {
		taxList := make([]int64, 0, len(topTaxonomies))
		for id := range topTaxonomies {
			taxList = append(taxList, id)
		}
		sort.Slice(taxList, func(i, j int) bool { return taxList[i] < taxList[j] })
		fmt.Printf("[catalog] enriching Bonus dates via REST v2 across %d top-level taxonomies...\n", len(taxList))
		enrichMap, reqs, err := client.FetchBonusEnrichmentsByTaxonomies(ctx, taxList, restDelay)
		if err != nil {
			// Without the dates, next week's Bonus offers would count as active today.
			return failScan("partial", fmt.Sprintf("bonus dates failed after %d requests: %v", reqs, err))
		}
		fmt.Printf("[catalog] REST v2 enrichment complete: %d reqs, %d Bonus SKUs enriched\n", reqs, len(enrichMap))
		for sku, enr := range enrichMap {
			dp, ok := seen[sku]
			if !ok {
				continue
			}
			ahapi.ApplyBonusEnrichment(dp.Snapshot, enr)
			seen[sku] = dp
		}
	}

	// Acceptance gate: an incomplete sweep never writes observations or overwrites product_current.
	if totalFound > 1000 && float64(len(seen)) < float64(totalFound)*0.95 {
		return failScan("partial", fmt.Sprintf("incomplete scan: seen=%d totalFound=%d", len(seen), totalFound))
	}

	// Attach final enriched snapshots to every buffered observation and persist atomically.
	for fi := range buffered {
		for ii := range buffered[fi].Items {
			it := &buffered[fi].Items[ii]
			if it.Result == "found" {
				dp := seen[it.SKU]
				it.Snapshot = dp.Snapshot
				it.RawJSON = dp.RawJSON
			}
		}
	}
	newSpecs, newPayloads, err := st.RecordScanFetches(scanID, buffered)
	if err != nil {
		return failScan("failed", fmt.Sprintf("record scan fetches: %v", err))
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
	fmt.Printf("[catalog] ACCEPTED scan=%d unique=%d totalFound=%d new_specs=%d new_payloads=%d verified_missing=%d confirmed_gone=%d\n",
		scanID, len(seen), totalFound, newSpecs, newPayloads, verifiedMissing, len(confirmedNotFound))
	return nil
}

func runSyncImages(ctx context.Context, dbPath, imagesDir string) error {
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	rows, err := st.DB.Query(`SELECT image_id, url FROM images WHERE downloaded_at IS NULL AND (http_status IS NULL OR http_status != 404) ORDER BY image_id`)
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
	if err := rows.Err(); err != nil {
		return err
	}
	if len(jobs) == 0 {
		fmt.Println("[images] 0 pending images; nothing to do.")
		return nil
	}
	fmt.Printf("[images] downloading %d pending images ...\n", len(jobs))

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
	ticker := time.NewTicker(imageDelay)
	defer ticker.Stop()

	var wg sync.WaitGroup
	for w := 0; w < imageWorkers; w++ {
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
				finalPath, wErr := saveImage(imagesDir, j.id, data)
				if wErr != nil {
					resCh <- imgRes{id: j.id, status: status, errStr: wErr.Error()}
					continue
				}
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
	var dbErr error
	for r := range resCh {
		if r.path != "" {
			_, err = st.DB.Exec(
				`UPDATE images SET local_path=?, content_type=?, byte_size=?, sha256=?, http_status=?, downloaded_at=?, last_error=NULL WHERE image_id=?`,
				r.path, r.ct, r.size, r.sha, r.status, store.UTCNow(), r.id,
			)
			okCnt++
		} else {
			_, err = st.DB.Exec(
				`UPDATE images SET http_status=?, last_error=? WHERE image_id=?`,
				r.status, r.errStr, r.id,
			)
			failCnt++
		}
		if err != nil {
			dbErr = err
			stopFlag.Store(true)
		}
	}
	fmt.Printf("[images] DONE: ok=%d failed=%d stopped=%v\n", okCnt, failCnt, stopFlag.Load())
	if dbErr != nil {
		return fmt.Errorf("record images: %w", dbErr)
	}
	if stopFlag.Load() {
		return ahapi.ErrRateLimited
	}
	return nil
}

// saveImage writes one image to <dir>/<first two characters of id>/<id>.<ext> and returns the path.
func saveImage(imagesDir, id string, data []byte) (string, error) {
	ext := ".jpg"
	switch http.DetectContentType(data) {
	case "image/webp":
		ext = ".webp"
	case "image/png":
		ext = ".png"
	}
	dir := filepath.Join(imagesDir, strings.ToLower(id[:min(2, len(id))]))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	path := filepath.Join(dir, id+ext)
	tmp := filepath.Join(dir, "."+id+".tmp")
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return "", err
	}
	return path, os.Rename(tmp, path)
}

func runBackfill(ctx context.Context, dbPath, sourcesArg string, workers int, includeHistorical bool, maxSKUs int, skusArg string) error {
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	runner := backfill.NewRunner(st)
	for _, s := range strings.Split(sourcesArg, ",") {
		switch s {
		case "checkjebon":
			if _, err := runner.ImportCheckjebon(ctx); err != nil {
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
			if err := runner.ImportCBSFoodCPI(ctx); err != nil {
				return err
			}
		case "ahprijsindex-full":
			if err := runner.ImportAhprijsindexFull(ctx, workers, includeHistorical, maxSKUs); err != nil {
				return err
			}
		default:
			return fmt.Errorf("unknown backfill source: %q", s)
		}
	}
	return nil
}

func runStatus(dbPath string) error {
	fi, err := os.Stat(dbPath) // store.Open would create a missing database
	if err != nil {
		return err
	}
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()

	var queryErr error
	count := func(q string) int {
		var n int
		if err := st.DB.QueryRow(q).Scan(&n); err != nil && queryErr == nil {
			queryErr = err
		}
		return n
	}
	out := map[string]any{
		"db_path":               dbPath,
		"db_size_mb":            fmt.Sprintf("%.2f", float64(fi.Size())/(1024*1024)),
		"scans_total":           count(`SELECT COUNT(*) FROM scan`),
		"scans_accepted":        count(`SELECT COUNT(*) FROM finish WHERE outcome = 'accepted'`),
		"spec_revisions":        count(`SELECT COUNT(*) FROM spec`),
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
		"external_intervals":    count(`SELECT COUNT(*) FROM external_price_intervals`),
		"external_offers":       count(`SELECT COUNT(*) FROM external_offers`),
		"external_size_changes": count(`SELECT COUNT(*) FROM external_size_changes`),
		"ahprijsindex_fetched":  count(`SELECT COUNT(*) FROM ahprijsindex_fetch_log WHERE http_status = 200`),
	}
	if queryErr != nil {
		return queryErr
	}
	jb, _ := json.MarshalIndent(out, "", "  ")
	fmt.Println(string(jb))
	return nil
}

func runCompact(dbPath string) error {
	if _, err := os.Stat(dbPath); err != nil {
		return err
	}
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()
	stats, err := st.Compact()
	if err != nil {
		return err
	}
	jb, _ := json.MarshalIndent(stats, "", "  ")
	fmt.Println(string(jb))
	return nil
}

func runBackup(dbPath, outPath string) error {
	if _, err := os.Stat(dbPath); err != nil {
		return err
	}
	stats, err := store.Backup(dbPath, outPath)
	if err != nil {
		return err
	}
	jb, _ := json.MarshalIndent(stats, "", "  ")
	fmt.Println(string(jb))
	return nil
}

func runParseAHEmails(gmailDB, outLines string) error {
	orders, stats, err := receipts.ParseFromGmailSQLite(gmailDB)
	if err != nil {
		return err
	}
	if outLines != "" {
		if err := receipts.WriteLinesTSV(orders, outLines); err != nil {
			return err
		}
	}
	jb, _ := json.MarshalIndent(stats, "", "  ")
	fmt.Println(string(jb))
	return nil
}

func runExportSite(dbPath string, opts export.Options) error {
	st, err := store.Open(dbPath)
	if err != nil {
		return err
	}
	defer st.Close()
	pub, pers, err := export.ExportSite(st, opts)
	if err != nil {
		return err
	}
	fmt.Printf("[export-site] public: %d products, %d shelves, %d CPI months\n", len(pub.Items), len(pub.Shelves), len(pub.CPI))
	if pers != nil {
		fmt.Printf("[export-site] personal: %d products bought, %d switches, %d receipt lines matched no product\n", len(pers.Entries), len(pers.Switches), pers.Unmatched)
	}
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
	}
	mux.Handle("/local/", http.NotFoundHandler()) // never serve private exports lying in the site directory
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
