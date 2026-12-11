package gormstore

import (
	"context"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

type gormNotificationRepo struct {
	db *gorm.DB
}

func (r *gormNotificationRepo) Create(ctx context.Context, n models.Notification) (models.Notification, error) {
	if err := r.db.WithContext(ctx).Create(&n).Error; err != nil {
		return models.Notification{}, err
	}
	return n, nil
}

// CreateBroadcast fans one notification out to the whole fleet in a single
// statement — INSERT ... SELECT straight off `users`, with RETURNING telling
// us who actually got a row.
//
// Written as raw SQL on purpose: gorm's CreateInBatches would need every row
// materialised in Go first, which is the fan-out this method exists to avoid.
func (r *gormNotificationRepo) CreateBroadcast(ctx context.Context, t models.NotificationType, payload string, exclude []models.UserID) ([]models.UserID, error) {
	// `?` against an empty slice renders as `IN (NULL)`, which is a valid but
	// pointlessly confusing predicate; NOT IN (NULL) is worse — it is NULL for
	// every row and would insert nothing at all. Branch instead.
	sql := `INSERT INTO notifications (user_id, type, payload)
	        SELECT u.privy_user_id, ?, ?::jsonb FROM users u`
	args := []any{string(t), payload}
	if len(exclude) > 0 {
		sql += ` WHERE u.privy_user_id NOT IN ?`
		args = append(args, exclude)
	}
	// ON CONFLICT DO NOTHING + RETURNING is what makes a broadcast safe to
	// replay: idx_notifications_league_published_once (created by
	// cmd/migrate/post_migrate.sql — the index is partial AND on an expression,
	// so AutoMigrate cannot produce it from a struct tag)
	// swallows a duplicate row, and RETURNING then yields only the users who
	// actually GOT one — so the push fan-out the caller builds from this slice
	// is de-duplicated by the same mechanism, with no second check.
	//
	// The bare form (no inference target) is deliberate: it covers whichever
	// unique indexes exist rather than naming one, so a per-user type with no
	// such index behaves exactly as before.
	sql += ` ON CONFLICT DO NOTHING RETURNING user_id`

	var recipients []models.UserID
	if err := r.db.WithContext(ctx).Raw(sql, args...).Scan(&recipients).Error; err != nil {
		return nil, err
	}
	return recipients, nil
}

// CreateOnce implements store.NotificationRepo.
//
// The bare ON CONFLICT DO NOTHING (no inference target) covers whichever
// partial unique index applies to this row's type — today
// idx_notifications_streak_at_risk_once — without this method needing to know
// which. RowsAffected is the whole answer: 1 means we just created it, 0 means
// somebody (an earlier tick) already had.
func (r *gormNotificationRepo) CreateOnce(ctx context.Context, n models.Notification) (bool, error) {
	res := r.db.WithContext(ctx).
		Clauses(clause.OnConflict{DoNothing: true}).
		Create(&n)
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected == 1, nil
}

func (r *gormNotificationRepo) ListByUser(ctx context.Context, userID models.UserID, includeRead bool) ([]models.Notification, error) {
	q := r.db.WithContext(ctx).
		Where("user_id = ?", userID).
		Order("created_at DESC")

	if !includeRead {
		q = q.Where("read_at IS NULL")
	}

	var out []models.Notification
	if err := q.Find(&out).Error; err != nil {
		return nil, err
	}
	return out, nil
}

func (r *gormNotificationRepo) GetByID(ctx context.Context, id uuid.UUID) (models.Notification, error) {
	var n models.Notification
	if err := r.db.WithContext(ctx).Where("id = ?", id).First(&n).Error; err != nil {
		return models.Notification{}, err
	}
	return n, nil
}

func (r *gormNotificationRepo) MarkRead(ctx context.Context, id uuid.UUID, userID models.UserID) (int64, error) {
	res := r.db.WithContext(ctx).
		Model(&models.Notification{}).
		Where("id = ? AND user_id = ? AND read_at IS NULL", id, userID).
		Update("read_at", time.Now())
	if res.Error != nil {
		return 0, res.Error
	}
	return res.RowsAffected, nil
}
