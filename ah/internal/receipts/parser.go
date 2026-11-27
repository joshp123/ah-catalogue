package receipts

import (
	"database/sql"
	"encoding/csv"
	"fmt"
	"math"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"

	_ "modernc.org/sqlite"
)

// ParsedOrder represents one deduplicated Albert Heijn delivery order parsed from standard AH emails.
type ParsedOrder struct {
	OrderNumber      string
	DeliveryDate     string // YYYY-MM-DD
	EmailDate        string // YYYY-MM-DD
	EmailKind        string // delivery_slip | pakbon | order_confirm
	PrintedSubtotalC int    // printed Boodschappen / Subtotaal boodschappen in cents
	ComputedLinesC   int    // sum of parsed item line totals in cents
	BonusTotalC      int    // positive cents saved via Bonusvoordeel (includes Bonus, multi-buy, AH Premium, Personal Bonus)
	NetTotalC        int    // printed Totaal in cents (if present)
	Lines            []ParsedLine
	BonusLines       []ParsedBonusLine
}

// ParsedLine is one regular-price shelf item line from an AH order/delivery email.
type ParsedLine struct {
	OrderNumber string
	Date        string // YYYY-MM-DD
	Product     string
	Quantity    int
	UnitCents   int
	LineCents   int
	EmailKind   string
}

// ParsedBonusLine is one itemized Bonus / multi-buy / Premium / Personal Bonus discount line.
type ParsedBonusLine struct {
	OrderNumber   string
	Date          string
	Product       string
	DiscountCents int // positive cents saved
	PromoLabel    string
}

type ParseStats struct {
	EmailsScanned     int
	DeliverySlips     int
	Pakbons           int
	OrderConfirms     int
	CancelledSkipped  int
	EmptySlotSkipped  int
	UniqueOrders      int
	TotalLines        int
	TotalBonusLines   int
	ReconciledExact   int
	ReconciledWithin5 int
	MaxResidualCents  int
	DateMin           string
	DateMax           string
}

var dutchMonths = map[string]int{
	"januari": 1, "februari": 2, "maart": 3, "april": 4,
	"mei": 5, "juni": 6, "juli": 7, "augustus": 8,
	"september": 9, "oktober": 10, "november": 11, "december": 12,
}

var (
	reOrderNo    = regexp.MustCompile(`(?i)(?:(?:uw|jouw)\s+bestelling|bestelnummer)\s*:\s*(\d{5,12})`)
	reOrderNoURL = regexp.MustCompile(`(?i)(?:orderNo=|mijnbestellingen/)(\d{5,12})`)
	reDutchDate  = regexp.MustCompile(`(?i)(?:maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag|zondag)\s+(\d{1,2})\s+(januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december)\s+(20\d{2})`)
	// Single-line item: "AH Mozzarella    3    0.85    2.55" or variable-weight "AH Kippenbouten    1    gew.    9.68"
	reSingleLineItem = regexp.MustCompile(`^(.+?)(?:\t|\s{2,})(\d+)\s+(\d+[.,]\d{2}|gew\.?)\s+(\d+[.,]\d{2})$`)
	// Multi-line numbers line: "1  0.79  0.79" or "1  gew.  9.68"
	reQtyPriceTotal = regexp.MustCompile(`^(\d+)\s+(\d+[.,]\d{2}|gew\.?)\s+(\d+[.,]\d{2})$`)
	// Pure euro amount line: "10.77" or "-13.30" or "€ 126.57"
	reAmountOnly = regexp.MustCompile(`^(?:€\s*)?(-?\d+[.,]\d{2})$`)
	// Inline subtotal / bonus: "Boodschappen 23    92.35", "Bonusvoordeel    -13.30", "Subtotaal boodschappen   84.18"
	reInlineBonus    = regexp.MustCompile(`(?i)^Bonusvoordeel(?:\s+|\t+)-?(\d+[.,]\d{2})$`)
	reInlineSubtotaal = regexp.MustCompile(`(?i)^(?:Boodschappen\s+\d+|Subtotaal\s+boodschappen)(?:\s+|\t+)(\d+[.,]\d{2})$`)
	reInlineTotaal   = regexp.MustCompile(`(?i)^Totaal\*?(?:\s+|\t+)(?:€\s*)?(\d+[.,]\d{2})$`)
	reInlineBonusItem = regexp.MustCompile(`^(.+?)(?:\t|\s{2,})-?(\d+[.,]\d{2})$`)
)

func parseCents(s string) int {
	s = strings.TrimSpace(strings.TrimPrefix(s, "€"))
	s = strings.ReplaceAll(s, ",", ".")
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0
	}
	return int(math.Round(v * 100.0))
}

func extractDutchDate(s string) string {
	m := reDutchDate.FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	day, _ := strconv.Atoi(m[1])
	mon := dutchMonths[strings.ToLower(m[2])]
	yr, _ := strconv.Atoi(m[3])
	if mon == 0 || day < 1 || day > 31 {
		return ""
	}
	return fmt.Sprintf("%04d-%02d-%02d", yr, mon, day)
}

func extractOrderNumber(body string) string {
	if m := reOrderNo.FindStringSubmatch(body); m != nil {
		return m[1]
	}
	if m := reOrderNoURL.FindStringSubmatch(body); m != nil {
		return m[1]
	}
	return ""
}

func classifyEmail(subject string) string {
	sl := strings.ToLower(strings.TrimSpace(subject))
	switch {
	case strings.Contains(sl, "geannuleerd"):
		return "cancelled"
	case strings.Contains(sl, "je boodschappen komen eraan"):
		return "delivery_slip"
	case strings.Contains(sl, "hier is je pakbon"):
		return "pakbon"
	case strings.HasPrefix(sl, "bedankt voor uw bestelling") || strings.HasPrefix(sl, "bedankt voor jouw bestelling"):
		return "order_confirm"
	default:
		return ""
	}
}

func kindPriority(kind string) int {
	switch kind {
	case "delivery_slip":
		return 3
	case "pakbon":
		return 2
	case "order_confirm":
		return 1
	default:
		return 0
	}
}

// ParseEmailBody parses a single Albert Heijn order/delivery/pakbon email body.
func ParseEmailBody(subject, emailTime, body string) (*ParsedOrder, error) {
	kind := classifyEmail(subject)
	if kind == "" || kind == "cancelled" {
		return nil, nil
	}
	orderNo := extractOrderNumber(body)
	emailDate := ""
	if len(emailTime) >= 10 {
		emailDate = emailTime[:10]
	}
	deliveryDate := extractDutchDate(body)
	if deliveryDate == "" {
		deliveryDate = extractDutchDate(subject)
	}
	if deliveryDate == "" {
		deliveryDate = emailDate
	}
	if orderNo == "" {
		orderNo = "date-" + deliveryDate
	}

	ord := &ParsedOrder{
		OrderNumber:  orderNo,
		DeliveryDate: deliveryDate,
		EmailDate:    emailDate,
		EmailKind:    kind,
	}

	rawLines := strings.Split(strings.ReplaceAll(body, "\r\n", "\n"), "\n")
	lines := make([]string, 0, len(rawLines))
	for _, rl := range rawLines {
		t := strings.TrimSpace(rl)
		if t != "" {
			lines = append(lines, t)
		}
	}

	// Pass 1: Extract summary numbers (Bonusvoordeel, printed subtotal, net total).
	for i := 0; i < len(lines); i++ {
		ln := lines[i]
		if m := reInlineBonus.FindStringSubmatch(ln); m != nil {
			ord.BonusTotalC = int(math.Abs(float64(parseCents(m[1]))))
			continue
		}
		if strings.EqualFold(ln, "Bonusvoordeel") && i+1 < len(lines) {
			if m := reAmountOnly.FindStringSubmatch(lines[i+1]); m != nil {
				v := parseCents(m[1])
				if v < 0 {
					v = -v
				}
				if v > 0 {
					ord.BonusTotalC = v
				}
			}
		}
		if strings.EqualFold(ln, "Totaal voordeel") && i+1 < len(lines) {
			if m := reAmountOnly.FindStringSubmatch(lines[i+1]); m != nil {
				v := int(math.Abs(float64(parseCents(m[1]))))
				if v > 0 {
					ord.BonusTotalC = v
				}
			}
		}
		if m := reInlineSubtotaal.FindStringSubmatch(ln); m != nil {
			c := parseCents(m[1])
			if c > 0 && ord.PrintedSubtotalC == 0 {
				ord.PrintedSubtotalC = c
			}
		}
		if strings.HasPrefix(ln, "Boodschappen ") && !strings.Contains(ln, "Aantal") && i+1 < len(lines) {
			if m := reAmountOnly.FindStringSubmatch(lines[i+1]); m != nil {
				c := parseCents(m[1])
				if c > 0 {
					ord.PrintedSubtotalC = c
				}
			}
		}
		if m := reInlineTotaal.FindStringSubmatch(ln); m != nil {
			c := parseCents(m[1])
			if c > 0 {
				ord.NetTotalC = c
			}
		}
	}

	// Pass 2: Locate items table header ("Boodschappen ... Aantal ..." or "Aantal  Prijs  Totaal").
	inItems := false
	inBonus := false
	pendingTitle := ""
	for i := 0; i < len(lines); i++ {
		ln := lines[i]
		lower := strings.ToLower(ln)

		if !inItems {
			if (strings.HasPrefix(lower, "boodschappen") && strings.Contains(lower, "aantal")) ||
				(strings.HasPrefix(lower, "aantal") && strings.Contains(lower, "prijs") && strings.Contains(lower, "totaal")) {
				inItems = true
				pendingTitle = ""
				continue
			}
		} else {
			// Check section terminators for items list.
			if strings.HasPrefix(lower, "gratis ") ||
				strings.HasPrefix(lower, "totaal boodschappen") ||
				strings.HasPrefix(lower, "subtotaal") ||
				strings.HasPrefix(lower, "servicekosten") ||
				strings.HasPrefix(lower, "samenvatting") ||
				strings.HasPrefix(lower, "overig") ||
				strings.HasPrefix(lower, "voordeel") ||
				strings.HasPrefix(lower, "bonusvoordeel") ||
				strings.HasPrefix(lower, "statiegeld") {
				inItems = false
				pendingTitle = ""
				if strings.HasPrefix(lower, "bonusvoordeel") || lower == "voordeel" {
					inBonus = true
				}
				continue
			}
			// Skip store section headers inside items list.
			if ln == "Albert Heijn" || ln == "Gall & Gall" || ln == "Etos" {
				pendingTitle = ""
				continue
			}
			// Single-line item? ("AH Mozzarella    3    0.85    2.55" or "AH Kippenbouten    1    gew.    9.68")
			if m := reSingleLineItem.FindStringSubmatch(ln); m != nil {
				title := strings.TrimSpace(m[1])
				qty, _ := strconv.Atoi(m[2])
				lc := parseCents(m[4])
				uc := parseCents(m[3])
				if uc == 0 && lc > 0 && qty > 0 {
					uc = int(math.Round(float64(lc) / float64(qty)))
				}
				if !strings.HasPrefix(title, "+") && !strings.EqualFold(title, "Statiegeld") && lc > 0 && qty > 0 {
					ord.Lines = append(ord.Lines, ParsedLine{
						OrderNumber: ord.OrderNumber,
						Date:        ord.DeliveryDate,
						Product:     title,
						Quantity:    qty,
						UnitCents:   uc,
						LineCents:   lc,
						EmailKind:   ord.EmailKind,
					})
					ord.ComputedLinesC += lc
				}
				pendingTitle = ""
				continue
			}
			// Multi-line numbers row following a title?
			if m := reQtyPriceTotal.FindStringSubmatch(ln); m != nil && pendingTitle != "" {
				qty, _ := strconv.Atoi(m[1])
				lc := parseCents(m[3])
				uc := parseCents(m[2])
				if uc == 0 && lc > 0 && qty > 0 {
					uc = int(math.Round(float64(lc) / float64(qty)))
				}
				if !strings.HasPrefix(pendingTitle, "+") && !strings.EqualFold(pendingTitle, "Statiegeld") && lc > 0 && qty > 0 {
					ord.Lines = append(ord.Lines, ParsedLine{
						OrderNumber: ord.OrderNumber,
						Date:        ord.DeliveryDate,
						Product:     pendingTitle,
						Quantity:    qty,
						UnitCents:   uc,
						LineCents:   lc,
						EmailKind:   ord.EmailKind,
					})
					ord.ComputedLinesC += lc
				}
				pendingTitle = ""
				continue
			}
			// Otherwise, this line is a product title (or wrapped continuation, or "+ Statiegeld").
			if strings.HasPrefix(ln, "+") || strings.EqualFold(ln, "Statiegeld") {
				pendingTitle = ln
			} else if pendingTitle != "" && !strings.HasPrefix(pendingTitle, "+") && !strings.EqualFold(pendingTitle, "Statiegeld") {
				pendingTitle = pendingTitle + " " + ln
			} else {
				pendingTitle = ln
			}
			continue
		}

		// Optional itemized Bonusvoordeel parsing after items section.
		if !inBonus && (lower == "voordeel" || (strings.HasPrefix(lower, "bonusvoordeel") && !reInlineBonus.MatchString(ln))) {
			inBonus = true
			continue
		}
		if inBonus {
			if strings.HasPrefix(lower, "totaal voordeel") ||
				strings.HasPrefix(lower, "servicekosten") ||
				strings.HasPrefix(lower, "samenvatting") ||
				strings.HasPrefix(lower, "overig") ||
				strings.HasPrefix(lower, "subtotaal") ||
				strings.HasPrefix(lower, "het statiegeld") ||
				strings.HasPrefix(lower, "totaal") {
				inBonus = false
				continue
			}
			if lower == "bonusvoordeel" || lower == "voordeel" || strings.HasPrefix(lower, "korting") {
				continue
			}
			if m := reInlineBonusItem.FindStringSubmatch(ln); m != nil {
				prod := strings.TrimSpace(m[1])
				dc := int(math.Abs(float64(parseCents(m[2]))))
				if dc > 0 && !strings.EqualFold(prod, "Bonusvoordeel") {
					ord.BonusLines = append(ord.BonusLines, ParsedBonusLine{
						OrderNumber:   ord.OrderNumber,
						Date:          ord.DeliveryDate,
						Product:       prod,
						DiscountCents: dc,
					})
				}
				continue
			}
			// Multi-line bonus format: Product \n Amount \n Label
			if i+1 < len(lines) {
				if m := reAmountOnly.FindStringSubmatch(lines[i+1]); m != nil && !reAmountOnly.MatchString(ln) {
					dc := int(math.Abs(float64(parseCents(m[1]))))
					label := ""
					if i+2 < len(lines) && !reAmountOnly.MatchString(lines[i+2]) {
						nxt := strings.ToLower(lines[i+2])
						if strings.Contains(nxt, "korting") || strings.Contains(nxt, "voor ") || strings.Contains(nxt, "bonus") || strings.Contains(nxt, "gratis") || strings.Contains(nxt, "premium") || strings.Contains(nxt, "%") {
							label = lines[i+2]
							i += 2
						} else {
							i++
						}
					} else {
						i++
					}
					if dc > 0 && !strings.EqualFold(ln, "Bonusvoordeel") {
						ord.BonusLines = append(ord.BonusLines, ParsedBonusLine{
							OrderNumber:   ord.OrderNumber,
							Date:          ord.DeliveryDate,
							Product:       ln,
							DiscountCents: dc,
							PromoLabel:    label,
						})
					}
				}
			}
		}
	}

	// If summary BonusTotalC was missing but we parsed itemized BonusLines, sum them.
	if ord.BonusTotalC == 0 && len(ord.BonusLines) > 0 {
		for _, bl := range ord.BonusLines {
			ord.BonusTotalC += bl.DiscountCents
		}
	}
	return ord, nil
}

// ParseFromGmailSQLite reads standard Albert Heijn order/delivery emails from a read-only SQLite messages table
// (columns: id, time, from_address, subject, body), deduplicates edits by order_number, filters cancellations,
// and returns chronologically sorted orders plus reconciliation statistics.
func ParseFromGmailSQLite(gmailDBPath string) ([]*ParsedOrder, ParseStats, error) {
	db, err := sql.Open("sqlite", "file:"+gmailDBPath+"?mode=ro")
	if err != nil {
		return nil, ParseStats{}, err
	}
	defer db.Close()

	rows, err := db.Query(`
		SELECT id, time, subject, body
		FROM messages
		WHERE (from_address LIKE '%@ah.nl' OR from_address LIKE '%@%.ah.nl')
		  AND (
		    subject LIKE 'Je boodschappen komen eraan%'
		    OR subject LIKE 'Alsjeblieft, hier is je pakbon%'
		    OR subject LIKE 'Bedankt voor uw bestelling%'
		    OR subject LIKE 'Bedankt voor jouw bestelling%'
		    OR subject LIKE '%geannuleerd%'
		  )
		ORDER BY time ASC
	`)
	if err != nil {
		return nil, ParseStats{}, err
	}
	defer rows.Close()

	var stats ParseStats
	cancelledDates := make(map[string]bool)
	cancelledOrders := make(map[string]bool)
	bestByOrder := make(map[string]*ParsedOrder)
	bestTimeByOrder := make(map[string]string)

	for rows.Next() {
		var id, tm, subj, body string
		if err := rows.Scan(&id, &tm, &subj, &body); err != nil {
			return nil, stats, err
		}
		stats.EmailsScanned++
		kind := classifyEmail(subj)
		if kind == "" {
			continue
		}
		if kind == "cancelled" {
			stats.CancelledSkipped++
			if on := extractOrderNumber(body); on != "" {
				cancelledOrders[on] = true
			}
			if dd := extractDutchDate(subj); dd != "" {
				cancelledDates[dd] = true
			}
			continue
		}
		switch kind {
		case "delivery_slip":
			stats.DeliverySlips++
		case "pakbon":
			stats.Pakbons++
		case "order_confirm":
			stats.OrderConfirms++
		}

		ord, err := ParseEmailBody(subj, tm, body)
		if err != nil || ord == nil {
			continue
		}
		if len(ord.Lines) == 0 {
			stats.EmptySlotSkipped++
			continue
		}
		prev, exists := bestByOrder[ord.OrderNumber]
		if !exists {
			bestByOrder[ord.OrderNumber] = ord
			bestTimeByOrder[ord.OrderNumber] = tm
			continue
		}
		pNew := kindPriority(ord.EmailKind)
		pOld := kindPriority(prev.EmailKind)
		// Prefer higher-priority email kind (delivery_slip > pakbon > order_confirm);
		// within the same kind, take the latest email (last modification before cutoff).
		if pNew > pOld || (pNew == pOld && tm >= bestTimeByOrder[ord.OrderNumber]) {
			// Preserve Bonusvoordeel from earlier order_confirm if pakbon omitted it!
			if ord.BonusTotalC == 0 && prev.BonusTotalC > 0 && ord.EmailKind == "pakbon" {
				ord.BonusTotalC = prev.BonusTotalC
				ord.BonusLines = prev.BonusLines
			}
			bestByOrder[ord.OrderNumber] = ord
			bestTimeByOrder[ord.OrderNumber] = tm
		}
	}
	if err := rows.Err(); err != nil {
		return nil, stats, err
	}

	var orders []*ParsedOrder
	for _, ord := range bestByOrder {
		// Only drop order_confirm orders that were cancelled; delivery slips & pakbons were actually packed/delivered!
		if ord.EmailKind == "order_confirm" && (cancelledOrders[ord.OrderNumber] || cancelledDates[ord.DeliveryDate]) {
			continue
		}
		orders = append(orders, ord)
	}
	sort.Slice(orders, func(i, j int) bool {
		if orders[i].DeliveryDate != orders[j].DeliveryDate {
			return orders[i].DeliveryDate < orders[j].DeliveryDate
		}
		return orders[i].OrderNumber < orders[j].OrderNumber
	})

	stats.UniqueOrders = len(orders)
	for _, ord := range orders {
		stats.TotalLines += len(ord.Lines)
		stats.TotalBonusLines += len(ord.BonusLines)
		if stats.DateMin == "" || ord.DeliveryDate < stats.DateMin {
			stats.DateMin = ord.DeliveryDate
		}
		if stats.DateMax == "" || ord.DeliveryDate > stats.DateMax {
			stats.DateMax = ord.DeliveryDate
		}
		if ord.PrintedSubtotalC > 0 {
			diff := ord.ComputedLinesC - ord.PrintedSubtotalC
			if diff < 0 {
				diff = -diff
			}
			if diff == 0 {
				stats.ReconciledExact++
			}
			if diff <= 5 {
				stats.ReconciledWithin5++
			}
			if diff > stats.MaxResidualCents {
				stats.MaxResidualCents = diff
			}
		}
	}
	return orders, stats, nil
}

// WriteTSVs writes parsed item lines and order summaries to TSV files compatible with ahcat coherence.
func WriteTSVs(orders []*ParsedOrder, linesPath, ordersPath string) error {
	if linesPath != "" {
		f, err := os.Create(linesPath)
		if err != nil {
			return err
		}
		w := csv.NewWriter(f)
		w.Comma = '\t'
		_ = w.Write([]string{"date", "order_number", "product", "quantity", "unit_price", "line_total", "status", "email_kind"})
		for _, ord := range orders {
			status := "delivered"
			if ord.EmailKind == "order_confirm" {
				status = "confirmed"
			} else if ord.EmailKind == "pakbon" {
				status = "packed"
			}
			for _, ln := range ord.Lines {
				_ = w.Write([]string{
					ln.Date, ln.OrderNumber, ln.Product,
					strconv.Itoa(ln.Quantity),
					fmt.Sprintf("%.2f", float64(ln.UnitCents)/100.0),
					fmt.Sprintf("%.2f", float64(ln.LineCents)/100.0),
					status, ln.EmailKind,
				})
			}
		}
		w.Flush()
		if err := w.Error(); err != nil {
			f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
	}
	if ordersPath != "" {
		f, err := os.Create(ordersPath)
		if err != nil {
			return err
		}
		w := csv.NewWriter(f)
		w.Comma = '\t'
		_ = w.Write([]string{"date", "order_number", "email_kind", "lines", "computed_subtotal", "printed_subtotal", "bonus_total", "net_after_bonus", "bonus_pct"})
		for _, ord := range orders {
			sub := ord.ComputedLinesC
			if ord.PrintedSubtotalC > 0 {
				sub = ord.PrintedSubtotalC
			}
			net := sub - ord.BonusTotalC
			pct := 0.0
			if sub > 0 {
				pct = float64(ord.BonusTotalC) / float64(sub) * 100.0
			}
			_ = w.Write([]string{
				ord.DeliveryDate, ord.OrderNumber, ord.EmailKind,
				strconv.Itoa(len(ord.Lines)),
				fmt.Sprintf("%.2f", float64(ord.ComputedLinesC)/100.0),
				fmt.Sprintf("%.2f", float64(ord.PrintedSubtotalC)/100.0),
				fmt.Sprintf("%.2f", float64(ord.BonusTotalC)/100.0),
				fmt.Sprintf("%.2f", float64(net)/100.0),
				fmt.Sprintf("%.1f", pct),
			})
		}
		w.Flush()
		if err := w.Error(); err != nil {
			f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
	}
	return nil
}

// ClassifyBonusKind categorizes an itemized discount label into premium_bio_terra, ah_miles, or bonus.
func ClassifyBonusKind(product, promoLabel string) string {
	s := strings.ToLower(product + " " + promoLabel)
	switch {
	case strings.Contains(s, "premium") || strings.Contains(s, "bio ") || strings.Contains(s, "terra "):
		if strings.Contains(s, "premium") || strings.Contains(s, "10%") {
			return "premium_bio_terra"
		}
	case strings.Contains(s, "miles"):
		return "ah_miles"
	}
	return "bonus"
}

// WriteBonusTSV writes itemized Bonus / Premium / AH Miles discount lines to a TSV file.
func WriteBonusTSV(orders []*ParsedOrder, bonusPath string) error {
	if bonusPath == "" {
		return nil
	}
	f, err := os.Create(bonusPath)
	if err != nil {
		return err
	}
	w := csv.NewWriter(f)
	w.Comma = '\t'
	_ = w.Write([]string{"date", "order_number", "product", "discount_eur", "promo_label", "kind"})
	for _, ord := range orders {
		for _, bl := range ord.BonusLines {
			_ = w.Write([]string{
				bl.Date, bl.OrderNumber, bl.Product,
				fmt.Sprintf("%.2f", float64(bl.DiscountCents)/100.0),
				bl.PromoLabel,
				ClassifyBonusKind(bl.Product, bl.PromoLabel),
			})
		}
	}
	w.Flush()
	if err := w.Error(); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}
