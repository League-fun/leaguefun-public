package card

import "testing"

func TestSourceCurrencyIsEuroInTheEuroAreaOnly(t *testing.T) {
	for country, want := range map[string]string{
		"FR": "eur", "fr": "eur", " NL ": "eur", "BG": "eur", "HR": "eur", "VA": "eur", "XK": "eur",
		"RE": "eur", "GP": "eur", "AX": "eur",
		"GB": "usd", "CH": "usd", "PL": "usd", "DK": "usd", "SE": "usd", "US": "usd",
		"T1": "usd", "XX": "usd", "": "usd",
	} {
		if got := SourceCurrency(country); got != want {
			t.Errorf("SourceCurrency(%q) = %q, want %q", country, got, want)
		}
	}
}
