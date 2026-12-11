package gormstore

import (
	"context"
	"time"

	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type gormSeenRepo struct {
	db *gorm.DB
}

func (s *gormStore) Seen() store.SeenRepo {
	return &gormSeenRepo{db: s.db}
}

func (r *gormSeenRepo) RecordSeenDay(ctx context.Context, userID models.UserID, day time.Time) (bool, error) {
	var registered bool
	err := r.db.WithContext(ctx).Raw(`
WITH registered AS (
	SELECT privy_user_id AS user_id FROM users WHERE privy_user_id = ?
), inserted AS (
	INSERT INTO user_seen_days (user_id, day)
	SELECT user_id, ?::date FROM registered
	ON CONFLICT DO NOTHING
	RETURNING user_id
)
SELECT EXISTS (SELECT 1 FROM registered) AS registered`, userID, day).Scan(&registered).Error
	return registered, err
}
