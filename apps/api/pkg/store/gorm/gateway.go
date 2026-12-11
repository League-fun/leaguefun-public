package gormstore

import (
	"context"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type gormPendingLeagueRepo struct{ db *gorm.DB }

func (r *gormPendingLeagueRepo) Create(ctx context.Context, league models.PendingLeague) (models.PendingLeague, error) {
	league.DiscordRoleIDs = nonNilStringArray(league.DiscordRoleIDs)
	league.DiscordRoleNames = nonNilStringArray(league.DiscordRoleNames)
	err := r.db.WithContext(ctx).Create(&league).Error
	return league, err
}

func (r *gormPendingLeagueRepo) GetByID(ctx context.Context, id models.LeagueID) (models.PendingLeague, error) {
	var league models.PendingLeague
	err := r.db.WithContext(ctx).First(&league, "id = ?", id).Error
	return league, err
}

func (r *gormPendingLeagueRepo) GetByName(ctx context.Context, name string) (models.PendingLeague, error) {
	var league models.PendingLeague
	err := r.db.WithContext(ctx).First(&league, "name = ?", name).Error
	return league, err
}

func (r *gormPendingLeagueRepo) Delete(ctx context.Context, id models.LeagueID) error {
	return r.db.WithContext(ctx).Delete(&models.PendingLeague{}, "id = ?", id).Error
}

func (r *gormPendingLeagueRepo) BindCreatorWallet(ctx context.Context, id models.LeagueID, wallet string) (string, error) {
	db := r.db.WithContext(ctx)
	if err := db.Model(&models.PendingLeague{}).
		Where("id = ? AND creator_wallet IS NULL", id).
		Update("creator_wallet", wallet).Error; err != nil {
		return "", err
	}
	var league models.PendingLeague
	if err := db.Select("creator_wallet").First(&league, "id = ?", id).Error; err != nil {
		return "", err
	}
	if league.CreatorWallet == nil {
		return "", fmt.Errorf("pending league %s has no creator wallet after binding one", id)
	}
	return *league.CreatorWallet, nil
}

func (r *gormPendingLeagueRepo) ExistsByName(ctx context.Context, name string) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).Model(&models.PendingLeague{}).Where("name = ?", name).Count(&count).Error
	return count > 0, err
}

// List returns every pending_leagues row, newest first. No pagination on
// purpose — see the interface comment: the TTL sweep (DeleteStaleBefore)
// bounds the table's size by construction.
func (r *gormPendingLeagueRepo) List(ctx context.Context) ([]models.PendingLeague, error) {
	var leagues []models.PendingLeague
	err := r.db.WithContext(ctx).Order("created_at DESC").Find(&leagues).Error
	return leagues, err
}

// solanaDeploymentIDs selects the Solana deployments. The scheduler's Solana
// event reader expires their pending rows, because it knows whether a League
// account landed.
func solanaDeploymentIDs(db *gorm.DB) *gorm.DB {
	return db.Model(&models.ChainDeployment{}).Select("id").Where("family = ?", uint8(chainidentity.FamilySolana))
}

// MarkVoucherSigned stamps the database clock. The voucher deadline comes from
// the API clock and the cleanup cutoff from the scheduler clock;
// pendingCleanupBuffer covers the skew between them.
func (r *gormPendingLeagueRepo) MarkVoucherSigned(ctx context.Context, id models.LeagueID) (bool, error) {
	result := r.db.WithContext(ctx).Model(&models.PendingLeague{}).Where("id = ?", id).
		UpdateColumn("voucher_signed_at", gorm.Expr("CURRENT_TIMESTAMP"))
	return result.RowsAffected > 0, result.Error
}

// DeleteStaleBefore removes pending_leagues rows whose last voucher was signed
// before cutoff, except rows on a Solana deployment. Returns the rows-affected
// count for logging.
func (r *gormPendingLeagueRepo) DeleteStaleBefore(ctx context.Context, cutoff time.Time) (int64, error) {
	db := r.db.WithContext(ctx)
	result := db.
		Where("voucher_signed_at < ? AND (deployment_id IS NULL OR deployment_id NOT IN (?))", cutoff, solanaDeploymentIDs(db)).
		Delete(&models.PendingLeague{})
	return result.RowsAffected, result.Error
}

type gormPendingLeagueParticipantRepo struct{ db *gorm.DB }

func (r *gormPendingLeagueParticipantRepo) Create(ctx context.Context, participation models.PendingLeagueParticipant) error {
	return r.db.WithContext(ctx).Create(&participation).Error
}

func (r *gormPendingLeagueParticipantRepo) GetByLeagueAndUser(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (models.PendingLeagueParticipant, error) {
	var participation models.PendingLeagueParticipant
	err := r.db.WithContext(ctx).First(&participation, "league_id = ? AND user_id = ?", leagueID, userID).Error
	return participation, err
}

func (r *gormPendingLeagueParticipantRepo) GetByWalletAndLeague(ctx context.Context, walletAddress string, leagueID models.LeagueID) (models.PendingLeagueParticipant, error) {
	var rows []models.PendingLeagueParticipant
	err := r.db.WithContext(ctx).
		Where("LOWER(wallet_address) = LOWER(?) AND league_id = ?", walletAddress, leagueID).
		Limit(2).
		Find(&rows).Error
	if err != nil {
		return models.PendingLeagueParticipant{}, err
	}
	if len(rows) == 0 {
		return models.PendingLeagueParticipant{}, gorm.ErrRecordNotFound
	}
	if len(rows) > 1 {
		return models.PendingLeagueParticipant{}, store.ErrAmbiguousParticipantWallet
	}
	return rows[0], nil
}

func (r *gormPendingLeagueParticipantRepo) Delete(ctx context.Context, leagueID models.LeagueID, userID models.UserID) error {
	return r.db.WithContext(ctx).Delete(&models.PendingLeagueParticipant{}, "league_id = ? AND user_id = ?", leagueID, userID).Error
}

func (r *gormPendingLeagueParticipantRepo) DeleteOnWallet(ctx context.Context, leagueID models.LeagueID, userID models.UserID, walletAddress string) error {
	return r.db.WithContext(ctx).Delete(&models.PendingLeagueParticipant{}, "league_id = ? AND user_id = ? AND wallet_address = ?", leagueID, userID, walletAddress).Error
}

func (r *gormPendingLeagueParticipantRepo) GetApplicationOwner(ctx context.Context, deploymentID string, leagueID models.LeagueID, walletAddress string) (models.UserID, error) {
	var application models.LeagueApplication
	err := r.db.WithContext(ctx).Where("deployment_id = ? AND league_id = ? AND wallet_address = ?", deploymentID, leagueID, walletAddress).
		Take(&application).Error
	return application.UserID, err
}

func (r *gormPendingLeagueParticipantRepo) Exists(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).Model(&models.PendingLeagueParticipant{}).
		Where("league_id = ? AND user_id = ?", leagueID, userID).
		Count(&count).Error
	return count > 0, err
}

// MarkVoucherSigned stamps the database clock. The voucher deadline comes from
// the API clock and the cleanup cutoff from the scheduler clock;
// pendingCleanupBuffer covers the skew between them.
func (r *gormPendingLeagueParticipantRepo) MarkVoucherSigned(ctx context.Context, leagueID models.LeagueID, userID models.UserID, walletAddress string) (bool, error) {
	result := r.db.WithContext(ctx).Model(&models.PendingLeagueParticipant{}).
		Where("league_id = ? AND user_id = ? AND LOWER(wallet_address) = LOWER(?)", leagueID, userID, walletAddress).
		UpdateColumn("voucher_signed_at", gorm.Expr("CURRENT_TIMESTAMP"))
	return result.RowsAffected > 0, result.Error
}

// DeleteStaleBefore removes pending_league_participants rows whose last voucher
// was signed before cutoff, except rows of a league on a Solana deployment.
// Returns the rows-affected count for scheduler logging.
func (r *gormPendingLeagueParticipantRepo) DeleteStaleBefore(ctx context.Context, cutoff time.Time) (int64, error) {
	db := r.db.WithContext(ctx)
	solanaLeagues := db.Model(&models.League{}).Select("id").Where("deployment_id IN (?)", solanaDeploymentIDs(db))
	result := db.
		Where("voucher_signed_at < ? AND league_id NOT IN (?)", cutoff, solanaLeagues).
		Delete(&models.PendingLeagueParticipant{})
	return result.RowsAffected, result.Error
}

type gormVoucherRepo struct{ db *gorm.DB }

func (r *gormVoucherRepo) Create(ctx context.Context, voucher models.Voucher) error {
	return r.db.WithContext(ctx).Create(&voucher).Error
}

func (r *gormVoucherRepo) Delete(ctx context.Context, digest string) error {
	return r.db.WithContext(ctx).Delete(&models.Voucher{}, "digest = ?", digest).Error
}

func (r *gormVoucherRepo) MarkConsumed(ctx context.Context, digest string, consumedAt time.Time) error {
	return r.db.WithContext(ctx).Model(&models.Voucher{}).
		Where("digest = ?", digest).
		Update("consumed_at", consumedAt).Error
}

func (r *gormVoucherRepo) GetLatestUnconsumedByWallet(ctx context.Context, walletAddress string, selector string) (models.Voucher, error) {
	var voucher models.Voucher
	err := r.db.WithContext(ctx).
		Where("LOWER(wallet_address) = LOWER(?) AND selector = ? AND consumed_at IS NULL", walletAddress, selector).
		Order("issued_at DESC").
		First(&voucher).Error
	return voucher, err
}

func (r *gormVoucherRepo) GetLatestUnconsumedByUserAndLeague(ctx context.Context, userID models.UserID, leagueID models.LeagueID, selector string) (models.Voucher, error) {
	var voucher models.Voucher
	err := r.db.WithContext(ctx).
		Where("privy_user_id = ? AND league_id = ? AND selector = ? AND consumed_at IS NULL", userID, leagueID, selector).
		Order("issued_at DESC").
		First(&voucher).Error
	return voucher, err
}

func (r *gormVoucherRepo) GetLatestUnconsumedByWalletAndLeague(ctx context.Context, walletAddress string, leagueID models.LeagueID, selector string) (models.Voucher, error) {
	var voucher models.Voucher
	err := r.db.WithContext(ctx).
		Where("LOWER(wallet_address) = LOWER(?) AND league_id = ? AND selector = ? AND consumed_at IS NULL", walletAddress, leagueID, selector).
		Order("issued_at DESC").
		First(&voucher).Error
	return voucher, err
}

func (r *gormVoucherRepo) GetBySignature(ctx context.Context, signature string) (models.Voucher, error) {
	var voucher models.Voucher
	err := r.db.WithContext(ctx).Where("signature = ?", signature).First(&voucher).Error
	return voucher, err
}

type gormContractEventRepo struct{ db *gorm.DB }

// MarkProcessed inserts the event's (tx_hash, log_index) marker, returning
// whether THIS call inserted it (true = first delivery, run side-effects) or it
// already existed (false = replay, skip). ON CONFLICT on the (tx_hash, log_index)
// unique key DO NOTHING, so a duplicate delivery is a no-op rather than an error
// (a UNIQUE violation would abort the surrounding WithTx transaction). Run inside
// Store.WithTx so the marker commits atomically with the handler's core writes.
func (r *gormContractEventRepo) MarkProcessed(ctx context.Context, event models.ContractEvent) (bool, error) {
	res := r.db.WithContext(ctx).
		Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "tx_hash"}, {Name: "log_index"}},
			DoNothing: true,
		}).
		Create(&event)
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected > 0, nil
}

// IsProcessed reports whether a marker for (tx_hash, log_index) already exists.
func (r *gormContractEventRepo) IsProcessed(ctx context.Context, txHash string, logIndex int) (bool, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.ContractEvent{}).
		Where("tx_hash = ? AND log_index = ?", txHash, logIndex).
		Count(&count).Error
	return count > 0, err
}

type gormChainSyncStateRepo struct{ db *gorm.DB }

func (r *gormChainSyncStateRepo) Get(ctx context.Context) (models.ChainSyncState, error) {
	var state models.ChainSyncState
	err := r.db.WithContext(ctx).First(&state).Error
	return state, err
}

func (r *gormChainSyncStateRepo) Update(ctx context.Context, blockNumber uint64) error {
	// updated_at moves on every advance so the operator probe can compare
	// now() - updated_at against the sync cadence and spot a stalled cursor.
	return r.db.WithContext(ctx).Model(&models.ChainSyncState{}).
		Where("id = ?", true).
		Updates(map[string]any{
			"last_processed_block": blockNumber,
			"updated_at":           gorm.Expr("now()"),
		}).Error
}

type gormSchedulerHeartbeatRepo struct{ db *gorm.DB }

// Upsert writes the heartbeat row for tickerName, refreshing last_run_at to
// now() and last_processed_block to block (nil for time-based tickers). On
// conflict with the existing (ticker_name) PK it updates the two columns in
// place, so each ticker keeps exactly one row reflecting its last success.
func (r *gormSchedulerHeartbeatRepo) Upsert(ctx context.Context, tickerName string, lastProcessedBlock *uint64) error {
	hb := models.SchedulerHeartbeat{
		TickerName:         tickerName,
		LastRunAt:          time.Now(),
		LastProcessedBlock: lastProcessedBlock,
	}
	return r.db.WithContext(ctx).
		Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "ticker_name"}},
			DoUpdates: clause.AssignmentColumns([]string{"last_run_at", "last_processed_block"}),
		}).
		Create(&hb).Error
}
