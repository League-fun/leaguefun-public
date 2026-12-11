package handlers

// Read-only coin prices, served from coin_snapshots: one price source.
//
// The draft screen shows the same coin_snapshots rows scoring reads, written
// only by scheduler/snapshots.go. A browser fetching CoinGecko directly would
// show a price from a different source than the one its team is scored
// against.
//
// Route and query parameters mirror CoinGecko's GET /simple/price, and the
// response is that shape plus one key. vs_currencies and include_24hr_change
// are accepted and ignored: prices are always USD, and usd_24h_change is
// present whenever a ~24h-old snapshot exists to derive it from.
//
// usd_24h_series is the extra key and the reason the draft screen can read
// prices from here at all. It is the trend line beside each coin, the one thing
// CoinGecko's /simple/price never carried — which is why the browser used to
// call /coins/markets directly and inherit the keyless tier's rate limit
// (issue #176).
//
// No external fetch: an id the pipeline never snapshotted is absent from the
// response, as CoinGecko omits unknown ids.

import (
	"net/http"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/gin-gonic/gin"
	"golang.org/x/sync/errgroup"
)

// maxPriceIDs bounds the three snapshot queries a request can trigger. A league
// holds at most ~200 coins; 250 is CoinGecko's own per-page cap.
const maxPriceIDs = 250

// change24hWindow sets both 24h reads: the usd_24h_change baseline is the
// freshest snapshot at least this old, and usd_24h_series starts here. One
// constant, because a series that spanned a different window than the
// percentage printed beside it would contradict it on screen.
//
// The edge is this process's clock, and the rows carry the scheduler's. A tick
// within the clock skew of the edge can fall on either side of it. NTP bounds
// that skew far below the 10-minute tick, and both reads take the same edge, so
// the worst case is one tick serving as the baseline and as the series' first
// point. No price and no percentage changes.
const change24hWindow = 24 * time.Hour

// coinPrice is one entry of the response map. Every optional field is a pointer
// or a slice with omitempty, so "no data" stays distinguishable from "zero":
// a 0 change reads as a flat mover and a [] series as a coin that never moved,
// and neither is what an absent baseline means.
type coinPrice struct {
	USD          float64   `json:"usd"`
	USD24hChange *float64  `json:"usd_24h_change,omitempty"`
	USD24hSeries []float64 `json:"usd_24h_series,omitempty"`
}

// HandleGetCoinPrices is GET /coins/simple/price?ids=<id>,<id>,...
//
// Public and per-IP rate-limited: prices are decoration, and scoring reads
// coin_snapshots directly.
//
// Serves the latest snapshot at any age, with no as-of field and no
// freshness check — deliberate, not an oversight. docs/DECISIONS.md,
// 2026-09-19 (CerveFi).
func (app *App) HandleGetCoinPrices(c *gin.Context) {
	idsParam := c.Query("ids")
	if strings.TrimSpace(idsParam) == "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": "ids query parameter is required"})
		return
	}

	// A sloppy "a,,b," must not become empty-string ids in the snapshot query.
	seen := make(map[models.CoinID]struct{})
	ids := make([]models.CoinID, 0, 16)
	for _, raw := range strings.Split(idsParam, ",") {
		id := models.CoinID(strings.TrimSpace(raw))
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "ids query parameter is required"})
		return
	}
	if len(ids) > maxPriceIDs {
		c.JSON(http.StatusBadRequest, gin.H{"error": "too many ids (max 250)"})
		return
	}

	since := time.Now().Add(-change24hWindow)

	// The three reads are independent: same ids, no read depends on another's
	// answer. Run sequentially they cost the sum of three index scans over up to
	// 250 coins, on the screen a player waits on before drafting. Concurrently
	// they cost the slowest one. errgroup cancels the siblings as soon as one
	// fails, so a failing request does not pay for the other two.
	var (
		latest   map[models.CoinID]models.CoinSnapshot
		baseline map[models.CoinID]models.CoinSnapshot
		series   map[models.CoinID][]models.CoinSnapshot
	)
	group, gctx := errgroup.WithContext(c.Request.Context())
	group.Go(func() (err error) {
		latest, err = app.store.CoinSnapshot().GetLatestByCoins(gctx, ids)
		return err
	})
	group.Go(func() (err error) {
		baseline, err = app.store.CoinSnapshot().GetClosestAtOrBefore(gctx, ids, since)
		return err
	})
	group.Go(func() (err error) {
		series, err = app.store.CoinSnapshot().GetHourlySeriesSince(gctx, ids, since)
		return err
	})
	if err := group.Wait(); err != nil {
		c.Error(err)
		return
	}

	out := make(map[models.CoinID]coinPrice, len(latest))
	for id, snap := range latest {
		entry := coinPrice{USD: snap.CoinValue}
		if base, ok := baseline[id]; ok && base.CoinValue > 0 {
			change := (snap.CoinValue - base.CoinValue) / base.CoinValue * 100
			entry.USD24hChange = &change
		}
		// One point draws no line, so it is not a series — the renderer would
		// have to reject it anyway, and sending it would only invite a caller to
		// draw a flat line through a price that has moved.
		if points := series[id]; len(points) > 1 {
			entry.USD24hSeries = make([]float64, 0, len(points))
			for _, p := range points {
				entry.USD24hSeries = append(entry.USD24hSeries, p.CoinValue)
			}
		}
		out[id] = entry
	}

	c.JSON(http.StatusOK, out)
}
