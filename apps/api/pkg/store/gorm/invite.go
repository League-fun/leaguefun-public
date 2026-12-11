package gormstore

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/invites"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// inviteSweepBatch bounds the rows one query reads. The welcome step leaves
// the rest to the next sweep. The inviter step pages by friend ID, because a
// pending invite stays due and would fill every batch. A test lowers it.
var inviteSweepBatch = 500

// EnsureInviteCode retries a collision with a fresh code. The keyspace is
// about 1e9, so a retry is rare.
func (r *gormXPRepo) EnsureInviteCode(ctx context.Context, userID models.UserID) (string, error) {
	db := r.db.WithContext(ctx)
	for range 5 {
		var user models.User
		if err := db.Select("invite_code").Where("privy_user_id = ?", userID).Take(&user).Error; err != nil {
			return "", err
		}
		if user.InviteCode != nil && *user.InviteCode != "" {
			return *user.InviteCode, nil
		}
		err := db.Model(&models.User{}).
			Where("privy_user_id = ? AND invite_code IS NULL", userID).
			UpdateColumn("invite_code", referral.GenerateInviteCode()).Error
		var pgErr *pgconn.PgError
		if err != nil && !(errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation) {
			return "", err
		}
	}
	return "", errors.New("invite code: five collisions in a row")
}

func (r *gormXPRepo) InviteCodeOwner(ctx context.Context, code string) (models.User, error) {
	var u models.User
	err := r.db.WithContext(ctx).Where("invite_code = ?", code).Take(&u).Error
	return u, err
}

const invitedFriendsQuery = `
SELECT u.username, u.created_at,
	CASE
		WHEN EXISTS (SELECT 1 FROM xp_ledger i WHERE i.user_id = @inviter AND i.source = 'invite' AND i.ref_id = u.privy_user_id) THEN 'rewarded'
		WHEN EXISTS (SELECT 1 FROM invite_voids v WHERE v.friend_user_id = u.privy_user_id AND v.overridden_at IS NULL) THEN 'in_review'
		WHEN EXISTS (SELECT 1 FROM xp_ledger x ` + leagueOfLedgerRow + `
			WHERE x.user_id = u.privy_user_id AND x.source = 'league' AND ` + barLeague + `) THEN 'played'
		ELSE 'joined'
	END AS status,
	COUNT(*) OVER () AS total
FROM users u
WHERE u.invited_by_user_id = @inviter
ORDER BY u.created_at DESC, u.privy_user_id
LIMIT 200`

func (r *gormXPRepo) InvitedFriends(ctx context.Context, inviterID models.UserID) ([]store.InvitedFriend, error) {
	var out []store.InvitedFriend
	err := r.db.WithContext(ctx).Raw(invitedFriendsQuery, map[string]any{"inviter": inviterID}).Scan(&out).Error
	return out, err
}

// welcomeDueQuery lists invited friends whose X follow quest is paid and who
// have no welcome row.
const welcomeDueQuery = `
SELECT u.privy_user_id FROM users u
WHERE u.invited_by_user_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM xp_ledger q WHERE q.user_id = u.privy_user_id AND q.source = 'quest' AND q.ref_id = @follow)
  AND NOT EXISTS (SELECT 1 FROM xp_ledger w WHERE w.user_id = u.privy_user_id AND w.source = 'invite' AND w.ref_id = @welcome)
ORDER BY u.privy_user_id
LIMIT @limit`

// inviterDueQuery lists each invite whose friend finished a bar league and
// that has no inviter row and no void row, with the friend's first bar
// league: the wallet the friend paid from, the join time and the end time.
// The LATERAL reads one friend's ledger rows through the user index and stops
// at the first bar league, so a page reads only the friends it returns.
const inviterDueQuery = `
SELECT u.privy_user_id AS friend_id, u.username AS friend_username,
	u.invited_by_user_id AS inviter_id, first.pay_wallet, first.joined_at, first.end_time
FROM users u
CROSS JOIN LATERAL (
	SELECT p.wallet_address AS pay_wallet, p.joined_at, l.end_time
	FROM xp_ledger x
	` + leagueOfLedgerRow + `
	JOIN league_participants p ON p.league_id = l.id AND p.user_id = x.user_id
	WHERE x.user_id = u.privy_user_id AND x.source = 'league' AND ` + barLeague + `
	ORDER BY x.created_at, l.id
	LIMIT 1
) first
WHERE u.invited_by_user_id IS NOT NULL AND u.privy_user_id > @after
  AND NOT EXISTS (SELECT 1 FROM xp_ledger i WHERE i.user_id = u.invited_by_user_id AND i.source = 'invite' AND i.ref_id = u.privy_user_id)
  AND NOT EXISTS (SELECT 1 FROM invite_voids v WHERE v.friend_user_id = u.privy_user_id)
ORDER BY u.privy_user_id
LIMIT @limit`

type inviteDue struct {
	FriendID       models.UserID
	FriendUsername string
	InviterID      models.UserID
	PayWallet      string
	JoinedAt       time.Time
	EndTime        time.Time
}

func (r *gormXPRepo) AwardInviteXP(ctx context.Context, sweep store.InviteSweep) (store.InviteSweepResult, error) {
	var res store.InviteSweepResult
	db := r.db.WithContext(ctx)

	var welcome []models.UserID
	if err := db.Raw(welcomeDueQuery, map[string]any{
		"follow": quests.RefID(quests.RepostRequires, 1), "welcome": models.InviteWelcomeRef, "limit": inviteSweepBatch,
	}).Scan(&welcome).Error; err != nil {
		return res, err
	}
	for _, friend := range welcome {
		n, err := payWelcome(db, friend)
		if err != nil {
			return res, err
		}
		if n != nil {
			res.Sent = append(res.Sent, *n)
		}
	}

	// The sweep pages through every due invite. A pending invite stays due, so
	// a single first page would hide every invite behind it.
	var after models.UserID
	for {
		var due []inviteDue
		if err := db.Raw(inviterDueQuery, map[string]any{"limit": inviteSweepBatch, "after": after}).Scan(&due).Error; err != nil {
			return res, err
		}
		if err := r.checkDue(db, due, sweep, &res); err != nil {
			return res, err
		}
		if len(due) < inviteSweepBatch {
			return res, nil
		}
		after = due[len(due)-1].FriendID
	}
}

func (r *gormXPRepo) checkDue(db *gorm.DB, due []inviteDue, sweep store.InviteSweep, res *store.InviteSweepResult) error {
	for _, d := range due {
		outcome, n, err := checkInvite(db, d, sweep.SharedFunders)
		if err != nil {
			return err
		}
		switch outcome {
		case invites.Pay:
			if n != nil {
				res.Sent = append(res.Sent, *n)
			}
		case invites.Pending:
			if sweep.Now.Sub(d.EndTime) > store.InvitePendingAlert {
				res.StalePending++
			}
		}
	}
	return nil
}

// payWelcome pays the friend's welcome XP. A banned friend gets the row at 0,
// so the unban does not pay it, as the bar does (docs/DECISIONS.md,
// 2026-11-21).
func payWelcome(db *gorm.DB, friend models.UserID) (*models.Notification, error) {
	var sent *models.Notification
	err := db.Transaction(func(tx *gorm.DB) error {
		var user models.User
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("privy_user_id = ?", friend).Take(&user).Error; err != nil {
			return err
		}
		xp := models.InviteFriendXP
		if user.XPBannedAt != nil {
			xp = 0
		}
		n, err := payInviteXP(tx, friend, models.InviteWelcomeRef, xp, "")
		sent = n
		return err
	})
	return sent, err
}

// payInviteXP writes one invite ledger row, and when it is new and pays more
// than 0, adds the XP and writes the xp_awarded row. The caller holds the
// payee's row lock.
func payInviteXP(tx *gorm.DB, payee models.UserID, ref string, xp float64, friend string) (*models.Notification, error) {
	inserted, err := appendXP(tx, payee, models.XPSourceInvite, ref, xp)
	if err != nil || !inserted || xp == 0 {
		return nil, err
	}
	if err := tx.Model(&models.User{}).Where("privy_user_id = ?", payee).
		UpdateColumn("xp", gorm.Expr("xp + ?", xp)).Error; err != nil {
		return nil, err
	}
	payload, err := json.Marshal(models.XPAwardedPayload{Source: models.XPSourceInvite, XP: xp, Friend: friend})
	if err != nil {
		return nil, err
	}
	n := models.Notification{UserID: payee, Type: models.NotifXPAwarded, Payload: string(payload)}
	if err := tx.Create(&n).Error; err != nil {
		return nil, err
	}
	return &n, nil
}

// checkInvite runs the funding check for one invite in one transaction. It
// locks the inviter's row first, then re-reads that the invite is still
// undecided, so a concurrent approval cannot pay it twice.
func checkInvite(db *gorm.DB, d inviteDue, sharedFunders map[string]bool) (invites.Outcome, *models.Notification, error) {
	var outcome invites.Outcome
	var sent *models.Notification
	err := db.Transaction(func(tx *gorm.DB) error {
		var inviter models.User
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("privy_user_id = ?", d.InviterID).Take(&inviter).Error; err != nil {
			return err
		}
		var decided int64
		if err := tx.Raw(`SELECT
			(SELECT count(*) FROM xp_ledger WHERE user_id = ? AND source = 'invite' AND ref_id = ?) +
			(SELECT count(*) FROM invite_voids WHERE friend_user_id = ?)`,
			d.InviterID, string(d.FriendID), d.FriendID).Scan(&decided).Error; err != nil {
			return err
		}
		if decided > 0 {
			outcome = invites.Pending
			return nil
		}
		facts, err := inviteFacts(tx, d)
		if err != nil {
			return err
		}
		facts.Inviter.Banned = inviter.XPBannedAt != nil
		verdict := invites.Check(facts, sharedFunders)
		outcome = verdict.Outcome
		switch verdict.Outcome {
		case invites.Void:
			evidence, err := json.Marshal(verdict.Evidence)
			if err != nil {
				return err
			}
			return tx.Create(&models.InviteVoid{
				FriendUserID: d.FriendID, Reason: verdict.Reason, Evidence: string(evidence),
			}).Error
		case invites.Pay:
			sent, err = payInviteXP(tx, d.InviterID, string(d.FriendID), models.InviteInviterXP, d.FriendUsername)
			return err
		}
		return nil
	})
	return outcome, sent, err
}

func inviteFacts(tx *gorm.DB, d inviteDue) (invites.Facts, error) {
	f := invites.Facts{PayWallet: d.PayWallet, JoinedAt: d.JoinedAt}
	if err := tx.Model(&models.KPIWallet{}).Where("user_id = ?", d.FriendID).
		Pluck("address", &f.FriendKPIWallets).Error; err != nil {
		return f, err
	}
	var err error
	if f.Friend, err = inviteParty(tx, d.FriendID); err != nil {
		return f, err
	}
	if f.Inviter, err = inviteParty(tx, d.InviterID); err != nil {
		return f, err
	}
	var cursors []models.KPICursor
	if err := tx.Where("key IN ?", []string{"base:indexed_through", "solana:indexed_through"}).
		Find(&cursors).Error; err != nil {
		return f, err
	}
	for _, c := range cursors {
		at, err := time.Parse(time.RFC3339, c.Value)
		if err != nil {
			// An unreadable cursor proves no coverage, so the invite waits.
			continue
		}
		cursor := &invites.Cursor{Through: at, UpdatedAt: c.UpdatedAt}
		if c.Key == "base:indexed_through" {
			f.BaseThrough = cursor
		} else {
			f.SolanaThrough = cursor
		}
	}
	return f, nil
}

// inviteWalletsQuery is every address one player is known by.
const inviteWalletsQuery = `
SELECT address FROM kpi_wallets WHERE user_id = @user
UNION SELECT wallet_address FROM users WHERE privy_user_id = @user AND wallet_address IS NOT NULL
UNION SELECT league_wallet_address FROM users WHERE privy_user_id = @user AND league_wallet_address IS NOT NULL
UNION SELECT wallet_address FROM league_participants WHERE user_id = @user`

// inviteParty reads one player's wallets and transfers. It reads only
// whether the sync row has an error, never the error text, which can quote
// an RPC key.
func inviteParty(tx *gorm.DB, user models.UserID) (invites.Party, error) {
	var p invites.Party
	if err := tx.Raw(inviteWalletsQuery, map[string]any{"user": user}).Scan(&p.Wallets).Error; err != nil {
		return p, err
	}
	for i, w := range p.Wallets {
		p.Wallets[i] = wallet.Normalize(w)
	}
	var sync []struct {
		Clean    bool
		SyncedAt time.Time
	}
	if err := tx.Raw(`SELECT error = '' AS clean, synced_at FROM kpi_wallet_sync WHERE user_id = ?`, user).Scan(&sync).Error; err != nil {
		return p, err
	}
	if len(sync) == 1 {
		p.Synced, p.SyncedAt = sync[0].Clean, sync[0].SyncedAt
	}
	// The Base indexer stores a Transfer log of 0. It moves no USDC, so it is
	// neither a direct transfer nor a first deposit.
	if err := tx.Model(&models.KPITransfer{}).Select("counterparty, direction, amount, block_time").
		Where("user_id = ? AND amount > 0", user).Scan(&p.Transfers).Error; err != nil {
		return p, err
	}
	return p, nil
}

// ApproveInvite locks the inviter's row before it pays, as the sweep does.
func (r *gormXPRepo) ApproveInvite(ctx context.Context, friendID models.UserID, admin string) (models.Notification, error) {
	var sent models.Notification
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var friend models.User
		if err := tx.Where("privy_user_id = ?", friendID).Take(&friend).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return store.ErrInviteNotVoid
			}
			return err
		}
		if friend.InvitedByUserID == nil {
			return store.ErrInviteNotVoid
		}
		var inviter models.User
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("privy_user_id = ?", *friend.InvitedByUserID).Take(&inviter).Error; err != nil {
			return err
		}
		if inviter.XPBannedAt != nil {
			return store.ErrXPBanned
		}
		res := tx.Model(&models.InviteVoid{}).
			Where("friend_user_id = ? AND overridden_at IS NULL", friendID).
			Updates(map[string]any{"overridden_at": gorm.Expr("NOW()"), "overridden_by": admin})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return store.ErrInviteNotVoid
		}
		n, err := payInviteXP(tx, inviter.PrivyUserID, string(friendID), models.InviteInviterXP, friend.Username)
		if err != nil {
			return err
		}
		if n == nil {
			return store.ErrInviteNotVoid
		}
		sent = *n
		return nil
	})
	return sent, err
}

const inviteVoidsQuery = `
SELECT v.*, f.username AS friend_username, i.privy_user_id AS inviter_user_id, i.username AS inviter_username
FROM invite_voids v
JOIN users f ON f.privy_user_id = v.friend_user_id
JOIN users i ON i.privy_user_id = f.invited_by_user_id
WHERE (v.overridden_at IS NOT NULL) = @overridden
ORDER BY v.voided_at DESC, v.friend_user_id
LIMIT @limit`

func (r *gormXPRepo) InviteVoids(ctx context.Context, overridden bool, limit int) ([]store.InviteVoidRow, error) {
	var out []store.InviteVoidRow
	err := r.db.WithContext(ctx).Raw(inviteVoidsQuery, map[string]any{"overridden": overridden, "limit": limit}).Scan(&out).Error
	return out, err
}
