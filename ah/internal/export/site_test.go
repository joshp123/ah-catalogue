package export

import (
	"math"
	"testing"
)

func TestComputeGrossUnitEurConsistency(t *testing.T) {
	cases := []struct {
		cents   int
		pack    string
		wantUB  string
		wantEur float64
	}{
		{139, "400 g", "kg", 3.475},     // AH Terra Cannellini gross (never drained €5.52!)
		{175, "40 stuks", "pc", 0.0438}, // Dishwasher tabs 4.4c/pc (never rounded to 0.04!)
		{136, "1 l", "L", 1.36},         // De Zaanse Hoeve Volle yoghurt
		{885, "770 g", "kg", 11.4935},   // Chicken thighs
		{219, "0,75 l", "L", 2.92},      // Holland Jersey melk
	}
	for _, tc := range cases {
		qty, ub, u := ComputeGrossUnitEur(tc.cents, tc.pack)
		if ub != tc.wantUB {
			t.Fatalf("%s: got basis %q, want %q", tc.pack, ub, tc.wantUB)
		}
		if math.Abs(u-tc.wantEur) > 0.001 {
			t.Fatalf("%s @ %dc: got %.4f, want %.4f (qty=%.4f)", tc.pack, tc.cents, u, tc.wantEur, qty)
		}
		reconstructed := (u * qty) * 100.0
		if math.Abs(reconstructed-float64(tc.cents)) > 0.5 {
			t.Fatalf("%s: roundtrip %.2fc != %dc", tc.pack, reconstructed, tc.cents)
		}
	}
}

func TestCleanSizeChangesFiltersNotationAndFlips(t *testing.T) {
	raw := []rawSizeRow{
		{SKU: 1, ChangedDate: "2024-06-03", OldSize: "750 ml", NewSize: "0,75 l", PriceAtChangeCents: 219},
		{SKU: 2, ChangedDate: "2025-05-05", OldSize: "220 g", NewSize: "125 g", PriceAtChangeCents: 89},
		{SKU: 3, ChangedDate: "2026-05-11", OldSize: "850 g", NewSize: "800 g", PriceAtChangeCents: 599},
		{SKU: 3, ChangedDate: "2026-05-14", OldSize: "850 g", NewSize: "800 g", PriceAtChangeCents: 599},
		{SKU: 4, ChangedDate: "2026-01-05", OldSize: "500 g", NewSize: "450 g", PriceAtChangeCents: 200},
		{SKU: 4, ChangedDate: "2026-02-02", OldSize: "450 g", NewSize: "500 g", PriceAtChangeCents: 200},
		{SKU: 5, ChangedDate: "2026-01-05", OldSize: "500 g", NewSize: "450 g", PriceAtChangeCents: 200},
		{SKU: 5, ChangedDate: "2026-02-02", OldSize: "450 g", NewSize: "500 g", PriceAtChangeCents: 200},
		{SKU: 5, ChangedDate: "2026-04-06", OldSize: "500 g", NewSize: "450 g", PriceAtChangeCents: 200},
		{SKU: 6, ChangedDate: "2026-01-05", OldSize: "500 g", NewSize: "450 g", PriceAtChangeCents: 200},
		{SKU: 6, ChangedDate: "2026-01-08", OldSize: "500 g", NewSize: "450 g", PriceAtChangeCents: 200},
		{SKU: 6, ChangedDate: "2026-02-02", OldSize: "450 g", NewSize: "500 g", PriceAtChangeCents: 200},
		{SKU: 6, ChangedDate: "2026-02-05", OldSize: "450 g", NewSize: "500 g", PriceAtChangeCents: 200},
	}
	res := CleanSizeChanges(raw, func(int64, int) int { return 599 })
	if len(res[1]) != 0 {
		t.Fatalf("expected notation-only edit 750ml->0,75l to be stripped, got %+v", res[1])
	}
	if len(res[2]) != 0 {
		t.Fatalf("expected gross-vs-drained flip 220g->125g to be stripped, got %+v", res[2])
	}
	if len(res[3]) != 1 {
		t.Fatalf("expected duplicate cross-source 850g->800g to dedup to 1, got %d", len(res[3]))
	}
	if len(res[4]) != 0 {
		t.Fatalf("expected reverting flip-flop 500g->450g->500g to be stripped, got %+v", res[4])
	}
	if len(res[6]) != 0 {
		t.Fatalf("expected a flip reported by two sources to be stripped, got %+v", res[6])
	}
	if len(res[5]) != 1 || res[5][0].Date != "2026-04-06" {
		t.Fatalf("expected the shrink that stayed, got %+v", res[5])
	}
	res = CleanSizeChanges(raw, func(int64, int) int { return 0 })
	if len(res[3]) != 1 || res[3][0].DeltaPct != 0 {
		t.Fatalf("expected no unit price change without a price before, got %+v", res[3])
	}
}
