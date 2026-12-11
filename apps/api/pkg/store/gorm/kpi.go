package gormstore

import (
	"context"
	"errors"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type gormKPIDayRepo struct {
	db *gorm.DB
}

func (r *gormKPIDayRepo) LatestRecompute(ctx context.Context) (models.KPIRecomputeRequest, bool, error) {
	var request models.KPIRecomputeRequest
	err := r.db.WithContext(ctx).Order("requested_at DESC, id DESC").First(&request).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return models.KPIRecomputeRequest{}, false, nil
	}
	return request, err == nil, err
}

func (r *gormKPIDayRepo) CreateRecompute(ctx context.Context, request models.KPIRecomputeRequest) (models.KPIRecomputeRequest, bool, error) {
	result := r.db.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&request)
	return request, result.RowsAffected == 1, result.Error
}

func (r *gormKPIDayRepo) ListByRange(ctx context.Context, start, end time.Time) ([]models.KPIDay, error) {
	rows := make([]models.KPIDay, 0)
	err := r.db.WithContext(ctx).
		Where("day >= ? AND day < ?", start, end).
		Order("day ASC").
		Find(&rows).Error
	return rows, err
}
