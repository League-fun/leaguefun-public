package gormstore

import (
	"context"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// These reads serve the deployment-aware league endpoints. They stay outside
// store.Store, as GetChainDeployment does, so the many Store fakes need no stub.

// ChainDeployments maps every registered deployment ID to its row.
func (s *gormStore) ChainDeployments(ctx context.Context) (map[string]models.ChainDeployment, error) {
	var rows []models.ChainDeployment
	if err := s.db.WithContext(ctx).Select("id", "family", "network_identity", "registry_key").Find(&rows).Error; err != nil {
		return nil, err
	}
	deployments := make(map[string]models.ChainDeployment, len(rows))
	for _, row := range rows {
		deployments[row.ID] = row
	}
	return deployments, nil
}

// ClaimLeagueApplication inserts the application unless the (deployment, league,
// wallet) key already holds one, and returns the stored row either way. The
// caller compares the stored user with its own.
func (s *gormStore) ClaimLeagueApplication(ctx context.Context, row models.LeagueApplication) (models.LeagueApplication, error) {
	err := s.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "deployment_id"}, {Name: "league_id"}, {Name: "wallet_address"}},
		DoNothing: true,
	}).Create(&row).Error
	if err != nil {
		return models.LeagueApplication{}, err
	}
	var stored models.LeagueApplication
	err = s.db.WithContext(ctx).
		Where("deployment_id = ? AND league_id = ? AND wallet_address = ?", row.DeploymentID, row.LeagueID, row.WalletAddress).
		Take(&stored).Error
	return stored, err
}

func (s *gormStore) SetLeagueApplicationExpiry(ctx context.Context, id uuid.UUID, expiresAt time.Time) error {
	return s.db.WithContext(ctx).Model(&models.LeagueApplication{}).Where("id = ?", id).
		UpdateColumn("voucher_expires_at", expiresAt).Error
}

// LeagueApplicationOf returns the caller's most recent application in a league.
func (s *gormStore) LeagueApplicationOf(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (models.LeagueApplication, error) {
	var row models.LeagueApplication
	err := s.db.WithContext(ctx).Where("league_id = ? AND user_id = ?", leagueID, userID).
		Order("created_at DESC, id DESC").Take(&row).Error
	return row, err
}

// VerifiedChainWallets returns the raw address bytes of the user's wallets of one
// family whose ownership is verified.
func (s *gormStore) VerifiedChainWallets(ctx context.Context, userID models.UserID, family uint8) ([][]byte, error) {
	var addresses [][]byte
	err := s.db.WithContext(ctx).Model(&models.UserChainWallet{}).
		Where("user_id = ? AND family = ? AND ownership_verified_at IS NOT NULL", userID, family).
		Order("first_observed_at ASC, address_bytes ASC").Pluck("address_bytes", &addresses).Error
	return addresses, err
}

// MembershipFinalized reports whether the chain has confirmed the wallet's
// join: the indexer writes a league_participants row from the join event.
func (s *gormStore) MembershipFinalized(ctx context.Context, family uint8, deploymentID string, reference, wallet []byte) (bool, error) {
	var text string
	switch family {
	case uint8(chainidentity.FamilyEVM):
		text = "0x" + hex.EncodeToString(wallet)
	case uint8(chainidentity.FamilySolana):
		text = solanatx.EncodeBase58(wallet)
	default:
		return false, fmt.Errorf("unknown chain family %d", family)
	}
	var count int64
	err := s.db.WithContext(ctx).Model(&models.LeagueParticipant{}).
		Joins("JOIN leagues l ON l.id = league_participants.league_id").
		Where("l.deployment_id = ? AND l.native_league_reference = ? AND league_participants.wallet_address = ?", deploymentID, reference, text).
		Limit(1).Count(&count).Error
	return count > 0, err
}

// DeploymentProcessedThrough is the chain time through which the deployment's
// reader has applied every event, or nil before its first finished pass.
func (s *gormStore) DeploymentProcessedThrough(ctx context.Context, deploymentID string) (*time.Time, error) {
	// A struct field keeps SQL NULL as nil; Pluck into []*time.Time fails on it.
	var row struct{ ProcessedThrough *time.Time }
	err := s.db.WithContext(ctx).Model(&models.DeploymentCursor{}).Select("processed_through").
		Where("deployment_id = ?", deploymentID).Limit(1).Find(&row).Error
	return row.ProcessedThrough, err
}

// ReplaceLeagueApplicationVoucher records a new voucher expiry and its referral
// terms only while the row still holds previous, so two concurrent requests
// cannot both sign a voucher.
func (s *gormStore) ReplaceLeagueApplicationVoucher(ctx context.Context, id uuid.UUID, previous, next time.Time, referrer []byte, referralBps uint16) (bool, error) {
	result := s.db.WithContext(ctx).Model(&models.LeagueApplication{}).
		Where("id = ? AND voucher_expires_at = ?", id, previous).
		UpdateColumns(map[string]any{"voucher_expires_at": next, "voucher_referrer": referrer, "voucher_referral_bps": referralBps})
	return result.RowsAffected == 1, result.Error
}

// TakeSolanaLeagueCreate counts one create in a single statement, so two
// concurrent creates cannot both take the last one.
func (s *gormStore) TakeSolanaLeagueCreate(ctx context.Context, userID models.UserID, day time.Time, limit int) (bool, error) {
	result := s.db.WithContext(ctx).Exec(`
		INSERT INTO solana_league_creates (user_id, day, creates) VALUES (?, ?, 1)
		ON CONFLICT (user_id, day) DO UPDATE SET creates = solana_league_creates.creates + 1
		WHERE solana_league_creates.creates < ?`,
		string(userID), day.UTC().Format(time.DateOnly), limit)
	return result.RowsAffected == 1, result.Error
}

// ReleaseSolanaLeagueCreate gives back one create, never below zero.
func (s *gormStore) ReleaseSolanaLeagueCreate(ctx context.Context, userID models.UserID, day time.Time) error {
	return s.db.WithContext(ctx).Exec(
		`UPDATE solana_league_creates SET creates = creates - 1 WHERE user_id = ? AND day = ? AND creates > 0`,
		string(userID), day.UTC().Format(time.DateOnly)).Error
}

// TakeSolanaTokenAccountCreate records, in one statement, that the join of
// leagueID offers to create the wallet's token account until offeredUntil. It
// takes a row the same league holds, or one that never landed and whose offer
// ended before freeBefore. landed reports whether a refused take found an
// account the sponsor already paid for.
func (s *gormStore) TakeSolanaTokenAccountCreate(ctx context.Context, deploymentID, wallet string, leagueID models.LeagueID, offeredUntil, freeBefore time.Time) (taken, landed bool, err error) {
	result := s.db.WithContext(ctx).Exec(`
		INSERT INTO solana_sponsored_token_accounts (deployment_id, wallet_address, league_id, offered_until) VALUES (?, ?, ?, ?)
		ON CONFLICT (deployment_id, wallet_address) DO UPDATE
			SET league_id = EXCLUDED.league_id, offered_until = GREATEST(solana_sponsored_token_accounts.offered_until, EXCLUDED.offered_until)
		WHERE NOT solana_sponsored_token_accounts.landed
			AND (solana_sponsored_token_accounts.league_id = EXCLUDED.league_id OR solana_sponsored_token_accounts.offered_until < ?)`,
		deploymentID, wallet, leagueID, offeredUntil, freeBefore)
	if result.Error != nil || result.RowsAffected == 1 {
		return result.RowsAffected == 1, false, result.Error
	}
	err = s.db.WithContext(ctx).Model(&models.SolanaSponsoredTokenAccount{}).Select("landed").
		Where("deployment_id = ? AND wallet_address = ?", deploymentID, wallet).Scan(&landed).Error
	return false, landed, err
}

// RecordVerifiedChainWallet records that the user owns a wallet of one family.
// A repeat keeps the first record.
func (s *gormStore) RecordVerifiedChainWallet(ctx context.Context, userID models.UserID, family uint8, address []byte, provenance string) error {
	now := time.Now().UTC()
	row := models.UserChainWallet{
		UserID: userID, Family: family, AddressBytes: address, Provenance: provenance, OwnershipVerifiedAt: &now, FirstObservedAt: now,
	}
	return s.db.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error
}

// SyncPrivyChainWallets makes the store agree with Privy's answer for one user
// and family. Privy links a wallet to one account at a time (DECISIONS 2026-10-16
// #4), so a listed wallet leaves every other user's privy row, and the
// user's privy rows that Privy no longer lists go. Dev and legacy rows stay.
func (s *gormStore) SyncPrivyChainWallets(ctx context.Context, userID models.UserID, family uint8, listed [][]byte) error {
	now := time.Now().UTC()
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		for _, address := range listed {
			row := models.UserChainWallet{
				UserID: userID, Family: family, AddressBytes: address, Provenance: "privy", OwnershipVerifiedAt: &now, FirstObservedAt: now,
			}
			if err := tx.Clauses(clause.OnConflict{
				Columns:   []clause.Column{{Name: "user_id"}, {Name: "family"}, {Name: "address_bytes"}},
				DoUpdates: clause.Assignments(map[string]any{"ownership_verified_at": now}),
			}).Create(&row).Error; err != nil {
				return err
			}
			if err := tx.Where("family = ? AND address_bytes = ? AND user_id <> ? AND provenance = ?", family, address, userID, "privy").
				Delete(&models.UserChainWallet{}).Error; err != nil {
				return err
			}
		}
		stale := tx.Where("user_id = ? AND family = ? AND provenance = ?", userID, family, "privy")
		if len(listed) > 0 {
			stale = stale.Where("address_bytes NOT IN ?", listed)
		}
		return stale.Delete(&models.UserChainWallet{}).Error
	})
}

// RequestLeagueCancel records an operator's cancellation of a Solana league for
// the scheduler to send. created is false when the league already had a request.
func (s *gormStore) RequestLeagueCancel(ctx context.Context, request models.LeagueCancelRequest) (bool, error) {
	result := s.db.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&request)
	return result.RowsAffected > 0, result.Error
}

// UserLeagueApplications returns every application of the user, oldest first.
func (s *gormStore) UserLeagueApplications(ctx context.Context, userID models.UserID) ([]models.LeagueApplication, error) {
	var rows []models.LeagueApplication
	err := s.db.WithContext(ctx).Where("user_id = ?", userID).Order("created_at ASC, id ASC").Find(&rows).Error
	return rows, err
}
