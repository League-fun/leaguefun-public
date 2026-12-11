package main

import (
	"math"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/gin-gonic/gin"
)

// fixtureRouter mounts the canned endpoint on the same path dev/up.sh points
// dev.coingecko_base_url at.
func fixtureRouter() *gin.Engine {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/coingecko/coins/markets", devCoinGeckoMarkets)
	return router
}

// fixtureClient stands the canned endpoint up on a real socket and points a
// real coingecko.Client at it through the same base-URL override dev/up.sh
// configures. Every test below therefore exercises the ACTUAL client code
// path — paging, id batching, JSON decoding — against the stub, which is the
// only thing that makes the stub trustworthy as an e2e dependency. A fresh
// client per test keeps its in-memory caches from leaking between cases.
func fixtureClient(t *testing.T) *coingecko.Client {
	t.Helper()
	srv := httptest.NewServer(fixtureRouter())
	t.Cleanup(srv.Close)
	return coingecko.NewClientWithBaseURL("", coingecko.PlanDemo, srv.URL+"/coingecko")
}

// TestFixtureServesTheTop200 is the case the whole stub exists for: auto-mode
// league create calls GetTopCoinIDsCached(200), and any error from it becomes
// a 503 (api/handlers/leagues.go). Against the live demo tier that call is
// what a rate limit takes out; against the fixture it must always produce a
// full 200.
func TestFixtureServesTheTop200(t *testing.T) {
	ids, err := fixtureClient(t).GetTopCoinIDsCached(200)
	if err != nil {
		t.Fatalf("GetTopCoinIDsCached(200): %v", err)
	}
	if len(ids) != 200 {
		t.Fatalf("got %d ids, want 200", len(ids))
	}
	// The ten the Deno suite drafts with must be inside any top-N, in a fixed
	// order — the suite seeds snapshots for exactly these and draws teams from
	// the league's supported_coins.
	for i, want := range e2eTestCoins {
		if ids[i] != want.id {
			t.Errorf("ids[%d] = %q, want %q", i, ids[i], want.id)
		}
	}
}

// TestFixturePagingTerminates guards the loop shape in GetTopCoinIDs: it pages
// until a short page says "source exhausted". A stub that answered a full page
// forever, or answered null past the end, would hang or panic the caller
// instead of stopping.
func TestFixturePagingTerminates(t *testing.T) {
	ids, err := fixtureClient(t).GetTopCoinIDs(fixtureCatalogSize + 50)
	if err != nil {
		t.Fatalf("GetTopCoinIDs past the end of the catalog: %v", err)
	}
	if len(ids) != fixtureCatalogSize {
		t.Fatalf("got %d ids, want the whole catalog (%d)", len(ids), fixtureCatalogSize)
	}
}

// TestFixtureValidationRejectsUnknownIDs pins the one behavior a naive stub
// gets wrong. ValidateCoins decides an id is invalid by its ABSENCE from the
// response, so an echo-everything stub would report every typo as a valid
// coin and silently disable manual-mode validation in the e2e suite.
func TestFixtureValidationRejectsUnknownIDs(t *testing.T) {
	result, err := fixtureClient(t).ValidateCoinsCached([]models.CoinID{"bitcoin", "ethereum", "not-a-real-coin"})
	if err != nil {
		t.Fatalf("ValidateCoinsCached: %v", err)
	}
	if result.AllValid {
		t.Error("AllValid = true, want false — the unknown id must not validate")
	}
	if len(result.Invalid) != 1 || result.Invalid[0] != "not-a-real-coin" {
		t.Errorf("Invalid = %v, want [not-a-real-coin]", result.Invalid)
	}
	if len(result.Valid) != 2 {
		t.Errorf("Valid = %v, want bitcoin and ethereum", result.Valid)
	}
}

// TestFixtureResolvesCoinMeta covers GetCoinMetaCached, the path whose failure
// is user-visible as an empty coin list at enrollment.
func TestFixtureResolvesCoinMeta(t *testing.T) {
	meta, err := fixtureClient(t).GetCoinMetaCached([]models.CoinID{"bitcoin", "ethereum", "not-a-real-coin"})
	if err != nil {
		t.Fatalf("GetCoinMetaCached: %v", err)
	}
	if meta["bitcoin"].Symbol != "btc" || meta["ethereum"].Symbol != "eth" {
		t.Errorf("meta = %v, want btc/eth for bitcoin/ethereum", meta)
	}
	// The logo URL travels with the symbol, out of the same row and the same
	// cache entry — this is what puts `supported_coins[].image` on the wire.
	if meta["bitcoin"].Image != e2eTestCoins[0].image {
		t.Errorf("bitcoin image = %q, want %q", meta["bitcoin"].Image, e2eTestCoins[0].image)
	}
	if _, ok := meta["not-a-real-coin"]; ok {
		t.Error("an unknown id resolved to metadata; it must simply be absent")
	}
}

// TestFixtureCatalogCarriesTheLogoShape pins the two image shapes the frontend
// has to render: a real CoinGecko URL, and the empty string a coin too new for
// that asset host takes. The padding is the second one on purpose — without a
// coin that has no logo, the ticker-circle fallback has nothing to exercise.
func TestFixtureCatalogCarriesTheLogoShape(t *testing.T) {
	byID := make(map[models.CoinID]fixtureCoin, len(fixtureCatalog))
	for _, coin := range fixtureCatalog {
		byID[coin.Id] = coin
	}
	if got := byID["bitcoin"].Image; got != e2eTestCoins[0].image {
		t.Errorf("bitcoin image = %q, want %q", got, e2eTestCoins[0].image)
	}
	if got := byID["fixture-coin-011"].Image; got != "" {
		t.Errorf("synthetic padding carries image %q, want empty", got)
	}
}

// TestFixtureHistoryAnswersTheDraftScreen covers what the seeded snapshot
// history has to be worth on a freshly booted stack: a 24h-old baseline that
// yields exactly fixtureChange24h, and a series that slopes the way that
// percentage reads. Without it the draft screen shows a price and nothing else,
// and the browser suite's Best/Worst 24h buttons are disabled with no coin to
// rank — which is a silent degrade rather than a failure.
func TestFixtureHistoryAnswersTheDraftScreen(t *testing.T) {
	now := time.Date(2026, 9, 18, 12, 0, 0, 0, time.UTC)
	byCoin := make(map[models.CoinID][]models.CoinSnapshot)
	for _, row := range fixtureHistorySnapshots(now) {
		byCoin[row.CoinID] = append(byCoin[row.CoinID], row)
	}

	if len(byCoin) != len(fixtureCatalog) {
		t.Fatalf("history covers %d coins, want the whole catalog (%d)", len(byCoin), len(fixtureCatalog))
	}

	// The two poles among the ten real coins, plus one padding coin: the same
	// three the Best/Worst assertions depend on staying ordered.
	for _, tc := range []struct {
		id     models.CoinID
		change float64
	}{
		{"bitcoin", fixtureChange24h(0)},
		{"stellar", fixtureChange24h(9)},
		{"fixture-coin-011", fixtureChange24h(10)},
	} {
		rows := byCoin[tc.id]
		if len(rows) != fixtureHistoryHours+1 {
			t.Fatalf("%s has %d rows, want %d", tc.id, len(rows), fixtureHistoryHours+1)
		}

		oldest, newest := rows[0], rows[len(rows)-1]
		if !oldest.Time.Equal(now.Add(-fixtureHistoryHours * time.Hour)) {
			t.Errorf("%s oldest row at %v, want %v", tc.id, oldest.Time, now.Add(-fixtureHistoryHours*time.Hour))
		}
		if !newest.Time.Equal(now) {
			t.Errorf("%s newest row at %v, want %v", tc.id, newest.Time, now)
		}
		// The newest row IS the live quote. A ramp ending anywhere else would
		// move every score the moment the snapshot tick wrote the real one.
		if newest.CoinValue != fixturePriceUSD {
			t.Errorf("%s ends at %v, want the constant price %v", tc.id, newest.CoinValue, fixturePriceUSD)
		}

		// What GET /coins/simple/price computes from these two rows.
		change := (newest.CoinValue - oldest.CoinValue) / oldest.CoinValue * 100
		if math.Abs(change-tc.change) > 1e-9 {
			t.Errorf("%s 24h change = %v, want %v", tc.id, change, tc.change)
		}
		if (newest.CoinValue > oldest.CoinValue) != (tc.change > 0) {
			t.Errorf("%s ramps the wrong way for a %v%% move", tc.id, tc.change)
		}
	}
}

// TestFixtureHistoryKeepsTheBestWorstOrderAsTheStackAges pins the property the
// browser suite actually depends on. The 24h baseline walks up each coin's ramp
// as the stack runs past the seed moment, so every percentage shrinks toward 0.
// The ORDER must not move with it, or Best/Worst 24h would captain a different
// coin on a stack that has been up for a few hours.
func TestFixtureHistoryKeepsTheBestWorstOrderAsTheStackAges(t *testing.T) {
	seeded := time.Date(2026, 9, 18, 12, 0, 0, 0, time.UTC)
	rows := fixtureHistorySnapshots(seeded)

	for _, age := range []time.Duration{0, time.Hour, 6 * time.Hour, 23 * time.Hour} {
		// What GetClosestAtOrBefore would answer for each coin at this age.
		target := seeded.Add(age).Add(-fixtureHistoryHours * time.Hour)
		baseline := make(map[models.CoinID]float64)
		for _, row := range rows {
			if !row.Time.After(target) {
				baseline[row.CoinID] = row.CoinValue
			}
		}

		best, worst := baseline["bitcoin"], baseline["stellar"]
		if best == 0 || worst == 0 {
			t.Fatalf("age %v: no baseline row at or before %v", age, target)
		}
		// A lower baseline against the same current price is a bigger gain, so
		// comparing baselines compares the percentages themselves.
		for i := 1; i < len(e2eTestCoins); i++ {
			id := e2eTestCoins[i].id
			if id != "bitcoin" && baseline[id] <= best {
				t.Errorf("age %v: %s would out-gain bitcoin", age, id)
			}
			if id != "stellar" && baseline[id] >= worst {
				t.Errorf("age %v: %s would out-lose stellar", age, id)
			}
		}
		if pad := baseline["fixture-coin-011"]; pad <= best || pad >= worst {
			t.Errorf("age %v: padding baseline %v escaped the real coins' range (%v..%v)", age, pad, best, worst)
		}
	}
}

// TestFixtureChangesAreDistinctWithBothSigns pins what the Best/Worst 24h
// buttons need from the fixture: among the ten real test coins there is exactly
// one biggest gainer and exactly one biggest loser, with no tie anywhere near
// either end, and the synthetic padding can never displace either.
func TestFixtureChangesAreDistinctWithBothSigns(t *testing.T) {
	seen := make(map[float64]models.CoinID, len(e2eTestCoins))
	best, worst := fixtureChange24h(0), fixtureChange24h(0)
	for i, coin := range e2eTestCoins {
		change := fixtureChange24h(i)
		if other, dup := seen[change]; dup {
			t.Errorf("%s and %s both move %v%% — the best/worst pick would be a coin toss", coin.id, other, change)
		}
		seen[change] = coin.id
		best = max(best, change)
		worst = min(worst, change)
	}
	if best <= 0 || worst >= 0 {
		t.Errorf("changes must straddle zero: best %v, worst %v", best, worst)
	}
	// The padding sits strictly inside the ten's range, so it is never the
	// answer to "best" or "worst" however long the catalog grows.
	pad := fixtureChange24h(len(e2eTestCoins))
	if pad >= best || pad <= worst {
		t.Errorf("padding at %v is outside the real coins' range (%v..%v)", pad, worst, best)
	}
}

// repoRoot walks up from the test's working directory to the directory that
// carries pnpm-workspace.yaml, the one marker every checkout of this repo has
// at its root. Returns "" when it runs out of parents, which the caller turns
// into a hard failure — a conformance check that cannot find its subject must
// never pass quietly.
func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "pnpm-workspace.yaml")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("could not find repo root (no pnpm-workspace.yaml in any parent of the test's working directory)")
		}
		dir = parent
	}
}

// resetChainStateSeedPrice reads the coin_snapshots seed value out of
// reset_chain_state.ts AS TEXT — there is no Go import across languages, so
// this is the same weak-but-real pin `pkg/gateway/constants_conformance_test.go`
// uses against Gateway.sol: a rename or reformat fails loudly, which is the
// point; a change of representation would slip past.
func resetChainStateSeedPrice(t *testing.T) float64 {
	t.Helper()
	path := filepath.Join(repoRoot(t), "apps", "api", "tests", "src", "reset_chain_state.ts")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	re := regexp.MustCompile(`'\$\{c\}',\s*([0-9.]+)\)`)
	m := re.FindSubmatch(raw)
	if m == nil {
		t.Fatalf("reset_chain_state.ts: no `'${c}', <digits>)` seed literal found in the " +
			"coin_snapshots INSERT. If it was reworded, this test must follow it — do not delete " +
			"it, fixturePriceUSD is unguarded without it.")
	}
	v, err := strconv.ParseFloat(string(m[1]), 64)
	if err != nil {
		t.Fatalf("reset_chain_state.ts: seed price %q is not a float: %v", m[1], err)
	}
	return v
}

// TestFixturePricesAreConstantAndMatchTheSeed pins fixturePriceUSD against
// reset_chain_state.ts's own seed, not a second literal typed into this file.
// The scheduler's 10-minute snapshot tick writes whatever this endpoint
// returns into coin_snapshots; reset_chain_state.ts seeds the same table
// before the suite. If the two disagree, a run that outlives one tick sees
// prices move underneath it — a stub built to remove flakiness becoming a new
// source of it.
func TestFixturePricesAreConstantAndMatchTheSeed(t *testing.T) {
	want := resetChainStateSeedPrice(t)
	if fixturePriceUSD != want {
		t.Fatalf("fixturePriceUSD = %v but reset_chain_state.ts seeds %v — update both together",
			fixturePriceUSD, want)
	}

	coins, err := fixtureClient(t).GetCoinsByIDs([]models.CoinID{"bitcoin", "ethereum", "solana", "polkadot"})
	if err != nil {
		t.Fatalf("GetCoinsByIDs: %v", err)
	}
	if len(coins) != 4 {
		t.Fatalf("got %d coins, want 4", len(coins))
	}
	for _, coin := range coins {
		if coin.Current_price != fixturePriceUSD {
			t.Errorf("%s priced at %v, want the constant %v", coin.Id, coin.Current_price, fixturePriceUSD)
		}
	}
}

// TestFixtureCatalogIsStrictlyRanked keeps "top N" a deterministic prefix. With
// tied market caps the ordering would fall out of sort stability, and the
// supported_coins of two identically-created leagues could differ.
func TestFixtureCatalogIsStrictlyRanked(t *testing.T) {
	if len(fixtureCatalog) != fixtureCatalogSize {
		t.Fatalf("catalog has %d entries, want %d", len(fixtureCatalog), fixtureCatalogSize)
	}
	seen := make(map[models.CoinID]struct{}, len(fixtureCatalog))
	for i, coin := range fixtureCatalog {
		if _, dup := seen[coin.Id]; dup {
			t.Errorf("duplicate id %q at rank %d", coin.Id, i)
		}
		seen[coin.Id] = struct{}{}
		// A non-positive price is treated as a degraded quote and skipped.
		if coin.Current_price <= 0 {
			t.Errorf("%s has non-positive price %v", coin.Id, coin.Current_price)
		}
		if i > 0 && coin.Market_cap >= fixtureCatalog[i-1].Market_cap {
			t.Errorf("rank %d (%s, cap %v) is not strictly below rank %d (cap %v)",
				i, coin.Id, coin.Market_cap, i-1, fixtureCatalog[i-1].Market_cap)
		}
	}
}
