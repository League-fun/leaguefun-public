package gormstore

import (
	"context"
	"errors"
	"fmt"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

type gormStore struct {
	db *gorm.DB
}

// NewStore opens the database connection with the pool of an operator command.
// It returns an error rather than panicking so callers control startup failure handling.
func NewStore(dsn string) (store.Store, error) {
	return NewStoreWithPool(dsn, config.DefaultToolPool())
}

// NewStoreWithPool opens the database connection with the pool of one service.
// No caller gets an unbounded pool: Postgres's connection slots are shared by
// every process on the box.
func NewStoreWithPool(dsn string, pool config.Pool) (store.Store, error) {
	db, err := Open(dsn, pool, &gorm.Config{})
	if err != nil {
		return nil, err
	}
	return &gormStore{db}, nil
}

// Open is the one way to open a database handle with a bounded pool. A caller
// with its own gorm settings, such as the reporter, passes them in cfg.
func Open(dsn string, pool config.Pool, cfg *gorm.Config) (*gorm.DB, error) {
	db, err := gorm.Open(postgres.Open(dsn), cfg)
	if err != nil {
		return nil, fmt.Errorf("connecting to database: %w", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		return nil, fmt.Errorf("connecting to database: %w", err)
	}
	pool.Apply(sqlDB)
	return db, nil
}

// NewStoreFromDB wraps an open connection, for a caller that already owns one.
func NewStoreFromDB(db *gorm.DB) store.Store { return &gormStore{db} }

// Ping verifies database connectivity with a trivial round-trip query. It is
// deliberately NOT part of store.Store — health probing is an infra concern of
// the serving process, not domain logic — so callers (api/main.go's /healthz)
// reach it via a type assertion instead of widening the interface.
func (s *gormStore) Ping(ctx context.Context) error {
	return s.db.WithContext(ctx).Exec("SELECT 1").Error
}

// Gorm exposes the connection to the scheduler code that owns its own tables
// and transactions. Like Ping it is reached through a type assertion.
func (s *gormStore) Gorm() *gorm.DB { return s.db }

func (s *gormStore) IsErrNotFound(err error) bool {
	return errors.Is(err, gorm.ErrRecordNotFound)
}

func (s *gormStore) IsErrAmbiguousContractID(err error) bool {
	return errors.Is(err, store.ErrAmbiguousContractID)
}

func (s *gormStore) User() store.UserRepo {
	return &gormUserRepo{db: s.db}
}

func (s *gormStore) League() store.LeagueRepo {
	return &gormLeagueRepo{db: s.db}
}

func (s *gormStore) LeagueParticipant() store.LeagueParticipantRepo {
	return &gormLeagueParticipantRepo{db: s.db}
}

func (s *gormStore) CoinSnapshot() store.CoinSnapshotRepo {
	return &gormCoinSnapshotRepo{db: s.db}
}

func (s *gormStore) Match() store.MatchRepo {
	return &gormMatchRepo{db: s.db}
}

func (s *gormStore) Leaderboard() store.LeaderboardRepo {
	return &gormLeaderboardRepo{db: s.db}
}

func (s *gormStore) XP() store.XPRepo {
	return &gormXPRepo{db: s.db}
}

func (s *gormStore) Reward() store.RewardRepo {
	return &gormRewardRepo{db: s.db}
}

func (s *gormStore) Referral() store.ReferralRepo {
	return &gormReferralRepo{db: s.db}
}

func (s *gormStore) AdminAudit() store.AdminAuditRepo {
	return &gormAdminAuditRepo{db: s.db}
}

func (s *gormStore) AdminUser() store.AdminUserRepo {
	return &gormAdminUserRepo{db: s.db}
}

func (s *gormStore) AdminSession() store.AdminSessionRepo {
	return &gormAdminSessionRepo{db: s.db}
}

func (s *gormStore) ProPurchase() store.ProPurchaseRepo {
	return &gormProPurchaseRepo{db: s.db}
}

func (s *gormStore) PendingLeague() store.PendingLeagueRepo {
	return &gormPendingLeagueRepo{db: s.db}
}

func (s *gormStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	return &gormPendingLeagueParticipantRepo{db: s.db}
}

func (s *gormStore) Voucher() store.VoucherRepo {
	return &gormVoucherRepo{db: s.db}
}

func (s *gormStore) ContractEvent() store.ContractEventRepo {
	return &gormContractEventRepo{db: s.db}
}

func (s *gormStore) ChainSyncState() store.ChainSyncStateRepo {
	return &gormChainSyncStateRepo{db: s.db}
}

func (s *gormStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	return &gormSchedulerHeartbeatRepo{db: s.db}
}

func (s *gormStore) Notification() store.NotificationRepo {
	return &gormNotificationRepo{db: s.db}
}

func (s *gormStore) Push() store.PushRepo {
	return &gormPushRepo{db: s.db}
}

func (s *gormStore) Telegram() store.TelegramRepo {
	return &gormTelegramRepo{db: s.db}
}

func (s *gormStore) DiscordPost() store.DiscordPostRepo {
	return &gormDiscordPostRepo{db: s.db}
}

func (s *gormStore) ScheduledJob() store.ScheduledJobRepo {
	return &gormScheduledJobRepo{db: s.db}
}

func (s *gormStore) ScheduledJobFire() store.ScheduledJobFireRepo {
	return &gormScheduledJobFireRepo{db: s.db}
}

func (s *gormStore) Settlement() store.SettlementRepo {
	return &gormSettlementRepo{db: s.db}
}

func (s *gormStore) KPIDay() store.KPIDayRepo {
	return &gormKPIDayRepo{db: s.db}
}

func (s *gormStore) Notify(ctx context.Context, channel, payload string) error {
	return s.db.WithContext(ctx).Exec("SELECT pg_notify(?, ?)", channel, payload).Error
}

// WithTx runs fn inside a single gorm transaction. Every repo built from the
// passed Store shares the tx handle (it is a *gormStore wrapping tx), so their
// writes commit or roll back atomically. gorm rolls back when fn returns a
// non-nil error and commits otherwise.
func (s *gormStore) WithTx(ctx context.Context, fn func(store.Store) error) error {
	return s.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		return fn(&gormStore{db: tx})
	})
}
