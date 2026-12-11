package gormstore

import (
	"context"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type gormDiscordPostRepo struct{ db *gorm.DB }

func (r *gormDiscordPostRepo) Claim(ctx context.Context, leagueID models.LeagueID, kind string, round int) (bool, error) {
	result := r.db.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.DiscordPost{
		LeagueID: leagueID,
		Kind:     kind,
		Round:    round,
	})
	if result.Error != nil {
		return false, result.Error
	}
	return result.RowsAffected > 0, nil
}

func (r *gormDiscordPostRepo) SetMessageID(ctx context.Context, leagueID models.LeagueID, kind string, round int, messageID string) error {
	return r.db.WithContext(ctx).Model(&models.DiscordPost{}).
		Where("league_id = ? AND kind = ? AND round = ?", leagueID, kind, round).
		Update("message_id", messageID).Error
}
