package gormstore

import (
	"context"
	"encoding/json"
	"strconv"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type gormXPRepo struct {
	db *gorm.DB
}

// appendXP inserts one ledger row. It reports false when the row already
// exists, and the caller then must not add delta to users.xp again.
func appendXP(tx *gorm.DB, userID models.UserID, source models.XPSource, refID string, delta float64) (bool, error) {
	res := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&models.XPLedgerEntry{
		UserID: userID,
		Source: source,
		RefID:  refID,
		Delta:  delta,
	})
	return res.RowsAffected == 1, res.Error
}

func xpBannedUsers(tx *gorm.DB, userIDs []models.UserID) (map[models.UserID]bool, error) {
	var ids []models.UserID
	if err := tx.Model(&models.User{}).
		Where("privy_user_id IN ? AND xp_banned_at IS NOT NULL", userIDs).
		Pluck("privy_user_id", &ids).Error; err != nil {
		return nil, err
	}
	banned := make(map[models.UserID]bool, len(ids))
	for _, id := range ids {
		banned[id] = true
	}
	return banned, nil
}

// barLeague is the rule for a league row l that counts for the paid-league
// bar and for an invite reward: a scheduled public paid league that was not
// cancelled. Public matches the streak rule in schedule.LeagueWave: no entry
// code, not unlisted, no Discord gate.
const barLeague = `l.league_type = 'scheduled' AND l.entry_fee > 0
	AND l.entry_code IS NULL AND NOT l.unlisted AND l.discord_guild_id IS NULL
	AND l.cancelled_at IS NULL`

// leagueOfLedgerRow joins a league ledger row x to its league l through
// leagues_pkey. The CASE keeps the uuid cast away from the refs of other
// sources. A per-player query uses it: the text join l.id::text = x.ref_id
// cannot use the key and scans every league. barCountsQuery keeps the text
// join, because over every recent player one hash of all leagues costs less
// than one key probe per ledger row.
const leagueOfLedgerRow = `JOIN leagues l ON l.id = (CASE WHEN x.source = 'league' THEN x.ref_id END)::uuid`

// barCountsQuery counts the completed bar leagues and the milestones already
// written of each user who finished a league since the given time (a bar
// league is barLeague). Only ledger rows count, so leagues finished before the
// ledger shipped never count.
const barCountsQuery = `
WITH recent AS (
	SELECT DISTINCT user_id FROM xp_ledger
	WHERE source = 'league' AND created_at >= ?
), done AS (
	SELECT x.user_id, count(*) AS n
	FROM xp_ledger x
	JOIN recent r ON r.user_id = x.user_id
	JOIN leagues l ON l.id::text = x.ref_id
	WHERE x.source = 'league' AND ` + barLeague + `
	GROUP BY x.user_id
), paid AS (
	SELECT x.user_id, count(*) AS n FROM xp_ledger x
	JOIN recent r ON r.user_id = x.user_id
	WHERE x.source = 'bar'
	GROUP BY x.user_id
)
SELECT done.user_id, done.n / ? AS due, coalesce(paid.n, 0) AS paid
FROM done LEFT JOIN paid ON paid.user_id = done.user_id
WHERE done.n / ? > coalesce(paid.n, 0)
ORDER BY done.user_id`

// AwardBarMilestones pays every bar milestone that a user who finished a
// league since the given time has reached and was not yet paid. A milestone
// that one run misses is paid by the next. A banned user's milestone is written
// at 0, so the unban does not pay it. Each paid milestone writes its xp_awarded
// notification row in the same transaction, so a crash cannot pay the XP and
// lose the notification. The caller sends the pushes after the commit.
func (r *gormXPRepo) AwardBarMilestones(ctx context.Context, since time.Time) ([]models.Notification, error) {
	type dueRow struct {
		UserID models.UserID
		Due    int
		Paid   int
	}
	var sent []models.Notification
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var due []dueRow
		per := models.BarLeaguesPerMilestone
		if err := tx.Raw(barCountsQuery, since, per, per).Scan(&due).Error; err != nil {
			return err
		}
		if len(due) == 0 {
			return nil
		}
		ids := make([]models.UserID, len(due))
		for i, d := range due {
			ids[i] = d.UserID
		}
		banned, err := xpBannedUsers(tx, ids)
		if err != nil {
			return err
		}
		for _, d := range due {
			xp := models.BarMilestoneXP
			if banned[d.UserID] {
				xp = 0
			}
			for m := d.Paid + 1; m <= d.Due; m++ {
				inserted, err := appendXP(tx, d.UserID, models.XPSourceBar, strconv.Itoa(m), xp)
				if err != nil {
					return err
				}
				if !inserted || xp == 0 {
					continue
				}
				if err := tx.Model(&models.User{}).
					Where("privy_user_id = ?", d.UserID).
					UpdateColumn("xp", gorm.Expr("xp + ?", xp)).Error; err != nil {
					return err
				}
				payload, err := json.Marshal(models.XPAwardedPayload{Source: models.XPSourceBar, XP: xp, Leagues: m * per})
				if err != nil {
					return err
				}
				n := models.Notification{UserID: d.UserID, Type: models.NotifXPAwarded, Payload: string(payload)}
				if err := tx.Create(&n).Error; err != nil {
					return err
				}
				sent = append(sent, n)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return sent, nil
}

func (r *gormXPRepo) LeagueXP(ctx context.Context, leagueID models.LeagueID) (map[models.UserID]float64, error) {
	var rows []models.XPLedgerEntry
	if err := r.db.WithContext(ctx).
		Where("source = ? AND ref_id = ?", models.XPSourceLeague, leagueID.String()).
		Find(&rows).Error; err != nil {
		return nil, err
	}
	out := make(map[models.UserID]float64, len(rows))
	for _, row := range rows {
		out[row.UserID] = row.Delta
	}
	return out, nil
}
