package main

import (
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/gin-gonic/gin"
)

// A canned CoinGecko /coins/markets, served by the dev API so the e2e suite
// never touches the real one. Without it the suite shares the keyless demo
// tier's rate limit across runs, and a run fails on a third party's limiter
// rather than on the code.
//
// The stack points dev.coingecko_base_url at this handler; pkg/config's
// production hard-guard refuses to boot when that key is set on a real deploy.
//
// This is a fixture, not a mirror of the market. Ids past the first ten are
// visibly synthetic so a stub-fed coin_snapshots row can never be mistaken for a
// real quote.

// fixturePriceUSD is the price every fixture coin quotes.
//
// It is constant, and equal to the value tests/src/reset_chain_state.ts seeds
// into coin_snapshots for the ten standard test coins — pinned by
// TestFixturePricesAreConstantAndMatchTheSeed, which reads that file as text.
// The snapshot tick writes whatever this endpoint returns every 10 minutes, so
// a moving price would let a long run see prices shift underneath it.
// Equal-to-seed keeps every scoring delta at 0.
//
// Tests that need prices to move set them through POST /snapshots/mock, which
// this value does not affect.
const fixturePriceUSD = 1000.0

// fixtureCatalogSize is the number of coins the fixture serves: CoinGecko's own
// maximum page size, so a top-200 request (the only size production asks for)
// and a top-250 one both work.
const fixtureCatalogSize = 250

// fixtureHistoryHours is how many hourly coin_snapshots rows the dev history
// seed writes per coin, ending at the seed moment. It is the draft screen's own
// window (handlers.change24hWindow), because the whole point of the seed is to
// give GET /coins/simple/price a 24h-old baseline and a trend line to answer
// with on a stack that booted a minute ago.
const fixtureHistoryHours = 24

// e2eTestCoins are the ten real CoinGecko ids the Deno suite drafts, swaps and
// scores with, and the same ten reset_chain_state.ts seeds snapshots for. They
// sit at the front of the catalog in a fixed order so they are always inside any
// top-N the suite asks for. Everything after them is synthetic padding, there
// only so a top-200 league is a real 200-coin league.
//
// The image URLs are the real CoinGecko asset URLs. Nothing fetches them; they
// are here because a fixture answering "" where the real service answers a URL
// cannot catch a frontend that forgot to read the field.
var e2eTestCoins = []struct {
	id     models.CoinID
	symbol string
	image  string
}{
	{"bitcoin", "btc", "https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png"},
	{"ethereum", "eth", "https://coin-images.coingecko.com/coins/images/279/large/ethereum.png"},
	{"solana", "sol", "https://coin-images.coingecko.com/coins/images/4128/large/solana.png"},
	{"cardano", "ada", "https://coin-images.coingecko.com/coins/images/975/large/cardano.png"},
	{"ripple", "xrp", "https://coin-images.coingecko.com/coins/images/44/large/xrp-symbol-white-128.png"},
	{"polkadot", "dot", "https://coin-images.coingecko.com/coins/images/12171/large/polkadot.png"},
	{"dogecoin", "doge", "https://coin-images.coingecko.com/coins/images/5/large/dogecoin.png"},
	{"litecoin", "ltc", "https://coin-images.coingecko.com/coins/images/2/large/litecoin.png"},
	{"tron", "trx", "https://coin-images.coingecko.com/coins/images/1094/large/tron-logo.png"},
	{"stellar", "xlm", "https://coin-images.coingecko.com/coins/images/100/large/fmpFRHHQ_400x400.jpg"},
}

// fixtureCoin is what this endpoint serves. It is coingecko.Coin and nothing
// else: pkg/coingecko is the only caller, and the fields it decodes are the
// fields the fixture needs to answer with.
//
// It used to carry a 24h percentage and a 168-point sparkline as well, for a
// browser that called this endpoint directly. The browser reads prices from our
// own API now (issue #176), so those two fields had no reader left. The
// percentage still exists — as fixtureChange24h below, the shape the seeded
// snapshot history ramps to.
type fixtureCoin struct {
	coingecko.Coin
}

// fixtureCatalog is the ordered coin list this endpoint serves, built once at
// init. Market caps are strictly decreasing, so "top N" is a stable prefix
// rather than something that depends on sort tie-breaking.
var fixtureCatalog = buildFixtureCatalog()

func buildFixtureCatalog() []fixtureCoin {
	out := make([]fixtureCoin, 0, fixtureCatalogSize)
	for i, c := range e2eTestCoins {
		out = append(out, fixtureCoin{coingecko.Coin{
			Id:            c.id,
			Symbol:        c.symbol,
			Image:         c.image,
			Current_price: fixturePriceUSD,
			Market_cap:    fixtureMarketCap(i),
		}})
	}
	for i := len(e2eTestCoins); i < fixtureCatalogSize; i++ {
		// Zero-padded so the ids sort the same way lexically and numerically.
		// Image is empty: that is the shape a coin too new for CoinGecko's asset
		// host takes, and the frontend's ticker-circle fallback needs a coin in
		// the fixture that exercises it.
		out = append(out, fixtureCoin{coingecko.Coin{
			Id:            fmt.Sprintf("fixture-coin-%03d", i+1),
			Symbol:        fmt.Sprintf("fx%03d", i+1),
			Image:         "",
			Current_price: fixturePriceUSD,
			Market_cap:    fixtureMarketCap(i),
		}})
	}
	return out
}

// fixtureMarketCap gives rank i a strictly larger cap than rank i+1, so
// GetTopCoinIDs' prefix is deterministic. The magnitudes are arbitrary.
func fixtureMarketCap(rank int) float64 {
	return float64((fixtureCatalogSize - rank) * 1_000_000_000)
}

// fixtureChange24h is the 24h percentage for the coin at `rank`. The browser
// suite asserts which coin is best and which is worst, so it depends on the
// formula exactly:
//
//	change(rank) = 12.5 - 2.5*rank    for rank 0..9   (the ten real test coins)
//	change(rank) = 0.25               for rank >= 10  (the synthetic padding)
//
// Rank 0 is the single biggest gainer at +12.5%, rank 9 the single biggest loser
// at -10%, with distinct values and both signs in between. Rank 5 is exactly 0%,
// the one value the up-or-down coloring must not get wrong.
//
// The padding sits above every loser and below every gainer, so a padding coin
// can never become the best or worst pick however long the catalog grows; ties
// among the padding break deterministically by ticker (autoDraft's rule).
//
// It is the shape of the seeded PAST, never of the present: the live quote this
// endpoint serves is the constant fixturePriceUSD, and the percentage is what
// fixtureHistorySnapshots ramps from.
func fixtureChange24h(rank int) float64 {
	if rank >= len(e2eTestCoins) {
		return 0.25
	}
	return 12.5 - 2.5*float64(rank)
}

// fixtureHistorySnapshots is the whole fixture catalog's last 24 hours, one row
// per coin per hour, oldest exactly fixtureHistoryHours before `now` and newest
// at `now`. Each coin ramps linearly from the price its fixtureChange24h
// implies to fixturePriceUSD, so GET /coins/simple/price answers the documented
// percentage and a trend line that slopes the way that percentage reads.
//
// WHY THE STACK NEEDS THIS AT ALL. coin_snapshots is the draft screen's price
// source now, and the scheduler's tick only ever writes "now" — so a stack that
// booted a minute ago has one row per coin, no 24h baseline, no series, and a
// draft screen with the auto-pick buttons disabled. This is what makes the
// browser suite's Best/Worst 24h assertions answerable on a clean boot.
//
// IT DOES NOT MOVE ANY SCORE. Every row is in the past and the newest is
// fixturePriceUSD, which is what reset_chain_state.ts seeds at now() and what
// the tick keeps writing. A league the API suite creates starts at or after
// now, so its baseline is that fresh row, never this ramp.
//
// THE PERCENTAGE DECAYS WITH STACK AGE, AND THE ORDER DOES NOT. As the stack
// runs past the seed moment the 24h baseline walks up each coin's ramp, so every
// percentage shrinks toward 0. The shrink is monotonic in the ramp's start
// price, which is monotonic in fixtureChange24h, so rank 0 stays the single
// biggest gainer and rank 9 the single biggest loser however long the stack has
// been up — which is the only property the browser suite asserts.
func fixtureHistorySnapshots(now time.Time) []models.CoinSnapshot {
	out := make([]models.CoinSnapshot, 0, len(fixtureCatalog)*(fixtureHistoryHours+1))
	for rank, coin := range fixtureCatalog {
		start := fixturePriceUSD / (1 + fixtureChange24h(rank)/100)
		for h := fixtureHistoryHours; h >= 0; h-- {
			t := float64(fixtureHistoryHours-h) / float64(fixtureHistoryHours)
			out = append(out, models.CoinSnapshot{
				Time:      now.Add(-time.Duration(h) * time.Hour),
				CoinID:    coin.Id,
				CoinValue: start + (fixturePriceUSD-start)*t,
			})
		}
	}
	return out
}

// devCoinGeckoMarkets serves GET /coingecko/coins/markets, the only CoinGecko
// endpoint pkg/coingecko calls. It implements the two query shapes that client
// produces:
//
//	ids=a,b,c          → the catalog entries with those ids (ValidateCoins,
//	                     GetCoinMetaCached, GetCoinsByIDs)
//	per_page=N&page=P  → a page of the whole catalog (GetTopCoinIDs)
//
// vs_currency is ignored: the fixture always answers USD, which is the only
// currency either caller asks for. per_page is irrelevant to the ids shape,
// where the id list is the selection.
//
// Ids absent from the catalog are omitted rather than invented, because that
// omission is how ValidateCoins decides a coin id is invalid.
//
// No CORS header: the only caller is a Go process on this machine. The browser
// reads prices from our own API (issue #176), and a wildcard here would be an
// allowance nothing needs.
func devCoinGeckoMarkets(c *gin.Context) {
	if ids := c.Query("ids"); ids != "" {
		c.JSON(http.StatusOK, fixtureCoinsByID(strings.Split(ids, ",")))
		return
	}

	// CoinGecko's own defaults: 100 per page, page 1.
	perPage := clampQueryInt(c, "per_page", 100, 1, fixtureCatalogSize)
	page := clampQueryInt(c, "page", 1, 1, 1_000_000)

	start := (page - 1) * perPage
	if start >= len(fixtureCatalog) {
		// An empty page, never null: GetTopCoinIDs reads a short page as "source
		// exhausted", so this is what terminates its paging loop.
		c.JSON(http.StatusOK, []fixtureCoin{})
		return
	}
	end := start + perPage
	if end > len(fixtureCatalog) {
		end = len(fixtureCatalog)
	}
	c.JSON(http.StatusOK, fixtureCatalog[start:end])
}

// fixtureCoinsByID returns the requested ids in catalog order (market cap
// descending), matching the real endpoint. GetCoinsByIDs re-sorts by market cap,
// so returning request order would hide an ordering bug rather than surface it.
func fixtureCoinsByID(ids []string) []fixtureCoin {
	want := make(map[models.CoinID]struct{}, len(ids))
	for _, id := range ids {
		want[strings.TrimSpace(id)] = struct{}{}
	}
	out := make([]fixtureCoin, 0, len(ids))
	for _, coin := range fixtureCatalog {
		if _, ok := want[coin.Id]; ok {
			out = append(out, coin)
		}
	}
	return out
}

// clampQueryInt reads a positive integer query param, falling back to def when
// absent or unparseable and clamping into [min, max]. It answers 200 to garbage
// rather than 400: a malformed request here is a bug in the caller, and the
// caller's own error handling is what the suite tests.
func clampQueryInt(c *gin.Context, key string, def, min, max int) int {
	n, err := strconv.Atoi(c.Query(key))
	if err != nil || n < min {
		n = def
	}
	if n > max {
		n = max
	}
	return n
}
