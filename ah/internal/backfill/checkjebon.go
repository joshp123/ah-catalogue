package backfill

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"sort"
	"strings"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/ahapi"
)

const CheckjebonRepoURL = "https://github.com/supermarkt/checkjebon.git"

// ImportCheckjebon clones supermarkt/checkjebon (--bare) into a temporary directory,
// streams EVERY daily commit touching data/supermarkets.json in chronological order via `git cat-file --batch`,
// writes price intervals and pack-size changes, and deletes the temporary clone.
func (r *Runner) ImportCheckjebon(ctx context.Context) (int, error) {
	tStart := time.Now()
	tmpDir, err := os.MkdirTemp("", "checkjebon-bare-*")
	if err != nil {
		return 0, err
	}
	defer os.RemoveAll(tmpDir)

	fmt.Printf("[backfill:checkjebon] bare-cloning %s into %s...\n", CheckjebonRepoURL, tmpDir)
	cloneCmd := exec.CommandContext(ctx, "git", "clone", "--bare", "--single-branch", CheckjebonRepoURL, tmpDir)
	if out, err := cloneCmd.CombinedOutput(); err != nil {
		return 0, fmt.Errorf("git clone --bare checkjebon: %w: %s", err, strings.TrimSpace(string(out)))
	}

	// List all commits touching data/supermarkets.json in chronological order (oldest -> newest).
	logCmd := exec.CommandContext(ctx, "git", "--git-dir", tmpDir, "log", "--reverse", "--format=%H %cs", "--", "data/supermarkets.json")
	logOut, err := logCmd.Output()
	if err != nil {
		return 0, fmt.Errorf("git log checkjebon: %w", err)
	}
	type commitDay struct {
		sha  string
		date string
	}
	var commits []commitDay
	// Keep one commit per calendar day (latest commit on that day).
	for _, ln := range strings.Split(strings.TrimSpace(string(logOut)), "\n") {
		parts := strings.Fields(ln)
		if len(parts) < 2 {
			continue
		}
		cd := commitDay{sha: parts[0], date: parts[1]}
		if len(commits) > 0 && commits[len(commits)-1].date == cd.date {
			commits[len(commits)-1] = cd
		} else {
			commits = append(commits, cd)
		}
	}
	if len(commits) == 0 {
		return 0, fmt.Errorf("no commits found for data/supermarkets.json")
	}
	fmt.Printf("[backfill:checkjebon] streaming %d daily snapshots (%s to %s) via git cat-file --batch...\n",
		len(commits), commits[0].date, commits[len(commits)-1].date)

	catCmd := exec.CommandContext(ctx, "git", "--git-dir", tmpDir, "cat-file", "--batch")
	stdin, err := catCmd.StdinPipe()
	if err != nil {
		return 0, err
	}
	stdout, err := catCmd.StdoutPipe()
	if err != nil {
		return 0, err
	}
	if err := catCmd.Start(); err != nil {
		return 0, err
	}

	// Feed "<sha>:data/supermarkets.json\n" asynchronously to avoid pipe deadlock.
	go func() {
		bw := bufio.NewWriter(stdin)
		for _, c := range commits {
			_, _ = fmt.Fprintf(bw, "%s:data/supermarkets.json\n", c.sha)
		}
		_ = bw.Flush()
		_ = stdin.Close()
	}()

	curBySKU := make(map[int64]*ahv1.ExternalPriceInterval, 45000)
	var allIntervals []*ahv1.ExternalPriceInterval
	var sizeChanges []*ahv1.ExternalSizeChange
	rawPoints, decoded := 0, 0
	br := bufio.NewReaderSize(stdout, 4*1024*1024)

	type cjItem struct {
		N string  `json:"n"`
		L string  `json:"l"`
		P float64 `json:"p"`
		S string  `json:"s"`
	}
	type cjChain struct {
		N string   `json:"n"`
		D []cjItem `json:"d"`
	}

	for i, c := range commits {
		hdr, err := br.ReadString('\n')
		if err != nil {
			_ = catCmd.Wait()
			return 0, fmt.Errorf("cat-file header %d (%s): %w", i, c.date, err)
		}
		hdr = strings.TrimSpace(hdr)
		if strings.HasSuffix(hdr, "missing") {
			fmt.Printf("[backfill:checkjebon] WARN %s: no supermarkets.json\n", c.date)
			continue
		}
		var sha, kind string
		var sz int
		if _, err := fmt.Sscan(hdr, &sha, &kind, &sz); err != nil {
			_ = catCmd.Wait()
			return 0, fmt.Errorf("cat-file header %d (%s): %q: %w", i, c.date, hdr, err)
		}
		blob := make([]byte, sz)
		if _, err := io.ReadFull(br, blob); err != nil {
			_ = catCmd.Wait()
			return 0, fmt.Errorf("cat-file body %d (%s): %w", i, c.date, err)
		}
		// Consume trailing newline after blob.
		_, _ = br.ReadByte()

		var chains []cjChain
		if err := json.Unmarshal(bytes.TrimSpace(blob), &chains); err != nil {
			fmt.Printf("[backfill:checkjebon] WARN %s: %v\n", c.date, err)
			continue
		}
		decoded++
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
				cents := int32(math.Round(item.P * 100.0))
				szStr := strings.TrimSpace(item.S)
				title := strings.TrimSpace(item.N)
				rawPoints++

				cur, exists := curBySKU[sku]
				if exists && cur.PriceCents == cents && cur.PackSizeRaw == szStr {
					cur.ValidUntil = c.date
					cur.Observations++
					if cur.Title == "" && title != "" {
						cur.Title = title
					}
					continue
				}
				// Detect exact-day pack-size transition!
				if exists && cur.PackSizeRaw != "" && szStr != "" && cur.PackSizeRaw != szStr {
					sizeChanges = append(sizeChanges, &ahv1.ExternalSizeChange{
						Source:             ahv1.ExternalSource_EXTERNAL_SOURCE_CHECKJEBON,
						Sku:                sku,
						ChangedDate:        c.date,
						OldSize:            cur.PackSizeRaw,
						NewSize:            szStr,
						PriceAtChangeCents: cents,
						DetectionMethod:    "checkjebon_daily",
						Title:              title,
					})
				}
				iv := &ahv1.ExternalPriceInterval{
					Source:          ahv1.ExternalSource_EXTERNAL_SOURCE_CHECKJEBON,
					Sku:             sku,
					ValidFrom:       c.date,
					ValidUntil:      c.date,
					PriceCents:      cents,
					PackSizeRaw:     szStr,
					Title:           title,
					MayIncludePromo: true,
					Observations:    1,
				}
				curBySKU[sku] = iv
				allIntervals = append(allIntervals, iv)
			}
		}

		if (i+1)%100 == 0 || i+1 == len(commits) {
			fmt.Printf("[backfill:checkjebon] %d/%d days (%s) | skus=%d raw=%d intervals=%d size_changes=%d\n",
				i+1, len(commits), c.date, len(curBySKU), rawPoints, len(allIntervals), len(sizeChanges))
		}
	}
	if err := catCmd.Wait(); err != nil {
		return 0, fmt.Errorf("git cat-file: %w", err)
	}
	if len(allIntervals) == 0 {
		return 0, fmt.Errorf("no AH prices found in %d snapshots", len(commits))
	}

	sort.Slice(allIntervals, func(i, j int) bool {
		if allIntervals[i].Sku != allIntervals[j].Sku {
			return allIntervals[i].Sku < allIntervals[j].Sku
		}
		return allIntervals[i].ValidFrom < allIntervals[j].ValidFrom
	})

	detail := fmt.Sprintf("%d of %d daily snapshots (%s to %s), %d raw points across %d SKUs -> %d intervals, %d size changes (%.1fs)",
		decoded, len(commits), commits[0].date, commits[len(commits)-1].date, rawPoints, len(curBySKU), len(allIntervals), len(sizeChanges), time.Since(tStart).Seconds())
	n, err := r.store.ReplaceExternalIntervals("checkjebon", allIntervals)
	if err != nil {
		return 0, err
	}
	if _, err := r.store.ReplaceExternalSizeChanges("checkjebon", sizeChanges); err != nil {
		return n, err
	}
	fmt.Printf("[backfill:checkjebon] DONE: %s\n", detail)
	return n, nil
}
