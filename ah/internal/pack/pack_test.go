package pack

import (
	"math"
	"testing"

	ahv1 "github.com/joshp123/ah-catalogue/ah/gen/ah/v1"
)

func almostEq(a, b, tol float64) bool {
	return math.Abs(a-b) <= tol
}

func TestParseAndUnitPricesRealAHCases(t *testing.T) {
	// 1. Chocomel Vol 1L on VOOR 0.89 (regular 2.49, AH unit price stays 2.49)
	p1 := ParsePack("1 l", "", "", "", "")
	pr1 := &ahv1.Price{
		NowCents: 89, WasCents: 249,
		AhUnitDesc: "LT", AhUnitPriceCents: 249,
		Discount: &ahv1.Discount{Description: "VOOR 0.89", PromotionType: "NATIONAL", SegmentType: "AH"},
	}
	EvaluateDiscount(pr1.NowCents, pr1.WasCents, pr1.Discount)
	ComputeUnitPrices(pr1, p1)
	if !almostEq(pr1.RegularUnitPriceEur, 2.49, 0.01) || !almostEq(pr1.PromoUnitPriceEur, 0.89, 0.01) {
		t.Fatalf("Chocomel unit prices wrong: reg=%.4f promo=%.4f", pr1.RegularUnitPriceEur, pr1.PromoUnitPriceEur)
	}

	// 2. Paturain Knoflook 90g 1+1 gratis (€1.99 => €11.06/kg promo vs €22.11/kg regular)
	p2 := ParsePack("90 g", "", "", "", "")
	pr2 := &ahv1.Price{
		NowCents: 199, WasCents: 199,
		AhUnitDesc: "KG", AhUnitPriceCents: 2211,
		Discount: &ahv1.Discount{Description: "1 + 1 gratis", PromotionType: "NATIONAL", SegmentType: "AH"},
	}
	EvaluateDiscount(pr2.NowCents, pr2.WasCents, pr2.Discount)
	ComputeUnitPrices(pr2, p2)
	if pr2.Discount.MinQualifyingQty != 2 || !almostEq(pr2.PromoUnitPriceEur, 11.055, 0.15) {
		t.Fatalf("Paturain 1+1 wrong: qty=%d promo=%.4f", pr2.Discount.MinQualifyingQty, pr2.PromoUnitPriceEur)
	}

	// 3. AH Maiskorrels 3-pack wi509288 (450g, drainedWeight 140g per tin, servings 3, AH bugs out at €14.21/kg -> should be €4.74/kg)
	p3 := ParsePack("450 g", "", "140.0 Gram", "", "3.0")
	pr3 := &ahv1.Price{NowCents: 199, WasCents: 199, AhUnitDesc: "KG", AhUnitPriceCents: 1421}
	ComputeUnitPrices(pr3, p3)
	if !almostEq(pr3.RegularUnitPriceEur, 4.738, 0.05) {
		t.Fatalf("Maiskorrels 3-pack drained fix failed: got %.4f want ~4.74", pr3.RegularUnitPriceEur)
	}

	// 4. AH Wortelen wi806 (340g gross, 215g drained, €0.85 => €3.95/kg)
	p4 := ParsePack("340 g", "", "215.0 Gram", "", "")
	pr4 := &ahv1.Price{NowCents: 85, WasCents: 85, AhUnitDesc: "KG", AhUnitPriceCents: 395}
	ComputeUnitPrices(pr4, p4)
	if !almostEq(pr4.RegularUnitPriceEur, 3.95, 0.02) {
		t.Fatalf("AH Wortelen drained failed: got %.4f want 3.95", pr4.RegularUnitPriceEur)
	}

	// 5. Kinza Lemon wi617449 (250 l for €0.99, AH unit €0.00/L -> quarantined)
	p5 := ParsePack("250 l", "", "", "", "")
	pr5 := &ahv1.Price{NowCents: 99, WasCents: 99, AhUnitDesc: "LT", AhUnitPriceCents: 0}
	ComputeUnitPrices(pr5, p5)
	if !pr5.UnitPriceQuarantined {
		t.Fatalf("Kinza Lemon corrupt unit price should be quarantined")
	}

	// 6. NULL-segment Gall & Gall Kaartkorting
	d6 := &ahv1.Discount{Description: "10% Gall & Gall Kaartkorting"}
	EvaluateDiscount(899, 999, d6)
	if d6.Eligibility != ahv1.PromoEligibility_PROMO_ELIGIBILITY_GALL_CARD {
		t.Fatalf("Expected GALL_CARD eligibility, got %v", d6.Eligibility)
	}

	// 7. Variable-weight ca. 900 g flag
	p7 := ParsePack("ca. 900 g", "", "", "", "")
	if !p7.IsApproximateWeight || !almostEq(p7.NetQuantity, 0.9, 0.001) {
		t.Fatalf("Expected approximate weight 0.9kg, got %+v", p7)
	}
}
