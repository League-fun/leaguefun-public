package gormstore

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type gormLeagueRepo struct {
	db *gorm.DB
}

func (r *gormLeagueRepo) filter(ctx context.Context, filter store.LeagueFilter) *gorm.DB {
	query := r.db.WithContext(ctx)

	if filter.Active != nil && *filter.Active {
		query = query.Where("end_time > CURRENT_TIMESTAMP")
	} else if filter.Active != nil {
		query = query.Where("end_time <= CURRENT_TIMESTAMP")
	}

	if filter.EndAfter != nil {
		query = query.Where("end_time > ?", *filter.EndAfter)
	}

	switch filter.EnrollmentStatus {
	case store.EnrollmentEnrolling:
		query = query.Where("CURRENT_TIMESTAMP BETWEEN enrollment_start AND enrollment_end")
	case store.EnrollmentUpcoming:
		query = query.Where("CURRENT_TIMESTAMP < enrollment_start")
	case store.EnrollmentInProgress:
		query = query.Where("CURRENT_TIMESTAMP BETWEEN start_time AND end_time")
	case store.EnrollmentEnded:
		query = query.Where("CURRENT_TIMESTAMP >= end_time")
	}

	if filter.LeagueType != "" {
		query = query.Where("league_type = ?", filter.LeagueType)
	}

	// ILIKE with the wildcards bound as part of the VALUE, never concatenated
	// into the SQL. A league name is operator-supplied text.
	if filter.Name != "" {
		query = query.Where("name ILIKE ?", "%"+filter.Name+"%")
	}

	return chainFilter(query, filter.Chain)
}

func chainFilter(query *gorm.DB, chain store.LeagueChainFilter) *gorm.DB {
	var conditions []string
	var args []any
	if chain.DeploymentID != "" {
		conditions, args = append(conditions, "leagues.deployment_id = ?"), append(args, chain.DeploymentID)
	}
	if chain.Chain != nil {
		conditions = append(conditions,
			"leagues.deployment_id IN (SELECT id FROM chain_deployments WHERE family = ? AND network_identity = ?)")
		args = append(args, chain.Chain.Family, chain.Chain.NetworkIdentity)
	}
	if len(conditions) == 0 {
		return query
	}
	return query.Where("("+strings.Join(conditions, " AND ")+")", args...)
}

// visibility appends the visibility predicate to a query when user != nil.
//   - user == nil: returns query unchanged (unfiltered; trusted internal caller).
//   - user.PrivyUserID == "": anonymous sentinel — predicate matches only public
//     leagues (entry_code IS NULL), since the creator_user_id and EXISTS branches
//     can never match an empty privy_user_id (users.privy_user_id is NOT NULL).
//   - user.PrivyUserID != "": public + own-created + joined private leagues.
func (r *gormLeagueRepo) visibility(query *gorm.DB, user *models.User) *gorm.DB {
	if user == nil {
		return query
	}
	// A hidden league is off the screens of people who are NOT in it. It still
	// scores, resolves, distributes and pays, so nothing on the money path may
	// read this column — filtering there would strand real funds, which is a
	// worse failure than the one the column fixes. docs/DECISIONS.md 2026-09-10.
	//
	// A member and the creator keep seeing it, and that is the correction: a
	// flat `hidden = false` here 404'd the team, the swap and the reward for
	// somebody who had already paid to enter. Hiding takes a league off the
	// board; it does not take it away from the people in it.
	//
	// Joining is refused separately, at the handler, because join reads with a
	// nil user by design — a first-time joiner is not a member yet, so the
	// private-league predicate below would otherwise 404 them.
	query = query.Where(
		"hidden = false OR creator_user_id = ? OR EXISTS (SELECT 1 FROM league_participants WHERE league_id = leagues.id AND user_id = ?)",
		user.PrivyUserID, user.PrivyUserID,
	)
	return query.Where(
		"entry_code IS NULL OR creator_user_id = ? OR EXISTS (SELECT 1 FROM league_participants WHERE league_id = leagues.id AND user_id = ?)",
		user.PrivyUserID, user.PrivyUserID,
	)
}

func (r *gormLeagueRepo) GetByID(ctx context.Context, id models.LeagueID, user *models.User) (models.League, error) {
	query := r.db.WithContext(ctx).Model(&models.League{}).Where("id = ?", id)
	query = r.visibility(query, user)
	var leagues []models.League
	if err := query.Limit(1).Find(&leagues).Error; err != nil {
		return models.League{}, err
	}
	if len(leagues) == 0 {
		return models.League{}, gorm.ErrRecordNotFound
	}
	return leagues[0], nil
}

func (r *gormLeagueRepo) List(ctx context.Context, filter store.LeagueFilter, user *models.User) ([]models.League, error) {
	query := r.filter(ctx, filter)
	query = r.visibility(query, user)
	if user != nil {
		query = query.Where(
			"unlisted = false OR creator_user_id = ? OR EXISTS (SELECT 1 FROM league_participants WHERE league_id = leagues.id AND user_id = ?)",
			user.PrivyUserID, user.PrivyUserID,
		)
	}
	if filter.EndedJoinedOnly {
		// An anonymous or nil viewer matches no participant row, so it gets no
		// ended leagues.
		var viewer models.UserID
		if user != nil {
			viewer = user.PrivyUserID
		}
		query = query.Where(
			"(end_time > CURRENT_TIMESTAMP OR EXISTS (SELECT 1 FROM league_participants WHERE league_id = leagues.id AND user_id = ?))",
			viewer,
		)
	}
	var leagues []models.League
	err := query.Find(&leagues).Error
	return leagues, err
}

func (r *gormLeagueRepo) Create(ctx context.Context, league models.League) (models.League, error) {
	league.DiscordRoleIDs = nonNilStringArray(league.DiscordRoleIDs)
	league.DiscordRoleNames = nonNilStringArray(league.DiscordRoleNames)
	err := gorm.G[models.League](r.db).Create(ctx, &league)
	return league, err
}

func (r *gormLeagueRepo) GetLatest(ctx context.Context, filter store.LeagueFilter, user *models.User) (models.League, error) {
	query := r.filter(ctx, filter)
	query = r.visibility(query, user)
	var league models.League
	err := query.Order("start_time DESC").Limit(1).First(&league).Error
	return league, err
}
func (r *gormLeagueRepo) ExistsByName(ctx context.Context, name string) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).Model(&models.League{}).Where("name = ?", name).Count(&count).Error
	return count > 0, err
}

// GetMaxScheduledIndex parses the trailing "#<n>" index off scheduled-league
// names matching namePrefix and returns the maximum across BOTH leagues and
// pending_leagues. The parse is done SQL-side so a single round
// trip covers both tables.
//
// substring(name from '#(\d+)$') captures the trailing run of digits after the
// final '#'; the anchor rejects names with trailing garbage. CAST(... AS int)
// converts the captured text, and COALESCE(MAX(...),0) yields 0 when no row
// matches (caller treats max+1==1 as the first index). The UNION ALL is safe
// here — MAX is duplicate-insensitive and a row can legitimately exist in both
// tables transiently (pending not yet pruned after promotion).
func (r *gormLeagueRepo) GetMaxScheduledIndex(ctx context.Context, namePrefix string) (int, error) {
	like := namePrefix + "%"
	var maxIdx int
	err := r.db.WithContext(ctx).Raw(
		`SELECT COALESCE(MAX(CAST(substring(name from '#(\d+)$') AS int)), 0)
		   FROM (
		         SELECT name FROM leagues          WHERE name LIKE ?
		         UNION ALL
		         SELECT name FROM pending_leagues  WHERE name LIKE ?
		        ) t`,
		like, like,
	).Scan(&maxIdx).Error
	return maxIdx, err
}

func (r *gormLeagueRepo) GetByContractID(ctx context.Context, contractLeagueID uint64, user *models.User) (models.League, error) {
	query := r.db.WithContext(ctx).Model(&models.League{}).Where("contract_league_id = ?", contractLeagueID)
	query = r.visibility(query, user)

	// Count first: a .First() would silently pick the lowest-PK row when 2+
	// rows share a contract_league_id. The sentinel forces callers to decide:
	// handlePlayerApplied iterates candidates via ListByContractID; other
	// callers log loudly and refuse to fall through.
	var count int64
	if err := query.Count(&count).Error; err != nil {
		return models.League{}, err
	}
	if count == 0 {
		return models.League{}, gorm.ErrRecordNotFound
	}
	if count > 1 {
		return models.League{}, store.ErrAmbiguousContractID
	}

	var league models.League
	err := query.First(&league).Error
	return league, err
}

// ListByContractID returns every leagues row whose contract_league_id matches.
// No visibility predicate — internal callers only. Order is unspecified (the
// caller, handlePlayerApplied, iterates the slice to find the row
// with a matching pending participation). Returns an empty slice (not an
// error) when no rows match.
func (r *gormLeagueRepo) ListByContractID(ctx context.Context, contractLeagueID uint64) ([]models.League, error) {
	var leagues []models.League
	err := r.db.WithContext(ctx).
		Where("contract_league_id = ?", contractLeagueID).
		Find(&leagues).Error
	return leagues, err
}

// HasParticipationInDuplicateContract — see LeagueRepo interface comment.
// One query, no scan loops. Uses a correlated semi-join so the planner can
// short-circuit on the first matching participation.
func (r *gormLeagueRepo) HasParticipationInDuplicateContract(ctx context.Context, walletAddress string) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Raw(`
			SELECT 1
			  FROM league_participants lp
			  JOIN leagues l ON l.id = lp.league_id
			 WHERE LOWER(lp.wallet_address) = LOWER(?)
			   AND l.contract_league_id IN (
			       SELECT contract_league_id
			         FROM leagues
			        WHERE contract_league_id IS NOT NULL
			        GROUP BY contract_league_id
			       HAVING COUNT(*) > 1
			   )
			 LIMIT 1
		`, walletAddress).
		Scan(&count).Error
	if err != nil {
		return false, err
	}
	return count > 0, nil
}

// ConfirmFromPending atomically promotes a pending_leagues row to leagues
// AND marks the originating voucher consumed, all in a single DB transaction.
// See pkg/store/store.go LeagueRepo.ConfirmFromPending for the full contract.
func (r *gormLeagueRepo) ConfirmFromPending(ctx context.Context, pendingID models.LeagueID, contractLeagueID *uint64, deploymentID *string, voucherDigest string) (models.League, error) {
	var result models.League

	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// 1. Read the pending row first. A concurrent confirm deletes it and
		//    inserts the leagues row in one commit, so a miss here means the
		//    leagues row is visible to the next statement. Checking leagues
		//    first leaves a gap where the commit lands between the two reads
		//    and neither row is found (Sentry BACKEND-Z).
		var pending models.PendingLeague
		pendingErr := tx.Where("id = ?", pendingID).First(&pending).Error
		if errors.Is(pendingErr, gorm.ErrRecordNotFound) {
			return tx.Where("id = ?", pendingID).First(&result).Error
		}
		if pendingErr != nil {
			return pendingErr
		}

		// 2. Insert the leagues row. The pending → confirmed field mapping lives
		//    in one place — models.PendingLeague.ToLeague — so adding a column
		//    can't silently drop it on confirmation.
		league := pending.ToLeague(contractLeagueID, deploymentID)
		if league.DeploymentID == "" {
			return fmt.Errorf("pending league %s names no deployment, so its chain is unknown", pendingID)
		}
		// A concurrent caller can insert this row after the pending read. The
		// clause names no conflict target, so every unique index absorbs that
		// race. With a target of (id), a racing insert fails on
		// leagues_contract_league_id_key instead, because Postgres absorbs a
		// conflict only on the arbiter index.
		insertResult := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&league)
		if insertResult.Error != nil {
			return insertResult.Error
		}
		if insertResult.RowsAffected == 0 {
			// The winner already deleted the pending row and consumed the voucher.
			var winner models.League
			err := tx.Where("id = ?", pendingID).First(&winner).Error
			if err == nil {
				result = winner
				return nil
			}
			if !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			// A different league holds the name, the contract id or the
			// schedule fire. Insert again without the clause, so the caller gets
			// the unique violation that names the index.
			//
			// Known gap: between the read above and this insert, a THIRD
			// caller for our OWN pendingID could win — winning here means
			// losing on id, not on the other league's column, since our id
			// still did not exist as of the read. That needs a genuine
			// cross-league conflict racing a same-pendingID confirm at the
			// same instant, so it is rare; the correctness contract holds
			// either way, since this insert then raises the same violation
			// confirmPendingLeague already treats as a replay. This narrow
			// path can still log the Postgres ERROR line that #291 removes
			// everywhere else.
			if err := tx.Create(&league).Error; err != nil {
				return err
			}
		}

		// 3. Delete pending row by pendingID.
		if err := tx.Where("id = ?", pendingID).Delete(&models.PendingLeague{}).Error; err != nil {
			return err
		}

		if voucherDigest == "" {
			result = league
			return nil
		}
		// 4. Mark voucher consumed by digest. We do not error on rowsAffected==0
		//    because in theory the voucher row could have been pre-consumed by a
		//    crash-recovery path; the leagues+pending mutations are still valid
		//    and reverting would orphan the on-chain league. But a 0 here can also
		//    mean a digest mismatch promoted a league while leaving the voucher
		//    unconsumed (a replay window), so log loudly for operator visibility.
		res := tx.Model(&models.Voucher{}).
			Where("digest = ?", voucherDigest).
			Update("consumed_at", time.Now())
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			log.Printf("WARN: ConfirmFromPending: no voucher row consumed for digest %s (pending %s) — pre-consumed or digest mismatch", voucherDigest, pendingID)
		}

		result = league
		return nil
	})

	return result, err
}

// ListWavesAfterEnrollmentStart implements store.LeagueRepo. Small row count
// (~50-150/year), one GROUP BY query.
//
// Only wave_id and MAX(enrollment_end) are projected; MAX(enrollment_start)
// serves ORDER BY only, since EnrollmentStart is not part of WalkStreak's
// input.
func (r *gormLeagueRepo) ListWavesAfterEnrollmentStart(ctx context.Context) ([]store.Wave, error) {
	var waves []store.Wave
	err := r.db.WithContext(ctx).
		Table("leagues").
		Select("wave_id, MAX(enrollment_end) AS ee").
		Where("wave_id IS NOT NULL AND enrollment_start <= NOW()").
		Group("wave_id").
		Order("MAX(enrollment_start) DESC, wave_id").
		Scan(&waves).Error
	if err != nil {
		return nil, err
	}
	return waves, nil
}

// FindByEntryCodeOpen implements store.LeagueRepo.
// Single SQL pass: entry_code match + currently-open enrollment window.
// No visibility predicate (see interface doc comment) — this endpoint is
// the deliberate exception to the visibility cascade.
func (r *gormLeagueRepo) FindByEntryCodeOpen(ctx context.Context, code string) ([]models.League, error) {
	var leagues []models.League
	err := r.db.WithContext(ctx).
		Model(&models.League{}).
		// `hidden` is the one predicate this exception still honours. Looking a
		// code up is how somebody JOINS, and a hidden league must take nobody
		// new — an entry code is an invitation, and hiding withdraws it.
		Where("entry_code = ? AND hidden = false AND enrollment_start <= CURRENT_TIMESTAMP AND enrollment_end >= CURRENT_TIMESTAMP", code).
		Find(&leagues).
		Error
	return leagues, err
}

// CreditPrizePool implements store.LeagueRepo. Atomic numeric add so concurrent
// confirmations cannot lose an update: prize_pool := (prize_pool + contribution).
// contribution is an integer-valued decimal string (PlayerApplied.prizePoolContribution).
func (r *gormLeagueRepo) CreditPrizePool(ctx context.Context, leagueID models.LeagueID, contribution string) error {
	res := r.db.WithContext(ctx).
		Model(&models.League{}).
		Where("id = ?", leagueID).
		Update("prize_pool", gorm.Expr("(prize_pool::numeric + ?::numeric)::text", contribution))
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// SeedPrizePool implements store.LeagueRepo.
func (r *gormLeagueRepo) SeedPrizePool(ctx context.Context, leagueID models.LeagueID, seed string) error {
	return r.db.WithContext(ctx).Model(&models.League{}).
		Where("id = ? AND prize_pool = '0'", leagueID).
		Update("prize_pool", gorm.Expr("(?::numeric)::text", seed)).Error
}

func (r *gormLeagueRepo) MarkAnnouncedIfNull(ctx context.Context, leagueID models.LeagueID) (bool, error) {
	res := r.db.WithContext(ctx).
		Model(&models.League{}).
		Where("id = ? AND announced_at IS NULL", leagueID).
		Update("announced_at", time.Now())
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected == 1, nil
}

// SetPrizePool implements store.LeagueRepo.
func (r *gormLeagueRepo) SetPrizePool(ctx context.Context, leagueID models.LeagueID, from, amount string) (bool, error) {
	res := r.db.WithContext(ctx).
		Model(&models.League{}).
		Where("id = ? AND prize_pool = ?", leagueID, from).
		Update("prize_pool", amount)
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected == 1, nil
}

// CreditSponsorship implements store.LeagueRepo.
//
// A column expression rather than a read-modify-write: two sponsorships of the
// same league in one block must not lose one of the amounts.
func (r *gormLeagueRepo) CreditSponsorship(
	ctx context.Context, leagueID models.LeagueID, cents uint, settledAt time.Time,
) error {
	res := r.db.WithContext(ctx).Model(&models.League{}).
		Where("id = ?", leagueID).
		Updates(map[string]any{
			"sponsor_amount_usdt": gorm.Expr("sponsor_amount_usdt + ?", cents),
			"sponsor_settled_at":  settledAt,
		})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// SetHidden implements store.LeagueRepo.
func (r *gormLeagueRepo) SetHidden(ctx context.Context, leagueID models.LeagueID, hidden bool) error {
	res := r.db.WithContext(ctx).Model(&models.League{}).
		Where("id = ?", leagueID).
		Update("hidden", hidden)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// ListSponsorshipShortfalls implements store.LeagueRepo.
//
// Newest first, because the one an operator can still act on is the one whose
// enrollment has not closed. A hidden league is included: hiding it from
// players does not settle the money.
func (r *gormLeagueRepo) ListSponsorshipShortfalls(ctx context.Context) ([]models.League, error) {
	var leagues []models.League
	err := r.db.WithContext(ctx).
		Where("sponsor_requested_usdt > sponsor_amount_usdt").
		Order("enrollment_end DESC").
		Find(&leagues).Error
	return leagues, err
}
