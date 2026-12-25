package pack

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
)

var (
	reApprox     = regexp.MustCompile(`(?i)\bca\.?\b`)
	reMulti      = regexp.MustCompile(`(?i)(\d+)\s*[x×]\s*(\d+(?:[.,]\d+)?)\s*(kg|g|gr|gram|ml|cl|dl|l|liter|stuks?|st\.?|wasbeurten|rollen|m|meter)\b`)
	reSingle     = regexp.MustCompile(`(?i)(\d+(?:[.,]\d+)?)\s*(kg|g|gr|gram|ml|cl|dl|l|liter|stuks?|st\.?|caps?(?:ules)?|tabs?(?:letten)?|pods?|pads?|zakjes?|theezakjes?|wasbeurten|rollen|m|meter)\b`)
	rePerPiece   = regexp.MustCompile(`(?i)^per\s+(stuk|bos|bak|zak|net|tros|schaal|pak|fles|pot|doos|blik|krop|stronk)$`)
	reDrained    = regexp.MustCompile(`(?i)(\d+(?:[.,]\d+)?)\s*(kg|g|gr|gram|ml|cl|dl|l)\b`)
	reServings   = regexp.MustCompile(`(\d+(?:[.,]\d+)?)`)
	reXPlusY     = regexp.MustCompile(`(?i)^(\d+)\s*\+\s*(\d+)\s*gratis$`)
	reNVoorP     = regexp.MustCompile(`(?i)^(\d+)\s*voor\s*(\d+(?:[.,]\d+)?)$`)
	reVoorP      = regexp.MustCompile(`(?i)^voor\s*(\d+(?:[.,]\d+)?)$`)
	rePctOff     = regexp.MustCompile(`(?i)^(\d+(?:[.,]\d+)?)%\s*(?:op=op\s*)?korting$`)
	reEuroOff    = regexp.MustCompile(`(?i)^(\d+(?:[.,]\d+)?)\s*euro\s*korting$`)
	reSecondHalf = regexp.MustCompile(`(?i)^2e\s*halve\s*prijs$`)
	reSecondPct  = regexp.MustCompile(`(?i)^2e\s*(\d+)%\s*korting$`)
)

func parseDecimal(s string) (float64, bool) {
	s = strings.TrimSpace(strings.ReplaceAll(s, ",", "."))
	v, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
		return 0, false
	}
	return v, true
}

func normalizeUnit(val float64, unit string) (float64, ahv1.UnitBasis) {
	switch strings.ToLower(strings.TrimSuffix(unit, ".")) {
	case "kg":
		return val, ahv1.UnitBasis_UNIT_BASIS_KILOGRAM
	case "g", "gr", "gram":
		return val / 1000.0, ahv1.UnitBasis_UNIT_BASIS_KILOGRAM
	case "l", "liter":
		return val, ahv1.UnitBasis_UNIT_BASIS_LITRE
	case "dl":
		return val / 10.0, ahv1.UnitBasis_UNIT_BASIS_LITRE
	case "cl":
		return val / 100.0, ahv1.UnitBasis_UNIT_BASIS_LITRE
	case "ml":
		return val / 1000.0, ahv1.UnitBasis_UNIT_BASIS_LITRE
	case "wasbeurten":
		return val, ahv1.UnitBasis_UNIT_BASIS_WASH
	case "rollen":
		return val, ahv1.UnitBasis_UNIT_BASIS_ROLL
	case "m", "meter":
		return val, ahv1.UnitBasis_UNIT_BASIS_METRE
	case "stuk", "stuks", "st", "cap", "caps", "capsule", "capsules", "tab", "tabs", "tablet", "tabletten", "pod", "pods", "pad", "pads", "zakje", "zakjes", "theezakje", "theezakjes":
		return val, ahv1.UnitBasis_UNIT_BASIS_PIECE
	default:
		return 0, ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED
	}
}

// ParsePack parses AH salesUnitSize + drained weight metadata into physical units.
func ParsePack(salesUnitSize, contentsStmt, drainedRaw, servingSizeRaw, servingsRaw string) *ahv1.PackInfo {
	info := &ahv1.PackInfo{
		SalesUnitSize:         strings.TrimSpace(salesUnitSize),
		ContentsStatement:     strings.TrimSpace(contentsStmt),
		DrainedWeightRaw:      strings.TrimSpace(drainedRaw),
		ServingSizeRaw:        strings.TrimSpace(servingSizeRaw),
		ServingsPerPackageRaw: strings.TrimSpace(servingsRaw),
		MultipackCount:        1,
	}

	s := strings.TrimSpace(salesUnitSize)
	if reApprox.MatchString(s) {
		info.IsApproximateWeight = true
	}

	if m := reMulti.FindStringSubmatch(s); m != nil {
		cnt, _ := strconv.Atoi(m[1])
		val, ok := parseDecimal(m[2])
		if cnt > 0 && ok {
			baseVal, basis := normalizeUnit(val, m[3])
			if basis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED {
				info.MultipackCount = int32(cnt)
				info.NetQuantity = float64(cnt) * baseVal
				info.UnitBasis = basis
			}
		}
	} else if m := reSingle.FindStringSubmatch(s); m != nil {
		if val, ok := parseDecimal(m[1]); ok {
			baseVal, basis := normalizeUnit(val, m[2])
			if basis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED {
				info.NetQuantity = baseVal
				info.UnitBasis = basis
			}
		}
	} else if rePerPiece.MatchString(s) {
		info.NetQuantity = 1
		info.UnitBasis = ahv1.UnitBasis_UNIT_BASIS_PIECE
	}

	if drainedRaw != "" {
		if m := reDrained.FindStringSubmatch(drainedRaw); m != nil {
			if val, ok := parseDecimal(m[1]); ok {
				baseVal, basis := normalizeUnit(val, m[2])
				if basis == ahv1.UnitBasis_UNIT_BASIS_KILOGRAM {
					// Detect multipack drained weight reported per sub-pack (e.g. 3-pack 450g with drainedWeight=140g, servings=3).
					mult := 1.0
					if info.UnitBasis == ahv1.UnitBasis_UNIT_BASIS_KILOGRAM && info.NetQuantity > 0 && baseVal*2 <= info.NetQuantity {
						if info.MultipackCount > 1 && baseVal*float64(info.MultipackCount) <= info.NetQuantity*1.05 {
							mult = float64(info.MultipackCount)
						} else if sm := reServings.FindStringSubmatch(servingsRaw); sm != nil {
							if sv, ok := parseDecimal(sm[1]); ok && sv >= 2 && sv <= 12 && math.Abs(sv-math.Round(sv)) < 0.01 {
								if baseVal*sv <= info.NetQuantity*1.05 && baseVal*sv >= info.NetQuantity*0.45 {
									mult = sv
								}
							}
						}
					}
					info.DrainedQuantity = baseVal * mult
				}
			}
		}
	}

	return info
}

// EvaluateDiscount classifies promo eligibility, qualifying quantity, and effective unit price.
func EvaluateDiscount(nowCents, wasCents int32, d *ahv1.Discount) {
	if d == nil {
		return
	}
	reg := wasCents
	if reg <= 0 {
		reg = nowCents
	}
	if reg <= 0 {
		return
	}

	desc := strings.TrimSpace(d.Description)
	seg := strings.ToUpper(strings.TrimSpace(d.SegmentType))
	ptype := strings.ToUpper(strings.TrimSpace(d.PromotionType))
	descLower := strings.ToLower(desc)

	// Catch all Gall card-only promos (both explicit segment and NULL-segment "Gall & Gall Kaartkorting").
	if seg == "GALL_CUSTOMER_CARD" || ptype == "GALLCARD" || strings.Contains(descLower, "kaartkorting") {
		d.Eligibility = ahv1.PromoEligibility_PROMO_ELIGIBILITY_GALL_CARD
		if nowCents > 0 && nowCents < reg {
			d.MinQualifyingQty = 1
			d.EffectiveUnitPriceCents = nowCents
			d.HasResolvedEffectivePrice = true
		}
		return
	}

	if seg == "FESTIVE_FAVOURITE" || descLower == "feestfavoriet" {
		d.Eligibility = ahv1.PromoEligibility_PROMO_ELIGIBILITY_NO_SAVING
		return
	}

	if seg == "AH_ONLINE_ONLY" || seg == "GALL_ONLINE_ONLY" || ptype == "AHONLINE" {
		d.Eligibility = ahv1.PromoEligibility_PROMO_ELIGIBILITY_ONLINE_ONLY
	} else {
		d.Eligibility = ahv1.PromoEligibility_PROMO_ELIGIBILITY_PUBLIC
	}

	// Prefer structured REST v2 discount labels when available.
	for _, lbl := range d.StructuredLabels {
		code := strings.ToUpper(strings.TrimSpace(lbl.Code))
		switch code {
		case "DISCOUNT_FIXED_PRICE":
			if lbl.PriceCents > 0 && lbl.PriceCents < reg {
				d.MinQualifyingQty = 1
				d.EffectiveUnitPriceCents = lbl.PriceCents
				d.HasResolvedEffectivePrice = true
				return
			}
		case "DISCOUNT_PERCENTAGE":
			if lbl.Percentage > 0 && lbl.Percentage < 100 {
				eff := int32(math.Round(float64(reg) * (1.0 - lbl.Percentage/100.0)))
				if eff > 0 && eff < reg {
					d.MinQualifyingQty = 1
					d.EffectiveUnitPriceCents = eff
					d.HasResolvedEffectivePrice = true
					return
				}
			}
		case "DISCOUNT_X_FOR_Y":
			if lbl.Count > 0 && lbl.PriceCents > 0 {
				eff := int32(math.Round(float64(lbl.PriceCents) / float64(lbl.Count)))
				if eff > 0 && eff < reg {
					d.MinQualifyingQty = lbl.Count
					d.EffectiveUnitPriceCents = eff
					d.HasResolvedEffectivePrice = true
					return
				}
			}
		case "DISCOUNT_X_PLUS_Y_FREE", "DISCOUNT_BONUS":
			if lbl.Count > 0 && lbl.FreeCount > 0 {
				totalQty := lbl.Count + lbl.FreeCount
				eff := int32(math.Round(float64(reg*lbl.Count) / float64(totalQty)))
				if eff > 0 && eff < reg {
					d.MinQualifyingQty = totalQty
					d.EffectiveUnitPriceCents = eff
					d.HasResolvedEffectivePrice = true
					return
				}
			}
		case "DISCOUNT_ONE_HALF_PRICE":
			d.MinQualifyingQty = 2
			d.EffectiveUnitPriceCents = int32(math.Round(float64(reg) * 0.75))
			d.HasResolvedEffectivePrice = true
			return
		}
	}

	// Single-unit explicit price drop in AH priceV2.
	if nowCents > 0 && nowCents < reg {
		d.MinQualifyingQty = 1
		d.EffectiveUnitPriceCents = nowCents
		d.HasResolvedEffectivePrice = true
		return
	}

	// Strict text parsing for multi-buy / fixed-formula descriptions when now == was.
	if len(d.TieredOffer) > 0 {
		// Tiered stacking offers require quantity-dependent lookup; do not invent a single price.
		return
	}

	if m := reXPlusY.FindStringSubmatch(desc); m != nil {
		x, _ := strconv.Atoi(m[1])
		y, _ := strconv.Atoi(m[2])
		if x > 0 && y > 0 {
			d.MinQualifyingQty = int32(x + y)
			d.EffectiveUnitPriceCents = int32(math.Round(float64(reg) * float64(x) / float64(x+y)))
			d.HasResolvedEffectivePrice = true
			return
		}
	}
	if m := reNVoorP.FindStringSubmatch(desc); m != nil {
		n, _ := strconv.Atoi(m[1])
		if p, ok := parseDecimal(m[2]); ok && n > 0 {
			eff := int32(math.Round((p * 100.0) / float64(n)))
			if eff > 0 && eff < reg {
				d.MinQualifyingQty = int32(n)
				d.EffectiveUnitPriceCents = eff
				d.HasResolvedEffectivePrice = true
				return
			}
			d.Eligibility = ahv1.PromoEligibility_PROMO_ELIGIBILITY_NO_SAVING
			return
		}
	}
	if reSecondHalf.MatchString(desc) {
		d.MinQualifyingQty = 2
		d.EffectiveUnitPriceCents = int32(math.Round(float64(reg) * 0.75))
		d.HasResolvedEffectivePrice = true
		return
	}
	if m := reSecondPct.FindStringSubmatch(desc); m != nil {
		pct, _ := strconv.Atoi(m[1])
		if pct > 0 && pct <= 100 {
			d.MinQualifyingQty = 2
			d.EffectiveUnitPriceCents = int32(math.Round(float64(reg) * (2.0 - float64(pct)/100.0) / 2.0))
			d.HasResolvedEffectivePrice = true
			return
		}
	}
	if m := reVoorP.FindStringSubmatch(desc); m != nil {
		if p, ok := parseDecimal(m[1]); ok {
			eff := int32(math.Round(p * 100.0))
			if eff > 0 && eff < reg {
				d.MinQualifyingQty = 1
				d.EffectiveUnitPriceCents = eff
				d.HasResolvedEffectivePrice = true
				return
			}
		}
	}
	if m := rePctOff.FindStringSubmatch(desc); m != nil {
		if pct, ok := parseDecimal(m[1]); ok && pct > 0 && pct < 100 {
			eff := int32(math.Round(float64(reg) * (1.0 - pct/100.0)))
			if eff > 0 && eff < reg {
				d.MinQualifyingQty = 1
				d.EffectiveUnitPriceCents = eff
				d.HasResolvedEffectivePrice = true
				return
			}
		}
	}
	if m := reEuroOff.FindStringSubmatch(desc); m != nil {
		if eur, ok := parseDecimal(m[1]); ok {
			eff := reg - int32(math.Round(eur*100.0))
			if eff > 0 && eff < reg {
				d.MinQualifyingQty = 1
				d.EffectiveUnitPriceCents = eff
				d.HasResolvedEffectivePrice = true
				return
			}
		}
	}

	if descLower == "bonus" || descLower == "actie" || desc == "" {
		d.Eligibility = ahv1.PromoEligibility_PROMO_ELIGIBILITY_NO_SAVING
	}
}

func ahUnitDescToBasis(desc string) ahv1.UnitBasis {
	switch strings.ToUpper(strings.TrimSpace(desc)) {
	case "KG":
		return ahv1.UnitBasis_UNIT_BASIS_KILOGRAM
	case "LT", "L":
		return ahv1.UnitBasis_UNIT_BASIS_LITRE
	case "METER", "M":
		return ahv1.UnitBasis_UNIT_BASIS_METRE
	default:
		return ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED
	}
}

// ComputeUnitPrices populates verified regular & promo unit prices and quarantines corrupt AH metadata.
func ComputeUnitPrices(price *ahv1.Price, p *ahv1.PackInfo) {
	if price == nil {
		return
	}
	regCents := price.WasCents
	if regCents <= 0 {
		regCents = price.NowCents
	}
	if regCents <= 0 {
		return
	}
	regEur := float64(regCents) / 100.0

	ahBasis := ahUnitDescToBasis(price.AhUnitDesc)
	ahUnitEur := float64(price.AhUnitPriceCents) / 100.0

	var basis ahv1.UnitBasis
	var qty float64
	if p != nil {
		basis = p.UnitBasis
		qty = p.NetQuantity
		if p.DrainedQuantity > 0 && basis == ahv1.UnitBasis_UNIT_BASIS_KILOGRAM {
			qty = p.DrainedQuantity
		}
	}

	// Detect blatant AH source corruption (e.g. Kinza Lemon 250 L for €0.99 => €0.00/L).
	if ahBasis == ahv1.UnitBasis_UNIT_BASIS_LITRE && qty >= 50 && regEur < 5.0 {
		price.UnitBasis = ahBasis
		price.UnitPriceQuarantined = true
		price.UnitPriceQuarantineReason = fmt.Sprintf("implausible volume %.2f L for EUR %.2f", qty, regEur)
		return
	}
	if ahBasis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED && price.AhUnitPriceCents == 0 {
		price.UnitBasis = ahBasis
		price.UnitPriceQuarantined = true
		price.UnitPriceQuarantineReason = "AH reported 0.00 unit price"
		return
	}

	if qty > 0 && basis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED {
		computed := regEur / qty
		// If AH provides a unit price on the same basis, cross-check for multipack drained-weight bugs (e.g. wi509288).
		if ahBasis == basis && ahUnitEur > 0 {
			ratio := ahUnitEur / computed
			if ratio >= 0.88 && ratio <= 1.12 {
				// Agree within 12%: prefer AH's exact displayed regular unit price (handles exact net/drained weights).
				price.UnitBasis = basis
				price.RegularUnitPriceEur = round4(ahUnitEur)
			} else if p != nil && p.DrainedQuantity > 0 {
				// Multipack drained-weight bug in AH (e.g. divided by 1 tin instead of 3): trust corrected drained qty.
				price.UnitBasis = basis
				price.RegularUnitPriceEur = round4(computed)
			} else if ratio > 2.5 || ratio < 0.4 {
				price.UnitBasis = basis
				price.RegularUnitPriceEur = round4(computed)
				price.UnitPriceQuarantined = true
				price.UnitPriceQuarantineReason = fmt.Sprintf("AH unit price %.2f disagrees with parsed pack %.2f (ratio %.2f)", ahUnitEur, computed, ratio)
			} else {
				price.UnitBasis = ahBasis
				price.RegularUnitPriceEur = round4(ahUnitEur)
			}
		} else {
			price.UnitBasis = basis
			price.RegularUnitPriceEur = round4(computed)
		}
	} else if ahBasis != ahv1.UnitBasis_UNIT_BASIS_UNSPECIFIED && ahUnitEur > 0 {
		price.UnitBasis = ahBasis
		price.RegularUnitPriceEur = round4(ahUnitEur)
	}

	// Derive promo unit price proportionally from regular unit price so drained/net basis matches identically.
	if price.RegularUnitPriceEur > 0 && price.Discount != nil && price.Discount.HasResolvedEffectivePrice && price.Discount.EffectiveUnitPriceCents > 0 {
		scale := float64(price.Discount.EffectiveUnitPriceCents) / float64(regCents)
		price.PromoUnitPriceEur = round4(price.RegularUnitPriceEur * scale)
	}
}

func round4(v float64) float64 {
	return math.Round(v*10000) / 10000
}
