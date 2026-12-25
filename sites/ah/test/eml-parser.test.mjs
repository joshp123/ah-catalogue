import assert from "node:assert/strict";
import test from "node:test";
import { parseAHFiles, parseSingleEmail } from "../src/eml-parser.js";

function makeFile(name, text) {
  return { name, async text() { return text; } };
}

test("parses 2026 single-line delivery slip including weighed items", () => {
  const eml = `From: Albert Heijn <noreply@ah.nl>
Date: Thu, 15 Jan 2026 12:58:00 +0100
Subject: Je boodschappen komen eraan!

Bestelnummer: 999000001
Bezorging op donderdag 15 januari 2026 tussen 15:00 en 17:00 uur
Jouw bestelling
Boodschappen 4    20.23
Bonusvoordeel    -2.50
Totaal    18.08

Wat zit er in jouw bestelling?
Boodschappen 4    Aantal    Prijs    Totaal
AH Mozzarella    3    0.85    2.55
AH Scharrel kippenbouten    1    gew.    9.68
Dr. Oetker Ristorante pizza    2    4.00    8.00
Bonusvoordeel
Dr. Oetker Ristorante pizza    -2.50
Overig totaal    0.35
`;
  const parsed = parseSingleEmail(eml);
  assert.equal(parsed.orderKey, "999000001");
  assert.equal(parsed.isoDate, "2026-01-15");
  assert.equal(parsed.kind, "delivery_slip");
  assert.deepEqual(parsed.lines, [
    { qty: 3, name: "AH Mozzarella", cents: 85 },
    { qty: 1, name: "AH Scharrel kippenbouten", cents: 968 },
    { qty: 2, name: "Dr. Oetker Ristorante pizza", cents: 400 },
  ]);
});

test("parses 2020 multiline order confirmation and skips Statiegeld and Voordeel", () => {
  const eml = `From: Albert Heijn <noreply@ah.nl>
Date: Tue, 14 Jan 2020 23:34:53 +0100
Subject: Bedankt voor jouw bestelling voor woensdag 15 januari 2020 18:00-20:00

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
`;
  const parsed = parseSingleEmail(eml);
  assert.equal(parsed.orderKey, "999000002");
  assert.equal(parsed.isoDate, "2020-01-15");
  assert.deepEqual(parsed.lines, [
    { qty: 1, name: "AH Blokjes tomaat in tomatensap", cents: 45 },
    { qty: 1, name: "Grolsch Premium pilsner krat", cents: 1729 },
  ]);
});

test("parses HTML table emails and deduplicates cancelled vs replacement orders", async () => {
  const pubData = {
    items: [
      { s: 1001, t: "AH Mozzarella", now: 89, r: [] },
      { s: 1002, t: "AH Bananen tros", now: 179, r: [] },
    ],
  };
  const mbox = [
    `From ah@ah.nl Mon Jan 13 10:00:00 2020
Subject: Bedankt voor jouw bestelling
Date: Mon, 13 Jan 2020 10:00:00 +0100

Jouw bestelling: 999000001
Bezorging op woensdag 15 januari 2020
Boodschappen 1  Aantal  Prijs  Totaal
AH Mozzarella    1    0.85    0.85
`,
    `From ah@ah.nl Tue Jan 14 10:00:00 2020
Subject: Je bestelling voor woensdag 15 januari 2020 is geannuleerd
Date: Tue, 14 Jan 2020 10:00:00 +0100

Bestelnummer: 999000001
`,
    `From ah@ah.nl Wed Jan 15 09:00:00 2020
Subject: Je boodschappen komen eraan!
Date: Wed, 15 Jan 2020 09:00:00 +0100

<html><body>
<p>Bestelnummer: 999000002</p>
<p>Bezorging op woensdag 15 januari 2020</p>
<table>
<tr><th>Boodschappen 2</th><th>Aantal</th><th>Prijs</th><th>Totaal</th></tr>
<tr><td>AH Mozzarella</td><td>3</td><td>0,85</td><td>2,55</td></tr>
<tr><td>AH Bananen</td><td>2</td><td>1,79</td><td>3,58</td></tr>
</table>
</body></html>
`,
  ].join("");

  const bundle = await parseAHFiles([makeFile("orders.mbox", mbox)], pubData);
  assert.equal(bundle.delivery_shops, 1);
  assert.equal(bundle.entries.length, 2);
  const moz = bundle.entries.find((e) => e.s === 1001);
  const ban = bundle.entries.find((e) => e.s === 1002);
  assert.deepEqual(moz.p, [{ d: 2205, q: 3, c: 85, o: 1 }]);
  assert.deepEqual(ban.p, [{ d: 2205, q: 2, c: 179, o: 1 }]);
});
