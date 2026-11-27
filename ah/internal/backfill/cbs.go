package backfill

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
)

const (
	cbsTableID      = "86141NED"
	cbsFoodCategory = "CPI011000"
	cbsBaseURL      = "https://opendata.cbs.nl/ODataApi/odata/86141NED/TypedDataSet?$filter=Bestedingscategorieen%20eq%20'CPI011000'%20and%20Perioden%20ge%20'2014MM01'&$select=Perioden,CPI_1,JaarmutatieCPI_5"
)

type cbsODataResp struct {
	NextLink string `json:"odata.nextLink"`
	Value    []struct {
		Perioden        string   `json:"Perioden"`
		CPI1            *float64 `json:"CPI_1"`
		JaarmutatieCPI5 *float64 `json:"JaarmutatieCPI_5"`
	} `json:"value"`
}

// ImportCBSFoodCPI downloads monthly Dutch food CPI (CBS 86141NED, CPI011000 Voedingsmiddelen, 2025=100).
func (r *Runner) ImportCBSFoodCPI(ctx context.Context) (int, error) {
	url := cbsBaseURL
	var months []*ahv1.ExternalCPIMonth
	seen := make(map[string]bool)

	for url != "" {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return 0, err
		}
		req.Header.Set("Accept", "application/json")
		resp, err := r.client.Do(req)
		if err != nil {
			return 0, fmt.Errorf("cbs fetch: %w", err)
		}
		body, rErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if rErr != nil {
			return 0, rErr
		}
		if resp.StatusCode != http.StatusOK {
			return 0, fmt.Errorf("cbs http %d: %s", resp.StatusCode, string(body[:min(len(body), 200)]))
		}
		var page cbsODataResp
		if err := json.Unmarshal(body, &page); err != nil {
			return 0, fmt.Errorf("cbs decode: %w", err)
		}
		for _, v := range page.Value {
			p := strings.TrimSpace(v.Perioden)
			if len(p) != 8 || p[4:6] != "MM" || v.CPI1 == nil {
				continue
			}
			month := p[0:4] + "-" + p[6:8]
			if seen[month] {
				continue
			}
			seen[month] = true
			yoy := 0.0
			if v.JaarmutatieCPI5 != nil {
				yoy = *v.JaarmutatieCPI5
			}
			months = append(months, &ahv1.ExternalCPIMonth{
				TableId:      cbsTableID,
				CategoryCode: cbsFoodCategory,
				Month:        month,
				IndexValue:   *v.CPI1,
				YoyPct:       yoy,
			})
		}
		url = page.NextLink
	}

	sort.Slice(months, func(i, j int) bool { return months[i].Month < months[j].Month })
	if len(months) == 0 {
		return 0, fmt.Errorf("cbs returned 0 monthly rows")
	}
	detail := fmt.Sprintf("%s %s %s..%s", cbsTableID, cbsFoodCategory, months[0].Month, months[len(months)-1].Month)
	n, err := r.store.ReplaceExternalCPIMonths(cbsTableID, cbsFoodCategory, months, detail)
	if err != nil {
		return 0, err
	}
	fmt.Printf("[backfill:cbs-cpi] imported %d monthly Dutch food CPI rows (%s)\n", n, detail)
	return n, nil
}
