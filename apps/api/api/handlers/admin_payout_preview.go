package handlers

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/gin-gonic/gin"
)

// What a prize ladder actually pays, for an operator who is typing one.
//
// Two basis-point numbers do not tell anybody what rank 4 gets. The exponent is
// the worse of the two: it says how steeply the curve falls and nothing about
// where it lands, so an operator setting 1.0 instead of 0.65 cannot see what it
// does to the rest of the table.
//
// The settlement package prevents the admin preview from drifting from payouts.

// payoutPreviewSize is the league the preview describes. It is a round number
// so the percentages read as "of 100 players", which is what makes a share
// legible without a second calculation.
const payoutPreviewSize = 100

type payoutRank struct {
	Rank    int    `json:"rank"`
	Bps     int    `json:"bps"`
	Percent string `json:"percent"`
}

// HandleAdminPayoutPreview implements POST /admin/payout-preview.
func (app *App) HandleAdminPayoutPreview(c *gin.Context) {
	var body struct {
		WinnerShareBps     int   `json:"winner_share_bps"`
		PayoutAlphaBps     int   `json:"payout_alpha_bps"`
		FixedPrizeSplitBps []int `json:"fixed_prize_split_bps"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := validatePrizeShape(body.WinnerShareBps, body.PayoutAlphaBps, body.FixedPrizeSplitBps); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	ladder := distribution.Ladder{
		WinnerShareBps: body.WinnerShareBps,
		AlphaBps:       body.PayoutAlphaBps,
		FixedSplitBps:  body.FixedPrizeSplitBps,
	}
	rows := make([]models.LeagueLeaderboard, payoutPreviewSize)
	for i := range rows {
		rows[i].Rank = i + 1
	}
	bps := distribution.ComputeBpsFor(rows, ladder)
	winners := distribution.WinnerCutoffFor(rows, ladder)

	// The ranks an operator judges the shape by: the top few, and the last one
	// paid — which is the number the exponent moves most and the one nobody can
	// predict from the exponent alone.
	var top []payoutRank
	for _, rank := range []int{1, 2, 3, 5, 10} {
		if rank > winners {
			break
		}
		top = append(top, payoutRank{rank, bps[rank-1], formatBps(bps[rank-1])})
	}
	last := payoutRank{winners, bps[winners-1], formatBps(bps[winners-1])}

	c.JSON(http.StatusOK, gin.H{
		"players":     payoutPreviewSize,
		"winners":     winners,
		"top":         top,
		"last_winner": last,
		"summary":     payoutSummary(winners, bps, top, last),
	})
}

// formatBps renders basis points as a percent of the prize pool.
func formatBps(bps int) string {
	return fmt.Sprintf("%.1f%%", float64(bps)/100)
}

// payoutSummary is the sentence the form shows. It names the three things an
// operator is deciding: how many are paid, what the top takes, and what the
// last winner takes.
func payoutSummary(winners int, bps []int, top []payoutRank, last payoutRank) string {
	if len(top) == 0 {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Of %d players, the top %d are paid. ", payoutPreviewSize, winners)
	fmt.Fprintf(&b, "Rank 1 takes %s of the prize pool", top[0].Percent)
	if len(top) > 1 {
		fmt.Fprintf(&b, ", rank 2 %s", top[1].Percent)
	}
	if winners > 1 {
		fmt.Fprintf(&b, ", and the last winner %s", last.Percent)
	}
	b.WriteString(".")

	// The half of the shape the exponent decides, stated as a ratio: it is the
	// question "what happens to the rest of the curve" in one number.
	if winners > 1 && bps[winners-1] > 0 {
		ratio := float64(bps[0]) / float64(bps[winners-1])
		fmt.Fprintf(&b, " Rank 1 takes %.1fx what the last winner takes.", ratio)
	}
	return b.String()
}
