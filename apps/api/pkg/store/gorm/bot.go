package gormstore

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

var _ store.BotStore = (*gormStore)(nil)

type gormBotRepo struct {
	db *gorm.DB
}

func (s *gormStore) Bot() store.BotRepo {
	return &gormBotRepo{db: s.db}
}

func (r *gormBotRepo) GetAllocation(ctx context.Context, mode models.GameMode, competitionID uuid.UUID) (models.BotAllocation, bool, error) {
	var alloc models.BotAllocation
	err := r.db.WithContext(ctx).
		Where("game_mode = ? AND competition_id = ?", mode, competitionID).
		Take(&alloc).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return models.BotAllocation{}, false, nil
	}
	if err != nil {
		return models.BotAllocation{}, false, err
	}
	return alloc, true, nil
}

func (r *gormBotRepo) Entries(ctx context.Context, mode models.GameMode, competitionID uuid.UUID) ([]models.BotEntry, error) {
	var entries []models.BotEntry
	err := r.db.WithContext(ctx).
		Where("game_mode = ? AND competition_id = ?", mode, competitionID).
		Order("join_at ASC, bot_user_id ASC").
		Find(&entries).Error
	return entries, err
}

// maxUsernameScan caps the look-alike set. Past it, a collision is caught by
// nothing worse than two players with similar names, which real players
// already have.
const maxUsernameScan = 50000

func (r *gormBotRepo) NameSample(ctx context.Context, realLimit int) (store.BotNameSample, error) {
	var sample store.BotNameSample
	type realRow struct {
		Username string
		PfpIndex int
	}
	var rows []realRow
	err := r.db.WithContext(ctx).Model(&models.User{}).
		Select("username, pfp_index").
		Where("privy_user_id NOT LIKE ?", models.BotUserIDLike).
		Order("created_at DESC").
		Limit(realLimit).
		Scan(&rows).Error
	if err != nil {
		return sample, err
	}
	for _, row := range rows {
		sample.RealUsernames = append(sample.RealUsernames, row.Username)
		sample.RealPfps = append(sample.RealPfps, row.PfpIndex)
	}
	err = r.db.WithContext(ctx).Model(&models.User{}).
		Order("created_at DESC").
		Limit(maxUsernameScan).
		Pluck("username", &sample.AllUsernames).Error
	return sample, err
}

func (r *gormBotRepo) IdleBots(ctx context.Context, mode models.GameMode, competitionID uuid.UUID, limit int) ([]models.User, error) {
	var bots []models.User
	err := r.db.WithContext(ctx).
		Where("privy_user_id LIKE ?", models.BotUserIDLike).
		Where(`NOT EXISTS (
			SELECT 1 FROM bot_entries e
			WHERE e.bot_user_id = users.privy_user_id AND e.game_mode = ? AND e.competition_id = ?)`, mode, competitionID).
		Order("random()").
		Limit(limit).
		Find(&bots).Error
	return bots, err
}

func (r *gormBotRepo) ApplyPlan(ctx context.Context, plan store.BotPlan) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		alloc := plan.Allocation
		// The upsert takes the allocation row lock, so a second plan for this
		// competition waits here and then counts the first plan's entries.
		if err := tx.Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "game_mode"}, {Name: "competition_id"}},
			DoUpdates: clause.AssignmentColumns([]string{"target_count", "updated_by", "updated_at"}),
		}).Create(&alloc).Error; err != nil {
			return err
		}
		var count int64
		if err := tx.Model(&models.BotEntry{}).
			Where("game_mode = ? AND competition_id = ?", alloc.GameMode, alloc.CompetitionID).
			Count(&count).Error; err != nil {
			return err
		}
		if int(count) != plan.ExpectedEntries {
			return store.ErrBotPlanStale
		}
		for i := range plan.NewBots {
			bot := plan.NewBots[i]
			if !models.IsBotUserID(bot.PrivyUserID) {
				return errors.New("bot plan names a user id without the bot prefix")
			}
			if err := tx.Select("privy_user_id", "username", "pfp_index", "wallet_address").Create(&bot).Error; err != nil {
				return err
			}
		}
		for _, entry := range plan.Remove {
			// The deleted row, not the caller's copy, says whether the bot
			// joined: the join tick can stamp it after the caller read it.
			var deleted []models.BotEntry
			if err := tx.Clauses(clause.Returning{}).
				Where("game_mode = ? AND competition_id = ? AND bot_user_id = ?", entry.GameMode, entry.CompetitionID, entry.BotUserID).
				Delete(&deleted).Error; err != nil {
				return err
			}
			if len(deleted) != 1 {
				return store.ErrBotPlanStale
			}
			if deleted[0].JoinedAt == nil || entry.GameMode != models.GameModeLeague {
				continue
			}
			if !plan.RemoveJoined {
				return store.ErrBotPlanStale
			}
			if err := tx.Where("league_id = ? AND user_id = ?", entry.CompetitionID, entry.BotUserID).
				Delete(&models.LeagueParticipant{}).Error; err != nil {
				return err
			}
		}
		if len(plan.Add) > 0 {
			if err := tx.Create(&plan.Add).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

func (r *gormBotRepo) DueEntries(ctx context.Context, mode models.GameMode, now time.Time, limit int) ([]models.BotEntry, error) {
	var entries []models.BotEntry
	err := r.db.WithContext(ctx).
		Where("game_mode = ? AND joined_at IS NULL AND join_at <= ?", mode, now).
		Order("join_at ASC").
		Limit(limit).
		Find(&entries).Error
	return entries, err
}

func (r *gormBotRepo) JoinLeague(ctx context.Context, entry models.BotEntry, participant models.LeagueParticipant, at time.Time) error {
	if !models.IsBotUserID(participant.UserID) || participant.UserID != entry.BotUserID {
		return errors.New("bot join names a user that is not the entry's bot")
	}
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// The stamp goes first and takes the entry's row lock. A removal that
		// deleted the entry first leaves 0 rows, and the bot does not join.
		// join_at tells this entry from a later one for the same bot, which
		// a removal and a new save can put in its place.
		stamp := tx.Model(&models.BotEntry{}).
			Where("game_mode = ? AND competition_id = ? AND bot_user_id = ? AND join_at = ? AND joined_at IS NULL", entry.GameMode, entry.CompetitionID, entry.BotUserID, entry.JoinAt).
			Update("joined_at", at)
		if stamp.Error != nil || stamp.RowsAffected == 0 {
			return stamp.Error
		}
		return tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&participant).Error
	})
}

func (r *gormBotRepo) DropEntry(ctx context.Context, entry models.BotEntry) error {
	return r.db.WithContext(ctx).
		Where("game_mode = ? AND competition_id = ? AND bot_user_id = ? AND joined_at IS NULL", entry.GameMode, entry.CompetitionID, entry.BotUserID).
		Delete(&models.BotEntry{}).Error
}
