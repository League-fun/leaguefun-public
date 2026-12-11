package gormstore

import (
	"context"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"gorm.io/gorm"
)

// Compile-time check: gormAdminAuditRepo satisfies store.AdminAuditRepo.
var _ store.AdminAuditRepo = (*gormAdminAuditRepo)(nil)

type gormAdminAuditRepo struct {
	db *gorm.DB
}

// Insert appends a single admin_audit_log row. ID and CreatedAt
// are DB-defaulted (gen_random_uuid / CURRENT_TIMESTAMP); the caller supplies
// AdminName, Action, and the optional target fields.
func (r *gormAdminAuditRepo) Insert(ctx context.Context, entry models.AdminAuditLog) error {
	return r.db.WithContext(ctx).Create(&entry).Error
}

// List returns audit rows newest-first (created_at DESC, id DESC as a
// tie-breaker for stable pagination) for GET /admin/audit. Uses
// idx_admin_audit_log_created_at.
func (r *gormAdminAuditRepo) List(ctx context.Context, limit, offset int) ([]models.AdminAuditLog, error) {
	rows := []models.AdminAuditLog{}
	err := r.db.WithContext(ctx).
		Order("created_at DESC, id DESC").
		Limit(limit).
		Offset(offset).
		Find(&rows).Error
	return rows, err
}
