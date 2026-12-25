package ahapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/pack"
)

const (
	AuthURL      = "https://api.ah.nl/mobile-auth/v1/auth/token/anonymous"
	GraphQLURL   = "https://api.ah.nl/graphql"
	RestSearchV2 = "https://api.ah.nl/mobile-services/product/search/v2"
	PageSize     = 40
	QueryVersion = "gql-v2-rest-bonus-v1"
)

const productFieldsFragment = `
      id
      hqId
      title
      brand
      category
      webPath
      salesUnitSize
      summary
      highlight
      highlights
      additionalInformation
      icons
      privateLabel
      ageCheck
      isDeactivated
      isSponsored
      minBestBeforeDays
      shopType
      taxonomies { id name }
      priceV2 {
        now { amount }
        was { amount }
        unitInfo { description price { amount formattedV2 } }
        discount { description promotionType segmentType segmentId tieredOffer }
        promotionLabels { topText centerText bottomText }
      }
      availability {
        isOrderable
        isVisible
        availabilityLabel
        online { status }
        offline { status }
      }
      imagePack {
        small { url width height }
        medium { url width height }
        large { url width height }
      }
      tradeItem {
        gtin
        gln
        contents {
          statement
          servingSize
          servingsPerPackage
          drainedWeight
        }
        ingredients {
          statement
          nonfoodIngredientStatement
          allergens {
            list
            contains
            mayContain
            freeFrom
          }
        }
        nutritions {
          basisQuantity
          basisQuantityDescription
          servingSize
          servingSizeDescription
          preparationState
          dailyValueIntakeReference
          nutrients {
            type
            name
            value
            dailyValue
          }
        }
        storage { instructions lifeSpan }
        origin { provenance }
      }
`

const searchQuery = `
query SearchFull($page: Int!, $size: Int!) {
  searchProducts(input: { query: "", sortType: PRICE_LOW_HIGH, searchInput: { page: { number: $page, size: $size } } }) {
    totalFound
    products {` + productFieldsFragment + `}
  }
}
`

var ErrRateLimited = errors.New("rate limited or blocked by AH (HTTP 403/429)")

type Client struct {
	httpClient *http.Client
	token      string
	expiresAt  time.Time
}

func NewClient() *Client {
	return &Client{
		httpClient: &http.Client{Timeout: 35 * time.Second},
	}
}

func (c *Client) ensureToken(ctx context.Context, force bool) (string, error) {
	if !force && c.token != "" && time.Now().Before(c.expiresAt.Add(-5*time.Minute)) {
		return c.token, nil
	}

	var lastErr error
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-time.After(time.Duration(attempt) * 2 * time.Second):
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, AuthURL, bytes.NewReader([]byte(`{"clientId":"appie"}`)))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("User-Agent", "Appie/8.22.3")

		resp, err := c.httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		body, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
			return "", fmt.Errorf("%w on auth (HTTP %d)", ErrRateLimited, resp.StatusCode)
		}
		if resp.StatusCode >= 500 {
			lastErr = fmt.Errorf("auth HTTP %d", resp.StatusCode)
			continue
		}
		if resp.StatusCode != http.StatusOK {
			return "", fmt.Errorf("auth failed: HTTP %d: %s", resp.StatusCode, string(body[:min(len(body), 300)]))
		}
		var out struct {
			AccessToken string `json:"access_token"`
			ExpiresIn   int    `json:"expires_in"`
		}
		if err := json.Unmarshal(body, &out); err != nil {
			return "", fmt.Errorf("decode auth response: %w", err)
		}
		if out.AccessToken == "" {
			return "", errors.New("empty access_token in AH auth response")
		}
		if out.ExpiresIn <= 0 {
			out.ExpiresIn = 3600
		}
		c.token = out.AccessToken
		c.expiresAt = time.Now().Add(time.Duration(out.ExpiresIn) * time.Second)
		return out.AccessToken, nil
	}
	return "", fmt.Errorf("auth failed after retries: %w", lastErr)
}

func (c *Client) doGraphQL(ctx context.Context, payload map[string]any) ([]byte, error) {
	reqBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	var lastErr error
	for attempt := 0; attempt < 4; attempt++ {
		tok, err := c.ensureToken(ctx, attempt > 0)
		if err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, GraphQLURL, bytes.NewReader(reqBytes))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("x-application", "AHWEBSHOP")

		resp, err := c.httpClient.Do(req)
		if err != nil {
			lastErr = err
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(attempt+1) * 2 * time.Second):
			}
			continue
		}
		body, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		if resp.StatusCode == http.StatusUnauthorized && attempt < 2 {
			lastErr = errors.New("HTTP 401")
			continue
		}
		if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
			return nil, fmt.Errorf("%w (HTTP %d)", ErrRateLimited, resp.StatusCode)
		}
		if resp.StatusCode >= 500 && attempt < 3 {
			lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(attempt+1) * 2 * time.Second):
			}
			continue
		}
		if resp.StatusCode != http.StatusOK {
			return nil, fmt.Errorf("GraphQL HTTP %d: %s", resp.StatusCode, string(body[:min(len(body), 300)]))
		}
		return body, nil
	}
	return nil, fmt.Errorf("GraphQL exhausted retries: %w", lastErr)
}

type gqlError struct {
	Message string `json:"message"`
}

type gqlProduct struct {
	ID                    int64           `json:"id"`
	HqID                  *int64          `json:"hqId"`
	Title                 string          `json:"title"`
	Brand                 *string         `json:"brand"`
	Category              *string         `json:"category"`
	WebPath               *string         `json:"webPath"`
	SalesUnitSize         *string         `json:"salesUnitSize"`
	Summary               json.RawMessage `json:"summary"`
	Highlight             json.RawMessage `json:"highlight"`
	Highlights            []string        `json:"highlights"`
	AdditionalInformation json.RawMessage `json:"additionalInformation"`
	Icons                 []string        `json:"icons"`
	PrivateLabel          *bool           `json:"privateLabel"`
	AgeCheck              *bool           `json:"ageCheck"`
	IsDeactivated         *bool           `json:"isDeactivated"`
	IsSponsored           *bool           `json:"isSponsored"`
	MinBestBeforeDays     *int32          `json:"minBestBeforeDays"`
	ShopType              *string         `json:"shopType"`
	Taxonomies            []struct {
		ID   int64  `json:"id"`
		Name string `json:"name"`
	} `json:"taxonomies"`
	PriceV2 *struct {
		Now *struct {
			Amount *float64 `json:"amount"`
		} `json:"now"`
		Was *struct {
			Amount *float64 `json:"amount"`
		} `json:"was"`
		UnitInfo *struct {
			Description *string `json:"description"`
			Price       *struct {
				Amount      *float64 `json:"amount"`
				FormattedV2 *string  `json:"formattedV2"`
			} `json:"price"`
		} `json:"unitInfo"`
		Discount *struct {
			Description   json.RawMessage `json:"description"`
			PromotionType *string         `json:"promotionType"`
			SegmentType   *string         `json:"segmentType"`
			SegmentID     *int64          `json:"segmentId"`
			TieredOffer   json.RawMessage `json:"tieredOffer"`
		} `json:"discount"`
		PromotionLabels []struct {
			TopText    *string `json:"topText"`
			CenterText *string `json:"centerText"`
			BottomText *string `json:"bottomText"`
		} `json:"promotionLabels"`
	} `json:"priceV2"`
	Availability *struct {
		IsOrderable       *bool   `json:"isOrderable"`
		IsVisible         *bool   `json:"isVisible"`
		AvailabilityLabel *string `json:"availabilityLabel"`
		Online            *struct {
			Status *string `json:"status"`
		} `json:"online"`
		Offline *struct {
			Status *string `json:"status"`
		} `json:"offline"`
	} `json:"availability"`
	ImagePack []struct {
		Small  *gqlImage `json:"small"`
		Medium *gqlImage `json:"medium"`
		Large  *gqlImage `json:"large"`
	} `json:"imagePack"`
	TradeItem *struct {
		GTIN     *string `json:"gtin"`
		GLN      *string `json:"gln"`
		Contents *struct {
			Statement          json.RawMessage `json:"statement"`
			ServingSize        json.RawMessage `json:"servingSize"`
			ServingsPerPackage json.RawMessage `json:"servingsPerPackage"`
			DrainedWeight      json.RawMessage `json:"drainedWeight"`
		} `json:"contents"`
		Ingredients *struct {
			Statement                  json.RawMessage `json:"statement"`
			NonfoodIngredientStatement json.RawMessage `json:"nonfoodIngredientStatement"`
			Allergens                  *struct {
				List       []string `json:"list"`
				Contains   []string `json:"contains"`
				MayContain []string `json:"mayContain"`
				FreeFrom   []string `json:"freeFrom"`
			} `json:"allergens"`
		} `json:"ingredients"`
		Nutritions []struct {
			BasisQuantity            json.RawMessage `json:"basisQuantity"`
			BasisQuantityDescription json.RawMessage `json:"basisQuantityDescription"`
			ServingSize              json.RawMessage `json:"servingSize"`
			ServingSizeDescription   json.RawMessage `json:"servingSizeDescription"`
			PreparationState         json.RawMessage `json:"preparationState"`
			DailyValueIntakeRef      json.RawMessage `json:"dailyValueIntakeReference"`
			Nutrients                []struct {
				Type       json.RawMessage `json:"type"`
				Name       json.RawMessage `json:"name"`
				Value      json.RawMessage `json:"value"`
				DailyValue json.RawMessage `json:"dailyValue"`
			} `json:"nutrients"`
		} `json:"nutritions"`
		Storage *struct {
			Instructions json.RawMessage `json:"instructions"`
			LifeSpan     json.RawMessage `json:"lifeSpan"`
		} `json:"storage"`
		Origin *struct {
			Provenance json.RawMessage `json:"provenance"`
		} `json:"origin"`
	} `json:"tradeItem"`
}

type gqlImage struct {
	URL    string `json:"url"`
	Width  int32  `json:"width"`
	Height int32  `json:"height"`
}

type DecodedProduct struct {
	Snapshot *ahv1.ProductSnapshot
	RawJSON  string
}

type SearchPageResult struct {
	TotalFound int
	Products   []DecodedProduct
}

// FetchSearchPage fetches one GraphQL search page.
func (c *Client) FetchSearchPage(ctx context.Context, page, size int) (*SearchPageResult, error) {
	body, err := c.doGraphQL(ctx, map[string]any{
		"query":     searchQuery,
		"variables": map[string]any{"page": page, "size": size},
	})
	if err != nil {
		return nil, err
	}

	var envelope struct {
		Errors []gqlError `json:"errors"`
		Data   *struct {
			SearchProducts *struct {
				TotalFound int               `json:"totalFound"`
				Products   []json.RawMessage `json:"products"`
			} `json:"searchProducts"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, fmt.Errorf("page %d decode envelope: %w", page, err)
	}
	if len(envelope.Errors) > 0 {
		return nil, fmt.Errorf("page %d GraphQL error: %s", page, envelope.Errors[0].Message)
	}
	if envelope.Data == nil || envelope.Data.SearchProducts == nil {
		return nil, fmt.Errorf("page %d missing searchProducts", page)
	}

	out := &SearchPageResult{
		TotalFound: envelope.Data.SearchProducts.TotalFound,
		Products:   make([]DecodedProduct, 0, len(envelope.Data.SearchProducts.Products)),
	}
	for i, raw := range envelope.Data.SearchProducts.Products {
		dp, err := decodeGQLProduct(raw)
		if err != nil {
			return nil, fmt.Errorf("page %d item %d: %w", page, i, err)
		}
		out.Products = append(out.Products, dp)
	}
	return out, nil
}

// BatchFetchProducts fetches up to ~25 SKUs in one GraphQL call using field aliases.
// Missing/deleted SKUs map to nil in the returned map.
func (c *Client) BatchFetchProducts(ctx context.Context, skus []int64) (map[int64]*DecodedProduct, error) {
	if len(skus) == 0 {
		return map[int64]*DecodedProduct{}, nil
	}
	var sb strings.Builder
	sb.WriteString("query BatchVerify {\n")
	for _, sku := range skus {
		fmt.Fprintf(&sb, "  p%d: product(id: %d) {%s}\n", sku, sku, productFieldsFragment)
	}
	sb.WriteString("}")

	body, err := c.doGraphQL(ctx, map[string]any{"query": sb.String()})
	if err != nil {
		return nil, err
	}

	var envelope struct {
		Errors []gqlError                 `json:"errors"`
		Data   map[string]json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, fmt.Errorf("batch verify decode envelope: %w", err)
	}
	if envelope.Data == nil {
		if len(envelope.Errors) > 0 {
			return nil, fmt.Errorf("batch verify GraphQL error: %s", envelope.Errors[0].Message)
		}
		return nil, errors.New("batch verify returned nil data")
	}

	res := make(map[int64]*DecodedProduct, len(skus))
	for _, sku := range skus {
		key := fmt.Sprintf("p%d", sku)
		raw, ok := envelope.Data[key]
		if !ok || len(bytes.TrimSpace(raw)) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
			res[sku] = nil
			continue
		}
		dp, err := decodeGQLProduct(raw)
		if err != nil {
			return nil, fmt.Errorf("batch verify sku %d: %w", sku, err)
		}
		res[sku] = &dp
	}
	return res, nil
}

// BonusEnrichment holds exact REST v2 bonus period dates & structured discount labels.
type BonusEnrichment struct {
	SKU                    int64
	BonusStartDate         string
	BonusEndDate           string
	BonusPeriodDescription string
	BonusSegmentID         int64
	StructuredLabels       []*ahv1.StructuredDiscountLabel
}

// getREST fetches one AH REST v2 URL, retrying network errors, server errors and an expired token.
func (c *Client) getREST(ctx context.Context, u string) (body []byte, status int, err error) {
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, 0, ctx.Err()
			case <-time.After(time.Duration(attempt) * 2 * time.Second):
			}
		}
		tok, tokErr := c.ensureToken(ctx, status == http.StatusUnauthorized)
		if tokErr != nil {
			return nil, 0, tokErr
		}
		req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if reqErr != nil {
			return nil, 0, reqErr
		}
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("X-Application", "AHWEBSHOP")
		req.Header.Set("User-Agent", "Appie/8.22.3")
		req.Header.Set("Accept", "application/json")

		resp, doErr := c.httpClient.Do(req)
		if doErr != nil {
			status, err = 0, doErr
			continue
		}
		body, err = io.ReadAll(resp.Body)
		resp.Body.Close()
		status = resp.StatusCode
		if status == http.StatusForbidden || status == http.StatusTooManyRequests {
			return nil, status, fmt.Errorf("%w on REST v2 (HTTP %d)", ErrRateLimited, status)
		}
		if err == nil && status < 500 && status != http.StatusUnauthorized {
			return body, status, nil
		}
	}
	return body, status, err
}

// FetchBonusEnrichmentsByTaxonomies sweeps AH REST v2 across top-level taxonomies to fetch
// bonusStartDate, bonusEndDate, bonusPeriodDescription ("vanaf maandag"), and structured discountLabels.
func (c *Client) FetchBonusEnrichmentsByTaxonomies(ctx context.Context, taxonomyIDs []int64, delay time.Duration) (map[int64]*BonusEnrichment, int, error) {
	result := make(map[int64]*BonusEnrichment)
	requests := 0

	for _, taxID := range taxonomyIDs {
		for page := 0; page < 30; page++ {
			if delay > 0 && requests > 0 {
				select {
				case <-ctx.Done():
					return result, requests, ctx.Err()
				case <-time.After(delay):
				}
			}
			requests++
			body, status, err := c.getREST(ctx, fmt.Sprintf("%s?taxonomyId=%d&size=100&page=%d", RestSearchV2, taxID, page))
			if err != nil {
				return result, requests, err
			}
			if status == http.StatusBadRequest {
				break // Reached REST v2 page cap for this taxonomy.
			}
			if status != http.StatusOK {
				return result, requests, fmt.Errorf("REST v2 tax=%d page=%d: HTTP %d", taxID, page, status)
			}

			var rpage struct {
				Page struct {
					TotalPages int `json:"totalPages"`
					Number     int `json:"number"`
				} `json:"page"`
				Products []struct {
					WebshopID              int64  `json:"webshopId"`
					IsBonus                bool   `json:"isBonus"`
					BonusStartDate         string `json:"bonusStartDate"`
					BonusEndDate           string `json:"bonusEndDate"`
					BonusPeriodDescription string `json:"bonusPeriodDescription"`
					BonusSegmentID         int64  `json:"bonusSegmentId"`
					DiscountLabels         []struct {
						Code               string   `json:"code"`
						DefaultDescription string   `json:"defaultDescription"`
						Count              *int32   `json:"count"`
						FreeCount          *int32   `json:"freeCount"`
						Price              *float64 `json:"price"`
						Percentage         *float64 `json:"percentage"`
						PrecisePercentage  *float64 `json:"precisePercentage"`
						Unit               string   `json:"unit"`
					} `json:"discountLabels"`
				} `json:"products"`
			}
			if err := json.Unmarshal(body, &rpage); err != nil {
				return result, requests, fmt.Errorf("REST v2 tax=%d page=%d decode: %w", taxID, page, err)
			}
			if len(rpage.Products) == 0 {
				break
			}
			for _, p := range rpage.Products {
				if !p.IsBonus && p.BonusStartDate == "" && len(p.DiscountLabels) == 0 {
					continue
				}
				enr := &BonusEnrichment{
					SKU:                    p.WebshopID,
					BonusStartDate:         p.BonusStartDate,
					BonusEndDate:           p.BonusEndDate,
					BonusPeriodDescription: p.BonusPeriodDescription,
					BonusSegmentID:         p.BonusSegmentID,
				}
				for _, dl := range p.DiscountLabels {
					sl := &ahv1.StructuredDiscountLabel{
						Code:               dl.Code,
						DefaultDescription: dl.DefaultDescription,
						Unit:               dl.Unit,
					}
					if dl.Count != nil {
						sl.Count = *dl.Count
					}
					if dl.FreeCount != nil {
						sl.FreeCount = *dl.FreeCount
					}
					if dl.Price != nil {
						sl.PriceCents = eurToCents(*dl.Price)
					}
					if dl.PrecisePercentage != nil {
						sl.Percentage = *dl.PrecisePercentage
					} else if dl.Percentage != nil {
						sl.Percentage = *dl.Percentage
					}
					enr.StructuredLabels = append(enr.StructuredLabels, sl)
				}
				result[p.WebshopID] = enr
			}
			if page+1 >= rpage.Page.TotalPages || len(rpage.Products) < 100 {
				break
			}
		}
	}

	return result, requests, nil
}

// ApplyBonusEnrichment merges REST v2 bonus dates & structured labels into a ProductSnapshot and recomputes derived prices.
func ApplyBonusEnrichment(snap *ahv1.ProductSnapshot, enr *BonusEnrichment) {
	if snap == nil || enr == nil || snap.Price == nil {
		return
	}
	if snap.Price.Discount == nil {
		snap.Price.Discount = &ahv1.Discount{}
	}
	d := snap.Price.Discount
	d.BonusStartDate = enr.BonusStartDate
	d.BonusEndDate = enr.BonusEndDate
	d.BonusPeriodDescription = enr.BonusPeriodDescription
	if d.SegmentId == 0 && enr.BonusSegmentID != 0 {
		d.SegmentId = enr.BonusSegmentID
	}
	if len(enr.StructuredLabels) > 0 {
		d.StructuredLabels = enr.StructuredLabels
	}
	// Recompute discount & unit prices with the enriched structured labels.
	d.HasResolvedEffectivePrice = false
	d.EffectiveUnitPriceCents = 0
	d.MinQualifyingQty = 0
	pack.EvaluateDiscount(snap.Price.NowCents, snap.Price.WasCents, d)
	pack.ComputeUnitPrices(snap.Price, snap.Pack)
}

func decodeGQLProduct(raw json.RawMessage) (DecodedProduct, error) {
	var gp gqlProduct
	if err := json.Unmarshal(raw, &gp); err != nil {
		return DecodedProduct{}, fmt.Errorf("decode AH product: %w", err)
	}
	if gp.ID <= 0 {
		return DecodedProduct{}, errors.New("product missing positive id")
	}

	snap := &ahv1.ProductSnapshot{
		Sku:            gp.ID,
		Title:          gp.Title,
		Brand:          strVal(gp.Brand),
		Category:       strVal(gp.Category),
		WebPath:        strVal(gp.WebPath),
		ShopTypeRaw:    strVal(gp.ShopType),
		ShopType:       parseShopType(strVal(gp.ShopType)),
		PrivateLabel:   boolVal(gp.PrivateLabel),
		AgeCheck:       boolVal(gp.AgeCheck),
		IsSponsored:    boolVal(gp.IsSponsored),
		Summary:        rawToString(gp.Summary),
		Highlight:      rawToString(gp.Highlight),
		Highlights:     gp.Highlights,
		AdditionalInfo: rawToString(gp.AdditionalInformation),
		Icons:          gp.Icons,
	}
	if gp.HqID != nil {
		snap.HqId = *gp.HqID
	}
	if gp.MinBestBeforeDays != nil {
		snap.MinBestBeforeDays = *gp.MinBestBeforeDays
	}
	for _, t := range gp.Taxonomies {
		snap.Taxonomies = append(snap.Taxonomies, &ahv1.TaxonomyNode{Id: t.ID, Name: t.Name})
	}

	// Availability & ChannelState
	avail := &ahv1.Availability{IsDeactivated: boolVal(gp.IsDeactivated)}
	if gp.Availability != nil {
		avail.IsOrderable = boolVal(gp.Availability.IsOrderable)
		avail.IsVisible = boolVal(gp.Availability.IsVisible)
		avail.AvailabilityLabel = strVal(gp.Availability.AvailabilityLabel)
		if gp.Availability.Online != nil {
			avail.OnlineStatus = parseAvailStatus(strVal(gp.Availability.Online.Status))
		}
		if gp.Availability.Offline != nil {
			avail.OfflineStatus = parseAvailStatus(strVal(gp.Availability.Offline.Status))
		}
	}
	avail.ChannelState = deriveChannelState(avail)
	snap.Availability = avail

	// Images
	for _, entry := range gp.ImagePack {
		ie := &ahv1.ImageEntry{}
		if entry.Small != nil {
			ie.Small = &ahv1.ImageRendition{Url: entry.Small.URL, Width: entry.Small.Width, Height: entry.Small.Height}
		}
		if entry.Medium != nil {
			ie.Medium = &ahv1.ImageRendition{Url: entry.Medium.URL, Width: entry.Medium.Width, Height: entry.Medium.Height}
		}
		if entry.Large != nil {
			ie.Large = &ahv1.ImageRendition{Url: entry.Large.URL, Width: entry.Large.Width, Height: entry.Large.Height}
		}
		snap.Images = append(snap.Images, ie)
		if snap.PrimaryImageUrl == "" {
			if entry.Large != nil && entry.Large.URL != "" {
				snap.PrimaryImageUrl = entry.Large.URL
				snap.PrimaryImageId = DeriveImageID(entry.Large.URL, "large")
			} else if entry.Medium != nil && entry.Medium.URL != "" {
				snap.PrimaryImageUrl = entry.Medium.URL
				snap.PrimaryImageId = DeriveImageID(entry.Medium.URL, "medium")
			} else if entry.Small != nil && entry.Small.URL != "" {
				snap.PrimaryImageUrl = entry.Small.URL
				snap.PrimaryImageId = DeriveImageID(entry.Small.URL, "small")
			}
		}
	}

	// TradeItem & PackInfo
	var contentsStmt, drainedRaw, servingSizeRaw, servingsRaw string
	ti := &ahv1.TradeItem{}
	if gp.TradeItem != nil {
		ti.Gtin = strVal(gp.TradeItem.GTIN)
		ti.Gln = strVal(gp.TradeItem.GLN)
		if gp.TradeItem.Contents != nil {
			contentsStmt = rawToString(gp.TradeItem.Contents.Statement)
			drainedRaw = rawToString(gp.TradeItem.Contents.DrainedWeight)
			servingSizeRaw = rawToString(gp.TradeItem.Contents.ServingSize)
			servingsRaw = rawToString(gp.TradeItem.Contents.ServingsPerPackage)
		}
		if gp.TradeItem.Ingredients != nil {
			ti.IngredientsStatement = rawToString(gp.TradeItem.Ingredients.Statement)
			ti.NonfoodIngredients = rawToString(gp.TradeItem.Ingredients.NonfoodIngredientStatement)
			if gp.TradeItem.Ingredients.Allergens != nil {
				ti.AllergensList = gp.TradeItem.Ingredients.Allergens.List
				ti.AllergensContains = gp.TradeItem.Ingredients.Allergens.Contains
				ti.AllergensMayContain = gp.TradeItem.Ingredients.Allergens.MayContain
				ti.AllergensFreeFrom = gp.TradeItem.Ingredients.Allergens.FreeFrom
			}
		}
		if gp.TradeItem.Storage != nil {
			ti.StorageInstructions = rawToString(gp.TradeItem.Storage.Instructions)
			ti.StorageLifespan = rawToString(gp.TradeItem.Storage.LifeSpan)
		}
		if gp.TradeItem.Origin != nil {
			ti.OriginProvenance = rawToString(gp.TradeItem.Origin.Provenance)
		}
		for _, nb := range gp.TradeItem.Nutritions {
			b := &ahv1.NutritionBlock{
				BasisQuantity:          rawToString(nb.BasisQuantity),
				BasisDescription:       rawToString(nb.BasisQuantityDescription),
				ServingSize:            rawToString(nb.ServingSize),
				ServingSizeDescription: rawToString(nb.ServingSizeDescription),
				PreparationState:       rawToString(nb.PreparationState),
				DailyValueReference:    rawToString(nb.DailyValueIntakeRef),
			}
			for _, nu := range nb.Nutrients {
				b.Nutrients = append(b.Nutrients, &ahv1.Nutrient{
					Type:       rawToString(nu.Type),
					Name:       rawToString(nu.Name),
					Value:      rawToString(nu.Value),
					DailyValue: rawToString(nu.DailyValue),
				})
			}
			ti.Nutritions = append(ti.Nutritions, b)
		}
	}
	snap.TradeItem = ti
	snap.Pack = pack.ParsePack(strVal(gp.SalesUnitSize), contentsStmt, drainedRaw, servingSizeRaw, servingsRaw)

	// Price & Discount
	pr := &ahv1.Price{}
	if gp.PriceV2 != nil {
		if gp.PriceV2.Now != nil && gp.PriceV2.Now.Amount != nil {
			pr.NowCents = eurToCents(*gp.PriceV2.Now.Amount)
		}
		if gp.PriceV2.Was != nil && gp.PriceV2.Was.Amount != nil {
			pr.WasCents = eurToCents(*gp.PriceV2.Was.Amount)
		}
		if gp.PriceV2.UnitInfo != nil {
			pr.AhUnitDesc = strVal(gp.PriceV2.UnitInfo.Description)
			if gp.PriceV2.UnitInfo.Price != nil {
				if gp.PriceV2.UnitInfo.Price.Amount != nil {
					pr.AhUnitPriceCents = eurToCents(*gp.PriceV2.UnitInfo.Price.Amount)
				}
				pr.AhUnitPriceFormatted = strVal(gp.PriceV2.UnitInfo.Price.FormattedV2)
			}
		}
		if gp.PriceV2.Discount != nil || len(gp.PriceV2.PromotionLabels) > 0 {
			d := &ahv1.Discount{}
			if gp.PriceV2.Discount != nil {
				d.Description = rawToString(gp.PriceV2.Discount.Description)
				d.PromotionType = strVal(gp.PriceV2.Discount.PromotionType)
				d.SegmentType = strVal(gp.PriceV2.Discount.SegmentType)
				if gp.PriceV2.Discount.SegmentID != nil {
					d.SegmentId = *gp.PriceV2.Discount.SegmentID
				}
				d.TieredOffer = rawToStringSlice(gp.PriceV2.Discount.TieredOffer)
			}
			for _, pl := range gp.PriceV2.PromotionLabels {
				d.PromotionLabels = append(d.PromotionLabels, &ahv1.PromotionLabel{
					TopText:    strVal(pl.TopText),
					CenterText: strVal(pl.CenterText),
					BottomText: strVal(pl.BottomText),
				})
			}
			pack.EvaluateDiscount(pr.NowCents, pr.WasCents, d)
			pr.Discount = d
		}
	}
	pack.ComputeUnitPrices(pr, snap.Pack)
	snap.Price = pr

	// Canonical compact JSON bytes
	var compact bytes.Buffer
	if err := json.Compact(&compact, raw); err != nil {
		return DecodedProduct{Snapshot: snap, RawJSON: string(raw)}, nil
	}
	return DecodedProduct{Snapshot: snap, RawJSON: compact.String()}, nil
}

var reNonSafe = regexp.MustCompile(`[^A-Za-z0-9_-]`)
var reNonAlnum = regexp.MustCompile(`[^A-Za-z0-9]`)

func DeriveImageID(rawURL, rendition string) string {
	u, err := url.Parse(rawURL)
	if err == nil {
		parts := strings.Split(strings.TrimRight(u.Path, "/"), "/")
		stem := parts[len(parts)-1]
		safe := reNonSafe.ReplaceAllString(stem, "")
		if safe != "" {
			rev := reNonAlnum.ReplaceAllString(u.Query().Get("revLabel"), "")
			if rev != "" {
				return fmt.Sprintf("%s_r%s_%s", safe, rev, rendition)
			}
			return fmt.Sprintf("%s_%s", safe, rendition)
		}
	}
	sum := sha256.Sum256([]byte(rawURL))
	return hex.EncodeToString(sum[:])[:24] + "_" + rendition
}

func eurToCents(v float64) int32 {
	return int32(math.Round(v * 100.0))
}

func strVal(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func boolVal(p *bool) bool {
	if p == nil {
		return false
	}
	return *p
}

func rawToString(raw json.RawMessage) string {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		return ""
	}
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		return s
	}
	var n json.Number
	if err := json.Unmarshal(b, &n); err == nil {
		return n.String()
	}
	var compact bytes.Buffer
	if json.Compact(&compact, b) == nil {
		return compact.String()
	}
	return string(b)
}

func rawToStringSlice(raw json.RawMessage) []string {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		return nil
	}
	var ss []string
	if err := json.Unmarshal(b, &ss); err == nil {
		return ss
	}
	var anySlice []any
	if err := json.Unmarshal(b, &anySlice); err == nil {
		out := make([]string, 0, len(anySlice))
		for _, v := range anySlice {
			switch t := v.(type) {
			case string:
				out = append(out, t)
			default:
				jb, _ := json.Marshal(t)
				out = append(out, string(jb))
			}
		}
		return out
	}
	return []string{rawToString(b)}
}

func parseShopType(s string) ahv1.ShopType {
	switch strings.ToUpper(strings.TrimSpace(s)) {
	case "AH":
		return ahv1.ShopType_SHOP_TYPE_AH
	case "GA":
		return ahv1.ShopType_SHOP_TYPE_GALL
	case "ET":
		return ahv1.ShopType_SHOP_TYPE_ETOS
	case "VO":
		return ahv1.ShopType_SHOP_TYPE_VOORDEELSHOP
	case "BL":
		return ahv1.ShopType_SHOP_TYPE_BLOEMENSHOP
	default:
		return ahv1.ShopType_SHOP_TYPE_UNSPECIFIED
	}
}

func parseAvailStatus(s string) ahv1.AvailabilityStatus {
	switch strings.ToUpper(strings.TrimSpace(s)) {
	case "AVAILABLE":
		return ahv1.AvailabilityStatus_AVAILABILITY_STATUS_AVAILABLE
	case "FUTURE_ASSORTMENT":
		return ahv1.AvailabilityStatus_AVAILABILITY_STATUS_FUTURE_ASSORTMENT
	case "":
		return ahv1.AvailabilityStatus_AVAILABILITY_STATUS_UNSPECIFIED
	default:
		return ahv1.AvailabilityStatus_AVAILABILITY_STATUS_UNAVAILABLE
	}
}

func deriveChannelState(a *ahv1.Availability) ahv1.ChannelState {
	if a.IsDeactivated {
		return ahv1.ChannelState_CHANNEL_STATE_DEACTIVATED
	}
	if a.IsOrderable {
		return ahv1.ChannelState_CHANNEL_STATE_ORDERABLE_ONLINE
	}
	lbl := strings.ToLower(a.AvailabilityLabel)
	if strings.Contains(lbl, "alleen in de winkel") {
		return ahv1.ChannelState_CHANNEL_STATE_IN_STORE_ONLY
	}
	if a.OnlineStatus == ahv1.AvailabilityStatus_AVAILABILITY_STATUS_FUTURE_ASSORTMENT || strings.Contains(lbl, "leverbaar vanaf") {
		return ahv1.ChannelState_CHANNEL_STATE_COMING_SOON
	}
	return ahv1.ChannelState_CHANNEL_STATE_TEMPORARILY_UNAVAILABLE
}

// DownloadImage fetches a product image with retry; returns status, content-type, bytes.
func (c *Client) DownloadImage(ctx context.Context, imgURL string) (int, string, []byte, error) {
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return 0, "", nil, ctx.Err()
			case <-time.After(time.Duration(attempt) * 1500 * time.Millisecond):
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, imgURL, nil)
		if err != nil {
			return 0, "", nil, err
		}
		req.Header.Set("Accept", "image/*")
		resp, err := c.httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		data, readErr := io.ReadAll(resp.Body)
		resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			continue
		}
		ct := strings.TrimSpace(strings.Split(resp.Header.Get("Content-Type"), ";")[0])
		if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
			return resp.StatusCode, ct, nil, fmt.Errorf("%w on image %s", ErrRateLimited, imgURL)
		}
		if resp.StatusCode == http.StatusNotFound {
			return http.StatusNotFound, ct, nil, nil
		}
		if resp.StatusCode >= 500 && attempt < 2 {
			lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
			continue
		}
		if resp.StatusCode != http.StatusOK {
			return resp.StatusCode, ct, nil, fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		return resp.StatusCode, ct, data, nil
	}
	return 0, "", nil, lastErr
}

// ParseSKUFromPath extracts numeric AH SKU from strings like "wi415202/slug" or "100232".
func ParseSKUFromPath(s string) (int64, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	if i := strings.IndexByte(s, '/'); i >= 0 {
		s = s[:i]
	}
	s = strings.TrimPrefix(strings.ToLower(s), "wi")
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil || v <= 0 {
		return 0, false
	}
	return v, true
}
