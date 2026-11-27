package backfill

import "testing"

func TestParseAHArchiveHTML(t *testing.T) {
	html2016 := `<html><head><title>AH Olijfolie extra vierge (1 l) online bestellen | AH.nl</title></head>
<body><span itemprop="offers" itemscope itemtype="http://schema.org/Offer"><meta itemprop="priceCurrency" content="EUR"/><meta itemprop="price" content="5.05"/></span></body></html>`
	p1, ok := ParseAHArchiveHTML(html2016)
	if !ok || p1.PriceCents != 505 || p1.PackSize != "1 l" {
		t.Fatalf("2016 parse failed: ok=%v got=%+v", ok, p1)
	}

	html2021 := `<html><head><script type="application/ld+json">{"@type":"Product","name":"AH Biologisch Volle yoghurt","brand":{"name":"AH Biologisch"},"offers":{"priceCurrency":"EUR","price":"1.49"}}</script></head>
<body><span class="product-card-hero-price_unitSize__xyz">1 l</span></body></html>`
	p2, ok := ParseAHArchiveHTML(html2021)
	if !ok || p2.PriceCents != 149 || p2.PackSize != "1 l" || p2.Brand != "AH Biologisch" {
		t.Fatalf("2021 parse failed: ok=%v got=%+v", ok, p2)
	}
}
