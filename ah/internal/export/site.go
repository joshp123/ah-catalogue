package export

import (
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
	"github.com/joshp123/ah-catalogue/ah/internal/pack"
	"github.com/joshp123/ah-catalogue/ah/internal/store"
)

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

// Options configures the site JSON export. Personal inputs never reach PublicOut.
type Options struct {
	PublicOut       string
	PersonalOut     string
	LinesTSV        string
	POSReceiptsJSON string
	ProductsTSV     string
	Today           time.Time
}

type BonusNow struct {
	Label      string  `json:"label"`
	EffCents   int     `json:"eff_cents"`
	MinQty     int     `json:"min_qty"`
	EffUnitEur float64 `json:"eff_unit_eur,omitempty"`
}

type SizeEvent struct {
	Date        string  `json:"date"`
	Day         int     `json:"day"`
	OldSize     string  `json:"old_size"`
	NewSize     string  `json:"new_size"`
	OldQty      float64 `json:"old_qty"`
	NewQty      float64 `json:"new_qty"`
	UnitBasis   string  `json:"ub"`
	DeltaPct    float64 `json:"unit_delta_pct"` // 0 when either price below is unknown
	BeforeCents int     `json:"before_cents,omitempty"`
	AfterCents  int     `json:"after_cents,omitempty"`
}

type CatalogItem struct {
	SKU            int64       `json:"s"`
	Title          string      `json:"t"`
	Brand          string      `json:"b,omitempty"`
	Category       string      `json:"c"`
	Aisle          string      `json:"ai"`
	Shelf          string      `json:"sh"`
	Pack           string      `json:"pk"`
	GrossQty       float64     `json:"gq,omitempty"`
	UnitBasis      string      `json:"ub,omitempty"`
	RegularCents   int         `json:"now"`
	GrossUnitEur   float64     `json:"gu,omitempty"`
	DrainedUnitEur float64     `json:"du,omitempty"`
	ImageID        string      `json:"i,omitempty"`
	Bonus          *BonusNow   `json:"bn,omitempty"`
	ShelfRank      int         `json:"sr,omitempty"`
	ShelfCount     int         `json:"sc,omitempty"`
	ShelfFloorEur  float64     `json:"sf,omitempty"`
	IsNew          bool        `json:"nw,omitempty"`
	FirstSeen      string      `json:"fs,omitempty"`
	SizeChanges    []SizeEvent `json:"z,omitempty"`
	// r: [startDay, endDay, cents]
	Intervals [][3]int `json:"r,omitempty"`
	// a: [day, cents, srcCode] (0=wayback, 1=commoncrawl)
	Archive [][3]int `json:"a,omitempty"`
	// o: [startDay, endDay, effCents], for the last year only
	Offers [][3]int `json:"o,omitempty"`
}

type CPIMonth struct {
	Month string  `json:"m"`
	Index float64 `json:"i"`
	YoY   float64 `json:"yoy"`
}

type BasketSeed struct {
	SKU        int64   `json:"s"`
	UnitsPerYr float64 `json:"u"`
}

type PublicBundle struct {
	Today         string             `json:"today"`
	CPI           []CPIMonth         `json:"cpi"`
	DefaultBasket []BasketSeed       `json:"default_basket"`
	Items         []CatalogItem      `json:"items"`
	Shelves       map[string][]int64 `json:"shelves"`
}

type PurchaseDot struct {
	Day   int     `json:"d"`
	Qty   float64 `json:"q"`
	PaidC int     `json:"c"`
	Ord   int     `json:"o,omitempty"` // distinct shop/order index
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

type PersonalEntry struct {
	SKU         int64         `json:"s"`
	Purchases   []PurchaseDot `json:"p,omitempty"`
	Intervals   [][3]int      `json:"r,omitempty"`
	Archive     [][3]int      `json:"a,omitempty"`
	Offers      [][3]int      `json:"o,omitempty"`
	SizeChanges []SizeEvent   `json:"z,omitempty"`
}

type PersonalBundle struct {
	Switches   []SwitchNote    `json:"switches"`
	Entries    []PersonalEntry `json:"entries"`
	ExtraItems []CatalogItem   `json:"extra_items,omitempty"`
	Unmatched  int             `json:"-"` // receipt lines that match no product
}

// The example basket: everyday Dutch staples, none of them personal data.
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
		deltaPct := 0.0
		if beforeC > 0 && afterC > 0 {
			oldUnit := float64(beforeC) / op.NetQuantity
			newUnit := float64(afterC) / np.NetQuantity
			deltaPct = round2(((newUnit - oldUnit) / oldUnit) * 100.0)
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
		// Two sources report the same change some weeks apart, and AH sometimes undoes one. Drop the
		// repeats first: a repeated undo would otherwise be left without the change it undoes.
		var once, clean []SizeEvent
		for _, e := range evs {
			if n := len(once); n > 0 && e.Day-once[n-1].Day <= 150 &&
				sameQty(e.OldQty, once[n-1].OldQty) && sameQty(e.NewQty, once[n-1].NewQty) {
				continue
			}
			once = append(once, e)
		}
		for _, e := range once {
			if n := len(clean); n > 0 && e.Day-clean[n-1].Day <= 150 &&
				sameQty(e.OldQty, clean[n-1].NewQty) && sameQty(e.NewQty, clean[n-1].OldQty) {
				clean = clean[:n-1]
				continue
			}
			clean = append(clean, e)
		}
		if len(clean) > 0 {
			out[sku] = clean
		}
	}
	return out
}

func sameQty(a, b float64) bool { return math.Abs(a-b) < 1e-5 }

type rawSizeRow struct {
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

// intervalAt returns the price in cents on a day, or 0 when it isn't known.
func intervalAt(ivs [][3]int, day int) int {
	idx := -1
	for i := range ivs {
		if ivs[i][0] <= day {
			idx = i
		} else {
			break
		}
	}
	if idx < 0 {
		return 0
	}
	iv := ivs[idx]
	if day <= iv[1] ||
		idx+1 < len(ivs) && ivs[idx+1][0]-iv[1] <= 60 ||
		idx == len(ivs)-1 && day-iv[1] <= 21 {
		return iv[2]
	}
	return 0
}

const (
	maxScanAge = 36 * time.Hour
	newForDays = 60
)

// ExportSite builds the public bundle and, when PersonalOut is set, the private one.
func ExportSite(st *store.Store, opts Options) (*PublicBundle, *PersonalBundle, error) {
	todayISO := opts.Today.Format("2006-01-02")
	todayDay, _ := dayFromISO(todayISO)
	db := st.DB

	// The bundle says its prices are today's. When the nightly sync has stopped, keep the previous
	// export, so that its age shows.
	var lastScan sql.NullString
	if err := db.QueryRow(`SELECT MAX(finished_at) FROM finish WHERE outcome = 'accepted'`).Scan(&lastScan); err != nil {
		return nil, nil, fmt.Errorf("find last scan: %w", err)
	}
	scannedAt, err := time.Parse(time.RFC3339, lastScan.String)
	if err != nil {
		return nil, nil, fmt.Errorf("no complete sync in this database: %w", err)
	}
	if age := opts.Today.Sub(scannedAt); age > maxScanAge {
		return nil, nil, fmt.Errorf("the last complete sync was %s, %.0f hours ago", lastScan.String, age.Hours())
	}

	items, bySKU, err := loadLiveCatalog(db, todayISO)
	if err != nil {
		return nil, nil, err
	}
	if err := st.UpdateHistory(); err != nil {
		return nil, nil, fmt.Errorf("update price history: %w", err)
	}
	hist, err := loadHistory(db, todayDay)
	if err != nil {
		return nil, nil, err
	}
	sizes := CleanSizeChanges(hist.sizes, func(sku int64, day int) int { return intervalAt(hist.prices[sku], day) })

	// Filter pack-verified archive anchors (reject recycled SKU jumps >3.5x or <0.25x 2022 price).
	for sku, arch := range hist.archive {
		refC := 0
		if ivs := hist.prices[sku]; len(ivs) > 0 {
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
		hist.archive[sku] = kept
	}

	cpi, err := loadCPI(db)
	if err != nil {
		return nil, nil, err
	}
	shelves := computeShelves(items)

	nonFoodNewAisles := map[string]bool{
		"Koken, tafelen, vrije tijd": true,
		"Huisdier":                   true,
		"Drogisterij":                true,
		"Baby en kind":               true,
	}
	newSince := isoFromDay(todayDay - newForDays)

	var basket []BasketSeed
	inBasket := make(map[int64]bool)
	for _, seed := range defaultDutchStaples {
		if bySKU[seed.SKU] != nil {
			basket = append(basket, seed)
			inBasket[seed.SKU] = true
		}
	}
	for i := range items {
		it := &items[i]
		it.SizeChanges = sizes[it.SKU]
		it.FirstSeen = hist.firstSeen[it.SKU]
		it.IsNew = it.FirstSeen >= newSince && !nonFoodNewAisles[it.Aisle]
		it.Intervals = hist.prices[it.SKU]
		if inBasket[it.SKU] || it.IsNew || len(it.SizeChanges) > 0 { // For every product they would dwarf the rest of the file.
			it.Archive = hist.archive[it.SKU]
			it.Offers = hist.offers[it.SKU]
		}
	}

	pub := &PublicBundle{Today: todayISO, CPI: cpi, DefaultBasket: basket, Items: items, Shelves: shelves}
	var pers *PersonalBundle
	if opts.PersonalOut != "" {
		pers, err = buildPersonalBundle(db, opts, todayISO, todayDay, bySKU, hist, sizes)
		if err != nil {
			return nil, nil, err
		}
		if err := writeJSON(opts.PersonalOut, pers); err != nil {
			return nil, nil, err
		}
	}
	if opts.PublicOut != "" {
		if err := writeJSON(opts.PublicOut, pub); err != nil {
			return nil, nil, err
		}
	}
	return pub, pers, nil
}

func loadLiveCatalog(db *sql.DB, todayISO string) ([]CatalogItem, map[int64]*CatalogItem, error) {
	rows, err := db.Query(`
		SELECT
			sku, title, COALESCE(brand,''), COALESCE(category,''), COALESCE(sales_unit_size,''),
			price_now_cents, price_was_cents,
			COALESCE(drained_quantity, 0), COALESCE(primary_image_id,''),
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
		var title, brand, cat, pk, imgID, discDesc, promoElig, bStart, bEnd string
		var nowC, wasC, minQty, effC int
		var drainedQty float64
		if err := rows.Scan(&sku, &title, &brand, &cat, &pk, &nowC, &wasC, &drainedQty,
			&imgID, &discDesc, &promoElig, &minQty, &effC, &bStart, &bEnd); err != nil {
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
	return strings.TrimSpace(parts[0]), strings.TrimSpace(parts[len(parts)-1])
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

// The personal basket, written only to PersonalOut.

type posAmount struct {
	Amount float64 `json:"amount"`
}

type posExport struct {
	Details []struct {
		ID       string `json:"id"`
		DateTime string `json:"dateTime"`
		Products []struct {
			ID       int       `json:"id"`
			Name     string    `json:"name"`
			Quantity float64   `json:"quantity"`
			Amount   posAmount `json:"amount"`
		} `json:"products"`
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
	title     string
	lastDay   int
	lastPaidC int
	purchases []PurchaseDot
}

func buildPersonalBundle(
	db *sql.DB,
	opts Options,
	todayISO string,
	todayDay int,
	bySKU map[int64]*CatalogItem,
	hist *history,
	sizes map[int64][]SizeEvent,
) (*PersonalBundle, error) {
	// Bought products that aren't on the site: discontinued, or from Gall & Gall or Etos.
	extraBySKU, err := loadOtherProducts(db, bySKU)
	if err != nil {
		return nil, err
	}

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
	for sku, it := range extraBySKU {
		addTitle(it.Title, sku)
	}
	titles, err := db.Query(`SELECT DISTINCT sku, title FROM external_price_intervals WHERE title IS NOT NULL AND title != ''`)
	if err != nil {
		return nil, fmt.Errorf("load historical titles: %w", err)
	}
	defer titles.Close()
	for titles.Next() {
		var sku int64
		var title string
		if err := titles.Scan(&sku, &title); err != nil {
			return nil, err
		}
		addTitle(title, sku)
	}
	if err := titles.Err(); err != nil {
		return nil, err
	}
	for _, skus := range titleToSKUs {
		slices.Sort(skus) // Two products can tie below; the same one must win every night.
	}

	// Historical price lookup at a specific day (archive + weekly) for homonym disambiguation.
	priceNearDay := func(sku int64, day int) int {
		if c := intervalAt(hist.prices[sku], day); c > 0 {
			return c
		}
		// Check pre-2022 archive anchors (wayback/commoncrawl) first before falling back to 2022/live!
		bestC, bestDist := 0, 99999
		for _, a := range hist.archive[sku] {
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
		if ivs := hist.prices[sku]; len(ivs) > 0 {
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
				if diff < bestDiff || (diff == bestDiff && bySKU[sku] != nil && bySKU[bestSKU] == nil) {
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

	bought := make(map[int64]*purchaseAcc)
	orderIndex := make(map[string]int)
	unmatched := 0
	add := func(sku int64, title, order string, day int, qty float64, cents int) {
		if sku <= 0 {
			unmatched++
			return
		}
		a := bought[sku]
		if a == nil {
			a = &purchaseAcc{title: title}
			bought[sku] = a
		}
		if orderIndex[order] == 0 {
			orderIndex[order] = len(orderIndex) + 1
		}
		if day >= a.lastDay {
			a.lastDay, a.lastPaidC = day, cents
		}
		a.purchases = append(a.purchases, PurchaseDot{Day: day, Qty: round2(qty), PaidC: cents, Ord: orderIndex[order]})
	}

	// Delivery lines, one TSV row each.
	if opts.LinesTSV != "" {
		recs, err := readTSV(opts.LinesTSV)
		if err != nil {
			return nil, fmt.Errorf("read lines tsv: %w", err)
		}
		for _, r := range recs {
			d, ok := dayFromISO(r["date"])
			if !ok || d > todayDay { // A future order hasn't been delivered yet.
				continue
			}
			qty, _ := strconv.ParseFloat(r["quantity"], 64)
			eur, _ := strconv.ParseFloat(r["unit_price"], 64)
			cents := int(math.Round(eur * 100))
			if qty <= 0 || cents <= 0 {
				continue
			}
			add(resolveTitle(r["product"], d, cents), r["product"], "del:"+r["order_number"], d, qty, cents)
		}
	}

	// In-store receipts.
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
			d, ok := dayFromISO(det.DateTime)
			if !ok || d > todayDay {
				continue
			}
			for _, pl := range det.Products {
				if pl.Amount.Amount <= 0 {
					continue
				}
				qty := pl.Quantity
				if qty <= 0 {
					qty = 1
				}
				sku := pos.PosToSku[strconv.Itoa(pl.ID)]
				cents := int(math.Round((pl.Amount.Amount / qty) * 100))
				// A fractional quantity is a weight: count it in packs, at the price of that day.
				if packC := priceNearDay(sku, d); qty != math.Floor(qty) && packC > 0 {
					qty = (pl.Amount.Amount * 100.0) / float64(packC)
					cents = packC
				}
				add(sku, pl.Name, "pos:"+det.ID, d, qty, cents)
			}
		}
	}

	// Optional household staple register (products.tsv: product_id, store, name, need_id, ...) for SKU-switch notes.
	skuToNeed := make(map[int64]string)
	if opts.ProductsTSV != "" {
		recs, err := readTSV(opts.ProductsTSV)
		if err != nil {
			return nil, fmt.Errorf("read products tsv: %w", err)
		}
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

	t22, _ := dayFromISO("2022-09-01")
	entries := make([]PersonalEntry, 0, len(bought))
	var extraItems []CatalogItem
	for _, sku := range slices.Sorted(maps.Keys(bought)) {
		a := bought[sku]
		if bySKU[sku] == nil {
			if ex, ok := extraBySKU[sku]; ok {
				extraItems = append(extraItems, ex)
			} else {
				lastC := a.lastPaidC
				if ivs := hist.prices[sku]; len(ivs) > 0 {
					lastC = ivs[len(ivs)-1][2]
				}
				extraItems = append(extraItems, CatalogItem{SKU: sku, Title: a.title, RegularCents: lastC})
			}
		}

		// Before 2022 a name can match another product: drop prices far from the first verified one.
		refC := 0
		if ivs := hist.prices[sku]; len(ivs) > 0 {
			refC = ivs[0][2]
		}
		var purchases []PurchaseDot
		for _, p := range a.purchases {
			if p.Day < t22 && refC > 0 {
				if r := float64(p.PaidC) / float64(refC); r > 2.2 || r < 0.42 {
					continue
				}
			}
			purchases = append(purchases, p)
		}
		sort.SliceStable(purchases, func(i, j int) bool { return purchases[i].Day < purchases[j].Day })
		entries = append(entries, PersonalEntry{
			SKU:         sku,
			Purchases:   purchases,
			Intervals:   hist.prices[sku],
			Archive:     hist.archive[sku],
			Offers:      hist.offers[sku],
			SizeChanges: sizes[sku],
		})
	}

	return &PersonalBundle{
		Switches:   detectSwitches(bought, bySKU, skuToNeed, todayDay),
		Entries:    entries,
		ExtraItems: extraItems,
		Unmatched:  unmatched,
	}, nil
}

// loadOtherProducts returns the catalogue rows that aren't in the public bundle.
func loadOtherProducts(db *sql.DB, bySKU map[int64]*CatalogItem) (map[int64]CatalogItem, error) {
	rows, err := db.Query(`
		SELECT sku, title, COALESCE(brand,''), COALESCE(category,''), COALESCE(sales_unit_size,''),
		       price_now_cents, price_was_cents, COALESCE(primary_image_id,'')
		FROM product_current
	`)
	if err != nil {
		return nil, fmt.Errorf("load other products: %w", err)
	}
	defer rows.Close()
	out := make(map[int64]CatalogItem)
	for rows.Next() {
		var it CatalogItem
		var nowC, wasC int
		if err := rows.Scan(&it.SKU, &it.Title, &it.Brand, &it.Category, &it.Pack, &nowC, &wasC, &it.ImageID); err != nil {
			return nil, err
		}
		if bySKU[it.SKU] != nil {
			continue
		}
		it.RegularCents = wasC
		if wasC <= 0 {
			it.RegularCents = nowC
		}
		it.GrossQty, it.UnitBasis, it.GrossUnitEur = ComputeGrossUnitEur(it.RegularCents, it.Pack)
		it.Aisle, it.Shelf = splitCategory(it.Category)
		out[it.SKU] = it
	}
	return out, rows.Err()
}

func detectSwitches(bought map[int64]*purchaseAcc, bySKU map[int64]*CatalogItem, skuToNeed map[int64]string, todayDay int) []SwitchNote {
	// Needs where one SKU dominated a year or two ago and another in the last year.
	type needSKU struct {
		sku  int64
		uOld float64
		uNew float64
	}
	byNeed := make(map[string][]needSKU)
	d1 := todayDay - 365
	d2 := todayDay - 730
	for _, sku := range slices.Sorted(maps.Keys(bought)) {
		a := bought[sku]
		need := skuToNeed[sku]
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
			byNeed[need] = append(byNeed[need], needSKU{sku: sku, uOld: uOld, uNew: uNew})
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
