package handlers

// leagues_coins_test.go covers enrichSupportedCoins — the one function that
// decides what `supported_coins[]` looks like on the wire, and therefore
// whether the draft screen can render a ticker and a logo for a coin.
//
// It builds a real coingecko.Client against an httptest /coins/markets rather
// than faking the client: the failure this function exists to survive is a
// CoinGecko round trip going wrong, and a fake would let the degradation path
// be asserted against a shape the real client never produces.

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const ponsLogo = "https://coin-images.coingecko.com/coins/images/99999/large/pons.png"

// coinsApp returns an App whose CgClient talks to a stub /coins/markets serving
// `body`, plus a call counter. Nothing else on App is populated —
// enrichSupportedCoins reads only CgClient.
func coinsApp(t *testing.T, status int, body string) (*App, func() int) {
	t.Helper()
	calls := 0
	mux := http.NewServeMux()
	mux.HandleFunc("/coins/markets", func(w http.ResponseWriter, _ *http.Request) {
		calls++
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return &App{
		CgClient: coingecko.NewClientWithBaseURL("", coingecko.PlanDemo, srv.URL),
	}, func() int { return calls }
}

// TestEnrichSupportedCoinsCarriesSymbolAndImage is the wire contract: id,
// ticker, logo URL, in the league's own coin order.
func TestEnrichSupportedCoinsCarriesSymbolAndImage(t *testing.T) {
	app, _ := coinsApp(t, http.StatusOK, `[
		{"id":"bitcoin","symbol":"btc","image":"https://x/btc.png","current_price":64000,"market_cap":2},
		{"id":"pons","symbol":"pons","image":"`+ponsLogo+`","current_price":0.1,"market_cap":1}
	]`)

	// Deliberately NOT CoinGecko's own order: the response must follow the
	// league's supported_coins order, since the draft screen's default sort is
	// exactly this list. Every pool the product builds is already market-cap
	// ranked, which is what that sort is labelled.
	got := app.enrichSupportedCoins([]models.CoinID{"pons", "bitcoin"})

	if len(got) != 2 {
		t.Fatalf("got %d entries, want 2", len(got))
	}
	if got[0].Id != "pons" || got[0].Symbol != "pons" || got[0].Image != ponsLogo {
		t.Errorf("got[0] = %+v, want pons with its logo URL", got[0])
	}
	if got[1].Id != "bitcoin" || got[1].Image != "https://x/btc.png" {
		t.Errorf("got[1] = %+v, want bitcoin with its logo URL", got[1])
	}
}

// TestEnrichSupportedCoinsDegradesToEmptyStrings: a failing CoinGecko must not
// fail the league response. Coin IDS are still usable — the frontend falls back
// to the id for a label and to a generated ticker circle for the logo — and
// blanking a league instead is the outage that looked like a league-phase bug.
func TestEnrichSupportedCoinsDegradesToEmptyStrings(t *testing.T) {
	app, _ := coinsApp(t, http.StatusInternalServerError, `{"error":"nope"}`)

	got := app.enrichSupportedCoins([]models.CoinID{"bitcoin", "pons"})

	if len(got) != 2 {
		t.Fatalf("got %d entries, want 2 — the ids must survive a CoinGecko outage", len(got))
	}
	for i, coin := range got {
		if coin.Id == "" {
			t.Errorf("got[%d] lost its id", i)
		}
		// EMPTY STRING, never null: the frontend checks emptiness and nothing
		// else, on both fields.
		if coin.Symbol != "" || coin.Image != "" {
			t.Errorf("got[%d] = %+v, want empty symbol and image", i, coin)
		}
	}
}

// TestEnrichSupportedCoinsFillsBlanksForCoinsCoinGeckoOmitted: a coin the
// service does not know about (a delisted id still in an old league's pool)
// gets blanks, while its neighbours keep their real values.
func TestEnrichSupportedCoinsFillsBlanksForUnknownCoins(t *testing.T) {
	app, _ := coinsApp(t, http.StatusOK,
		`[{"id":"bitcoin","symbol":"btc","image":"https://x/btc.png","current_price":1,"market_cap":1}]`)

	got := app.enrichSupportedCoins([]models.CoinID{"bitcoin", "delisted-coin"})

	if got[0].Symbol != "btc" {
		t.Errorf("got[0] = %+v, want the resolved bitcoin", got[0])
	}
	if got[1].Id != "delisted-coin" || got[1].Symbol != "" || got[1].Image != "" {
		t.Errorf("got[1] = %+v, want the id with empty symbol and image", got[1])
	}
}

// TestEnrichSupportedCoinsSkipsTheFetchForAnEmptyPool guards the hot path:
// HandleGetLeagues calls this per league, and a league with no coins must not
// cost a CoinGecko round trip.
func TestEnrichSupportedCoinsSkipsTheFetchForAnEmptyPool(t *testing.T) {
	app, calls := coinsApp(t, http.StatusOK, `[]`)

	if got := app.enrichSupportedCoins(nil); len(got) != 0 {
		t.Errorf("got %+v, want an empty slice", got)
	}
	if calls() != 0 {
		t.Errorf("made %d CoinGecko requests for an empty pool, want 0", calls())
	}
}

// TestEnrichSupportedCoinsSharesOneCacheAcrossLeagues is the property
// HandleGetLeagues' primer call depends on: it warms the cache once for every
// coin across every listed league, and each league's enrichment then resolves
// for free. Without a shared cache a 20-league page would be 20 round trips.
func TestEnrichSupportedCoinsSharesOneCacheAcrossLeagues(t *testing.T) {
	app, calls := coinsApp(t, http.StatusOK,
		`[{"id":"bitcoin","symbol":"btc","image":"https://x/btc.png","current_price":1,"market_cap":1}]`)

	first := app.enrichSupportedCoins([]models.CoinID{"bitcoin"})
	second := app.enrichSupportedCoins([]models.CoinID{"bitcoin"})

	if first[0] != second[0] {
		t.Errorf("second league saw %+v, first saw %+v", second[0], first[0])
	}
	// The logo has to come back from the CACHE too — a cache holding only the
	// symbol would serve a blank image for the rest of the TTL while looking
	// perfectly correct on the first request of a cold process.
	if second[0].Image != "https://x/btc.png" {
		t.Errorf("cached image = %q, want the logo URL", second[0].Image)
	}
	if calls() != 1 {
		t.Errorf("made %d requests for the same coin, want 1", calls())
	}
}
