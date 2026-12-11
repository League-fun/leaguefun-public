package gormstore

import (
	"context"
	"fmt"
	"log"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type gormProPurchaseRepo struct {
	db *gorm.DB
}

// CreatePending inserts a pending_pro_purchases row. INSERT ... ON CONFLICT
// (deployment_id, LOWER(wallet_address)) DO NOTHING — RowsAffected==0 means
// the conflict path was taken; we surface store.ErrProPurchasePendingExists (handler maps that
// to 409 pending_purchase_exists). Doing the dedup at the Postgres layer means
// GORM never sees a SQLSTATE 23505 to log.
func (r *gormProPurchaseRepo) CreatePending(ctx context.Context, p models.PendingProPurchase) (models.PendingProPurchase, error) {
	result := r.db.WithContext(ctx).
		Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "deployment_id"}, {Raw: true, Name: "LOWER(wallet_address)"}},
			DoNothing: true,
		}).
		Create(&p)
	if result.Error != nil {
		return models.PendingProPurchase{}, result.Error
	}
	if result.RowsAffected == 0 {
		return models.PendingProPurchase{}, store.ErrProPurchasePendingExists
	}
	return p, nil
}

// GetPendingByWallet returns the deployment's pending row for the given
// wallet (lowercased at the boundary). gorm.ErrRecordNotFound is the miss path — callers detect
// via store.IsErrNotFound.
func (r *gormProPurchaseRepo) GetPendingByWallet(ctx context.Context, deploymentID, walletAddress string) (models.PendingProPurchase, error) {
	var p models.PendingProPurchase
	err := r.db.WithContext(ctx).
		Where("deployment_id = ? AND LOWER(wallet_address) = LOWER(?)", deploymentID, walletAddress).
		First(&p).Error
	return p, err
}

// ConfirmFromPending promotes the pending row to a confirmed pro_purchases
// row in a single transaction. The flow is:
//  1. SELECT ... FOR UPDATE the deployment's pending row by lowercased
//     wallet. If the row doesn't exist, return gorm.ErrRecordNotFound — scheduler logs+skips.
//  2. INSERT pro_purchases.
//     - On UNIQUE(deployment_id, tx_hash) violation, re-SELECT the existing
//     pro_purchases row and return it. The scheduler still gets back the user_id so
//     awarding the badge is idempotent on the second pass even though
//     this is a no-op write here.
//  3. DELETE the pending row.
//
// Callers lowercase an EVM wallet; a Solana wallet keeps its case-sensitive
// base58. Reads compare under LOWER() because older EVM rows may be mixed case.
func (r *gormProPurchaseRepo) ConfirmFromPending(
	ctx context.Context,
	deploymentID, walletAddress, txHash, onChainAmount string,
	blockNumber uint64,
	purchasedAt time.Time,
) (models.ProPurchase, models.UserID, error) {
	var (
		out    models.ProPurchase
		userID models.UserID
	)

	txErr := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// 1. Lock the pending row.
		var pending models.PendingProPurchase
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("deployment_id = ? AND LOWER(wallet_address) = LOWER(?)", deploymentID, walletAddress).
			First(&pending).Error
		if err != nil {
			return err // gorm.ErrRecordNotFound is the documented miss path.
		}

		// Persist the ACTUAL on-chain value transferred, not the init-time quote
		// on the pending row (which can be stale if the price moved between
		// POST /pro/purchase/init and the buyPRO tx). A mismatch is benign for
		// the badge grant but matters for the audit trail — log it loudly.
		if onChainAmount != pending.Amount {
			log.Printf("WARN: ConfirmFromPending: pro_purchase amount mismatch for wallet %s tx %s — quote=%s on-chain=%s (persisting on-chain)",
				walletAddress, txHash, pending.Amount, onChainAmount)
		}

		// 2. Insert pro_purchases. UNIQUE(deployment_id, tx_hash) is the
		// idempotency backstop.
		confirmed := models.ProPurchase{
			DeploymentID:  deploymentID,
			UserID:        pending.UserID,
			WalletAddress: pending.WalletAddress,
			Amount:        onChainAmount,
			TxHash:        txHash,
			BlockNumber:   blockNumber,
			PurchasedAt:   purchasedAt,
		}
		if err := tx.Create(&confirmed).Error; err != nil {
			if store.IsUniqueViolation(err) {
				// Idempotent replay — fetch the existing row and bail out
				// of the tx without deleting the pending row again (the
				// first successful confirmation already did that, or the
				// pending row stayed because the original tx was reverted
				// before commit — either way, leave it alone here).
				var existing models.ProPurchase
				if err := tx.Where("deployment_id = ? AND tx_hash = ?", deploymentID, txHash).First(&existing).Error; err != nil {
					return fmt.Errorf("lookup existing pro_purchases row by tx_hash %s: %w", txHash, err)
				}
				out = existing
				userID = existing.UserID
				return nil
			}
			return fmt.Errorf("insert pro_purchases: %w", err)
		}

		// 3. Delete the pending row.
		if err := tx.Delete(&models.PendingProPurchase{}, "id = ?", pending.ID).Error; err != nil {
			return fmt.Errorf("delete pending_pro_purchases id=%s: %w", pending.ID, err)
		}

		out = confirmed
		userID = pending.UserID
		return nil
	})

	if txErr != nil {
		return models.ProPurchase{}, "", txErr
	}
	return out, userID, nil
}

// GetByTxHash returns the deployment's confirmed pro_purchases row for a tx
// hash, or gorm.ErrRecordNotFound if none exists. Doubles as the scheduler's idempotency
// pre-check and the user_id source for re-affirming the PRO badge on replay.
func (r *gormProPurchaseRepo) GetByTxHash(ctx context.Context, deploymentID, txHash string) (models.ProPurchase, error) {
	var p models.ProPurchase
	err := r.db.WithContext(ctx).
		Where("deployment_id = ? AND tx_hash = ?", deploymentID, txHash).
		First(&p).Error
	if err != nil {
		return models.ProPurchase{}, err
	}
	return p, nil
}

// DeleteStalePendingBefore removes pending_pro_purchases rows older than
// cutoff. Only the pending table is swept — confirmed pro_purchases rows
// are permanent. Returns the rows-affected count for scheduler logging.
func (r *gormProPurchaseRepo) DeleteStalePendingBefore(ctx context.Context, cutoff time.Time) (int64, error) {
	result := r.db.WithContext(ctx).
		Where("created_at < ?", cutoff).
		Delete(&models.PendingProPurchase{})
	return result.RowsAffected, result.Error
}
