package handlers

// Tests for HandleGetCoinPrices (coins.go): the read-only price endpoint must
// serve ONLY what the snapshot pipeline persisted (no external fetch to fall
// back to), mirror the CoinGecko /simple/price shape plus usd_24h_series, and
// omit — not zero — both 24h fields when the snapshots to derive them are
// absent. The omission contract is asserted over the raw decoded JSON map,
// because a struct round-trip cannot tell an omitted key from a
// present-but-zero one.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/gin-gonic/gin"
)

// coinPriceStore is a minimal panic-stub fake (monorepo fake-store convention:
// the embedded nil interface nil-panics on anything HandleGetCoinPrices should
// never touch). It emulates the real repo's contract of returning only rows for
// the ids that were actually requested.
type coinPriceStore struct {
	store.Store

	latest   map[models.CoinID]models.CoinSnapshot
	baseline map[models.CoinID]models.CoinSnapshot
	series   map[models.CoinID][]models.CoinSnapshot

	gotLatestIDs   []models.CoinID
	gotBaselineIDs []models.CoinID
	gotBaselineAt  time.Time
	gotSeriesSince time.Time
}

func (s *coinPriceStore) CoinSnapshot() store.CoinSnapshotRepo {
	return &coinPriceSnapshotRepo{s: s}
}

type coinPriceSnapshotRepo struct {
	store.CoinSnapshotRepo
	s *coinPriceStore
}

func filterSnaps(all map[models.CoinID]models.CoinSnapshot, ids []models.CoinID) map[models.CoinID]models.CoinSnapshot {
	out := make(map[models.CoinID]models.CoinSnapshot)
	for _, id := range ids {
		if snap, ok := all[id]; ok {
			out[id] = snap
		}
	}
	return out
}

func (r *coinPriceSnapshotRepo) GetLatestByCoins(_ context.Context, ids []models.CoinID) (map[models.CoinID]models.CoinSnapshot, error) {
	r.s.gotLatestIDs = ids
	return filterSnaps(r.s.latest, ids), nil
}

func (r *coinPriceSnapshotRepo) GetClosestAtOrBefore(_ context.Context, ids []models.CoinID, at time.Time) (map[models.CoinID]models.CoinSnapshot, error) {
	r.s.gotBaselineIDs = ids
	r.s.gotBaselineAt = at
	return filterSnaps(r.s.baseline, ids), nil
}

func (r *coinPriceSnapshotRepo) GetHourlySeriesSince(_ context.Context, ids []models.CoinID, since time.Time) (map[models.CoinID][]models.CoinSnapshot, error) {
	r.s.gotSeriesSince = since
	out := make(map[models.CoinID][]models.CoinSnapshot)
	for _, id := range ids {
		if rows, ok := r.s.series[id]; ok {
			out[id] = rows
		}
	}
	return out, nil
}

// rawEntry is one coin's response object with its values left undecoded, so a
// test can ask which KEYS are present before it asks what they hold.
type rawEntry map[string]json.RawMessage

func runGetCoinPrices(t *testing.T, st store.Store, rawQuery string) (int, map[string]rawEntry) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/coins/simple/price?"+rawQuery, nil)

	app := &App{store: st}
	app.HandleGetCoinPrices(c)

	var body map[string]rawEntry
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("decode response body: %v (raw=%s)", err, rec.Body.Bytes())
		}
	}
	return rec.Code, body
}

func number(t *testing.T, entry rawEntry, key string) float64 {
	t.Helper()
	var out float64
	if err := json.Unmarshal(entry[key], &out); err != nil {
		t.Fatalf("decode %s: %v (raw=%s)", key, err, entry[key])
	}
	return out
}

func series(t *testing.T, entry rawEntry) []float64 {
	t.Helper()
	var out []float64
	if err := json.Unmarshal(entry["usd_24h_series"], &out); err != nil {
		t.Fatalf("decode usd_24h_series: %v (raw=%s)", err, entry["usd_24h_series"])
	}
	return out
}

func snapAt(id models.CoinID, value float64) models.CoinSnapshot {
	return models.CoinSnapshot{Time: time.Now(), CoinID: id, CoinValue: value}
}

func TestGetCoinPrices_MissingIDsIs400(t *testing.T) {
	for _, query := range []string{"", "ids=", "ids=%20", "ids=,%20,"} {
		code, _ := runGetCoinPrices(t, &coinPriceStore{}, query)
		if code != http.StatusBadRequest {
			t.Errorf("query %q: status = %d, want 400", query, code)
		}
	}
}

func TestGetCoinPrices_TooManyIDsIs400(t *testing.T) {
	ids := ""
	for i := 0; i < maxPriceIDs+1; i++ {
		if i > 0 {
			ids += ","
		}
		ids += "coin-" + string(rune('a'+i%26)) + "-" + time.Duration(i).String()
	}
	code, _ := runGetCoinPrices(t, &coinPriceStore{}, "ids="+ids)
	if code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400 for %d ids", code, maxPriceIDs+1)
	}
}

func TestGetCoinPrices_ServesSnapshotPricesWithChange(t *testing.T) {
	st := &coinPriceStore{
		latest: map[models.CoinID]models.CoinSnapshot{
			"bitcoin": snapAt("bitcoin", 110),
		},
		baseline: map[models.CoinID]models.CoinSnapshot{
			"bitcoin": snapAt("bitcoin", 100),
		},
		series: map[models.CoinID][]models.CoinSnapshot{
			"bitcoin": {snapAt("bitcoin", 100), snapAt("bitcoin", 105), snapAt("bitcoin", 110)},
		},
	}
	code, body := runGetCoinPrices(t, st, "ids=bitcoin&vs_currencies=usd&include_24hr_change=true")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}
	entry, ok := body["bitcoin"]
	if !ok {
		t.Fatalf("response has no bitcoin entry: %v", body)
	}
	if got := number(t, entry, "usd"); got != 110 {
		t.Errorf("usd = %v, want 110 (the latest snapshot value)", got)
	}
	// (110-100)/100*100 = +10%.
	if got := number(t, entry, "usd_24h_change"); got != 10 {
		t.Errorf("usd_24h_change = %v, want 10", got)
	}
	if got := series(t, entry); !reflect.DeepEqual(got, []float64{100, 105, 110}) {
		t.Errorf("usd_24h_series = %v, want the hourly closes in order", got)
	}
	// Both 24h reads must target ~24h ago, not now, and the same instant: a
	// series over a different window than the percentage beside it would
	// contradict it on screen.
	if age := time.Since(st.gotBaselineAt); age < change24hWindow-time.Minute {
		t.Errorf("baseline target only %v old, want ~%v", age, change24hWindow)
	}
	if !st.gotSeriesSince.Equal(st.gotBaselineAt) {
		t.Errorf("series starts at %v but the baseline targets %v", st.gotSeriesSince, st.gotBaselineAt)
	}
}

func TestGetCoinPrices_OmitsChangeWithoutBaseline(t *testing.T) {
	st := &coinPriceStore{
		latest: map[models.CoinID]models.CoinSnapshot{
			"ethereum": snapAt("ethereum", 42.5),
		},
		// No baseline: the coin started being snapshotted less than 24h ago.
	}
	code, body := runGetCoinPrices(t, st, "ids=ethereum")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}
	entry := body["ethereum"]
	if got := number(t, entry, "usd"); got != 42.5 {
		t.Errorf("usd = %v, want 42.5", got)
	}
	if _, present := entry["usd_24h_change"]; present {
		t.Errorf("usd_24h_change must be OMITTED without a 24h baseline; got %v", entry)
	}
}

// TestGetCoinPrices_OmitsSeriesShorterThanTwoPoints pins the other half of the
// omission contract. One point draws no line, and a single-element array would
// invite a caller to draw a flat one through a price that has moved.
func TestGetCoinPrices_OmitsSeriesShorterThanTwoPoints(t *testing.T) {
	st := &coinPriceStore{
		latest: map[models.CoinID]models.CoinSnapshot{
			"solana": snapAt("solana", 20),
			"tron":   snapAt("tron", 30),
		},
		series: map[models.CoinID][]models.CoinSnapshot{
			// Snapshotted once: the shape of a coin the pipeline met minutes ago.
			"solana": {snapAt("solana", 20)},
		},
	}
	code, body := runGetCoinPrices(t, st, "ids=solana,tron")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}
	if _, present := body["solana"]["usd_24h_series"]; present {
		t.Errorf("a one-point series must be OMITTED; got %v", body["solana"])
	}
	if _, present := body["tron"]["usd_24h_series"]; present {
		t.Errorf("a coin with no series rows must have no usd_24h_series; got %v", body["tron"])
	}
}

func TestGetCoinPrices_UnknownIDIsAbsent(t *testing.T) {
	st := &coinPriceStore{
		latest: map[models.CoinID]models.CoinSnapshot{
			"bitcoin": snapAt("bitcoin", 1),
		},
	}
	code, body := runGetCoinPrices(t, st, "ids=bitcoin,never-snapshotted")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}
	if _, present := body["never-snapshotted"]; present {
		t.Errorf("an id with no snapshot must be absent from the response (CoinGecko-compatible), got %v", body)
	}
	if _, present := body["bitcoin"]; !present {
		t.Errorf("known id missing from response: %v", body)
	}
}

func TestGetCoinPrices_DedupesAndTrimsIDs(t *testing.T) {
	st := &coinPriceStore{latest: map[models.CoinID]models.CoinSnapshot{}}
	code, _ := runGetCoinPrices(t, st, "ids=bitcoin,%20bitcoin%20,,ethereum")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}
	want := []models.CoinID{"bitcoin", "ethereum"}
	if !reflect.DeepEqual(st.gotLatestIDs, want) {
		t.Errorf("snapshot query ids = %v, want deduped+trimmed %v", st.gotLatestIDs, want)
	}
}
