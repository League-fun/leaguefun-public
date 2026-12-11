package gormstore

import (
	"context"
	"fmt"
	"math/big"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"gorm.io/gorm"
)

type gormRewardRepo struct {
	db *gorm.DB
}

func (r *gormRewardRepo) CreateBulk(ctx context.Context, rows []models.LeagueReward) error {
	if len(rows) == 0 {
		return nil
	}
	return r.db.WithContext(ctx).Create(rows).Error
}

func (r *gormRewardRepo) GetByLeagueID(ctx context.Context, leagueID models.LeagueID) ([]models.LeagueReward, error) {
	return gorm.G[models.LeagueReward](r.db).
		Where("league_id = ?", leagueID).
		Order("amount_bps DESC").
		Find(ctx)
}

func (r *gormRewardRepo) GetByLeagueAndUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (models.LeagueReward, error) {
	out, err := gorm.G[models.LeagueReward](r.db).
		Where("league_id = ?", leagueID).
		Where("user_id = ?", userID).
		Limit(1).
		Find(ctx)

	if err != nil {
		return models.LeagueReward{}, err
	} else if len(out) == 0 {
		return models.LeagueReward{}, gorm.ErrRecordNotFound
	}

	return out[0], err
}

// ListByUserID returns every league_rewards row for the user ordered by
// created_at DESC (newest first). Powers GET /users/self/rewards.
//
// No participation gate is needed at the SQL layer: the WHERE clause is
// keyed on user_id, which is sourced from the authenticated gin context
// upstream — callers cannot probe other users' rewards. Empty result
// returns an empty slice + nil error (the handler serializes it as `[]`).
func (r *gormRewardRepo) ListByUserID(ctx context.Context, userID models.UserID) ([]models.LeagueReward, error) {
	return gorm.G[models.LeagueReward](r.db).
		Where("user_id = ?", userID).
		Order("created_at DESC").
		Find(ctx)
}

func (r *gormRewardRepo) ExistsByLeagueID(ctx context.Context, leagueID models.LeagueID) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.LeagueReward{}).
		Where("league_id = ?", leagueID).
		Limit(1).
		Count(&count).Error
	return count > 0, err
}

// ExistsByWallet returns true if any league_rewards row exists for the wallet
// (claimed or not). The WHERE clause uses LOWER(wallet_address) to match the
// leading column of the functional index from migration 004 — Postgres can use
// the index on equality of the leading expression even when the trailing
// `claimed` column is unconstrained.
func (r *gormRewardRepo) ExistsByWallet(ctx context.Context, walletAddress string) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.LeagueReward{}).
		Where("LOWER(wallet_address) = LOWER(?)", walletAddress).
		Limit(1).
		Count(&count).Error
	return count > 0, err
}

// MarkClaimedByWallet sweeps every unclaimed league_rewards row for the wallet
// in a single atomic UPDATE. Returns rowsAffected so the caller can detect the
// zero-row case, which handleClaimed handles.
//
// Wallet normalization happens at the boundary: WHERE LOWER(wallet_address) =
// LOWER(?), matching the functional index.
//
// maxBlock pairs with SumUnclaimedByWallet: when non-nil, only
// rows whose block_number is NULL or <= *maxBlock are flipped. The sum-gate
// and the mark-sweep must use the same temporal boundary or post-claim rows
// would be settled with the wrong claim's tx_hash.
func (r *gormRewardRepo) MarkClaimedByWallet(ctx context.Context, walletAddress string, txHash string, claimedAt time.Time, maxBlock *uint64) (int64, error) {
	q := r.db.WithContext(ctx).
		Model(&models.LeagueReward{}).
		Where("LOWER(wallet_address) = LOWER(?) AND claimed = false", walletAddress)
	if maxBlock != nil {
		q = q.Where("block_number IS NULL OR block_number <= ?", *maxBlock)
	}
	res := q.Updates(map[string]any{
		"claimed":         true,
		"claimed_at":      claimedAt,
		"claimed_tx_hash": txHash,
	})
	if res.Error != nil {
		return 0, res.Error
	}
	return res.RowsAffected, nil
}

// ListWalletsWithUnclaimedRewards returns the distinct, lowercased set of wallet
// addresses that currently have at least one unclaimed league_rewards row. Used
// by the periodic claimable reconcile (F-2/F-8 deep-reorg backstop) to bound the
// set of GetClaimable(player) eth_calls to wallets actually owed money. Returns
// an empty slice — never nil — when nothing is owed.
func (r *gormRewardRepo) ListWalletsWithUnclaimedRewards(ctx context.Context) ([]string, error) {
	var wallets []string
	if err := r.db.WithContext(ctx).
		Model(&models.LeagueReward{}).
		Where("claimed = false").
		Distinct().
		Pluck("LOWER(wallet_address)", &wallets).Error; err != nil {
		return nil, err
	}
	return wallets, nil
}

// SumUnclaimedByWallet sums amount_usdt over every unclaimed row for the wallet
// Returns the running sum + the row list (for debug-log on
// amount-mismatch in the handler). Empty result -> big.NewInt(0), nil slice, no error.
//
// amount_usdt is stored as NUMERIC(78,0) on disk / decimal string in Go,
// so accumulation happens in *big.Int after parsing each row's string field.
//
// maxBlock filter: when non-nil, restricts the sum to rows whose
// block_number is NULL or <= *maxBlock. Used by handleClaimed to avoid counting
// rewards from PrizeDistributed events that were emitted AFTER the Claimed event
// — without the filter, post-claim rows written by the live WS subscription
// would inflate db_sum and permanently wedge the catch-up cursor. NULL
// block_number rows are always included.
func (r *gormRewardRepo) SumUnclaimedByWallet(ctx context.Context, walletAddress string, maxBlock *uint64) (*big.Int, []models.LeagueReward, error) {
	q := r.db.WithContext(ctx).
		Where("LOWER(wallet_address) = LOWER(?) AND claimed = false", walletAddress)
	if maxBlock != nil {
		q = q.Where("block_number IS NULL OR block_number <= ?", *maxBlock)
	}
	var rows []models.LeagueReward
	if err := q.Find(&rows).Error; err != nil {
		return nil, nil, err
	}
	if len(rows) == 0 {
		return big.NewInt(0), nil, nil
	}
	sum := new(big.Int)
	for _, row := range rows {
		v, ok := new(big.Int).SetString(row.AmountUSDT, 10)
		if !ok {
			return nil, rows, fmt.Errorf("invalid amount_usdt %q in league_rewards row %s", row.AmountUSDT, row.ID)
		}
		sum.Add(sum, v)
	}
	return sum, rows, nil
}
