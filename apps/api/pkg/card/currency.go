package card

import (
	"slices"
	"strings"
)

// CountryHeader is the request country Cloudflare adds. A forged value only
// picks between the two currencies, and Aurea still checks eligibility from
// customerIp, so it needs no trusted-proxy check.
const CountryHeader = "CF-IPCountry"

// Euro area members (Bulgaria from 2026), the states that use the euro without
// membership, and the euro territories Cloudflare reports under their own codes.
var euroCountries = []string{
	"AT", "BE", "BG", "CY", "DE", "EE", "ES", "FI", "FR", "GR", "HR",
	"IE", "IT", "LT", "LU", "LV", "MT", "NL", "PT", "SI", "SK",
	"AD", "MC", "ME", "SM", "VA", "XK",
	"AX", "BL", "GF", "GP", "MF", "MQ", "PM", "RE", "YT",
}

// SourceCurrency picks EUR in the euro area and USD elsewhere. Without it,
// Aurea opens every session in the tenant default whatever the player's
// location (docs/DECISIONS.md, 2026-10-07).
func SourceCurrency(country string) string {
	if slices.Contains(euroCountries, strings.ToUpper(strings.TrimSpace(country))) {
		return "eur"
	}
	return "usd"
}

func otherCurrency(currency string) string {
	if currency == "eur" {
		return "usd"
	}
	return "eur"
}
