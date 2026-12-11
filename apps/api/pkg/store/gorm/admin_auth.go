package gormstore

import (
	"context"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// Compile-time checks: the gorm repos satisfy their store interfaces.
var (
	_ store.AdminUserRepo    = (*gormAdminUserRepo)(nil)
	_ store.AdminSessionRepo = (*gormAdminSessionRepo)(nil)
)

type gormAdminUserRepo struct {
	db *gorm.DB
}

func (r *gormAdminUserRepo) Create(ctx context.Context, email, passwordHash string) (models.AdminUser, error) {
	user := models.AdminUser{Email: email, PasswordHash: passwordHash}
	if err := r.db.WithContext(ctx).Create(&user).Error; err != nil {
		return models.AdminUser{}, err
	}
	return user, nil
}

func (r *gormAdminUserRepo) GetByEmail(ctx context.Context, email string) (models.AdminUser, error) {
	var user models.AdminUser
	err := r.db.WithContext(ctx).Where("email = ?", email).First(&user).Error
	return user, err
}

func (r *gormAdminUserRepo) GetByID(ctx context.Context, id uuid.UUID) (models.AdminUser, error) {
	var user models.AdminUser
	err := r.db.WithContext(ctx).Where("id = ?", id).First(&user).Error
	return user, err
}

// The enrollment guards live in the WHERE clause: the handler's earlier read
// cannot stop a concurrent activate or enroll from changing the row.
func (r *gormAdminUserRepo) SetTOTPSecret(ctx context.Context, id uuid.UUID, secretEnc string) error {
	res := r.db.WithContext(ctx).
		Model(&models.AdminUser{}).
		Where("id = ? AND totp_enrolled_at IS NULL", id).
		Update("totp_secret_enc", secretEnc)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return r.guardMissed(ctx, id, store.ErrAdminTOTPEnrollmentChanged)
	}
	return nil
}

func (r *gormAdminUserRepo) SetTOTPEnrolled(ctx context.Context, id uuid.UUID, secretEnc string, at time.Time) error {
	res := r.db.WithContext(ctx).
		Model(&models.AdminUser{}).
		Where("id = ? AND totp_enrolled_at IS NULL AND totp_secret_enc = ?", id, secretEnc).
		Update("totp_enrolled_at", at)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return r.guardMissed(ctx, id, store.ErrAdminTOTPEnrollmentChanged)
	}
	return nil
}

func (r *gormAdminUserRepo) ConsumeTOTPStep(ctx context.Context, id uuid.UUID, step int64) error {
	res := r.db.WithContext(ctx).
		Model(&models.AdminUser{}).
		Where("id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)", id, step).
		Update("totp_last_step", step)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return r.guardMissed(ctx, id, store.ErrAdminTOTPStepUsed)
	}
	return nil
}

// guardMissed names why a conditional update touched no row: the account is
// gone, or its guard refused.
func (r *gormAdminUserRepo) guardMissed(ctx context.Context, id uuid.UUID, refused error) error {
	var n int64
	if err := r.db.WithContext(ctx).Model(&models.AdminUser{}).Where("id = ?", id).Count(&n).Error; err != nil {
		return err
	}
	if n == 0 {
		return gorm.ErrRecordNotFound
	}
	return refused
}

func (r *gormAdminUserRepo) Disable(ctx context.Context, email string, at time.Time) error {
	res := r.db.WithContext(ctx).
		Model(&models.AdminUser{}).
		Where("email = ?", email).
		Update("disabled_at", at)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

func (r *gormAdminUserRepo) RotatePassword(ctx context.Context, email, passwordHash string) (int64, error) {
	var revoked int64
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var user models.AdminUser
		// The row lock serializes two rotations, so only one new password is
		// printed per hash change.
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("email = ?", email).First(&user).Error; err != nil {
			return err
		}
		if user.DisabledAt != nil {
			return store.ErrAdminDisabled
		}
		res := tx.Where("admin_user_id = ?", user.ID).Delete(&models.AdminSession{})
		if res.Error != nil {
			return res.Error
		}
		revoked = res.RowsAffected
		// Taken after the lock and last, so a login that read the old hash
		// before this write stamped its session earlier (docs/ADMIN_AUTH.md).
		return tx.Model(&user).Updates(map[string]any{
			"password_hash":       passwordHash,
			"password_rotated_at": time.Now(),
		}).Error
	})
	return revoked, err
}

type gormAdminSessionRepo struct {
	db *gorm.DB
}

func (r *gormAdminSessionRepo) Create(ctx context.Context, session models.AdminSession) error {
	return r.db.WithContext(ctx).Create(&session).Error
}

func (r *gormAdminSessionRepo) GetByTokenHash(ctx context.Context, tokenHash string) (models.AdminSession, error) {
	var session models.AdminSession
	err := r.db.WithContext(ctx).Where("token_hash = ?", tokenHash).First(&session).Error
	return session, err
}

func (r *gormAdminSessionRepo) SetTOTPVerified(ctx context.Context, tokenHash string, expiresAt time.Time) error {
	res := r.db.WithContext(ctx).
		Model(&models.AdminSession{}).
		Where("token_hash = ?", tokenHash).
		Updates(map[string]any{
			"totp_verified": true,
			"expires_at":    expiresAt,
		})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

func (r *gormAdminSessionRepo) Delete(ctx context.Context, tokenHash string) error {
	return r.db.WithContext(ctx).
		Where("token_hash = ?", tokenHash).
		Delete(&models.AdminSession{}).Error
}

func (r *gormAdminSessionRepo) DeleteExpiredBefore(ctx context.Context, cutoff time.Time) (int64, error) {
	res := r.db.WithContext(ctx).
		Where("expires_at < ?", cutoff).
		Delete(&models.AdminSession{})
	return res.RowsAffected, res.Error
}
