package gormstore

import (
	"context"
	"encoding/json"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

func (r *gormXPRepo) Quests(ctx context.Context) ([]models.Quest, error) {
	var out []models.Quest
	err := r.db.WithContext(ctx).Order("sort_order, id").Find(&out).Error
	return out, err
}

func (r *gormXPRepo) UpdateQuest(ctx context.Context, q models.Quest) (models.Quest, error) {
	var out models.Quest
	res := r.db.WithContext(ctx).Model(&out).Clauses(clause.Returning{}).
		Where("id = ?", q.ID).
		Updates(map[string]any{
			"title":       q.Title,
			"description": q.Description,
			"url":         q.URL,
			"xp":          q.XP,
			"levels":      q.Levels,
			"enabled":     q.Enabled,
			"updated_at":  gorm.Expr("NOW()"),
		})
	if res.Error != nil {
		return models.Quest{}, res.Error
	}
	if res.RowsAffected == 0 {
		return models.Quest{}, gorm.ErrRecordNotFound
	}
	return out, nil
}

// questLeaguesQuery lists the scheduled public leagues a player finished, in
// end-time order. Public matches barCountsQuery (xp.go). finishers is the
// league's row count, which the winner cutoff needs.
const questLeaguesQuery = `
SELECT l.id AS league_id, l.end_time, l.entry_fee, lb.rank,
	l.winner_share_bps, l.payout_alpha_bps, l.fixed_prize_split_bps,
	(SELECT count(*) FROM league_leaderboards f WHERE f.league_id = l.id) AS finishers
FROM league_leaderboards lb
JOIN leagues l ON l.id = lb.league_id
WHERE lb.user_id = ?
  AND l.league_type = 'scheduled'
  AND l.entry_code IS NULL AND NOT l.unlisted AND l.discord_guild_id IS NULL
  AND l.cancelled_at IS NULL
ORDER BY l.end_time, l.id`

// barLeaguesQuery counts one player's bar leagues (barLeague, xp.go).
const barLeaguesQuery = `
SELECT count(*) FROM xp_ledger x
` + leagueOfLedgerRow + `
WHERE x.user_id = ? AND x.source = 'league' AND ` + barLeague

func (r *gormXPRepo) QuestFacts(ctx context.Context, user models.User) (quests.Facts, error) {
	facts := quests.Facts{User: user, Paid: map[string]map[int]bool{}}
	db := r.db.WithContext(ctx)

	var refs []string
	if err := db.Model(&models.XPLedgerEntry{}).
		Where("user_id = ? AND source = ?", user.PrivyUserID, models.XPSourceQuest).
		Pluck("ref_id", &refs).Error; err != nil {
		return quests.Facts{}, err
	}
	for _, ref := range refs {
		id, level, ok := quests.ParseRefID(ref)
		if !ok {
			continue
		}
		if facts.Paid[id] == nil {
			facts.Paid[id] = map[int]bool{}
		}
		facts.Paid[id][level] = true
	}

	if err := db.Raw(barLeaguesQuery, user.PrivyUserID).Scan(&facts.BarLeagues).Error; err != nil {
		return quests.Facts{}, err
	}
	repost, err := currentRepostPost(db)
	if err != nil {
		return quests.Facts{}, err
	}
	facts.Repost = repost

	type row struct {
		LeagueID       models.LeagueID
		EntryFee       uint
		Rank           int
		Finishers      int
		WinnerShareBps int
		PayoutAlphaBps int
		// Without the type tag gorm cannot parse the field, logs an error, and
		// leaves it empty, so a fixed-split league would count wins on the
		// default ladder.
		FixedPrizeSplitBps pgarray.IntArray `gorm:"type:integer[]"`
	}
	var rows []row
	if err := db.Raw(questLeaguesQuery, user.PrivyUserID).Scan(&rows).Error; err != nil {
		return quests.Facts{}, err
	}
	facts.Leagues = make([]quests.LeagueResult, len(rows))
	for i, row := range rows {
		facts.Leagues[i] = quests.LeagueResult{
			LeagueID:  row.LeagueID,
			EntryFee:  row.EntryFee,
			Rank:      row.Rank,
			Finishers: row.Finishers,
			Ladder: distribution.LadderOf(models.League{
				WinnerShareBps:     row.WinnerShareBps,
				PayoutAlphaBps:     row.PayoutAlphaBps,
				FixedPrizeSplitBps: row.FixedPrizeSplitBps,
			}),
		}
	}
	return facts, nil
}

// ClaimQuest locks the user row first, so two claims by one player run one
// after the other, and re-reads the ban inside the transaction.
func (r *gormXPRepo) ClaimQuest(ctx context.Context, claim store.QuestClaim) (float64, models.Notification, error) {
	var sent models.Notification
	var total float64
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var user models.User
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("privy_user_id = ?", claim.UserID).Take(&user).Error; err != nil {
			return err
		}
		if user.XPBannedAt != nil {
			return store.ErrXPBanned
		}
		if claim.PostID != 0 {
			if err := lockRepostPosts(tx, true); err != nil {
				return err
			}
			current, err := currentRepostPost(tx)
			if err != nil {
				return err
			}
			if current == nil || current.TweetID != claim.PostID {
				return store.ErrQuestPostReplaced
			}
		}
		if claim.AccountID != "" {
			if err := claimAccount(tx, claim); err != nil {
				return err
			}
		}
		paidLevels := 0
		for _, p := range claim.Pay {
			inserted, err := appendXP(tx, claim.UserID, models.XPSourceQuest, quests.RefID(claim.Quest.ID, p.Level), p.XP)
			if err != nil {
				return err
			}
			if inserted {
				paidLevels++
				total += p.XP
			}
		}
		if paidLevels == 0 {
			return store.ErrQuestClaimed
		}
		if total == 0 {
			return nil
		}
		if err := tx.Model(&models.User{}).Where("privy_user_id = ?", claim.UserID).
			UpdateColumn("xp", gorm.Expr("xp + ?", total)).Error; err != nil {
			return err
		}
		payload, err := json.Marshal(models.XPAwardedPayload{Source: models.XPSourceQuest, XP: total, Quest: claim.Quest.Title})
		if err != nil {
			return err
		}
		sent = models.Notification{UserID: claim.UserID, Type: models.NotifXPAwarded, Payload: string(payload)}
		return tx.Create(&sent).Error
	})
	if err != nil {
		return 0, models.Notification{}, err
	}
	return total, sent, nil
}

// claimAccount records the external account, or refuses it when it already
// paid quests to another player.
func claimAccount(tx *gorm.DB, claim store.QuestClaim) error {
	res := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&models.QuestAccount{
		Kind:      claim.AccountKind,
		AccountID: claim.AccountID,
		UserID:    claim.UserID,
	})
	if res.Error != nil || res.RowsAffected == 1 {
		return res.Error
	}
	var owner models.QuestAccount
	if err := tx.Where("kind = ? AND account_id = ?", claim.AccountKind, claim.AccountID).Take(&owner).Error; err != nil {
		return err
	}
	if owner.UserID != claim.UserID {
		return store.ErrQuestAccountUsed
	}
	return nil
}

// xpHistoryQuery joins each row to what it names. The CASE keeps the uuid
// cast away from quest and bar references.
const xpHistoryQuery = `
SELECT x.id, x.user_id, x.source, x.ref_id, x.delta, x.created_at,
	l.name AS league_name, lb.lp_earned, lb.multiplier, q.title AS quest_title
FROM xp_ledger x
LEFT JOIN leagues l ON l.id = (CASE WHEN x.source = 'league' THEN x.ref_id END)::uuid
LEFT JOIN league_leaderboards lb ON lb.league_id = l.id AND lb.user_id = x.user_id
LEFT JOIN quests q ON x.source = 'quest' AND q.id = split_part(x.ref_id, ':', 1)
WHERE x.user_id = @user AND (@first OR (x.created_at, x.id) < (@at, @id))
ORDER BY x.created_at DESC, x.id DESC
LIMIT @limit`

func (r *gormXPRepo) XPHistory(ctx context.Context, userID models.UserID, before *store.XPCursor, limit int) ([]store.XPHistoryRow, float64, error) {
	db := r.db.WithContext(ctx)
	args := map[string]any{"user": userID, "first": before == nil, "at": nil, "id": nil, "limit": limit}
	if before != nil {
		args["at"], args["id"] = before.CreatedAt, before.ID
	}
	var out []store.XPHistoryRow
	if err := db.Raw(xpHistoryQuery, args).Scan(&out).Error; err != nil {
		return nil, 0, err
	}
	var earlier float64
	err := db.Raw(`SELECT u.xp - coalesce((SELECT sum(delta) FROM xp_ledger WHERE user_id = u.privy_user_id), 0)
		FROM users u WHERE u.privy_user_id = ?`, userID).Scan(&earlier).Error
	return out, earlier, err
}

// grantQuery pays one grant in one statement. The caller has locked the
// target rows in user ID order, as FinalizeLeague locks its finishers.
const grantQuery = `
WITH paid AS (
	INSERT INTO xp_ledger (user_id, source, ref_id, delta)
	SELECT privy_user_id, 'grant', @ref, @xp FROM users
	WHERE xp_banned_at IS NULL AND (@all OR privy_user_id = @user)
	ON CONFLICT (user_id, source, ref_id) DO NOTHING
	RETURNING user_id
), bumped AS (
	UPDATE users u SET xp = u.xp + @xp FROM paid
	WHERE u.privy_user_id = paid.user_id
	RETURNING u.privy_user_id
)
INSERT INTO notifications (user_id, type, payload)
SELECT privy_user_id, 'xp_awarded', CAST(@payload AS jsonb) FROM bumped
RETURNING user_id`

func (r *gormXPRepo) Grant(ctx context.Context, grant store.XPGrant) ([]models.UserID, error) {
	args := map[string]any{
		"ref": grant.ID.String(), "xp": grant.XP, "all": grant.UserID == nil,
		"user": "", "payload": string(grant.Payload),
	}
	if grant.UserID != nil {
		args["user"] = *grant.UserID
	}
	var paid []models.UserID
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		res := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&models.XPGrantRecord{ID: grant.ID, XP: grant.XP, UserID: grant.UserID})
		if res.Error != nil || res.RowsAffected == 0 {
			// A retry of a grant that already ran pays nobody.
			return res.Error
		}
		var locked []models.UserID
		if err := tx.Raw(`SELECT privy_user_id FROM users WHERE xp_banned_at IS NULL AND (@all OR privy_user_id = @user)
			ORDER BY privy_user_id FOR UPDATE`, args).Scan(&locked).Error; err != nil {
			return err
		}
		return tx.Raw(grantQuery, args).Scan(&paid).Error
	})
	return paid, err
}

func (r *gormXPRepo) EachLedgerRow(ctx context.Context, userID *models.UserID, fn func(store.LedgerRow) error) error {
	q := r.db.WithContext(ctx).Table("xp_ledger x").
		Select("x.id, x.user_id, x.source, x.ref_id, x.delta, x.created_at, u.username").
		Joins("JOIN users u ON u.privy_user_id = x.user_id").
		Order("x.created_at, x.id")
	if userID != nil {
		q = q.Where("x.user_id = ?", *userID)
	}
	rows, err := q.Rows()
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var row store.LedgerRow
		if err := rows.Scan(&row.ID, &row.UserID, &row.Source, &row.RefID, &row.Delta, &row.CreatedAt, &row.Username); err != nil {
			return err
		}
		if err := fn(row); err != nil {
			return err
		}
	}
	return rows.Err()
}
