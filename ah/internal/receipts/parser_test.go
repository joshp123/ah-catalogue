package receipts

import (
	"database/sql"
	"path/filepath"
	"testing"
)

func TestParseDeliverySlip2026(t *testing.T) {
	body := `
Bestelnummer: 999000001
Bezorging op donderdag 15 januari 2026 tussen 15:00 en 17:00 uur
Jouw bestelling
Boodschappen 4    20.23
Bonusvoordeel    -2.50
Overig totaal    0.35
Totaal    18.08

Wat zit er in jouw bestelling?
Boodschappen 4    Aantal    Prijs    Totaal
AH Mozzarella    3    0.85    2.55
AH Scharrel kippenbouten    1    gew.    9.68
Dr. Oetker Ristorante pizza    2    4.00    8.00
Bonusvoordeel
Dr. Oetker Ristorante pizza    -2.50
Overig totaal    0.35
`
	ord := ParseEmailBody("Je boodschappen komen eraan!", "2026-01-15T12:58:00+01:00", body)
	if ord.OrderNumber != "999000001" || ord.DeliveryDate != "2026-01-15" {
		t.Fatalf("got order=%s date=%s", ord.OrderNumber, ord.DeliveryDate)
	}
	if len(ord.Lines) != 3 || ord.ComputedLinesC != 2023 {
		t.Fatalf("unexpected parse: lines=%d computed=%d", len(ord.Lines), ord.ComputedLinesC)
	}
}

func TestParseOrderConfirm2020Multiline(t *testing.T) {
	body := `
Jouw bestelling: 999000002
Bezorging op woensdag 15 januari 2020 tussen 18:00 en 20:00 uur
Boodschappen 2
Aantal  Prijs  Totaal

Albert Heijn

AH Blokjes tomaat in tomatensap
1  0.45  0.45

Grolsch Premium pilsner krat
1  17.29  17.29

+ Statiegeld
1  3.90  3.90

Totaal boodschappen (incl. statiegeld)
21.64

Voordeel
Bonusvoordeel

Grolsch Premium pilsner krat
8.30
Van/voor korting

Totaal voordeel
8.30

Samenvatting
Boodschappen 2
17.74
Bonusvoordeel
-8.30
`
	ord := ParseEmailBody("Bedankt voor jouw bestelling voor woensdag 15 januari 2020 18:00-20:00", "2020-01-14T23:34:53+01:00", body)
	if ord.OrderNumber != "999000002" || ord.DeliveryDate != "2020-01-15" {
		t.Fatalf("got order=%s date=%s", ord.OrderNumber, ord.DeliveryDate)
	}
	if len(ord.Lines) != 2 || ord.ComputedLinesC != 1774 {
		t.Fatalf("unexpected parse: lines=%d computed=%d", len(ord.Lines), ord.ComputedLinesC)
	}
}

func TestCancelledOrderDoesNotHideItsReplacement(t *testing.T) {
	path := filepath.Join(t.TempDir(), "gmail.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE messages (time, from_address, subject, body)`); err != nil {
		t.Fatal(err)
	}
	confirmed := func(number string) string {
		return "Jouw bestelling: " + number + "\nBezorging op woensdag 15 januari 2020\nBoodschappen 1  Aantal  Prijs  Totaal\nAH Mozzarella    3    0.85    2.55\n"
	}
	for _, m := range [][3]string{
		{"2020-01-13", "Bedankt voor jouw bestelling", confirmed("999000001")},
		{"2020-01-14", "Je bestelling voor woensdag 15 januari 2020 is geannuleerd", "Bestelnummer: 999000001"},
		{"2020-01-14", "Bedankt voor jouw bestelling", confirmed("999000002")},
	} {
		if _, err := db.Exec(`INSERT INTO messages VALUES (?, 'x@ah.nl', ?, ?)`, m[0], m[1], m[2]); err != nil {
			t.Fatal(err)
		}
	}
	orders, _, err := ParseFromGmailSQLite(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(orders) != 1 || orders[0].OrderNumber != "999000002" {
		t.Fatalf("got %d orders, want only 999000002", len(orders))
	}
}
