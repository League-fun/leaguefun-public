package gormstore

import (
	"context"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type gormLeagueParticipantRepo struct {
	db *gorm.DB
}

func (r *gormLeagueParticipantRepo) Exists(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.LeagueParticipant{}).
		Where("league_id = ? AND user_id = ?", leagueID, userID).
		Count(&count).Error
	return count > 0, err
}

func (r *gormLeagueParticipantRepo) ExistsDiscordUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID, discordUserID string) (bool, error) {
	var exists bool
	err := r.db.WithContext(ctx).Raw(`
		SELECT EXISTS (
			SELECT 1 FROM league_participants
			WHERE league_id = ? AND discord_user_id = ? AND user_id <> ?
			UNION ALL
			SELECT 1 FROM pending_league_participants
			WHERE league_id = ? AND discord_user_id = ? AND user_id <> ?
		)`, leagueID, discordUserID, userID, leagueID, discordUserID, userID).Scan(&exists).Error
	return exists, err
}

func (r *gormLeagueParticipantRepo) MembershipBulkByUser(ctx context.Context, userID models.UserID, leagueIDs []models.LeagueID) ([]store.LeagueMembership, error) {
	results, err := gorm.G[models.LeagueParticipant](r.db).
		Select("league_id, revealed_at").
		Where("user_id = ?", userID).
		Where("league_id IN ?", leagueIDs).
		Find(ctx)

	if err != nil {
		return nil, err
	}

	lookup := make(map[models.LeagueID]store.LeagueMembership, len(results))
	for _, row := range results {
		lookup[row.LeagueID] = store.LeagueMembership{Joined: true, Revealed: row.RevealedAt != nil}
	}

	out := make([]store.LeagueMembership, len(leagueIDs))
	for i, id := range leagueIDs {
		out[i] = lookup[id]
	}

	return out, nil
}

func (r *gormLeagueParticipantRepo) MarkRevealedIfNull(ctx context.Context, leagueID models.LeagueID, userID models.UserID) error {
	return r.db.WithContext(ctx).
		Model(&models.LeagueParticipant{}).
		Where("league_id = ? AND user_id = ? AND revealed_at IS NULL", leagueID, userID).
		Update("revealed_at", gorm.Expr("NOW()")).Error
}

func (r *gormLeagueParticipantRepo) Create(ctx context.Context, p models.LeagueParticipant) error {
	return gorm.G[models.LeagueParticipant](r.db).Create(ctx, &p)
}

func (r *gormLeagueParticipantRepo) GetByLeagueAndUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (models.LeagueParticipant, error) {
	out, err := gorm.G[models.LeagueParticipant](r.db).
		Where("league_id = ?", leagueID).
		Where("user_id = ?", userID).
		Limit(1).
		Find(ctx)

	if err != nil {
		return models.LeagueParticipant{}, err
	} else if len(out) == 0 {
		return models.LeagueParticipant{}, gorm.ErrRecordNotFound
	}

	return out[0], err
}

// GetByWalletAndLeague implements store.LeagueParticipantRepo. Limit two
// distinguishes a unique match from unsafe cross-user ambiguity.
func (r *gormLeagueParticipantRepo) GetByWalletAndLeague(ctx context.Context, walletAddress string, leagueID models.LeagueID) (models.LeagueParticipant, error) {
	rows, err := gorm.G[models.LeagueParticipant](r.db).
		Where("LOWER(wallet_address) = LOWER(?) AND league_id = ?", walletAddress, leagueID).
		Limit(2).
		Find(ctx)
	if err != nil {
		return models.LeagueParticipant{}, err
	}
	if len(rows) == 0 {
		return models.LeagueParticipant{}, gorm.ErrRecordNotFound
	}
	if len(rows) > 1 {
		return models.LeagueParticipant{}, store.ErrAmbiguousParticipantWallet
	}
	return rows[0], nil
}

func (r *gormLeagueParticipantRepo) Update(ctx context.Context, p models.LeagueParticipant) error {
	_, err := gorm.G[models.LeagueParticipant](r.db).Updates(ctx, p)
	return err
}

func (r *gormLeagueParticipantRepo) UpdateTeamAtomic(ctx context.Context, leagueID models.LeagueID, userID models.UserID, mutate func(models.LeagueParticipant) (models.LeagueParticipant, error)) error {
	return r.db.Transaction(func(tx *gorm.DB) error {
		var current models.LeagueParticipant
		if err := tx.WithContext(ctx).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("league_id = ? AND user_id = ?", leagueID, userID).
			Take(&current).Error; err != nil {
			return err // ErrRecordNotFound or transport
		}

		updated, err := mutate(current)
		if err != nil {
			return err
		}

		// Write the swap-affected columns explicitly (not the whole struct) so a
		// legitimately-empty Reserves slice is persisted rather than skipped as a
		// zero value, and no unrelated column is touched.
		//
		// short_coins stays off this map: a direction is fixed for the whole
		// league (docs/DECISIONS.md, 2026-09-06, a coin can go Up or Down), and
		// this map is what makes a swap unable to flip one.
		if err := tx.WithContext(ctx).
			Model(&models.LeagueParticipant{}).
			Where("league_id = ? AND user_id = ?", leagueID, userID).
			Updates(map[string]any{
				"captain":         updated.Captain,
				"players":         updated.Players,
				"reserves":        updated.Reserves,
				"swap_events":     updated.SwapEvents,
				"scoring_version": updated.ScoringVersion,
			}).Error; err != nil {
			return err
		}

		// A pending match row carries the lineup its card shows. It follows the
		// team until the round resolves and UpdateResolution writes the lineup
		// the score used.
		//
		// short_coins moves with it, narrowed to the new starters the way
		// generateRound narrows it. Leaving it behind promoted a Down reserve
		// into `players` with no entry beside it, and every surface that draws
		// the card off this row then showed the coin Up while the team ran it
		// Down.
		return tx.WithContext(ctx).
			Table("match_participants").
			Where("league_id = ? AND user_id = ? AND points IS NULL", leagueID, userID).
			Updates(map[string]any{
				"captain":     updated.Captain,
				"players":     updated.Players,
				"short_coins": models.StarterShorts(updated.Captain, updated.Players, updated.ShortCoins),
			}).Error
	})
}

// ListByLeague uses the order of the leaderboard (GetByLeagueID): the live board
// keeps it within an LP tie, and bps follow row order within a tie, so a preview
// matches its payout.
func (r *gormLeagueParticipantRepo) ListByLeague(ctx context.Context, leagueID models.LeagueID) ([]models.LeagueParticipant, error) {
	return gorm.G[models.LeagueParticipant](r.db).
		Where("league_id = ?", leagueID).
		Order(`LOWER(wallet_address) COLLATE "C", user_id COLLATE "C"`).
		Find(ctx)
}

func (r *gormLeagueParticipantRepo) CountByLeague(ctx context.Context, leagueID models.LeagueID) (int, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.LeagueParticipant{}).
		Where("league_id = ?", leagueID).
		Count(&count).Error
	if err != nil {
		return 0, err
	}
	return int(count), nil
}

func (r *gormLeagueParticipantRepo) CountBulkByLeagues(ctx context.Context, leagueIDs []models.LeagueID) ([]int, error) {
	if len(leagueIDs) == 0 {
		return []int{}, nil
	}

	type row struct {
		LeagueID models.LeagueID
		Count    int
	}
	var rows []row
	err := r.db.WithContext(ctx).
		Model(&models.LeagueParticipant{}).
		Select("league_id, COUNT(*) AS count").
		Where("league_id IN ?", leagueIDs).
		Group("league_id").
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}

	lookup := make(map[models.LeagueID]int, len(rows))
	for _, r := range rows {
		lookup[r.LeagueID] = r.Count
	}

	out := make([]int, len(leagueIDs))
	for i, id := range leagueIDs {
		out[i] = lookup[id]
	}
	return out, nil
}

// ListConfirmedJoinedWaveIDs implements store.LeagueParticipantRepo.
// pending_league_participants is never queried — only confirmed league_participants
// count, since a pending row exists before the user has paid USDT.
func (r *gormLeagueParticipantRepo) ListConfirmedJoinedWaveIDs(ctx context.Context, userID models.UserID) ([]uuid.UUID, error) {
	var waveIDs []uuid.UUID
	err := r.db.WithContext(ctx).
		Table("league_participants AS p").
		Select("DISTINCT l.wave_id").
		Joins("JOIN leagues l ON p.league_id = l.id").
		Where("p.user_id = ? AND l.wave_id IS NOT NULL", userID).
		Scan(&waveIDs).Error
	if err != nil {
		return nil, err
	}
	return waveIDs, nil
}

// ListUserIDsByWave implements store.LeagueParticipantRepo.
//
// Confirmed participations only (D-09), joined through `leagues` because
// wave_id lives there rather than on the participation row.
func (r *gormLeagueParticipantRepo) ListUserIDsByWave(ctx context.Context, waveID uuid.UUID) ([]models.UserID, error) {
	var ids []models.UserID
	err := r.db.WithContext(ctx).
		Table("league_participants AS lp").
		Joins("JOIN leagues l ON l.id = lp.league_id").
		Where("l.wave_id = ?", waveID).
		Distinct("lp.user_id").
		Pluck("lp.user_id", &ids).Error
	if err != nil {
		return nil, err
	}
	return ids, nil
}

// ListConfirmedJoinedWaveIDsBulk implements store.LeagueParticipantRepo.
func (r *gormLeagueParticipantRepo) ListConfirmedJoinedWaveIDsBulk(ctx context.Context, userIDs []models.UserID) (map[models.UserID][]uuid.UUID, error) {
	out := make(map[models.UserID][]uuid.UUID, len(userIDs))
	if len(userIDs) == 0 {
		return out, nil
	}

	type row struct {
		UserID models.UserID `gorm:"column:user_id"`
		WaveID uuid.UUID     `gorm:"column:wave_id"`
	}
	var rows []row
	err := r.db.WithContext(ctx).
		Table("league_participants AS lp").
		Joins("JOIN leagues l ON l.id = lp.league_id").
		Where("l.wave_id IS NOT NULL AND lp.user_id IN ?", userIDs).
		Distinct("lp.user_id", "l.wave_id").
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		out[r.UserID] = append(out[r.UserID], r.WaveID)
	}
	return out, nil
}
