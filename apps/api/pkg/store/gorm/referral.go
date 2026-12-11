package gormstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// Compile-time check: gormReferralRepo satisfies store.ReferralRepo.
var _ store.ReferralRepo = (*gormReferralRepo)(nil)

type gormReferralRepo struct {
	db *gorm.DB
}

// GetCredit implements store.ReferralRepo.
func (r *gormReferralRepo) GetCredit(ctx context.Context, leagueID models.LeagueID, refereeID models.UserID) (models.ReferralCredit, error) {
	var credit models.ReferralCredit
	err := r.db.WithContext(ctx).
		Where("league_id = ? AND referee_user_id = ? AND source_event IS NULL", leagueID, refereeID).
		First(&credit).Error
	return credit, err
}

// generateAndAssignCodeTx generates a Crockford-32 length-8 code, retrying up
// to 5x on UNIQUE collision, and assigns it to users.referral_code. An
// existing code is returned as a no-op; callers rely on that idempotence.
// After 5 collisions it returns ("", store.ErrCodeGenerationExhausted), which
// the 1.1e12 keyspace makes effectively unreachable.
//
// It takes the caller's *gorm.DB so an outer transaction can compose code-gen
// into it: SetInfluencerFlag already holds a row lock on the user, and a
// fresh connection would deadlock against it. A collision inside an outer tx
// aborts the whole tx, which the keyspace makes an acceptable trade.
func (r *gormReferralRepo) generateAndAssignCodeTx(db *gorm.DB, ctx context.Context, userID models.UserID) (string, error) {
	// Idempotence: if a code already exists, return it.
	var existing struct {
		ReferralCode *string `gorm:"column:referral_code"`
	}
	if err := db.WithContext(ctx).
		Table("users").
		Select("referral_code").
		Where("privy_user_id = ?", userID).
		Scan(&existing).Error; err != nil {
		return "", err
	}
	if existing.ReferralCode != nil && *existing.ReferralCode != "" {
		return *existing.ReferralCode, nil
	}

	const maxAttempts = 5
	for attempt := 0; attempt < maxAttempts; attempt++ {
		code := referral.GenerateCode()
		res := db.WithContext(ctx).
			Model(&models.User{}).
			Where("privy_user_id = ? AND referral_code IS NULL", userID).
			Update("referral_code", code)
		if res.Error != nil {
			if store.IsUniqueViolation(res.Error) {
				// Collision on idx_users_referral_code — retry with a new code.
				continue
			}
			return "", res.Error
		}
		if res.RowsAffected == 0 {
			// Either user disappeared or another goroutine assigned a code
			// between our SELECT and UPDATE. Re-read and return whatever is now there.
			if err := db.WithContext(ctx).
				Table("users").
				Select("referral_code").
				Where("privy_user_id = ?", userID).
				Scan(&existing).Error; err != nil {
				return "", err
			}
			if existing.ReferralCode != nil && *existing.ReferralCode != "" {
				return *existing.ReferralCode, nil
			}
			return "", gorm.ErrRecordNotFound
		}
		return code, nil
	}
	return "", store.ErrCodeGenerationExhausted
}

// GetUserByCode looks up a user by referral_code. Codes are stored upper-case;
// input is upper-cased before query for case-insensitive lookup at the
// boundary (D-01). Returns gorm.ErrRecordNotFound on miss.
func (r *gormReferralRepo) GetUserByCode(ctx context.Context, code string) (models.User, error) {
	// Query the column directly (codes are generated and stored upper-case, and
	// the input is upper-cased here): wrapping the column in UPPER() would force
	// a sequential scan instead of using idx_users_referral_code on the signup
	// hot path.
	upper := strings.ToUpper(code)
	out, err := gorm.G[models.User](r.db).
		Where("referral_code = ?", upper).
		Limit(1).
		Find(ctx)
	if err != nil {
		return models.User{}, err
	}
	if len(out) == 0 {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return out[0], nil
}

// CountReferees returns the number of users whose referrer_user_id matches
// referrerID: the SplitBps ladder input.
func (r *gormReferralRepo) CountReferees(ctx context.Context, referrerID models.UserID) (int, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("referrer_user_id = ?", referrerID).
		Count(&count).Error
	if err != nil {
		return 0, err
	}
	return int(count), nil
}

// ListReferees returns every user whose referrer_user_id matches referrerID,
// ordered most-recent-first (created_at DESC) with a privy_user_id ASC tiebreak
// for stable ordering across rows sharing a created_at. Backed by
// idx_users_referrer_user_id. Returns an empty slice (nil) when there are no
// referees — gorm leaves the destination empty and returns a nil error, which
// the handler renders as a JSON `[]`. Backs GET /referrals/me/referees.
func (r *gormReferralRepo) ListReferees(ctx context.Context, referrerID models.UserID) ([]models.User, error) {
	var referees []models.User
	err := r.db.WithContext(ctx).
		Where("referrer_user_id = ?", referrerID).
		Order("created_at DESC, privy_user_id ASC").
		Find(&referees).Error
	if err != nil {
		return nil, err
	}
	return referees, nil
}

// SetInfluencerFlag toggles users.is_influencer_referrer. When flipping ON
// and the user has no referral_code, also generates+assigns one in the same
// transaction. Turning OFF preserves the existing code.
func (r *gormReferralRepo) SetInfluencerFlag(ctx context.Context, userID models.UserID, isInfluencer bool) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		// Update the flag. This takes a row-level write lock on the users row
		// until the outer tx commits.
		if err := tx.WithContext(ctx).
			Model(&models.User{}).
			Where("privy_user_id = ?", userID).
			Update("is_influencer_referrer", isInfluencer).Error; err != nil {
			return err
		}
		// If flipping OFF, preserve any existing referral_code untouched.
		if !isInfluencer {
			return nil
		}
		// Flipping ON ensures a referral_code exists, on the outer tx: a fresh
		// connection would deadlock against the row lock taken above.
		_, err := r.generateAndAssignCodeTx(tx, ctx, userID)
		// An ErrCodeGenerationExhausted rolls the flag flip back too, which is
		// right for "could not issue a code".
		return err
	})
}

// SetReferrer implements store.ReferralRepo. The IS NULL predicate makes the
// write set-once under concurrency too: a second request updates no row.
func (r *gormReferralRepo) SetReferrer(ctx context.Context, refereeID, referrerID models.UserID) error {
	result := r.db.WithContext(ctx).
		Model(&models.User{}).
		// An invited player signed up with one code and adds none later
		// (docs/DECISIONS.md, 2026-11-21).
		Where("privy_user_id = ? AND referrer_user_id IS NULL AND invited_by_user_id IS NULL", refereeID).
		Update("referrer_user_id", referrerID)
	if result.Error != nil {
		var pgErr *pgconn.PgError
		if errors.As(result.Error, &pgErr) && pgErr.Code == pgerrcode.CheckViolation && pgErr.ConstraintName == "users_no_self_referral" {
			return store.ErrSelfReferral
		}
		return result.Error
	}
	if result.RowsAffected == 0 {
		return store.ErrReferrerAlreadySet
	}
	return nil
}

// MirrorReferralAccrued upserts a referral_credits row from an on-chain
// ReferralAccrued event and bumps users.referral_earnings_pending by the
// chain-reported amount in a single tx. The amount on the credit is
// the contract's accrued value — never a backend recompute.
//
// Idempotent on its source: (league_id, referee_user_id) for a Base credit,
// source_event for a Solana one. A replayed event hits a unique index, the tx
// rolls back, and the method returns nil, so the event-replay loop never
// livelocks on a duplicate.
func (r *gormReferralRepo) MirrorReferralAccrued(ctx context.Context, credit models.ReferralCredit) error {
	err := r.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.WithContext(ctx).Create(&credit).Error; err != nil {
			return err
		}
		// UpdateColumn (singular) bypasses gorm's updated_at auto-bump — mirror
		// writes are not user-initiated profile changes.
		if err := tx.WithContext(ctx).
			Model(&models.User{}).
			Where("privy_user_id = ?", credit.ReferrerUserID).
			UpdateColumn(
				"referral_earnings_pending",
				gorm.Expr("referral_earnings_pending + ?", credit.AmountUSDT),
			).Error; err != nil {
			return err
		}
		if credit.DeploymentID == nil {
			return nil
		}
		return tx.WithContext(ctx).Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "deployment_id"}, {Name: "referrer_user_id"}},
			DoUpdates: clause.Assignments(map[string]any{
				"pending":    gorm.Expr("referral_balances.pending + ?", credit.AmountUSDT),
				"updated_at": gorm.Expr("CURRENT_TIMESTAMP"),
			}),
		}).Create(&models.ReferralBalance{DeploymentID: *credit.DeploymentID, ReferrerUserID: credit.ReferrerUserID, Pending: credit.AmountUSDT}).Error
	})
	if err != nil {
		if store.IsUniqueViolation(err) {
			// Replayed event — already mirrored. No-op, return nil so the event
			// loop does not treat a duplicate as a fatal error.
			return nil
		}
		return err
	}
	return nil
}

// MirrorReferralClaimed records an on-chain ReferralClaimed event at the chain
// amount: a referral_claims ledger row and the claimed totals. The backend
// broadcasts nothing; referrers self-claim on-chain via the Gateway and this
// only mirrors the resulting state into the read columns.
//
// Holds a SELECT ... FOR UPDATE on the user row so the read-modify-write is
// atomic against concurrent mirror writes. Pending falls by the smaller of the
// claim and the mirrored pending amount, so it never goes below 0. A claim
// larger than pending means the mirror lacks an accrual; the scheduler's pool
// check reports the gap (docs/DECISIONS.md, 2026-11-17).
//
// A replay collides on the ledger's UNIQUE(tx_hash, log_index) and is swallowed
// to nil, so the event loop never livelocks on a duplicate.
func (r *gormReferralRepo) MirrorReferralClaimed(ctx context.Context, claim models.ReferralClaim) error {
	if claim.AmountUSDT <= 0 {
		return nil
	}
	err := r.db.Transaction(func(tx *gorm.DB) error {
		var locked models.User
		if err := tx.WithContext(ctx).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("privy_user_id = ?", claim.ReferrerUserID).
			First(&locked).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				// No such referrer mirrored yet — nothing to move. Skip rather
				// than error so the event loop does not livelock.
				return nil
			}
			return err
		}
		move := min(claim.AmountUSDT, locked.ReferralEarningsPending)
		// A scoped claim moves only its own deployment's pending amount, so a
		// claim on one chain never moves another chain's balance.
		if claim.DeploymentID != nil {
			var balance models.ReferralBalance
			err := tx.WithContext(ctx).Clauses(clause.Locking{Strength: "UPDATE"}).
				Where("deployment_id = ? AND referrer_user_id = ?", *claim.DeploymentID, claim.ReferrerUserID).
				First(&balance).Error
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			move = min(move, balance.Pending)
		}

		if err := tx.WithContext(ctx).Create(&claim).Error; err != nil {
			return err
		}
		if claim.DeploymentID != nil {
			// The user row lock above keeps two first claims from both inserting.
			if err := tx.WithContext(ctx).Clauses(clause.OnConflict{
				Columns: []clause.Column{{Name: "deployment_id"}, {Name: "referrer_user_id"}},
				DoUpdates: clause.Assignments(map[string]any{
					"pending":    gorm.Expr("referral_balances.pending - ?", move),
					"claimed":    gorm.Expr("referral_balances.claimed + ?", claim.AmountUSDT),
					"updated_at": gorm.Expr("CURRENT_TIMESTAMP"),
				}),
			}).Create(&models.ReferralBalance{DeploymentID: *claim.DeploymentID, ReferrerUserID: claim.ReferrerUserID, Claimed: claim.AmountUSDT}).Error; err != nil {
				return err
			}
		}

		return tx.WithContext(ctx).
			Model(&models.User{}).
			Where("privy_user_id = ?", claim.ReferrerUserID).
			Updates(map[string]any{
				"referral_earnings_pending": gorm.Expr("referral_earnings_pending - ?", move),
				"referral_earnings_claimed": gorm.Expr("referral_earnings_claimed + ?", claim.AmountUSDT),
			}).Error
	})
	if err != nil {
		if store.IsUniqueViolation(err) {
			// Replayed event — the ledger row (or, in principle, the contract_events
			// marker) already exists. No-op, mirroring MirrorReferralAccrued's
			// replay handling so the event loop never livelocks.
			return nil
		}
		return err
	}
	return nil
}

// SumReferralPending implements store.ReferralRepo.
func (r *gormReferralRepo) SumReferralPending(ctx context.Context, deploymentID string) (int64, error) {
	var sum int64
	err := r.db.WithContext(ctx).Model(&models.ReferralBalance{}).
		Where("deployment_id = ?", deploymentID).
		Select("COALESCE(SUM(pending), 0)").Scan(&sum).Error
	return sum, err
}

// Exact receipt fees take precedence over legacy split-based estimates.
// A zero split cannot reconstruct a fee; recover those rows with backfill-referral-fees.
// Flow totals use the selected window. Pending balances and ladder counts remain all-time.
const listReferrerStatsSQL = `
SELECT
	u.privy_user_id                                                              AS privy_user_id,
	u.username                                                                   AS username,
	COALESCE(u.referral_code, '')                                                AS referral_code,
	u.is_influencer_referrer                                                     AS is_influencer_referrer,
	u.claimed_badge                                                              AS claimed_badge,
	u.note                                                                       AS note,
	CASE WHEN CAST(@since AS timestamptz) IS NULL THEN COALESCE(rf.referees_count_total, 0)
	     ELSE COALESCE(rf.referees_count_windowed, 0) END                        AS referees_count,
	COALESCE(rf.referees_count_total, 0)                                         AS referees_count_total,
	COALESCE(rc.fees_generated, 0)                                               AS fees_generated,
	CASE WHEN CAST(@since AS timestamptz) IS NULL
	     THEN u.referral_earnings_pending + u.referral_earnings_claimed
	     ELSE COALESCE(rc.fees_accrued, 0) END                                   AS fees_assigned,
	u.referral_earnings_pending                                                  AS fees_pending,
	CASE WHEN CAST(@since AS timestamptz) IS NULL THEN u.referral_earnings_claimed
	     ELSE COALESCE(cl.claimed_in_window, 0) END                              AS fees_claimed
FROM users u
LEFT JOIN (
	SELECT referrer_user_id,
	       SUM(COALESCE(gross_fee, ROUND(amount_usdt::numeric * 10000 / NULLIF(split_bps, 0))))::bigint AS fees_generated,
	       COALESCE(SUM(amount_usdt), 0)::bigint AS fees_accrued
	FROM referral_credits
	WHERE (CAST(@since AS timestamptz) IS NULL OR created_at >= CAST(@since AS timestamptz))
	GROUP BY referrer_user_id
) rc ON rc.referrer_user_id = u.privy_user_id
LEFT JOIN (
	SELECT referrer_user_id,
	       COUNT(*) AS referees_count_total,
	       COUNT(*) FILTER (WHERE created_at >= CAST(@since AS timestamptz)) AS referees_count_windowed
	FROM users
	GROUP BY referrer_user_id
) rf ON rf.referrer_user_id = u.privy_user_id
LEFT JOIN (
	SELECT referrer_user_id, COALESCE(SUM(amount_usdt), 0)::bigint AS claimed_in_window
	FROM referral_claims
	WHERE (CAST(@since AS timestamptz) IS NULL OR created_at >= CAST(@since AS timestamptz))
	GROUP BY referrer_user_id
) cl ON cl.referrer_user_id = u.privy_user_id
ORDER BY COALESCE(rc.fees_generated, 0) DESC, u.username ASC`

// ListReferrerStats runs listReferrerStatsSQL: one row per user; a user with
// no code has ReferralCode "" and zeroed aggregates. since, when non-nil,
// windows the flow metrics; nil is all-time. Returns a non-nil slice so the
// handler serializes [], never null.
func (r *gormReferralRepo) ListReferrerStats(ctx context.Context, since *time.Time) ([]store.ReferrerStats, error) {
	var rows []store.ReferrerStats
	if err := r.db.WithContext(ctx).Raw(listReferrerStatsSQL, sql.Named("since", since)).Scan(&rows).Error; err != nil {
		return nil, err
	}
	if rows == nil {
		rows = []store.ReferrerStats{}
	}
	return rows, nil
}

// ReferralTotals aggregates fees and accrued referral splits in the selected credit window.
func (r *gormReferralRepo) ReferralTotals(ctx context.Context, since *time.Time) (store.ReferralPlatformTotals, error) {
	const q = `
SELECT
 COUNT(*) FILTER (WHERE gross_fee IS NULL AND split_bps = 0) AS missing_fee_count,
	COALESCE(SUM(COALESCE(gross_fee, ROUND(amount_usdt::numeric * 10000 / NULLIF(split_bps, 0)))), 0)::bigint AS total_fees_generated,
	COALESCE(SUM(amount_usdt), 0)::bigint                                                AS total_paid_out_in_splits
FROM referral_credits
WHERE (CAST(@since AS timestamptz) IS NULL OR created_at >= CAST(@since AS timestamptz))`
	var totals store.ReferralPlatformTotals
	if err := r.db.WithContext(ctx).Raw(q, sql.Named("since", since)).Scan(&totals).Error; err != nil {
		return store.ReferralPlatformTotals{}, err
	}
	return totals, nil
}

func (r *gormReferralRepo) SetGrossFee(ctx context.Context, leagueID models.LeagueID, refereeID models.UserID, fee int64) error {
	if fee < 0 {
		return fmt.Errorf("gross fee must be nonnegative")
	}
	query := r.db.WithContext(ctx).Model(&models.ReferralCredit{}).
		Where("league_id = ? AND referee_user_id = ? AND source_event IS NULL", leagueID, refereeID)
	result := query.Where("gross_fee IS NULL").Update("gross_fee", fee)
	if result.Error != nil {
		return result.Error
	}
	if result.RowsAffected > 0 {
		return nil
	}
	var credit models.ReferralCredit
	if err := r.db.WithContext(ctx).Where("league_id = ? AND referee_user_id = ? AND source_event IS NULL", leagueID, refereeID).First(&credit).Error; err != nil {
		return err
	}
	if credit.GrossFee == nil || *credit.GrossFee != fee {
		return fmt.Errorf("gross fee differs from stored receipt")
	}
	return nil
}

// ScopeLegacyReferrals assigns every referral balance, credit, and claim that
// predates deployment scoping to the Base deployment, once. Before scoping only
// Base paid referrals. The scheduler calls it at boot, after it registers Base
// and before it publishes the Base deployment to any writer; the marker row
// makes every later call a no-op.
func ScopeLegacyReferrals(ctx context.Context, database *gorm.DB, baseDeploymentID string) (bool, error) {
	scoped := false
	err := database.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec("LOCK TABLE referral_balance_scopes IN EXCLUSIVE MODE").Error; err != nil {
			return err
		}
		var markers int64
		if err := tx.Model(&models.ReferralBalanceScope{}).Count(&markers).Error; err != nil {
			return err
		}
		if markers > 0 {
			return nil
		}
		if err := tx.Create(&models.ReferralBalanceScope{DeploymentID: baseDeploymentID}).Error; err != nil {
			return err
		}
		// Every mirrored credit and claim moves the user totals and its scoped
		// balance together, so the Base balance is the totals less every other
		// deployment's balance. Setting it, not adding, keeps a Base balance that a
		// scoped write created first from counting twice.
		statements := []struct {
			sql  string
			args []any
		}{
			{`INSERT INTO referral_balances (deployment_id, referrer_user_id, pending, claimed)
			 SELECT ?, u.privy_user_id, u.referral_earnings_pending - COALESCE(o.pending, 0), u.referral_earnings_claimed - COALESCE(o.claimed, 0)
			 FROM users AS u
			 LEFT JOIN (SELECT referrer_user_id, SUM(pending) AS pending, SUM(claimed) AS claimed FROM referral_balances
				WHERE deployment_id <> ? GROUP BY referrer_user_id) AS o ON o.referrer_user_id = u.privy_user_id
			 WHERE u.referral_earnings_pending <> 0 OR u.referral_earnings_claimed <> 0
			 ON CONFLICT (deployment_id, referrer_user_id)
			 DO UPDATE SET pending = EXCLUDED.pending, claimed = EXCLUDED.claimed, updated_at = CURRENT_TIMESTAMP`,
				[]any{baseDeploymentID, baseDeploymentID}},
			{`UPDATE referral_credits SET deployment_id = ? WHERE deployment_id IS NULL`, []any{baseDeploymentID}},
			{`UPDATE referral_claims SET deployment_id = ? WHERE deployment_id IS NULL`, []any{baseDeploymentID}},
		}
		for _, statement := range statements {
			if err := tx.Exec(statement.sql, statement.args...).Error; err != nil {
				return err
			}
		}
		scoped = true
		return nil
	})
	return scoped, err
}
