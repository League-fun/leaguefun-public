package gormstore

import (
	"context"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

type gormPushRepo struct {
	db *gorm.DB
}

// UpsertSubscription keys on the endpoint's UNIQUE index
// (idx_push_subscriptions_endpoint). Every column except created_at is
// overwritten on conflict — including user_id, so a device that changes hands
// stops delivering the previous account's notifications. See PushRepo.
func (r *gormPushRepo) UpsertSubscription(ctx context.Context, sub models.PushSubscription) (models.PushSubscription, error) {
	err := r.db.WithContext(ctx).
		Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "endpoint"}},
			DoUpdates: clause.AssignmentColumns([]string{
				"user_id", "p256dh", "auth", "user_agent",
			}),
		}).
		Create(&sub).Error
	if err != nil {
		return models.PushSubscription{}, err
	}
	return sub, nil
}

func (r *gormPushRepo) DeleteSubscription(ctx context.Context, userID models.UserID, endpoint string) (int64, error) {
	res := r.db.WithContext(ctx).
		Where("user_id = ? AND endpoint = ?", userID, endpoint).
		Delete(&models.PushSubscription{})
	return res.RowsAffected, res.Error
}

func (r *gormPushRepo) DeleteSubscriptionByEndpoint(ctx context.Context, endpoint string) (int64, error) {
	res := r.db.WithContext(ctx).
		Where("endpoint = ?", endpoint).
		Delete(&models.PushSubscription{})
	return res.RowsAffected, res.Error
}

func (r *gormPushRepo) ListSubscriptions(ctx context.Context, userID models.UserID) ([]models.PushSubscription, error) {
	var out []models.PushSubscription
	err := r.db.WithContext(ctx).
		Where("user_id = ?", userID).
		Order("created_at DESC").
		Find(&out).Error
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (r *gormPushRepo) MarkSubscriptionSuccess(ctx context.Context, id uuid.UUID) error {
	return r.db.WithContext(ctx).
		Model(&models.PushSubscription{}).
		Where("id = ?", id).
		Update("last_success_at", time.Now()).Error
}

// SubscriptionsToNotify joins subscriptions to the preference OVERRIDES.
//
// LEFT JOIN + COALESCE(..., TRUE) is the whole point: notification_preferences
// stores only switches somebody has touched, so the overwhelmingly common case
// is no row at all, and an inner join would silently deliver nothing to every
// user who has never opened the settings screen.
func (r *gormPushRepo) SubscriptionsToNotify(ctx context.Context, t models.NotificationType, userIDs []models.UserID) ([]models.PushSubscription, error) {
	if len(userIDs) == 0 {
		return nil, nil
	}
	var out []models.PushSubscription
	err := r.db.WithContext(ctx).
		Model(&models.PushSubscription{}).
		Joins(`LEFT JOIN notification_preferences p
		         ON p.user_id = push_subscriptions.user_id AND p.type = ?`, t).
		Where("push_subscriptions.user_id IN ?", userIDs).
		Where("COALESCE(p.push_enabled, TRUE)").
		Find(&out).Error
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (r *gormPushRepo) ListPreferences(ctx context.Context, userID models.UserID) ([]models.NotificationPreference, error) {
	var out []models.NotificationPreference
	err := r.db.WithContext(ctx).
		Where("user_id = ?", userID).
		Find(&out).Error
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (r *gormPushRepo) SetPreference(ctx context.Context, userID models.UserID, t models.NotificationType, enabled bool) error {
	// A map, not the struct: GORM replaces a false bool that has a default
	// tag with the default (true), so the opt-out would never persist.
	return r.db.WithContext(ctx).
		Model(&models.NotificationPreference{}).
		Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "user_id"}, {Name: "type"}},
			DoUpdates: clause.AssignmentColumns([]string{"push_enabled", "updated_at"}),
		}).
		Create(map[string]any{
			"user_id":      userID,
			"type":         t,
			"push_enabled": enabled,
			"updated_at":   time.Now(),
		}).Error
}
