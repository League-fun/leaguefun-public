package gormstore

import (
	"context"
	"math"
	"slices"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"gorm.io/gorm"
)

type gormLeaderboardRepo struct {
	db *gorm.DB
}

// FinalizeLeague inserts a league's leaderboard rows and, in the same
// transaction, pays each finisher of a scheduled league max(lp_earned, 0) *
// row.Multiplier XP through the ledger. The clamp keeps lifetime XP monotonic:
// per-league LP can be negative, but XP never goes down. The badge multiplier
// applies here, at conversion, and is never baked into the stored lp_earned.
// For scheduled leagues it also increments users.leagues_won or leagues_lost by
// the winner cutoff.
//
// The UNIQUE (league_id, user_id) constraint on league_leaderboards rolls back
// the whole tx if a concurrent caller races past the ExistsByLeagueID gate, so
// the counters cannot drift. Users are updated in user ID order, so two
// leagues that finish together lock shared players in the same order.
//
// Custom leagues get leaderboard rows (real lp_earned and rank) but no users
// update and no ledger rows: no xp, no leagues_won/lost.
//
// distribution.WinnerCutoff is the single source of truth for who wins.
func (r *gormLeaderboardRepo) FinalizeLeague(ctx context.Context, league models.League, rows []models.LeagueLeaderboard) error {
	if len(rows) == 0 {
		return nil
	}
	ids := make([]models.UserID, len(rows))
	for i := range rows {
		ids[i] = rows[i].UserID
		// An unset Multiplier (0) is 1.0, rather than zeroing the player's XP.
		if rows[i].Multiplier == 0 {
			rows[i].Multiplier = 1.0
		}
	}
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(rows).Error; err != nil {
			return err
		}
		if league.LeagueType == "custom" {
			return nil
		}

		w := distribution.WinnerCutoffFor(rows, distribution.LadderOf(league))
		banned, err := xpBannedUsers(tx, ids)
		if err != nil {
			return err
		}
		ordered := slices.Clone(rows)
		slices.SortFunc(ordered, func(a, b models.LeagueLeaderboard) int { return strings.Compare(string(a.UserID), string(b.UserID)) })

		for _, row := range ordered {
			xp := math.Max(row.LpEarned, 0) * row.Multiplier
			if banned[row.UserID] {
				xp = 0
			}
			inserted, err := appendXP(tx, row.UserID, models.XPSourceLeague, league.ID.String(), xp)
			if err != nil {
				return err
			}
			isWin, isLoss := 0, 1
			if distribution.IsLeagueWin(row.Rank, w) {
				isWin, isLoss = 1, 0
			}
			updates := map[string]interface{}{
				"leagues_won":  gorm.Expr("leagues_won + ?", isWin),
				"leagues_lost": gorm.Expr("leagues_lost + ?", isLoss),
			}
			if inserted {
				updates["xp"] = gorm.Expr("xp + ?", xp)
			}
			// UpdateColumns (plural) — multi-column form. Do NOT use UpdateColumn
			// (singular) here; that would only update one column.
			if err := tx.Model(&models.User{}).
				Where("privy_user_id = ?", row.UserID).
				UpdateColumns(updates).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

// GetByLeagueID sorts the lowered wallet bytewise to match the sort of the rows
// sent to the chain (scheduler/distribution.go), because bps follow row order
// within a tied rank. user_id completes the order: Solana allows a repeated
// wallet.
func (r *gormLeaderboardRepo) GetByLeagueID(ctx context.Context, leagueID models.LeagueID) ([]models.LeagueLeaderboard, error) {
	return gorm.G[models.LeagueLeaderboard](r.db).
		Where("league_id = ?", leagueID).
		Order(`rank ASC, LOWER(wallet_address) COLLATE "C" ASC, user_id COLLATE "C" ASC`).
		Find(ctx)
}

func (r *gormLeaderboardRepo) ExistsByLeagueID(ctx context.Context, leagueID models.LeagueID) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.LeagueLeaderboard{}).
		Where("league_id = ?", leagueID).
		Limit(1).
		Count(&count).Error
	return count > 0, err
}
