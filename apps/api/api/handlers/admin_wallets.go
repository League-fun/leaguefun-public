package handlers

import (
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
)

const (
	unresolvedWalletsDefaultLimit = 50
	unresolvedWalletsMaxLimit     = 200
)

// unresolvedWalletEntry is one row of the unresolved-wallet admin surface. It
// carries the DID, attempt count, timestamp and bucket only: no user handle, no
// contact address, no linked wallet address.
type unresolvedWalletEntry struct {
	PrivyUserID   models.UserID `json:"privy_user_id"`
	Attempts      int           `json:"attempts"`
	LastAttemptAt *time.Time    `json:"last_attempt_at"`
	Bucket        string        `json:"bucket"`
}

// unresolvedWalletsResponse is GET /admin/wallets/unresolved's response body.
// Buckets always carries every key in walletresolve.AllOperatorBuckets,
// zero-filled, so a count of 0 is visible rather than absent. Stuck counts the
// users with at least StuckAttempts attempts. The sweep's warning counts a
// no_embedded_wallet user only when seen in the last 7 days (docs/DECISIONS.md,
// 2026-11-23).
type unresolvedWalletsResponse struct {
	Total         int64                   `json:"total"`
	Buckets       map[string]int64        `json:"buckets"`
	Stuck         int64                   `json:"stuck"`
	StuckAttempts int                     `json:"stuck_attempts"`
	Entries       []unresolvedWalletEntry `json:"entries"`
}

// HandleListUnresolvedWallets implements GET /admin/wallets/unresolved: how
// many users have no recorded wallet, and why, as one total plus a per-bucket
// breakdown.
//
// The /admin group gate is the single source of truth for access, so no
// per-handler check exists and none must be added.
//
// The payload carries only the DID, attempt count, timestamp and bucket. This
// endpoint discloses user identifiers by necessity, so the disclosed set stays
// as small as the support question allows.
//
// Query params:
//   - limit  in [1, 200], default 50
//   - offset >= 0, default 0
//
// Responses:
//
//	200 — { total, buckets, stuck, stuck_attempts, entries }
//	400 — non-numeric or out-of-range limit, or negative offset
func (app *App) HandleListUnresolvedWallets(c *gin.Context) {
	limit := unresolvedWalletsDefaultLimit
	if v := c.Query("limit"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 1 || parsed > unresolvedWalletsMaxLimit {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid limit"})
			return
		}
		limit = parsed
	}

	offset := 0
	if v := c.Query("offset"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid offset"})
			return
		}
		offset = parsed
	}

	total, err := app.store.User().CountUnresolvedWallets(c.Request.Context())
	if err != nil {
		c.Error(err)
		return
	}

	counted, err := app.store.User().CountUnresolvedWalletsByBucket(c.Request.Context(), 0, time.Time{})
	if err != nil {
		c.Error(err)
		return
	}

	stuckBuckets, err := app.store.User().CountUnresolvedWalletsByBucket(c.Request.Context(), walletresolve.StuckAttempts, time.Time{})
	if err != nil {
		c.Error(err)
		return
	}
	var stuck int64
	for _, n := range stuckBuckets {
		stuck += n
	}

	rows, err := app.store.User().ListUnresolvedWallets(c.Request.Context(), limit, offset)
	if err != nil {
		c.Error(err)
		return
	}

	// Zero-fill every operator bucket so the client's closed enum sees every key
	// even when a bucket's count is zero.
	buckets := make(map[string]int64, len(walletresolve.AllOperatorBuckets))
	for _, b := range walletresolve.AllOperatorBuckets {
		buckets[string(b)] = 0
	}
	for k, v := range counted {
		buckets[k] = v
	}

	entries := make([]unresolvedWalletEntry, 0, len(rows))
	for _, row := range rows {
		bucket := string(walletresolve.BucketNeverAttempted)
		if row.Bucket != nil {
			bucket = *row.Bucket
		}
		entries = append(entries, unresolvedWalletEntry{
			PrivyUserID:   row.PrivyUserID,
			Attempts:      row.Attempts,
			LastAttemptAt: row.LastAttemptAt,
			Bucket:        bucket,
		})
	}

	c.JSON(http.StatusOK, unresolvedWalletsResponse{
		Total:         total,
		Buckets:       buckets,
		Stuck:         stuck,
		StuckAttempts: walletresolve.StuckAttempts,
		Entries:       entries,
	})
}
