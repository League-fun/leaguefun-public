package kpireport

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// DefaultWalletSyncBudget bounds Privy requests during each hourly run.
const DefaultWalletSyncBudget = 500

type WalletSource interface {
	GetEmbeddedWallets(context.Context, models.UserID) ([]privy.EmbeddedWallet, error)
	GetSolanaEmbeddedWallets(context.Context, models.UserID) ([]string, error)
}

func SyncWallets(ctx context.Context, db *gorm.DB, src WalletSource, budget int) (synced int, err error) {
	if budget <= 0 {
		return 0, nil
	}

	var users []models.User
	retryBefore := time.Now().UTC().Add(-24 * time.Hour)
	users, err = listWalletSyncUsers(ctx, db, retryBefore, budget)
	if err != nil {
		return 0, err
	}

	var syncErrors []error
	for _, user := range users {
		now := time.Now().UTC()
		wallets, sourceErr := loadWallets(ctx, src, user.PrivyUserID, now)
		if sourceErr == nil {
			var payErr error
			wallets, payErr = withPayWallets(ctx, db, user.PrivyUserID, now, wallets)
			sourceErr = payErr
		}
		if sourceErr != nil {
			syncErrors = append(syncErrors, fmt.Errorf("sync wallets for %s: %w", user.PrivyUserID, sourceErr))
			if writeErr := writeWalletSync(ctx, db, user.PrivyUserID, now, sourceErr.Error()); writeErr != nil {
				syncErrors = append(syncErrors, writeErr)
			}
			continue
		}
		if writeErr := writeWallets(ctx, db, user.PrivyUserID, now, wallets); writeErr != nil {
			syncErrors = append(syncErrors, writeErr)
			if recordErr := writeWalletSync(ctx, db, user.PrivyUserID, now, writeErr.Error()); recordErr != nil {
				syncErrors = append(syncErrors, recordErr)
			}
			continue
		}
		synced++
	}
	return synced, errors.Join(syncErrors...)
}

func listWalletSyncUsers(ctx context.Context, db *gorm.DB, retryBefore time.Time, budget int) ([]models.User, error) {
	var users []models.User
	err := db.WithContext(ctx).
		Table("users").
		Select("users.privy_user_id").
		Where("users.privy_user_id NOT LIKE ?", models.BotUserIDLike).
		Joins("LEFT JOIN kpi_wallet_sync ON kpi_wallet_sync.user_id = users.privy_user_id").
		Joins(`LEFT JOIN (
			SELECT user_id, COUNT(DISTINCT family) AS family_count
			FROM kpi_wallets WHERE NOT pay_only GROUP BY user_id
		) AS wallet_counts ON wallet_counts.user_id = users.privy_user_id`).
		Where(`kpi_wallet_sync.user_id IS NULL OR (
			kpi_wallet_sync.synced_at < ? AND (
				kpi_wallet_sync.error <> '' OR COALESCE(wallet_counts.family_count, 0) < 2
			)
		) OR EXISTS (`+unsyncedPayWalletQuery+`)`, retryBefore).
		Order("CASE WHEN kpi_wallet_sync.user_id IS NULL THEN 0 ELSE 1 END ASC").
		Order("users.created_at ASC, users.privy_user_id ASC").
		Limit(budget).
		Find(&users).Error
	if err != nil {
		return nil, fmt.Errorf("list users for wallet sync: %w", err)
	}
	return users, nil
}

// unsyncedPayWalletQuery matches a player who joined a league from a wallet
// after the last sync, when kpi_wallets has no row for that wallet. The invite
// check waits for that wallet (pkg/invites), so the player syncs again without
// the 24-hour wait. A wallet that another player's row holds matches only
// until that sync, so the condition cannot repeat every hour.
const unsyncedPayWalletQuery = `
SELECT 1 FROM league_participants lp
WHERE lp.user_id = users.privy_user_id AND lp.wallet_address <> ''
  AND lp.joined_at > kpi_wallet_sync.synced_at
  AND NOT EXISTS (
    SELECT 1 FROM kpi_wallets k
    WHERE k.user_id = users.privy_user_id AND lower(k.address) = lower(lp.wallet_address)
  )`

// withPayWallets adds each wallet the player joined a league from. A player
// can pay from a linked external wallet or a Farcaster-verified address, which
// Privy does not list as embedded. The invite check traces only wallets in
// kpi_wallets (docs/DECISIONS.md, 2026-11-21, row 15).
func withPayWallets(
	ctx context.Context, db *gorm.DB, userID models.UserID, syncedAt time.Time, rows []models.KPIWallet,
) ([]models.KPIWallet, error) {
	var addresses []string
	if err := db.Session(&gorm.Session{NewDB: true, Context: ctx}).Model(&models.LeagueParticipant{}).
		Where("user_id = ? AND wallet_address <> ''", userID).
		Distinct().Pluck("wallet_address", &addresses).Error; err != nil {
		return nil, fmt.Errorf("list pay wallets: %w", err)
	}
	for _, address := range addresses {
		family := chainidentity.FamilySolana
		if common.IsHexAddress(address) {
			family = chainidentity.FamilyEVM
		} else if _, err := solanatx.ParsePublicKey(address); err != nil {
			continue
		}
		rows = append(rows, models.KPIWallet{
			UserID: userID, Family: uint8(family), Address: wallet.Normalize(address), SyncedAt: syncedAt,
			PayOnly: true,
		})
	}
	// Privy's rows come first, so an embedded wallet the player also paid
	// from keeps PayOnly false.
	return deduplicateWallets(rows), nil
}

func loadWallets(ctx context.Context, src WalletSource, userID models.UserID, syncedAt time.Time) ([]models.KPIWallet, error) {
	var rows []models.KPIWallet
	evmWallets, err := src.GetEmbeddedWallets(ctx, userID)
	if privyUserMissing(err) {
		return nil, nil
	}
	if err != nil && !errors.Is(err, privy.ErrNoEmbeddedWallet) {
		return nil, err
	}
	if err == nil {
		for _, embedded := range evmWallets {
			rows = append(rows, models.KPIWallet{
				UserID: userID, Family: uint8(chainidentity.FamilyEVM),
				Address: wallet.Normalize(embedded.Address), SyncedAt: syncedAt,
			})
		}
	}

	solanaWallets, err := src.GetSolanaEmbeddedWallets(ctx, userID)
	if privyUserMissing(err) {
		return deduplicateWallets(rows), nil
	}
	if err != nil && !errors.Is(err, privy.ErrNoEmbeddedWallet) {
		return nil, err
	}
	if err == nil {
		for _, address := range solanaWallets {
			rows = append(rows, models.KPIWallet{
				UserID: userID, Family: uint8(chainidentity.FamilySolana),
				Address: address, SyncedAt: syncedAt,
			})
		}
	}
	return deduplicateWallets(rows), nil
}

// privyUserMissing reports a user that Privy no longer knows. Such a user has
// no Privy wallets, so the sync succeeds with none (docs/DECISIONS.md
// 2026-11-12, row 23). A failed sync would hold seven days of transfer metrics
// missing.
func privyUserMissing(err error) bool {
	var status *privy.StatusError
	return errors.As(err, &status) && status.StatusCode == http.StatusNotFound
}

type walletAddress struct {
	family  uint8
	address string
}

func deduplicateWallets(wallets []models.KPIWallet) []models.KPIWallet {
	unique := wallets[:0]
	seen := make(map[walletAddress]struct{}, len(wallets))
	for _, row := range wallets {
		key := walletAddress{family: row.Family, address: row.Address}
		if _, ok := seen[key]; ok {
			continue
		}
		seen[key] = struct{}{}
		unique = append(unique, row)
	}
	return unique
}

func writeWallets(ctx context.Context, db *gorm.DB, userID models.UserID, syncedAt time.Time, wallets []models.KPIWallet) error {
	err := db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var embedded, paid []models.KPIWallet
		for _, w := range wallets {
			if w.PayOnly {
				paid = append(paid, w)
			} else {
				embedded = append(embedded, w)
			}
		}
		// A pay wallet that Privy now lists as embedded becomes a Privy row.
		if len(embedded) > 0 {
			if err := tx.Clauses(clause.OnConflict{
				Columns:   []clause.Column{{Name: "family"}, {Name: "address"}},
				DoUpdates: clause.Assignments(map[string]any{"pay_only": false}),
				Where: clause.Where{Exprs: []clause.Expression{
					clause.Expr{SQL: "kpi_wallets.user_id = excluded.user_id"},
				}},
			}).Create(&embedded).Error; err != nil {
				return err
			}
		}
		if len(paid) > 0 {
			if err := tx.Clauses(clause.OnConflict{
				Columns:   []clause.Column{{Name: "family"}, {Name: "address"}},
				DoNothing: true,
			}).Create(&paid).Error; err != nil {
				return err
			}
		}
		return upsertWalletSync(tx, models.KPIWalletSync{UserID: userID, SyncedAt: syncedAt})
	})
	if err != nil {
		return fmt.Errorf("store wallets for %s: %w", userID, err)
	}
	return nil
}

func writeWalletSync(ctx context.Context, db *gorm.DB, userID models.UserID, syncedAt time.Time, message string) error {
	// A client error can quote an RPC or API URL, and a provider URL carries its key.
	row := models.KPIWalletSync{UserID: userID, SyncedAt: syncedAt, Error: errtrack.ScrubString(message)}
	if err := upsertWalletSync(db.WithContext(ctx), row); err != nil {
		return fmt.Errorf("store wallet sync error for %s: %w", userID, err)
	}
	return nil
}

func upsertWalletSync(db *gorm.DB, row models.KPIWalletSync) error {
	return db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "user_id"}},
		DoUpdates: clause.AssignmentColumns([]string{"synced_at", "error"}),
	}).Create(&row).Error
}
