package gormstore

import (
	"context"
	"errors"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type gormSettlementRepo struct {
	db *gorm.DB
}

func (r *gormSettlementRepo) SaveList(ctx context.Context, list models.SettlementList, leaves []models.SettlementLeaf) error {
	return r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var existing models.SettlementList
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("league_id = ?", list.LeagueID).Take(&existing).Error
		switch {
		case err == nil && existing.PublishTx != nil:
			return nil
		case err == nil:
			if err := tx.Where("league_id = ?", list.LeagueID).Delete(&models.SettlementLeaf{}).Error; err != nil {
				return err
			}
			if err := tx.Delete(&existing).Error; err != nil {
				return err
			}
		case !errors.Is(err, gorm.ErrRecordNotFound):
			return err
		}
		if err := tx.Create(&list).Error; err != nil {
			return err
		}
		if len(leaves) == 0 {
			return nil
		}
		return tx.CreateInBatches(leaves, 1000).Error
	})
}

func (r *gormSettlementRepo) GetList(ctx context.Context, leagueID models.LeagueID) (*models.SettlementList, error) {
	var list models.SettlementList
	err := r.db.WithContext(ctx).Where("league_id = ?", leagueID).Take(&list).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &list, nil
}

func (r *gormSettlementRepo) MarkPublished(ctx context.Context, leagueID models.LeagueID, kind uint8, root []byte, total string, listHash []byte, txHash string, at time.Time) (bool, error) {
	result := r.db.WithContext(ctx).Model(&models.SettlementList{}).
		Where("league_id = ? AND kind = ? AND root = ? AND total = ? AND list_hash = ?", leagueID, kind, root, total, listHash).
		Updates(map[string]any{"publish_tx": txHash, "published_at": at})
	return result.RowsAffected > 0, result.Error
}

func (r *gormSettlementRepo) MarkClaimed(ctx context.Context, leagueID models.LeagueID, index uint64, txHash string, at time.Time) (bool, error) {
	result := r.db.WithContext(ctx).Model(&models.SettlementLeaf{}).
		Where("league_id = ? AND leaf_index = ?", leagueID, index).
		Updates(map[string]any{"claim_tx": txHash, "claimed_at": at})
	return result.RowsAffected > 0, result.Error
}

func (r *gormSettlementRepo) Leaves(ctx context.Context, leagueID models.LeagueID) ([]models.SettlementLeaf, error) {
	var leaves []models.SettlementLeaf
	err := r.db.WithContext(ctx).Where("league_id = ?", leagueID).Order("leaf_index").Find(&leaves).Error
	return leaves, err
}

func (r *gormSettlementRepo) MarkCancelled(ctx context.Context, leagueID models.LeagueID, at time.Time) error {
	return r.db.WithContext(ctx).Model(&models.League{}).
		Where("id = ? AND cancelled_at IS NULL", leagueID).Update("cancelled_at", at).Error
}

func (r *gormSettlementRepo) CancelledUnpublished(ctx context.Context, deploymentID string) ([]models.League, error) {
	var leagues []models.League
	err := r.db.WithContext(ctx).
		Where("deployment_id = ? AND settlement_mode = ? AND cancelled_at IS NOT NULL", deploymentID, models.SettlementModeMerkle).
		Where("NOT EXISTS (SELECT 1 FROM settlement_lists l WHERE l.league_id = leagues.id AND l.publish_tx IS NOT NULL)").
		Find(&leagues).Error
	return leagues, err
}

func (r *gormSettlementRepo) UnclaimedLeaves(ctx context.Context, accounts []string) ([]models.SettlementLeaf, error) {
	return r.publishedLeaves(ctx, accounts, true)
}

func (r *gormSettlementRepo) PublishedLeaves(ctx context.Context, accounts []string) ([]models.SettlementLeaf, error) {
	return r.publishedLeaves(ctx, accounts, false)
}

func (r *gormSettlementRepo) publishedLeaves(ctx context.Context, accounts []string, unclaimedOnly bool) ([]models.SettlementLeaf, error) {
	var leaves []models.SettlementLeaf
	if len(accounts) == 0 {
		return leaves, nil
	}
	query := r.db.WithContext(ctx).
		Joins("JOIN settlement_lists l ON l.league_id = settlement_leaves.league_id AND l.publish_tx IS NOT NULL").
		Where("settlement_leaves.account IN ?", accounts)
	if unclaimedOnly {
		query = query.Where("settlement_leaves.claim_tx IS NULL")
	}
	err := query.Order("settlement_leaves.league_id, settlement_leaves.leaf_index").Find(&leaves).Error
	return leaves, err
}

func (r *gormSettlementRepo) PendingOffsite(ctx context.Context) ([]models.SettlementList, error) {
	var lists []models.SettlementList
	err := r.db.WithContext(ctx).Where("offsite_at IS NULL").Order("created_at").Find(&lists).Error
	return lists, err
}

func (r *gormSettlementRepo) MarkOffsite(ctx context.Context, leagueID models.LeagueID, listHash []byte, at time.Time) (bool, error) {
	result := r.db.WithContext(ctx).Model(&models.SettlementList{}).
		Where("league_id = ? AND list_hash = ? AND offsite_at IS NULL", leagueID, listHash).
		Update("offsite_at", at)
	return result.RowsAffected > 0, result.Error
}
