package gormstore

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/procode"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type gormProCodeRepo struct {
	db *gorm.DB
}

func (s *gormStore) ProCode() store.ProCodeRepo {
	return &gormProCodeRepo{db: s.db}
}

func (r *gormProCodeRepo) CreateBatch(ctx context.Context, batchID uuid.UUID, label, createdBy string, count int) ([]models.ProCode, error) {
	out := make([]models.ProCode, 0, count)
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		for len(out) < count {
			row := models.ProCode{Code: procode.Generate(), BatchID: batchID, BatchLabel: label, CreatedBy: createdBy}
			// DO NOTHING on a collision: RowsAffected 0 draws a new code, and
			// the transaction is not aborted by a unique violation.
			res := tx.Clauses(clause.OnConflict{DoNothing: true}, clause.Returning{}).Create(&row)
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected == 1 {
				out = append(out, row)
			}
		}
		return nil
	})
	return out, err
}

// proCodeWhere is the filter that both the page and its count apply.
const proCodeWhere = `
FROM pro_codes c
LEFT JOIN users u ON u.privy_user_id = c.redeemed_by
WHERE (CAST(@batch AS uuid) IS NULL OR c.batch_id = CAST(@batch AS uuid))
  AND (@status = ''
       OR (@status = 'free' AND c.redeemed_at IS NULL AND c.revoked_at IS NULL)
       OR (@status = 'redeemed' AND c.redeemed_at IS NOT NULL)
       OR (@status = 'revoked' AND c.revoked_at IS NOT NULL))
  AND (@query = '' OR c.code ILIKE @like ESCAPE '\' OR u.username ILIKE @like ESCAPE '\')`

// likeEscaper keeps a search for "50%" or "a_b" literal.
var likeEscaper = strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`)

func (r *gormProCodeRepo) List(ctx context.Context, f store.ProCodeFilter) ([]store.ProCodeRow, int, error) {
	limit := f.Limit
	if limit <= 0 {
		limit = 50
	}
	query := strings.TrimSpace(f.Query)
	args := map[string]any{
		"batch": f.BatchID, "status": string(f.Status),
		"query": query, "like": "%" + likeEscaper.Replace(query) + "%",
		"limit": limit, "offset": max(f.Offset, 0),
	}
	db := r.db.WithContext(ctx)
	var total int64
	if err := db.Raw("SELECT COUNT(*)"+proCodeWhere, args).Scan(&total).Error; err != nil {
		return nil, 0, err
	}
	var out []store.ProCodeRow
	err := db.Raw("SELECT c.*, u.username AS redeemed_username"+proCodeWhere+`
ORDER BY c.created_at DESC, c.code
LIMIT @limit OFFSET @offset`, args).Scan(&out).Error
	return out, int(total), err
}

func (r *gormProCodeRepo) Batches(ctx context.Context) ([]store.ProCodeBatchSummary, error) {
	var out []store.ProCodeBatchSummary
	err := r.db.WithContext(ctx).Raw(`
SELECT batch_id, batch_label, MIN(created_at) AS created_at, COUNT(*) AS total,
       COUNT(*) FILTER (WHERE redeemed_at IS NULL AND revoked_at IS NULL) AS free,
       COUNT(*) FILTER (WHERE redeemed_at IS NOT NULL) AS redeemed,
       COUNT(*) FILTER (WHERE revoked_at IS NOT NULL) AS revoked
FROM pro_codes
GROUP BY batch_id, batch_label
ORDER BY MIN(created_at) DESC, batch_id`).Scan(&out).Error
	return out, err
}

func (r *gormProCodeRepo) Redeem(ctx context.Context, code string, userID models.UserID, at time.Time) (models.ProCode, error) {
	var row models.ProCode
	res := r.db.WithContext(ctx).Model(&row).Clauses(clause.Returning{}).
		Where("code = ? AND redeemed_at IS NULL AND revoked_at IS NULL", code).
		Updates(map[string]any{"redeemed_by": userID, "redeemed_at": at})
	if res.Error != nil {
		if store.IsUniqueViolationOn(res.Error, "pro_codes_one_per_user") {
			return models.ProCode{}, store.ErrProCodeUserRedeemed
		}
		return models.ProCode{}, res.Error
	}
	if res.RowsAffected == 1 {
		return row, nil
	}
	return models.ProCode{}, r.refusal(ctx, code)
}

func (r *gormProCodeRepo) Revoke(ctx context.Context, code, by string, at time.Time) (models.ProCode, error) {
	var row models.ProCode
	res := r.db.WithContext(ctx).Model(&row).Clauses(clause.Returning{}).
		Where("code = ? AND redeemed_at IS NULL AND revoked_at IS NULL", code).
		Updates(map[string]any{"revoked_by": by, "revoked_at": at})
	if res.Error != nil {
		return models.ProCode{}, res.Error
	}
	if res.RowsAffected == 1 {
		return row, nil
	}
	err := r.refusal(ctx, code)
	if errors.Is(err, store.ErrProCodeRevoked) {
		var existing models.ProCode
		if err := r.db.WithContext(ctx).Where("code = ?", code).Take(&existing).Error; err != nil {
			return models.ProCode{}, err
		}
		return existing, nil
	}
	return models.ProCode{}, err
}

// refusal names why a conditional update matched no row.
func (r *gormProCodeRepo) refusal(ctx context.Context, code string) error {
	var existing models.ProCode
	err := r.db.WithContext(ctx).Where("code = ?", code).Take(&existing).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return store.ErrProCodeNotFound
	}
	if err != nil {
		return err
	}
	switch existing.Status() {
	case models.ProCodeRedeemed:
		return store.ErrProCodeRedeemed
	case models.ProCodeRevoked:
		return store.ErrProCodeRevoked
	}
	// The code was free when re-read: a concurrent revoke was rolled back.
	return store.ErrProCodeRedeemed
}
