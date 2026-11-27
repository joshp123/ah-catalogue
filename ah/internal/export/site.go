package export

import (
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/pack"
)

const epochISO = "2014-01-01"

var epochTime = time.Date(2014, 1, 1, 0, 0, 0, 0, time.UTC)

func dayFromISO(iso string) (int, bool) {
	if len(iso) < 10 {
		return 0, false
	}
	t, err := time.Parse("2006-01-02", iso[:10])
	if err != nil {
		return 0, false
	}
	return int(math.Round(t.Sub(epochTime).Hours() / 24.0)), true
}

func isoFromDay(d int) string {
	return epochTime.AddDate(0, 0, d).Format("2006-01-02")
}

func round2(v float64) float64 { return math.Round(v*100) / 100 }
func round4(v float64) float64 { return math.Round(v*10000) / 10000 }
func round6(v float64) float64 { return math.Round(v*1000000) / 1000000 }

func unitShort(b ahv1.UnitBasis) string {
	switch b {
	case ahv1.UnitBasis_UNIT_BASIS_KILOGRAM:
		return "kg"
	case ahv1.UnitBasis_UNIT_BASIS_LITRE:
		return "L"
	case ahv1.UnitBasis_UNIT_BASIS_PIECE:
		return "pc"
	case ahv1.UnitBasis_UNIT_BASIS_WASH:
		return "wash"
	case ahv1.UnitBasis_UNIT_BASIS_ROLL:
		return "roll"
	case ahv1.UnitBasis_UNIT_BASIS_METRE:
		return "m"
	default:
		return ""
	}
}

// Options configures site JSON export. Personal inputs are strictly optional and never written into PublicOut.
type Options struct {
	DBPath          string
	PublicOut       string
	PersonalOut     string
	LinesTSV        string
	OrdersTSV       string
	BonusTSV        string
	POSReceiptsJSON string
	NeedsTSV        string
	ProductsTSV     string
	TodayISO        string
}

type BonusNow struct {
	Label       string  `json:"label"`
	EffCents    int     `json:"eff_cents"`
	MinQty      int     `json:"min_qty"`
	Start       string  `json:"start,omitempty"`
	End         string  `json:"end,omitempty"`
	EffUnitEur  float64 `json:"eff_unit_eur,omitempty"`
}

type SizeEvent struct {
	Date       string  `json:"date"`
	Day        int     `json:"day"`
	OldSize    string  `json:"old_size"`
	NewSize    string  `json:"new_size"`
	OldQty     float64 `json:"old_qty"`
	NewQty     float64 `json:"new_qty"`
	UnitBasis  string  `json:"ub"`
	DeltaPct   float64 `json:"unit_delta_pct"`
	BeforeCents int    `json:"before_cents,omitempty"`
	AfterCents  int    `json:"after_cents,omitempty"`
}

type CatalogItem struct {
	SKU             int64        `json:"s"`
	Title           string       `json:"t"`
	Brand           string       `json:"b,omitempty"`
	Category        string       `json:"c"`
	Aisle           string       `json:"ai"`
	Shelf           string       `json:"sh"`
	Pack            string       `json:"pk"`
	GrossQty        float64      `json:"gq,omitempty"`
	UnitBasis       string       `json:"ub,omitempty"`
	RegularCents    int          `json:"now"`
	GrossUnitEur    float64      `json:"gu,omitempty"`
	DrainedUnitEur  float64      `json:"du,omitempty"`
	ImageID         string       `json:"i,omitempty"`
	InStoreOnly     bool         `json:"iso,omitempty"`
	Bonus           *BonusNow    `json:"bn,omitempty"`
	ShelfRank       int          `json:"sr,omitempty"`
	ShelfCount      int          `json:"sc,omitempty"`
	ShelfFloorEur   float64      `json:"sf,omitempty"`
	ShelfFloorRatio float64      `json:"sfr,omitempty"`
	IsNew           bool         `json:"nw,omitempty"`
	FirstSeen       string       `json:"fs,omitempty"`
	SizeChanges     []SizeEvent  `json:"z,omitempty"`
	// Compact price series only populated on basket/featured items in public JSON, or in personal JSON.
	// r: [startDay, endDay, rawCents, adjCents]
	Intervals [][4]int `json:"r,omitempty"`
	// a: [day, cents, srcCode] (0=wayback, 1=commoncrawl)
	Archive [][3]int `json:"a,omitempty"`
	// o: [startDay, endDay, effCents]
	Offers [][3]int `json:"o,omitempty"`
}

type ShelfPeer struct {
	SKU          int64   `json:"s"`
	Title        string  `json:"t"`
	Pack         string  `json:"pk"`
	RegularCents int     `json:"now"`
	GrossUnitEur float64 `json:"gu"`
	UnitBasis    string  `json:"ub"`
	BonusCents   int     `json:"bc,omitempty"`
	BonusLabel   string  `json:"bl,omitempty"`
	MinQty       int     `json:"mq,omitempty"`
}

type CPIMonth struct {
	Month string  `json:"m"`
	Index float64 `json:"i"`
	YoY   float64 `json:"yoy"`
}

type YoYDelta struct {
	Year       int     `json:"y"`
	YoYPct     float64 `json:"yoy"`
	MatchedSKU int     `json:"n"`
	Coverage   float64 `json:"cov"`
	Shops      int     `json:"shops,omitempty"`
	GrossEur   float64 `json:"gross,omitempty"`
	BonusEur   float64 `json:"bonus,omitempty"`
}

type BasketSeed struct {
	SKU        int64   `json:"s"`
	UnitsPerYr float64 `json:"u"`
}

type PublicBundle struct {
	GeneratedAt   string             `json:"generated_at"`
	Today         string             `json:"today"`
	Epoch         string             `json:"epoch"`
	LiveCount     int                `json:"live_count"`
	CPI           []CPIMonth         `json:"cpi"`
	DefaultBasket []BasketSeed       `json:"default_basket"`
	Items         []CatalogItem      `json:"items"`
	Shelves       map[string][]int64 `json:"shelves"`
}

type PurchaseDot struct {
	Day     int     `json:"d"`
	Qty     float64 `json:"q"`
	PaidC   int     `json:"c"`
	Channel string  `json:"ch"`          // "del" or "pos"
	Ord     int     `json:"o,omitempty"` // distinct shop/order index
}

type SwitchNote struct {
	Need     string  `json:"need"`
	FromSKU  int64   `json:"from_sku"`
	FromName string  `json:"from_name"`
	FromUnit float64 `json:"from_unit"`
	ToSKU    int64   `json:"to_sku"`
	ToName   string  `json:"to_name"`
	ToUnit   float64 `json:"to_unit"`
	DeltaPct float64 `json:"delta_pct"`
	Unit     string  `json:"ub"`
}

type WindowSummary struct {
	Key        string  `json:"key"`
	StartISO   string  `json:"start"`
	EndISO     string  `json:"end"`
	NowEur     float64 `json:"now_eur"`
	ThenEur    float64 `json:"then_eur"`
	DeltaEur   float64 `json:"delta_eur"`
	DeltaPct   float64 `json:"delta_pct"`
	MatchedSKU int     `json:"matched_sku"`
	TotalSKU   int     `json:"total_sku"`
	SpendCov   float64 `json:"spend_cov_pct"`
}

type PersonalEntry struct {
	SKU          int64         `json:"s"`
	Title        string        `json:"t"`
	Need         string        `json:"need,omitempty"`
	Active       bool          `json:"active"`
	Former       bool          `json:"former"`
	Units1Y      float64       `json:"u1"`
	Shops1Y      int           `json:"sh1"`
	Units2Y      float64       `json:"u2"`
	Shops2Y      int           `json:"sh2"`
	TotalUnits   float64       `json:"ut"`
	TotalShops   int           `json:"sht"`
	AnnualSpend  float64       `json:"spend_yr"`
	LastBought   string        `json:"last"`
	LastPaidC    int           `json:"last_paid_c"`
	Then1YCents  int           `json:"then_1y_c,omitempty"`
	Impact1YEur  *float64      `json:"imp_1y,omitempty"`
	Pct1Y        *float64      `json:"pct_1y,omitempty"`
	Then22Cents  int           `json:"then_22_c,omitempty"`
	Impact22Eur  *float64      `json:"imp_22,omitempty"`
	Pct22        *float64      `json:"pct_22,omitempty"`
	Then20Cents  int           `json:"then_20_c,omitempty"`
	Impact20Eur  *float64      `json:"imp_20,omitempty"`
	Pct20        *float64      `json:"pct_20,omitempty"`
	Purchases    []PurchaseDot `json:"p,omitempty"`
	Intervals    [][4]int      `json:"r,omitempty"`
	Archive      [][3]int      `json:"a,omitempty"`
	Offers       [][3]int      `json:"o,omitempty"`
	SizeChanges  []SizeEvent   `json:"z,omitempty"`
}

type PersonalBundle struct {
	GeneratedAt    string                   `json:"generated_at"`
	Today          string                   `json:"today"`
	Epoch          string                   `json:"epoch"`
	DeliveryShops  int                      `json:"delivery_shops"`
	StoreShops     int                      `json:"store_shops"`
	ConfirmedShops int                      `json:"confirmed_shops"`
	ActiveCount    int                      `json:"active_count"`
	FormerCount    int                      `json:"former_count"`
	Windows        map[string]WindowSummary `json:"windows"`
	YoY            []YoYDelta               `json:"yoy"`
	Switches       []SwitchNote             `json:"switches"`
	Entries        []PersonalEntry          `json:"entries"`
	ExtraItems     []CatalogItem            `json:"extra_items,omitempty"`
}

// Default 35 everyday Dutch AH household staples (zero PII) so public visitors see a real basket immediately.
var defaultDutchStaples = []BasketSeed{
	{118132, 52}, // De Zaanse Hoeve Volle yoghurt 1L
	{429615, 12}, // De Zaanse Hoeve Roomboter ongezouten 250g
	{531848, 24}, // AH Scharrel kipdijfilet 770g
	{197393, 52}, // AH Bananen tros
	{395307, 36}, // AH Biologisch Tomatenblokjes 400g
	{167874, 24}, // AH Terra Kikkererwten 400g
	{471751, 24}, // AH Terra Cannellini bonen 400g
	{169797, 36}, // AH Avocado
	{169813, 36}, // AH Bosui
	{4180, 24},   // AH Aubergine
	{448475, 24}, // AH Ribbelchips naturel 250g
	{198150, 8},  // Sebahat Tahin sesampasta 290g
	{407806, 26}, // Holland Jersey Volle Jersey melk 0.75L
	{60746, 26},  // AH Biologisch Volle yoghurt 1L
	{410513, 18}, // AH Verse gnocchi 400g
	{48897, 8},   // AH Olijfolie extra vierge 500ml
	{58043, 6},   // AH Olijfolie extra vierge 1L
	{505213, 8},  // AH Tissues balsem
	{395960, 18}, // AH Spinazie 400g
	{553974, 10}, // Quaker Cruesli 800g
	{1525, 52},   // AH Halfvolle melk 1L
	{588275, 26}, // AH Scharreleieren 12 stuks
	{54074, 36},  // AH Komkommer
	{80583, 24},  // AH Elstar appels per kilo
	{4083, 18},   // AH Gele uien 1kg
	{461685, 10}, // AH Pindakaas naturel 600g
	{62028, 20},  // AH Spaghetti 500g
	{80148, 12},  // AH Basmatirijst 400g
	{59670, 14},  // AH Goudse jong belegen 48+ stuk
	{459008, 18}, // AH Volkoren pita's 5 stuks
}

// CleanSizeChanges filters notation-only edits, approximate weights, drained-vs-gross flips,
// duplicates across sources within 150 days, and reverting flip-flops.
func CleanSizeChanges(raw []rawSizeRow, intervalLookup func(sku int64, day int) int) map[int64][]SizeEvent {
	bySKU := make(map[int64][]SizeEvent)
	for _, r := range raw {
		ol := strings.ToLower(strings.TrimSpace(r.OldSize))
		nl := strings.ToLower(strings.TrimSpace(r.NewSize))
		if ol == "" || nl == "" || strings.HasPrefix(ol, "ca") || strings.HasPrefix(nl, "ca") {
			continue
		}
		op := pack.ParsePack(r.OldSize, "", "", "", "")
		np := pack.ParsePack(r.NewSize, "", "", "", "")
		if op.UnitBasis == ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED || op.UnitBasis != np.UnitBasis {
			continue
		}
		if op.NetQuantity <= 0 || np.NetQuantity <= 0 {
			continue
		}
		ratio := np.NetQuantity / op.NetQuantity
		// Reject notation-only edits (<2% change, e.g. "750 ml" -> "0,75 l").
		if math.Abs(ratio-1.0) < 0.02 {
			continue
		}
		// Reject gross-vs-drained weight flips or multipack recodes (>=1.55x or <=0.65x; e.g. mozzarella 220g<->125g).
		if ratio >= 1.55 || ratio <= 0.65 {
			continue
		}
		day, ok := dayFromISO(r.ChangedDate)
		if !ok {
			continue
		}
		beforeC := intervalLookup(r.SKU, day-14)
		afterC := intervalLookup(r.SKU, day+7)
		if afterC == 0 {
			afterC = r.PriceAtChangeCents
		}
		// Never copy after-price into missing before-price!
		deltaPct := 0.0
		if beforeC > 0 && afterC > 0 {
			oldUnit := float64(beforeC) / op.NetQuantity
			newUnit := float64(afterC) / np.NetQuantity
			deltaPct = round2(((newUnit - oldUnit) / oldUnit) * 100.0)
		} else {
			// Pure quantity-only implied unit change when prices are known identical or unknown: mark clearly only if prices exist.
			deltaPct = round2(((1.0 / ratio) - 1.0) * 100.0)
		}
		bySKU[r.SKU] = append(bySKU[r.SKU], SizeEvent{
			Date:        r.ChangedDate,
			Day:         day,
			OldSize:     r.OldSize,
			NewSize:     r.NewSize,
			OldQty:      round4(op.NetQuantity),
			NewQty:      round4(np.NetQuantity),
			UnitBasis:   unitShort(op.UnitBasis),
			DeltaPct:    deltaPct,
			BeforeCents: beforeC,
			AfterCents:  afterC,
		})
	}

	out := make(map[int64][]SizeEvent, len(bySKU))
	for sku, evs := range bySKU {
		sort.Slice(evs, func(i, j int) bool { return evs[i].Day < evs[j].Day })
		// Deduplicate same (old_qty, new_qty) within 150 days across sources.
		var dedup []SizeEvent
		for _, e := range evs {
			dup := false
			for _, prev := range dedup {
				if e.Day-prev.Day <= 150 && math.Abs(e.OldQty-prev.OldQty) < 1e-5 && math.Abs(e.NewQty-prev.NewQty) < 1e-5 {
					dup = true
					break
				}
			}
			if !dup {
				dedup = append(dedup, e)
			}
		}
		// Drop reverting flip-flop pairs within 150 days.
		skip := make(map[int]bool)
		for i := 0; i < len(dedup); i++ {
			if skip[i] {
				continue
			}
			for j := i + 1; j < len(dedup); j++ {
				if skip[j] {
					continue
				}
				if dedup[j].Day-dedup[i].Day <= 150 && math.Abs(dedup[j].NewQty-dedup[i].OldQty) < 1e-5 && math.Abs(dedup[j].OldQty-dedup[i].NewQty) < 1e-5 {
					skip[i] = true
					skip[j] = true
					break
				}
			}
		}
		var clean []SizeEvent
		for i, e := range dedup {
			if !skip[i] {
				clean = append(clean, e)
			}
		}
		if len(clean) > 0 {
			out[sku] = clean
		}
	}
	return out
}

type rawSizeRow struct {
	Source             string
	SKU                int64
	ChangedDate        string
	OldSize            string
	NewSize            string
	PriceAtChangeCents int
}

// ComputeGrossUnitEur computes gross €/kg, €/L, €/pc strictly from parsed sales_unit_size so
// pack_price / gross_qty == gross_unit_eur holds to < €0.02 on every product.
func ComputeGrossUnitEur(regularCents int, salesUnitSize string) (grossQty float64, basis string, grossUnitEur float64) {
	if regularCents <= 0 {
		return 0, "", 0
	}
	p := pack.ParsePack(salesUnitSize, "", "", "", "")
	if p.UnitBasis == ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED || p.NetQuantity <= 0 {
		return 0, "", 0
	}
	gq := round6(p.NetQuantity)
	u := (float64(regularCents) / 100.0) / gq
	return gq, unitShort(p.UnitBasis), round4(u)
}

// ApplySizeAdjustments scales earlier interval prices by current_qty / old_qty across verified
// pack-size changes so shrinkflation automatically shows up as a price rise.
func ApplySizeAdjustments(intervals [][4]int, changes []SizeEvent) [][4]int {
	if len(intervals) == 0 {
		return intervals
	}
	out := make([][4]int, len(intervals))
	for i, iv := range intervals {
		iv[3] = iv[2]
		out[i] = iv
	}
	if len(changes) == 0 {
		return out
	}
	// Walk backwards from latest size to earliest so multiple changes chain properly.
	for i := range out {
		mid := out[i][0]
		mult := 1.0
		for _, ch := range changes {
			if mid < ch.Day && ch.OldQty > 0 && ch.NewQty > 0 {
				mult *= ch.NewQty / ch.OldQty
			}
		}
		if mult != 1.0 {
			// Wait: if pack shrank from 400g -> 350g, old price for 350g equivalent is old_price * (350/400),
			// which is LOWER than today's price for 350g, so today vs old is HIGHER!
			out[i][3] = int(math.Round(float64(out[i][2]) * mult))
		}
	}
	return out
}

func intervalAt(ivs [][4]int, day int) (rawC, adjC int, ok bool) {
	if len(ivs) == 0 {
		return 0, 0, false
	}
	idx := -1
	for i := range ivs {
		if ivs[i][0] <= day {
			idx = i
		} else {
			break
		}
	}
	if idx < 0 {
		return 0, 0, false
	}
	iv := ivs[idx]
	if day <= iv[1] {
		return iv[2], iv[3], true
	}
	if idx+1 < len(ivs) && ivs[idx+1][0]-iv[1] <= 60 {
		return iv[2], iv[3], true
	}
	if idx == len(ivs)-1 && day-iv[1] <= 21 {
		return iv[2], iv[3], true
	}
	return 0, 0, false
}

// VerifyInvariants enforces mathematical integrity before writing site JSON.
func VerifyInvariants(pub *PublicBundle, pers *PersonalBundle) error {
	for _, it := range pub.Items {
		if it.GrossQty > 0 && it.RegularCents > 0 {
			expected := (float64(it.RegularCents) / 100.0) / it.GrossQty
			if math.Abs(expected-it.GrossUnitEur) > 0.02 {
				return fmt.Errorf("gross unit mismatch SKU %d (%s): %.4f vs %.4f", it.SKU, it.Title, expected, it.GrossUnitEur)
			}
		}
	}
	if pers != nil {
		itemNow := make(map[int64]int, len(pub.Items)+len(pers.ExtraItems))
		for _, it := range pub.Items {
			itemNow[it.SKU] = it.RegularCents
		}
		for _, it := range pers.ExtraItems {
			itemNow[it.SKU] = it.RegularCents
		}
		matched1y := 0
		for _, e := range pers.Entries {
			if e.Active && e.Impact1YEur != nil && e.Then1YCents > 0 {
				nowC := itemNow[e.SKU]
				if nowC > 0 {
					expected := round2(e.Units1Y * float64(nowC-e.Then1YCents) / 100.0)
					if math.Abs(expected-*e.Impact1YEur) > 0.02 {
						return fmt.Errorf("impact_1y mismatch SKU %d (%s): units=%.2f now=%d then=%d exp=%.2f got=%.2f",
							e.SKU, e.Title, e.Units1Y, nowC, e.Then1YCents, expected, *e.Impact1YEur)
					}
					matched1y++
				}
			}
		}
		if w, ok := pers.Windows["1y"]; ok && w.MatchedSKU != matched1y {
			return fmt.Errorf("hero 1y matched_sku (%d) != active table matched count (%d)", w.MatchedSKU, matched1y)
		}
	}
	return nil
}

// ExportSite builds the verified public bundle and (when inputs are given) the private personal bundle.
func ExportSite(db *sql.DB, opts Options) (*PublicBundle, *PersonalBundle, error) {
	todayISO := opts.TodayISO
	if todayISO == "" {
		todayISO = time.Now().Format("2006-01-02")
	}
	todayDay, ok := dayFromISO(todayISO)
	if !ok {
		return nil, nil, fmt.Errorf("invalid today iso: %s", todayISO)
	}

	// 1. Load live AH food/grocery SKUs (online + in-store veg; active-today Bonus only).
	items, bySKU, err := loadLiveCatalog(db, todayISO)
	if err != nil {
		return nil, nil, err
	}

	// 2. Load external price intervals (ahprijsindex_full, fallback checkjebon) + pre-2022 archive anchors.
	weeklyBySKU, archiveBySKU, firstSeenBySKU, err := loadIntervals(db)
	if err != nil {
		return nil, nil, err
	}

	// 3. Load and clean shrinkflation / pack size changes.
	rawSizes, err := loadRawSizeChanges(db)
	if err != nil {
		return nil, nil, err
	}
	lookupRaw := func(sku int64, day int) int {
		rawC, _, ok := intervalAt(weeklyBySKU[sku], day)
		if ok {
			return rawC
		}
		return 0
	}
	cleanSizes := CleanSizeChanges(rawSizes, lookupRaw)

	// Apply content-adjusted prices to weekly intervals.
	for sku, ivs := range weeklyBySKU {
		weeklyBySKU[sku] = ApplySizeAdjustments(ivs, cleanSizes[sku])
	}

	// Filter pack-verified archive anchors (reject recycled SKU jumps >3.5x or <0.25x 2022 price).
	for sku, arch := range archiveBySKU {
		refC := 0
		if ivs := weeklyBySKU[sku]; len(ivs) > 0 {
			refC = ivs[0][2]
		} else if it, ok := bySKU[sku]; ok {
			refC = it.RegularCents
		}
		var kept [][3]int
		for _, a := range arch {
			if refC > 0 {
				r := float64(a[1]) / float64(refC)
				if r > 3.5 || r < 0.25 {
					continue
				}
			}
			kept = append(kept, a)
		}
		archiveBySKU[sku] = kept
	}

	// 4. Load Bonus offers for last 52 weeks (for detail inspector shading).
	offersBySKU, err := loadRecentOffers(db, isoFromDay(todayDay-365))
	if err != nil {
		return nil, nil, err
	}

	// 5. Load CBS Dutch food CPI (86141NED).
	cpi, err := loadCPI(db)
	if err != nil {
		return nil, nil, err
	}

	// 6. Compute same-shelf €/kg rankings & floor ratios across live AH items.
	shelves := computeShelves(items)

	nonFoodNewAisles := map[string]bool{
		"Koken, tafelen, vrije tijd": true,
		"Huisdier":                   true,
		"Drogisterij":                true,
		"Baby en kind":               true,
		"Sport en dieetvoeding":      false,
	}
	// Attach size changes + new flags to live items.
	for i := range items {
		sku := items[i].SKU
		if z := cleanSizes[sku]; len(z) > 0 {
			items[i].SizeChanges = z
		}
		if fs := firstSeenBySKU[sku]; fs != "" {
			items[i].FirstSeen = fs
			if fs >= "2026-10-01" && !nonFoodNewAisles[items[i].Aisle] {
				items[i].IsNew = true
			}
		}
		bySKU[sku] = &items[i]
	}

	// Filter default public basket to live SKUs with history and attach their full series to public items.
	var defBasket []BasketSeed
	defaultSet := make(map[int64]bool)
	for _, seed := range defaultDutchStaples {
		if _, ok := bySKU[seed.SKU]; ok {
			defBasket = append(defBasket, seed)
			defaultSet[seed.SKU] = true
		}
	}
	for i := range items {
		sku := items[i].SKU
		if defaultSet[sku] || items[i].IsNew || len(items[i].SizeChanges) > 0 {
			items[i].Intervals = weeklyBySKU[sku]
			items[i].Archive = archiveBySKU[sku]
			items[i].Offers = offersBySKU[sku]
		} else if ivs := weeklyBySKU[sku]; len(ivs) > 0 {
			// Compact endpoints for catalogue browsing: keep last 4 intervals + start of 2022 + 1y ago.
			items[i].Intervals = compactIntervals(ivs, todayDay)
		}
	}

	pub := &PublicBundle{
		GeneratedAt:   time.Now().UTC().Format(time.RFC3339),
		Today:         todayISO,
		Epoch:         epochISO,
		LiveCount:     len(items),
		CPI:           cpi,
		DefaultBasket: defBasket,
		Items:         items,
		Shelves:       shelves,
	}

	var pers *PersonalBundle
	if opts.PersonalOut != "" {
		pers, err = buildPersonalBundle(db, opts, todayISO, todayDay, bySKU, weeklyBySKU, archiveBySKU, offersBySKU, cleanSizes, shelves)
		if err != nil {
			return nil, nil, err
		}
	}

	if err := VerifyInvariants(pub, pers); err != nil {
		return nil, nil, fmt.Errorf("invariant check failed: %w", err)
	}

	if opts.PublicOut != "" {
		if err := writeJSON(opts.PublicOut, pub); err != nil {
			return nil, nil, err
		}
	}
	if opts.PersonalOut != "" && pers != nil {
		if err := writeJSON(opts.PersonalOut, pers); err != nil {
			return nil, nil, err
		}
	}
	return pub, pers, nil
}

func compactIntervals(ivs [][4]int, todayDay int) [][4]int {
	if len(ivs) <= 8 {
		return ivs
	}
	// Keep earliest, ~1y ago, and last 6 steps so catalogue sparklines & 1y/2022 deltas work cleanly while keeping file compact.
	keep := make(map[int]bool)
	keep[0] = true
	t1y := todayDay - 365
	for i := range ivs {
		if ivs[i][0] <= t1y && ivs[i][1] >= t1y {
			keep[i] = true
			break
		}
	}
	for i := len(ivs) - 6; i < len(ivs); i++ {
		if i >= 0 {
			keep[i] = true
		}
	}
	var res [][4]int
	for i, iv := range ivs {
		if keep[i] {
			res = append(res, iv)
		}
	}
	return res
}

func loadLiveCatalog(db *sql.DB, todayISO string) ([]CatalogItem, map[int64]*CatalogItem, error) {
	rows, err := db.Query(`
		SELECT
			sku, title, COALESCE(brand,''), COALESCE(category,''), COALESCE(sales_unit_size,''),
			price_now_cents, price_was_cents,
			COALESCE(regular_unit_price_eur, 0), COALESCE(drained_quantity, 0),
			COALESCE(primary_image_id,''), channel_state,
			COALESCE(discount_desc,''), COALESCE(promo_eligibility,''),
			min_qualifying_qty, effective_unit_price_cents,
			COALESCE(bonus_start_date,''), COALESCE(bonus_end_date,'')
		FROM product_current
		WHERE active = 1
		  AND shop_type = 'AH'
		  AND price_now_cents > 0
		  AND channel_state IN ('ORDERABLE_ONLINE', 'IN_STORE_ONLY')
		ORDER BY sku ASC
	`)
	if err != nil {
		return nil, nil, fmt.Errorf("load live catalog: %w", err)
	}
	defer rows.Close()

	var items []CatalogItem
	for rows.Next() {
		var sku int64
		var title, brand, cat, pk, imgID, chState, discDesc, promoElig, bStart, bEnd string
		var nowC, wasC, minQty, effC int
		var ahUnitEur, drainedQty float64
		if err := rows.Scan(&sku, &title, &brand, &cat, &pk, &nowC, &wasC, &ahUnitEur, &drainedQty,
			&imgID, &chState, &discDesc, &promoElig, &minQty, &effC, &bStart, &bEnd); err != nil {
			return nil, nil, err
		}
		regC := wasC
		if regC <= 0 {
			regC = nowC
		}
		gq, ub, gu := ComputeGrossUnitEur(regC, pk)
		du := 0.0
		if drainedQty > 0 && ub == "kg" {
			du = round4((float64(regC) / 100.0) / drainedQty)
		} else if ahUnitEur > 0 && gu > 0 && math.Abs(ahUnitEur-gu)/gu > 0.12 && drainedQty > 0 {
			du = round4(ahUnitEur)
		}

		aisle, shelf := splitCategory(cat)
		it := CatalogItem{
			SKU:            sku,
			Title:          title,
			Brand:          brand,
			Category:       cat,
			Aisle:          aisle,
			Shelf:          shelf,
			Pack:           pk,
			GrossQty:       gq,
			UnitBasis:      ub,
			RegularCents:   regC,
			GrossUnitEur:   gu,
			DrainedUnitEur: du,
			ImageID:        imgID,
			InStoreOnly:    chState == "IN_STORE_ONLY",
		}
		// Only surface genuine ACTIVE-TODAY Bonus savings (never €0 Feestfavoriet badges or next-week promos).
		activeToday := (bStart == "" || bStart <= todayISO) && (bEnd == "" || bEnd >= todayISO)
		if activeToday && (promoElig == "PUBLIC" || promoElig == "ONLINE_ONLY") && effC > 0 && effC < regC {
			effU := 0.0
			if gq > 0 {
				effU = round4((float64(effC) / 100.0) / gq)
			}
			it.Bonus = &BonusNow{
				Label:      discDesc,
				EffCents:   effC,
				MinQty:     max(1, minQty),
				Start:      bStart,
				End:        bEnd,
				EffUnitEur: effU,
			}
		}
		items = append(items, it)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	bySKU := make(map[int64]*CatalogItem, len(items))
	for i := range items {
		bySKU[items[i].SKU] = &items[i]
	}
	return items, bySKU, nil
}

func splitCategory(cat string) (aisle, shelf string) {
	parts := strings.Split(cat, "/")
	if len(parts) == 0 {
		return "", ""
	}
	aisle = strings.TrimSpace(parts[0])
	shelf = strings.TrimSpace(parts[len(parts)-1])
	return aisle, shelf
}

func loadIntervals(db *sql.DB) (weekly map[int64][][4]int, archive map[int64][][3]int, firstSeen map[int64]string, err error) {
	weekly = make(map[int64][][4]int, 38000)
	archive = make(map[int64][][3]int, 3000)
	firstSeen = make(map[int64]string, 38000)

	// Load ahprijsindex_full first (clean weekly regular shelf prices).
	rows, err := db.Query(`
		SELECT source, sku, valid_from, valid_until, price_cents
		FROM external_price_intervals
		WHERE source IN ('ahprijsindex_full', 'checkjebon', 'wayback_ah', 'commoncrawl_ah')
		  AND price_cents > 0
		ORDER BY sku ASC, valid_from ASC
	`)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("load intervals: %w", err)
	}
	defer rows.Close()

	hasAhp := make(map[int64]bool, 38000)
	cbTemp := make(map[int64][][4]int, 16000)

	for rows.Next() {
		var src, vf, vu string
		var sku int64
		var cents int
		if err := rows.Scan(&src, &sku, &vf, &vu, &cents); err != nil {
			return nil, nil, nil, err
		}
		if cur, ok := firstSeen[sku]; !ok || vf < cur {
			firstSeen[sku] = vf
		}
		d0, ok0 := dayFromISO(vf)
		d1, ok1 := dayFromISO(vu)
		if !ok0 {
			continue
		}
		if !ok1 || d1 < d0 {
			d1 = d0
		}
		switch src {
		case "ahprijsindex_full":
			hasAhp[sku] = true
			weekly[sku] = appendMerged(weekly[sku], d0, d1, cents)
		case "checkjebon":
			cbTemp[sku] = appendMerged(cbTemp[sku], d0, d1, cents)
		case "wayback_ah":
			archive[sku] = append(archive[sku], [3]int{d0, cents, 0})
		case "commoncrawl_ah":
			archive[sku] = append(archive[sku], [3]int{d0, cents, 1})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, nil, nil, err
	}
	for sku, ivs := range cbTemp {
		if !hasAhp[sku] {
			weekly[sku] = ivs
		}
	}
	for sku, arch := range archive {
		sort.Slice(arch, func(i, j int) bool { return arch[i][0] < arch[j][0] })
		archive[sku] = arch
	}
	return weekly, archive, firstSeen, nil
}

func appendMerged(list [][4]int, d0, d1, cents int) [][4]int {
	if n := len(list); n > 0 && list[n-1][2] == cents && d0 <= list[n-1][1]+8 {
		if d1 > list[n-1][1] {
			list[n-1][1] = d1
		}
		return list
	}
	return append(list, [4]int{d0, d1, cents, cents})
}

func loadRawSizeChanges(db *sql.DB) ([]rawSizeRow, error) {
	rows, err := db.Query(`
		SELECT source, sku, changed_date, old_size, new_size, price_at_change_cents
		FROM external_size_changes
		WHERE source IN ('ahprijsindex_full', 'checkjebon')
		ORDER BY sku ASC, changed_date ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []rawSizeRow
	for rows.Next() {
		var r rawSizeRow
		if err := rows.Scan(&r.Source, &r.SKU, &r.ChangedDate, &r.OldSize, &r.NewSize, &r.PriceAtChangeCents); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func loadRecentOffers(db *sql.DB, sinceISO string) (map[int64][][3]int, error) {
	rows, err := db.Query(`
		SELECT sku, valid_from, valid_until, price_cents
		FROM external_offers
		WHERE source = 'ahprijsindex_discounts' AND sku > 0 AND valid_until >= ?
		ORDER BY sku ASC, valid_from ASC
	`, sinceISO)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[int64][][3]int, 16000)
	for rows.Next() {
		var sku int64
		var vf, vu string
		var cents int
		if err := rows.Scan(&sku, &vf, &vu, &cents); err != nil {
			return nil, err
		}
		d0, ok0 := dayFromISO(vf)
		d1, ok1 := dayFromISO(vu)
		if !ok0 || !ok1 {
			continue
		}
		out[sku] = append(out[sku], [3]int{d0, d1, cents})
	}
	return out, rows.Err()
}

func loadCPI(db *sql.DB) ([]CPIMonth, error) {
	rows, err := db.Query(`
		SELECT month, index_value, COALESCE(yoy_pct, 0)
		FROM external_cpi_monthly
		WHERE table_id = '86141NED' AND category_code = 'CPI011000'
		ORDER BY month ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CPIMonth
	for rows.Next() {
		var c CPIMonth
		if err := rows.Scan(&c.Month, &c.Index, &c.YoY); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func computeShelves(items []CatalogItem) map[string][]int64 {
	type grpKey struct{ cat, ub string }
	groups := make(map[grpKey][]int)
	for i := range items {
		if items[i].Category == "" || items[i].GrossUnitEur <= 0 || items[i].UnitBasis == "" {
			continue
		}
		k := grpKey{items[i].Category, items[i].UnitBasis}
		groups[k] = append(groups[k], i)
	}

	shelves := make(map[string][]int64, len(groups))
	for k, idxs := range groups {
		sort.Slice(idxs, func(a, b int) bool {
			return items[idxs[a]].GrossUnitEur < items[idxs[b]].GrossUnitEur
		})
		floor := items[idxs[0]].GrossUnitEur
		for rank, idx := range idxs {
			items[idx].ShelfRank = rank + 1
			items[idx].ShelfCount = len(idxs)
			items[idx].ShelfFloorEur = floor
			if floor > 0 {
				items[idx].ShelfFloorRatio = round2(items[idx].GrossUnitEur / floor)
			}
		}
		// Key strictly by category|unit_basis so kg, L, and pc items never mix on the same shelf ladder.
		skus := make([]int64, 0, len(idxs))
		for _, idx := range idxs {
			skus = append(skus, items[idx].SKU)
		}
		shelves[k.cat+"|"+k.ub] = skus
	}
	return shelves
}

func writeJSON(path string, v any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return os.WriteFile(path, b, 0o644)
}

// --- Personal 310-shop reconciliation (strictly local, never written to public repo) ---

type posAmount struct {
	Amount float64 `json:"amount"`
}

type posExport struct {
	Details []struct {
		ID       string  `json:"id"`
		DateTime string  `json:"dateTime"`
		Total    float64 `json:"total"`
		Products []struct {
			ID       int       `json:"id"`
			Name     string    `json:"name"`
			Quantity float64   `json:"quantity"`
			Amount   posAmount `json:"amount"`
		} `json:"products"`
		Discounts []struct {
			Name   string    `json:"name"`
			Amount posAmount `json:"amount"`
		} `json:"discounts"`
	} `json:"details"`
	PosToSku map[string]int64 `json:"posToSku"`
}

func normTitle(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.ReplaceAll(s, "hoemoes", "hummus")
	s = strings.Join(strings.Fields(s), " ")
	return s
}

type purchaseAcc struct {
	sku         int64
	title       string
	units1y     float64
	shops1y     map[string]bool
	units2y     float64
	shops2y     map[string]bool
	totalUnits  float64
	totalShops  map[string]bool
	lastDay     int
	lastPaidC   int
	purchases   []PurchaseDot
	byYear      map[int][]int     // year -> unit paid cents
	unitsByYear map[int]float64   // year -> total units bought
}

func buildPersonalBundle(
	db *sql.DB,
	opts Options,
	todayISO string,
	todayDay int,
	bySKU map[int64]*CatalogItem,
	weeklyBySKU map[int64][][4]int,
	archiveBySKU map[int64][][3]int,
	offersBySKU map[int64][][3]int,
	cleanSizes map[int64][]SizeEvent,
	shelves map[string][]int64,
) (*PersonalBundle, error) {
	// Build title -> []sku index from BOTH live products and historical external_price_intervals.
	titleToSKUs := make(map[string][]int64, 40000)
	addTitle := func(title string, sku int64) {
		nt := normTitle(title)
		if nt == "" || sku <= 0 {
			return
		}
		for _, prev := range titleToSKUs[nt] {
			if prev == sku {
				return
			}
		}
		titleToSKUs[nt] = append(titleToSKUs[nt], sku)
	}
	for sku, it := range bySKU {
		addTitle(it.Title, sku)
	}
	histRows, err := db.Query(`SELECT DISTINCT sku, title FROM external_price_intervals WHERE title IS NOT NULL AND title != ''`)
	if err == nil {
		for histRows.Next() {
			var sku int64
			var title string
			if histRows.Scan(&sku, &title) == nil {
				addTitle(title, sku)
			}
		}
		histRows.Close()
	}

	// Historical price lookup at a specific day (archive + weekly) for homonym disambiguation.
	priceNearDay := func(sku int64, day int) int {
		if rawC, _, ok := intervalAt(weeklyBySKU[sku], day); ok {
			return rawC
		}
		// Check pre-2022 archive anchors (wayback/commoncrawl) first before falling back to 2022/live!
		bestC, bestDist := 0, 99999
		for _, a := range archiveBySKU[sku] {
			dist := a[0] - day
			if dist < 0 {
				dist = -dist
			}
			if dist < bestDist {
				bestDist = dist
				bestC = a[1]
			}
		}
		if bestC > 0 && bestDist <= 550 {
			return bestC
		}
		// Fallback to earliest 2022 price (far closer to 2020-21 than 2026 live!).
		if ivs := weeklyBySKU[sku]; len(ivs) > 0 {
			return ivs[0][2]
		}
		if it, ok := bySKU[sku]; ok {
			return it.RegularCents
		}
		return 0
	}

	resolveTitle := func(title string, day, unitCents int) int64 {
		nt := normTitle(title)
		cands := titleToSKUs[nt]
		if len(cands) == 0 && nt == "ah bananen" {
			cands = titleToSKUs["ah bananen tros"]
		}
		if len(cands) == 1 {
			return cands[0]
		}
		if len(cands) > 1 {
			bestSKU := int64(0)
			bestDiff := 1e9
			for _, sku := range cands {
				pc := priceNearDay(sku, day)
				if pc <= 0 {
					continue
				}
				diff := math.Abs(float64(pc - unitCents))
				// Prefer live SKU on exact ties.
				if diff < bestDiff || (diff == bestDiff && bySKU[sku] != nil) {
					bestDiff = diff
					bestSKU = sku
				}
			}
			if bestSKU > 0 {
				return bestSKU
			}
			return cands[0]
		}
		return 0
	}

	byKey := make(map[string]*purchaseAcc)
	getAcc := func(sku int64, title string) *purchaseAcc {
		key := fmt.Sprintf("sku:%d", sku)
		if sku <= 0 {
			key = "raw:" + normTitle(title)
		}
		a := byKey[key]
		if a == nil {
			t := title
			if it, ok := bySKU[sku]; ok {
				t = it.Title
			}
			a = &purchaseAcc{
				sku:         sku,
				title:       t,
				shops1y:     make(map[string]bool),
				shops2y:     make(map[string]bool),
				totalShops:  make(map[string]bool),
				byYear:      make(map[int][]int),
				unitsByYear: make(map[int]float64),
			}
			byKey[key] = a
		}
		return a
	}

	day1Y := todayDay - 365
	day2Y := todayDay - 730
	delOrders := make(map[string]bool)
	confOrders := make(map[string]bool)
	posOrders := make(map[string]bool)
	orderIndex := make(map[string]int)
	getOrderIdx := func(id string) int {
		if idx, ok := orderIndex[id]; ok {
			return idx
		}
		idx := len(orderIndex) + 1
		orderIndex[id] = idx
		return idx
	}
	yearGross := make(map[int]float64)
	yearBonus := make(map[int]float64)
	yearShops := make(map[int]map[string]bool)
	addYearShop := func(yr int, id string) {
		if yearShops[yr] == nil {
			yearShops[yr] = make(map[string]bool)
		}
		yearShops[yr][id] = true
	}

	// Read orders summary TSV for accurate delivery bonus totals.
	if opts.OrdersTSV != "" {
		if recs, err := readTSV(opts.OrdersTSV); err == nil {
			for _, r := range recs {
				if r["date"] > todayISO {
					continue
				}
				yr, _ := strconv.Atoi(r["date"][:4])
				sub, _ := strconv.ParseFloat(r["computed_subtotal"], 64)
				if ps, _ := strconv.ParseFloat(r["printed_subtotal"], 64); ps > 0 {
					sub = ps
				}
				bon, _ := strconv.ParseFloat(r["bonus_total"], 64)
				yearGross[yr] += sub
				yearBonus[yr] += bon
				addYearShop(yr, "del:"+r["order_number"])
			}
		}
	}

	// Read delivery lines TSV.
	if opts.LinesTSV != "" {
		recs, err := readTSV(opts.LinesTSV)
		if err != nil {
			return nil, fmt.Errorf("read lines tsv: %w", err)
		}
		for _, r := range recs {
			if r["date"] > todayISO {
				continue // Exclude future unshipped confirmed orders from realized history.
			}
			d, ok := dayFromISO(r["date"])
			if !ok {
				continue
			}
			ordID := "del:" + r["order_number"]
			if r["status"] == "confirmed" {
				confOrders[ordID] = true
			} else {
				delOrders[ordID] = true
			}
			qty, _ := strconv.ParseFloat(r["quantity"], 64)
			ucF, _ := strconv.ParseFloat(r["unit_price"], 64)
			uc := int(math.Round(ucF * 100))
			if qty <= 0 || uc <= 0 {
				continue
			}
			sku := resolveTitle(r["product"], d, uc)
			a := getAcc(sku, r["product"])
			a.totalUnits += qty
			a.totalShops[ordID] = true
			if d >= day1Y {
				a.units1y += qty
				a.shops1y[ordID] = true
			}
			if d >= day2Y {
				a.units2y += qty
				a.shops2y[ordID] = true
			}
			if d >= a.lastDay {
				a.lastDay = d
				a.lastPaidC = uc
			}
			a.purchases = append(a.purchases, PurchaseDot{Day: d, Qty: qty, PaidC: uc, Channel: "del", Ord: getOrderIdx(ordID)})
			yr, _ := strconv.Atoi(r["date"][:4])
			a.byYear[yr] = append(a.byYear[yr], uc)
			a.unitsByYear[yr] += qty
		}
	}

	// Read in-store POS kassabonnen JSON.
	if opts.POSReceiptsJSON != "" {
		raw, err := os.ReadFile(opts.POSReceiptsJSON)
		if err != nil {
			return nil, fmt.Errorf("read pos json: %w", err)
		}
		var pos posExport
		if err := json.Unmarshal(raw, &pos); err != nil {
			return nil, fmt.Errorf("decode pos json: %w", err)
		}
		for _, det := range pos.Details {
			if len(det.DateTime) < 10 || det.DateTime[:10] > todayISO {
				continue
			}
			d, ok := dayFromISO(det.DateTime[:10])
			if !ok {
				continue
			}
			yr, _ := strconv.Atoi(det.DateTime[:4])
			txID := "pos:" + det.ID
			posOrders[txID] = true
			addYearShop(yr, txID)
			for _, disc := range det.Discounts {
				yearBonus[yr] += math.Abs(disc.Amount.Amount)
			}
			for _, pl := range det.Products {
				amtF := pl.Amount.Amount
				if amtF <= 0 {
					continue
				}
				yearGross[yr] += amtF
				qtyF := pl.Quantity
				if qtyF <= 0 {
					qtyF = 1
				}
				sku := pos.PosToSku[strconv.Itoa(pl.ID)]
				if sku <= 0 {
					sku = 0
				}
				// Weighted POS lines vs integer packs.
				uc := int(math.Round((amtF / qtyF) * 100))
				if qtyF != math.Floor(qtyF) && bySKU[sku] != nil && bySKU[sku].RegularCents > 0 {
					qtyF = round2((amtF * 100.0) / float64(bySKU[sku].RegularCents))
					uc = bySKU[sku].RegularCents
				}
				a := getAcc(sku, pl.Name)
				a.totalUnits += qtyF
				a.totalShops[txID] = true
				if d >= day1Y {
					a.units1y += qtyF
					a.shops1y[txID] = true
				}
				if d >= day2Y {
					a.units2y += qtyF
					a.shops2y[txID] = true
				}
				if d >= a.lastDay {
					a.lastDay = d
					a.lastPaidC = uc
				}
				a.purchases = append(a.purchases, PurchaseDot{Day: d, Qty: round2(qtyF), PaidC: uc, Channel: "pos", Ord: getOrderIdx(txID)})
				a.byYear[yr] = append(a.byYear[yr], uc)
				a.unitsByYear[yr] += qtyF
			}
		}
	}

	// Optional household staple register (products.tsv: product_id, store, name, need_id, ...) for SKU-switch notes.
	skuToNeed := make(map[int64]string)
	if opts.ProductsTSV != "" {
		if recs, err := readTSV(opts.ProductsTSV); err == nil {
			for _, r := range recs {
				need := strings.TrimSpace(r["need_id"])
				if need == "" {
					need = strings.TrimSpace(r["need"])
				}
				if need == "" {
					continue
				}
				idStr := strings.TrimPrefix(strings.TrimSpace(r["sku"]), "wi")
				if idStr == "" {
					idStr = strings.TrimPrefix(strings.TrimSpace(r["ah_sku"]), "wi")
				}
				if sku, err := strconv.ParseInt(idStr, 10, 64); err == nil && sku > 0 {
					skuToNeed[sku] = need
					continue
				}
				if name := strings.TrimSpace(r["name"]); name != "" {
					for _, sku := range titleToSKUs[normTitle(name)] {
						skuToNeed[sku] = need
					}
				}
			}
		}
	}

	// Load discontinued / non-live catalog metadata for historical purchases so 2017-2025 views include all bought items.
	extraBySKU := make(map[int64]CatalogItem)
	discRows, err := db.Query(`
		SELECT sku, title, COALESCE(brand,''), COALESCE(category,''), COALESCE(sales_unit_size,''),
		       price_now_cents, price_was_cents, COALESCE(primary_image_id,'')
		FROM product_current
		WHERE active = 0 OR channel_state NOT IN ('ORDERABLE_ONLINE', 'IN_STORE_ONLY')
	`)
	if err == nil {
		for discRows.Next() {
			var sku int64
			var title, brand, cat, pk, imgID string
			var nowC, wasC int
			if discRows.Scan(&sku, &title, &brand, &cat, &pk, &nowC, &wasC, &imgID) == nil {
				regC := wasC
				if regC <= 0 {
					regC = nowC
				}
				gq, ub, gu := ComputeGrossUnitEur(regC, pk)
				aisle, shelf := splitCategory(cat)
				extraBySKU[sku] = CatalogItem{
					SKU: sku, Title: title, Brand: brand, Category: cat, Aisle: aisle, Shelf: shelf,
					Pack: pk, GrossQty: gq, UnitBasis: ub, RegularCents: regC, GrossUnitEur: gu, ImageID: imgID,
				}
			}
		}
		discRows.Close()
	}

	// Build personal entries and compute window summaries strictly on matched active staples.
	t1Y := todayDay - 365
	t22, _ := dayFromISO("2022-09-01")
	t20Start, _ := dayFromISO("2019-06-01")
	t20End, _ := dayFromISO("2020-12-31")

	var entries []PersonalEntry
	var extraItems []CatalogItem
	extraAdded := make(map[int64]bool)
	var w1Now, w1Then, w1TotalSpend float64
	var w22Now, w22Then, w22TotalSpend float64
	var w20Now, w20Then, w20TotalSpend float64
	w1Matched, w22Matched, w20Matched, activeCnt, formerCnt := 0, 0, 0, 0, 0

	for _, a := range byKey {
		it := bySKU[a.sku]
		nowC := 0
		if it != nil {
			nowC = it.RegularCents
		}
		u1 := round2(a.units1y)
		active := u1 > 0 && it != nil && nowC > 0
		former := !active && a.totalUnits >= 1
		if !active && !former {
			continue
		}
		if it == nil && a.sku > 0 && !extraAdded[a.sku] {
			extraAdded[a.sku] = true
			if ex, ok := extraBySKU[a.sku]; ok {
				extraItems = append(extraItems, ex)
			} else {
				// Fallback minimal metadata for pre-2022 discontinued SKUs not in product_current.
				lastC := a.lastPaidC
				if ivs := weeklyBySKU[a.sku]; len(ivs) > 0 {
					lastC = ivs[len(ivs)-1][2]
				}
				extraItems = append(extraItems, CatalogItem{
					SKU: a.sku, Title: a.title, RegularCents: lastC,
				})
			}
		}
		if active {
			activeCnt++
			w1TotalSpend += u1 * float64(nowC) / 100.0
			w22TotalSpend += u1 * float64(nowC) / 100.0
			w20TotalSpend += u1 * float64(nowC) / 100.0
		} else {
			formerCnt++
		}

		// Filter pre-2022 title-collision outlier dots (>2.2x or <0.42x earliest verified shelf price).
		refC := 0
		if ivs := weeklyBySKU[a.sku]; len(ivs) > 0 {
			refC = ivs[0][2]
		}
		var cleanPurchases []PurchaseDot
		for _, p := range a.purchases {
			if p.Day < t22 && refC > 0 && p.PaidC > 0 {
				r := float64(p.PaidC) / float64(refC)
				if r > 2.2 || r < 0.42 {
					continue
				}
			}
			cleanPurchases = append(cleanPurchases, p)
		}
		sort.Slice(cleanPurchases, func(i, j int) bool { return cleanPurchases[i].Day < cleanPurchases[j].Day })
		e := PersonalEntry{
			SKU:         a.sku,
			Title:       a.title,
			Need:        skuToNeed[a.sku],
			Active:      active,
			Former:      former,
			Units1Y:     u1,
			Shops1Y:     len(a.shops1y),
			Units2Y:     round2(a.units2y),
			Shops2Y:     len(a.shops2y),
			TotalUnits:  round2(a.totalUnits),
			TotalShops:  len(a.totalShops),
			AnnualSpend: round2(u1 * float64(nowC) / 100.0),
			LastBought:  isoFromDay(a.lastDay),
			LastPaidC:   a.lastPaidC,
			Purchases:   cleanPurchases,
			Intervals:   weeklyBySKU[a.sku],
			Archive:     archiveBySKU[a.sku],
			Offers:      offersBySKU[a.sku],
			SizeChanges: cleanSizes[a.sku],
		}

		if active {
			if _, adj1, ok := intervalAt(weeklyBySKU[a.sku], t1Y); ok && adj1 > 0 {
				e.Then1YCents = adj1
				imp := round2(u1 * float64(nowC-adj1) / 100.0)
				pct := round2((float64(nowC-adj1) / float64(adj1)) * 100.0)
				e.Impact1YEur = &imp
				e.Pct1Y = &pct
				w1Now += u1 * float64(nowC) / 100.0
				w1Then += u1 * float64(adj1) / 100.0
				w1Matched++
			}
			if _, adj22, ok := intervalAt(weeklyBySKU[a.sku], t22); ok && adj22 > 0 {
				e.Then22Cents = adj22
				imp := round2(u1 * float64(nowC-adj22) / 100.0)
				pct := round2((float64(nowC-adj22) / float64(adj22)) * 100.0)
				e.Impact22Eur = &imp
				e.Pct22 = &pct
				w22Now += u1 * float64(nowC) / 100.0
				w22Then += u1 * float64(adj22) / 100.0
				w22Matched++
			}
			// 2020 baseline: prefer 2020 receipt median, else Wayback/CommonCrawl 2019-2020 anchor (size-adjusted).
			p20 := medianInt(a.byYear[2020])
			if p20 == 0 {
				bestDist := 99999
				t20Mid, _ := dayFromISO("2020-07-01")
				for _, arch := range archiveBySKU[a.sku] {
					if arch[0] >= t20Start && arch[0] <= t20End {
						dist := arch[0] - t20Mid
						if dist < 0 {
							dist = -dist
						}
						if dist < bestDist {
							bestDist = dist
							p20 = arch[1]
						}
					}
				}
			}
			if p20 > 0 {
				// Apply any post-2020 size adjustments so 2020 comparison is per-kg honest.
				mult := 1.0
				for _, ch := range cleanSizes[a.sku] {
					if ch.Day > t20End && ch.OldQty > 0 && ch.NewQty > 0 {
						mult *= ch.NewQty / ch.OldQty
					}
				}
				adj20 := int(math.Round(float64(p20) * mult))
				if adj20 > 0 && float64(nowC)/float64(adj20) <= 3.5 && float64(nowC)/float64(adj20) >= 0.25 {
					e.Then20Cents = adj20
					imp := round2(u1 * float64(nowC-adj20) / 100.0)
					pct := round2((float64(nowC-adj20) / float64(adj20)) * 100.0)
					e.Impact20Eur = &imp
					e.Pct20 = &pct
					w20Now += u1 * float64(nowC) / 100.0
					w20Then += u1 * float64(adj20) / 100.0
					w20Matched++
				}
			}
		}

		entries = append(entries, e)
	}

	// Default sort: Active staples first by AnnualSpend DESC, then Former by TotalUnits DESC.
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].Active != entries[j].Active {
			return entries[i].Active
		}
		if entries[i].Active {
			if entries[i].AnnualSpend != entries[j].AnnualSpend {
				return entries[i].AnnualSpend > entries[j].AnnualSpend
			}
			return entries[i].Units1Y > entries[j].Units1Y
		}
		return entries[i].TotalUnits > entries[j].TotalUnits
	})

	// Compute unit-spend-weighted year-by-year regular price deltas (2021..2026).
	// For 2023..2026, prefer regular content-adjusted shelf prices at mid-year (Oct/Nov for 2026) so Bonus promos don't distort YoY.
	shelfAtYear := func(sku int64, yr int) int {
		ivs := weeklyBySKU[sku]
		if len(ivs) == 0 {
			return 0
		}
		iso := fmt.Sprintf("%d-07-01", yr)
		if yr == 2022 {
			iso = "2022-09-15"
		} else if yr == 2026 {
			iso = todayISO
		}
		d, ok := dayFromISO(iso)
		if !ok {
			return 0
		}
		_, adjC, found := intervalAt(ivs, d)
		if found && adjC > 0 {
			return adjC
		}
		return 0
	}

	var yoy []YoYDelta
	for yr := 2021; yr <= 2026; yr++ {
		var sumPrev, sumCurr float64
		matched := 0
		for _, a := range byKey {
			if a.sku <= 0 {
				continue
			}
			uYr := a.unitsByYear[yr]
			if uYr <= 0 {
				continue
			}
			var p0, p1 int
			if yr >= 2023 {
				p0 = shelfAtYear(a.sku, yr-1)
				p1 = shelfAtYear(a.sku, yr)
			}
			if p0 <= 0 || p1 <= 0 {
				p0 = medianInt(a.byYear[yr-1])
				p1 = medianInt(a.byYear[yr])
			}
			if p0 <= 0 || p1 <= 0 {
				continue
			}
			ratio := float64(p1) / float64(p0)
			if ratio > 2.5 || ratio < 0.4 {
				continue
			}
			sumPrev += uYr * float64(p0)
			sumCurr += uYr * float64(p1)
			matched++
		}
		pct := 0.0
		if sumPrev > 0 {
			pct = round2(((sumCurr - sumPrev) / sumPrev) * 100.0)
		}
		yoy = append(yoy, YoYDelta{
			Year:       yr,
			YoYPct:     pct,
			MatchedSKU: matched,
			Shops:      len(yearShops[yr]),
			GrossEur:   round2(yearGross[yr]),
			BonusEur:   round2(yearBonus[yr]),
		})
	}

	// Detect notable SKU switches within the same household need (2025 -> 2026).
	switches := detectSwitches(byKey, bySKU, skuToNeed, todayDay)

	mkWin := func(key, startISO string, nowE, thenE, totSpend float64, matched, total int) WindowSummary {
		pct := 0.0
		if thenE > 0 {
			pct = round2(((nowE - thenE) / thenE) * 100.0)
		}
		cov := 0.0
		if totSpend > 0 {
			cov = round2((nowE / totSpend) * 100.0)
		}
		return WindowSummary{
			Key: key, StartISO: startISO, EndISO: todayISO,
			NowEur: round2(nowE), ThenEur: round2(thenE),
			DeltaEur: round2(nowE - thenE), DeltaPct: pct,
			MatchedSKU: matched, TotalSKU: total, SpendCov: cov,
		}
	}

	return &PersonalBundle{
		GeneratedAt:    time.Now().UTC().Format(time.RFC3339),
		Today:          todayISO,
		Epoch:          epochISO,
		DeliveryShops:  len(delOrders),
		StoreShops:     len(posOrders),
		ConfirmedShops: len(confOrders),
		ActiveCount:    activeCnt,
		FormerCount:    formerCnt,
		Windows: map[string]WindowSummary{
			"1y":   mkWin("1y", isoFromDay(t1Y), w1Now, w1Then, w1TotalSpend, w1Matched, activeCnt),
			"2022": mkWin("2022", "2022-09-01", w22Now, w22Then, w22TotalSpend, w22Matched, activeCnt),
			"2020": mkWin("2020", "2020-07-01", w20Now, w20Then, w20TotalSpend, w20Matched, activeCnt),
		},
		YoY:        yoy,
		Switches:   switches,
		Entries:    entries,
		ExtraItems: extraItems,
	}, nil
}

func detectSwitches(byKey map[string]*purchaseAcc, bySKU map[int64]*CatalogItem, skuToNeed map[int64]string, todayDay int) []SwitchNote {
	// Look for needs where one SKU dominated in 2025 (prev 365-730d) and another dominated in 2026 (last 365d).
	type needSKU struct {
		sku  int64
		uOld float64
		uNew float64
	}
	byNeed := make(map[string][]needSKU)
	d1 := todayDay - 365
	d2 := todayDay - 730
	for _, a := range byKey {
		if a.sku <= 0 {
			continue
		}
		need := skuToNeed[a.sku]
		if need == "" {
			continue
		}
		var uOld, uNew float64
		for _, p := range a.purchases {
			if p.Day >= d1 {
				uNew += p.Qty
			} else if p.Day >= d2 {
				uOld += p.Qty
			}
		}
		if uOld >= 4 || uNew >= 4 {
			byNeed[need] = append(byNeed[need], needSKU{sku: a.sku, uOld: uOld, uNew: uNew})
		}
	}
	var out []SwitchNote
	for need, list := range byNeed {
		if len(list) < 2 {
			continue
		}
		var prevBest, currBest needSKU
		for _, x := range list {
			if x.uOld > prevBest.uOld {
				prevBest = x
			}
			if x.uNew > currBest.uNew {
				currBest = x
			}
		}
		if prevBest.sku == 0 || currBest.sku == 0 || prevBest.sku == currBest.sku {
			continue
		}
		if prevBest.uOld < 5 || currBest.uNew < 5 {
			continue
		}
		itFrom, itTo := bySKU[prevBest.sku], bySKU[currBest.sku]
		if itFrom == nil || itTo == nil || itFrom.UnitBasis == "" || itFrom.UnitBasis != itTo.UnitBasis || itFrom.GrossUnitEur <= 0 {
			continue
		}
		pct := round2(((itTo.GrossUnitEur - itFrom.GrossUnitEur) / itFrom.GrossUnitEur) * 100.0)
		if math.Abs(pct) < 5 {
			continue
		}
		out = append(out, SwitchNote{
			Need: need, FromSKU: itFrom.SKU, FromName: itFrom.Title, FromUnit: round2(itFrom.GrossUnitEur),
			ToSKU: itTo.SKU, ToName: itTo.Title, ToUnit: round2(itTo.GrossUnitEur),
			DeltaPct: pct, Unit: itFrom.UnitBasis,
		})
	}
	sort.Slice(out, func(i, j int) bool { return math.Abs(out[i].DeltaPct) > math.Abs(out[j].DeltaPct) })
	return out
}

func medianInt(vals []int) int {
	if len(vals) == 0 {
		return 0
	}
	cp := append([]int(nil), vals...)
	sort.Ints(cp)
	return cp[len(cp)/2]
}

func readTSV(path string) ([]map[string]string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r := csv.NewReader(f)
	r.Comma = '\t'
	r.LazyQuotes = true
	r.FieldsPerRecord = -1
	rows, err := r.ReadAll()
	if err != nil || len(rows) < 2 {
		return nil, err
	}
	hdr := rows[0]
	var out []map[string]string
	for _, row := range rows[1:] {
		m := make(map[string]string, len(hdr))
		for i, k := range hdr {
			if i < len(row) {
				m[k] = row[i]
			}
		}
		out = append(out, m)
	}
	return out, nil
}
