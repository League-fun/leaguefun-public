package handlers

import (
	"math"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const (
	defaultLeaderboardLimit = 50
	maxLeaderboardLimit     = 200
)

// rankChange is previous - current: the signed number of places moved up.
//
// nil in, nil out: an account with no snapshot has unknown movement, which the
// client renders as no arrow, not a flat one. Returning 0 for "unknown" would
// tell every new player they held steady.
func rankChange(previous *int, current int) *int {
	if previous == nil {
		return nil
	}
	delta := *previous - current
	return &delta
}

// winRatePtr is nil when the denominator is 0, otherwise full precision; the
// frontend rounds for display.
func winRatePtr(won, lost int) *float64 {
	if won+lost == 0 {
		return nil
	}
	r := float64(won) / float64(won+lost)
	return &r
}

// HandleGetGlobalLeaderboard returns the paginated global leaderboard.
//
// Public. Sorted by users.xp DESC, privy_user_id ASC. Every user appears and
// counts toward `total` regardless of XP. rank = offset + i + 1.
//
// Query params:
//   - limit  in [1, 200], default 50
//   - offset >= 0, default 0
//
// Responses:
//
//	200 — { total: int, entries: [{ rank, privy_user_id, username, pfp_index,
//	      x_handle, xp, ... }] }
//	400 — non-numeric / out-of-range limit, or negative offset
func (app *App) HandleGetGlobalLeaderboard(c *gin.Context) {
	limit := defaultLeaderboardLimit
	if v := c.Query("limit"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 1 || parsed > maxLeaderboardLimit {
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

	rows, err := app.store.User().ListRankedGlobal(c.Request.Context(), limit, offset)
	if err != nil {
		c.Error(err)
		return
	}

	// rows[0].Total is COUNT(*) OVER() from the SAME query as rows, so total
	// and entries can never disagree about a row written mid-request. Zero
	// rows means offset landed past the last user, and a window function has
	// no row to carry its value on — CountRankedGlobal covers only that case.
	var total int64
	if len(rows) > 0 {
		total = rows[0].Total
	} else {
		total, err = app.store.User().CountRankedGlobal(c.Request.Context())
		if err != nil {
			c.Error(err)
			return
		}
	}

	// make, not a nil slice, so an empty result marshals as [] rather than null.
	entries := make([]apimodels.LeaderboardEntry, len(rows))
	for i, row := range rows {
		// badge_bonus is the LP→XP multiplier for the claimed tier, 1.0 with none.
		// Display only.
		//
		// xp_earned is xp: the multiplier is already applied per league in
		// gormstore.FinalizeLeague, so scaling by badge_bonus here would apply it
		// twice.
		badgeBonus := badges.MultiplierFor(row.ClaimedBadge)
		xpEarned := math.Max(row.XP, 0)
		entries[i] = apimodels.LeaderboardEntry{
			Rank:        offset + i + 1,
			PrivyUserID: row.PrivyUserID,
			// Both username and handle go out; which one shows is the client's call,
			// made once in core so web and Expo cannot drift.
			Username: row.Username,
			PfpIndex: row.PfpIndex,
			XHandle:  models.PublicXHandleOf(row.XHandle, row.Username, row.PrefersUsername),
			// The snapshot behind previous_global_rank uses this exact sort order
			// (gormUserRepo.SnapshotGlobalRanks); two orderings would manufacture
			// movement out of a tiebreak.
			RankChange:  rankChange(row.PreviousGlobalRank, offset+i+1),
			XP:          row.XP,
			LeaguesWon:  row.LeaguesWon,
			LeaguesLost: row.LeaguesLost,
			WinRate:     winRatePtr(row.LeaguesWon, row.LeaguesLost),
			BadgeBonus:  badgeBonus,
			XPEarned:    xpEarned,
		}
	}

	c.JSON(http.StatusOK, apimodels.GlobalLeaderboardResponse{
		Total:   total,
		Entries: entries,
	})
}
