package backfill

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
)

const (
	cbsTableID      = "86141NED"
	cbsFoodCategory = "CPI011000"
	cbsURL          = "https://opendata.cbs.nl/ODataApi/odata/" + cbsTableID + "/TypedDataSet?$filter=Bestedingscategorieen%20eq%20'" + cbsFoodCategory + "'%20and%20Perioden%20ge%20'2014MM01'&$select=Perioden,CPI_1,JaarmutatieCPI_5"
)

// ImportCBSFoodCPI downloads monthly Dutch food CPI (CBS 86141NED, CPI011000 Voedingsmiddelen, 2025=100).
func (r *Runner) ImportCBSFoodCPI(ctx context.Context) error {
	body, err := r.fetchBytes(ctx, cbsURL)
	if err != nil {
		return fmt.Errorf("cbs fetch: %w", err)
	}
	var resp struct {
		Value []struct {
			Perioden        string   `json:"Perioden"`
			CPI1            *float64 `json:"CPI_1"`
			JaarmutatieCPI5 *float64 `json:"JaarmutatieCPI_5"`
		} `json:"value"`
	}
	if err := json.Unmarshal(body, &resp); err != nil {
		return fmt.Errorf("cbs decode: %w", err)
	}
	var months []*ahv1.ExternalCPIMonth
	for _, v := range resp.Value {
		year, month, monthly := strings.Cut(strings.TrimSpace(v.Perioden), "MM") // "2026MM11"; yearly rows are "2026JJ00"
		if !monthly || v.CPI1 == nil {
			continue
		}
		m := &ahv1.ExternalCPIMonth{
			TableId:      cbsTableID,
			CategoryCode: cbsFoodCategory,
			Month:        year + "-" + month,
			IndexValue:   *v.CPI1,
		}
		if v.JaarmutatieCPI5 != nil {
			m.YoyPct = *v.JaarmutatieCPI5
		}
		months = append(months, m)
	}
	if len(months) == 0 {
		return fmt.Errorf("cbs returned 0 monthly rows")
	}
	if err := r.store.ReplaceExternalCPIMonths(cbsTableID, cbsFoodCategory, months); err != nil {
		return err
	}
	fmt.Printf("[backfill:cbs-cpi] imported %d monthly Dutch food CPI rows (%s..%s)\n", len(months), months[0].Month, months[len(months)-1].Month)
	return nil
}
