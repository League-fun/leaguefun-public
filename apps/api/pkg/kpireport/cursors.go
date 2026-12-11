package kpireport

import (
	"context"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func writeCursors(ctx context.Context, db *gorm.DB, cursors []models.KPICursor) error {
	return upsertCursors(db.WithContext(ctx), cursors)
}

func upsertCursors(db *gorm.DB, cursors []models.KPICursor) error {
	return db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "key"}},
		DoUpdates: clause.AssignmentColumns([]string{"value", "updated_at"}),
	}).Create(&cursors).Error
}
