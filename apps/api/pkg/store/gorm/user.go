package gormstore

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

type gormUserRepo struct {
	db *gorm.DB
}

func (r *gormUserRepo) GetByPrivyID(ctx context.Context, privyId models.UserID) (models.User, error) {
	out, err := gorm.G[models.User](r.db).Where("privy_user_id = ?", privyId).Limit(1).Find(ctx)

	if err != nil {
		return models.User{}, err
	} else if len(out) == 0 {
		return models.User{}, gorm.ErrRecordNotFound
	}

	return out[0], err
}

// GetByUsername resolves a user by exact-match username. Returns
// gorm.ErrRecordNotFound on miss so callers can branch via store.IsErrNotFound.
//
// users carries no unique index on username, so uniqueness is an application
// convention rather than a database guarantee. The ORDER BY is what makes a
// duplicate username resolve to the same row twice — the same arbitrary-row
// hazard GetByWallet describes.
func (r *gormUserRepo) GetByUsername(ctx context.Context, username string) (models.User, error) {
	out, err := gorm.G[models.User](r.db).
		Where("username = ?", username).
		Order("created_at ASC, privy_user_id ASC").
		Limit(1).
		Find(ctx)
	if err != nil {
		return models.User{}, err
	} else if len(out) == 0 {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return out[0], nil
}

func (r *gormUserRepo) Create(ctx context.Context, privyID models.UserID, username string, referrerID *models.UserID) (models.User, error) {
	return r.create(ctx, privyID, username, referrerID, nil)
}

func (r *gormUserRepo) CreateInvited(ctx context.Context, privyID models.UserID, username string, inviterID models.UserID) (models.User, error) {
	return r.create(ctx, privyID, username, nil, &inviterID)
}

func (r *gormUserRepo) create(ctx context.Context, privyID models.UserID, username string, referrerID, inviterID *models.UserID) (models.User, error) {
	user := models.User{
		PrivyUserID:     privyID,
		Username:        username,
		PrefersUsername: true,
	}
	// Whitelist of columns to write. We start with the always-written pair and
	// conditionally append referrer_user_id when the caller supplied one.
	// gorm.G[T].Select takes (string, ...any), so the variadic tail is built as
	// []any rather than []string.
	first := "privy_user_id"
	rest := []any{"username", "prefers_username"}
	if referrerID != nil {
		user.ReferrerUserID = referrerID
		rest = append(rest, "referrer_user_id")
	}
	if inviterID != nil {
		user.InvitedByUserID = inviterID
		rest = append(rest, "invited_by_user_id")
	}

	// INSERT ... ON CONFLICT (privy_user_id) DO NOTHING. Postgres returns no
	// error on the conflict path; we detect "already exists" via RowsAffected==0
	// and surface store.ErrUserAlreadyRegistered. This keeps GORM's logger
	// quiet on the idempotent-409 race (concurrent /auth/register for the same
	// privy_user_id, expected under parallel test load and possible in prod
	// double-tap). The self-referral CHECK violation still errors normally and
	// is translated below.
	result := r.db.WithContext(ctx).
		Select(first, rest...).
		Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "privy_user_id"}},
			DoNothing: true,
		}).
		Create(&user)
	if result.Error != nil {
		// Translate the self-referral CHECK violation to store.ErrSelfReferral (D-07).
		// Constraint name 'users_no_self_referral' is set in migration 008.
		var pgErr *pgconn.PgError
		if errors.As(result.Error, &pgErr) && pgErr.Code == pgerrcode.CheckViolation && (pgErr.ConstraintName == "users_no_self_referral" || pgErr.ConstraintName == "users_no_self_invite") {
			return models.User{}, store.ErrSelfReferral
		}
		return models.User{}, result.Error
	}
	if result.RowsAffected == 0 {
		return models.User{}, store.ErrUserAlreadyRegistered
	}
	return user, nil
}

func (r *gormUserRepo) UpdateProfile(ctx context.Context, privyID models.UserID, fields map[string]any) (models.User, error) {
	var updated models.User

	if len(fields) == 0 {
		// Nothing to update; just return the current row.
		return r.GetByPrivyID(ctx, privyID)
	}

	// Always bump updated_at on any profile change.
	patch := make(map[string]any, len(fields)+1)
	for k, v := range fields {
		patch[k] = v
	}
	patch["updated_at"] = gorm.Expr("NOW()")

	res := r.db.
		WithContext(ctx).
		Model(&updated).
		Clauses(clause.Returning{}).
		Where("privy_user_id = ?", privyID).
		Updates(patch)
	if res.Error != nil {
		return models.User{}, res.Error
	}
	// No matching row → surface not-found rather than a zero-valued User with an
	// empty PrivyUserID.
	if res.RowsAffected == 0 {
		return models.User{}, gorm.ErrRecordNotFound
	}

	return updated, nil
}

// SetNote writes users.note — the admin-only annotation (see the UserRepo.SetNote
// contract). note is a plain string; "" clears it (the column is NOT NULL). A
// map-based Updates is used deliberately: it does NOT skip the zero value, so an
// empty-string note is written rather than silently ignored. Kept separate from
// UpdateProfile so the user-facing profile path never touches this column. Uses
// clause.Returning to hand back the updated row in one round-trip; a missing row
// surfaces gorm.ErrRecordNotFound (mirrors UpdateProfile's #167 not-found handling).
func (r *gormUserRepo) SetNote(ctx context.Context, privyID models.UserID, note string) (models.User, error) {
	var updated models.User

	res := r.db.
		WithContext(ctx).
		Model(&updated).
		Clauses(clause.Returning{}).
		Where("privy_user_id = ?", privyID).
		Updates(map[string]any{
			"note":       note,
			"updated_at": gorm.Expr("NOW()"),
		})
	if res.Error != nil {
		return models.User{}, res.Error
	}
	if res.RowsAffected == 0 {
		return models.User{}, gorm.ErrRecordNotFound
	}

	return updated, nil
}

// ListRankedGlobal returns every user, sorted by xp DESC, privy_user_id
// ASC for stable pagination (D-15, D-17). Per issue #97, ALL users appear on
// the leaderboard regardless of XP — zero-XP users sort to the bottom by the
// secondary key. Limit/offset validation is the handler's responsibility
// (negative/over-cap rejected before this method is called).
//
// Total carries COUNT(*) OVER() — the row count before LIMIT/OFFSET trims the
// result, computed by the SAME query and therefore against the SAME MVCC
// snapshot as the rows themselves. Postgres applies LIMIT/OFFSET after
// evaluating window functions, so every returned row carries the same,
// correct total. A page and a separate COUNT(*) query can disagree when a row
// is written between them; this cannot, because there is only one query. The
// one gap: offset beyond the last row returns zero rows, and zero rows carry
// no window value — CountRankedGlobal is the fallback for that case only.
func (r *gormUserRepo) ListRankedGlobal(ctx context.Context, limit, offset int) ([]store.GlobalLeaderboardRow, error) {
	var rows []store.GlobalLeaderboardRow
	err := r.db.WithContext(ctx).
		Model(&models.User{}).
		Select("privy_user_id, username, pfp_index, x_handle, prefers_username, previous_global_rank, xp, leagues_won, leagues_lost, claimed_badge, COUNT(*) OVER() AS total").
		Order("xp DESC, privy_user_id ASC").
		Limit(limit).
		Offset(offset).
		Scan(&rows).Error
	return rows, err
}

// CountRankedGlobal returns the total user count. Used to fill the leaderboard
// response's `total` field only when ListRankedGlobal returns zero rows (an
// offset past the last user), where its own COUNT(*) OVER() has nothing to
// attach to. Per issue #97, every user is counted, not just those with xp > 0.
func (r *gormUserRepo) CountRankedGlobal(ctx context.Context) (int64, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.User{}).
		Count(&count).Error
	return count, err
}

// GetGlobalRank returns COUNT(*)+1 of users that rank above the given user
// under the global leaderboard sort order (xp DESC, privy_user_id ASC).
// Used by HandleGetUser to derive global_rank per-request (D-07).
//
// The B-tree index idx_users_xp_id on (xp DESC, privy_user_id ASC)
// makes this an index range scan over the (xp, privyUserID) prefix.
//
// Per issue #97 every user has a rank — zero-XP callers are valid and sort to
// the bottom by the privy_user_id ASC tiebreak among other zero-XP users.
func (r *gormUserRepo) GetGlobalRank(ctx context.Context, xp float64, privyUserID models.UserID) (int64, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("xp > ? OR (xp = ? AND privy_user_id < ?)", xp, xp, privyUserID).
		Count(&count).Error
	return count + 1, err
}

// TotalVolume implements store.UserRepo — sum of leagues.entry_fee across the
// user's confirmed participations. COALESCE pins NULL (no rows) to 0 so the
// scan target is always populated.
func (r *gormUserRepo) TotalVolume(ctx context.Context, userID models.UserID) (uint64, error) {
	var total uint64
	err := r.db.WithContext(ctx).
		Table("league_participants AS lp").
		Joins("JOIN leagues l ON l.id = lp.league_id").
		Where("lp.user_id = ?", userID).
		Select("COALESCE(SUM(l.entry_fee), 0)").
		Scan(&total).Error
	return total, err
}

// TotalVolumeBatch implements store.UserRepo — TotalVolume for many users in
// one GROUP BY query instead of one query per caller. A user with no
// confirmed participations is simply absent from the map; callers treat a
// missing key as 0, matching TotalVolume's COALESCE behavior.
//
// KNOWN FOLLOW-UP: the IN clause carries the caller's full userIDs slice
// unchunked, inheriting ListReferees' own unpaginated id list. An influencer
// with tens of thousands of referees would hit Postgres's ~65535 bind-
// parameter ceiling before ListReferees does (this query binds one param per
// id; ListReferees binds none). Pre-existing at the list level — chunking
// this query alone would not fix the underlying unpaginated fetch.
func (r *gormUserRepo) TotalVolumeBatch(ctx context.Context, userIDs []models.UserID) (map[models.UserID]uint64, error) {
	out := make(map[models.UserID]uint64, len(userIDs))
	if len(userIDs) == 0 {
		return out, nil
	}

	var rows []struct {
		UserID models.UserID `gorm:"column:user_id"`
		Total  uint64        `gorm:"column:total"`
	}
	err := r.db.WithContext(ctx).
		Table("league_participants AS lp").
		Joins("JOIN leagues l ON l.id = lp.league_id").
		Where("lp.user_id IN ?", userIDs).
		Select("lp.user_id AS user_id, COALESCE(SUM(l.entry_fee), 0) AS total").
		Group("lp.user_id").
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		out[row.UserID] = row.Total
	}
	return out, nil
}

// SetWalletAddress implements store.UserRepo (issue #222). Idempotent UPDATE of
// users.wallet_address; the caller passes the normalized form. A missing user
// row simply affects 0 rows and is not an error.
func (r *gormUserRepo) SetWalletAddress(ctx context.Context, privyID models.UserID, normalizedWallet string) error {
	return r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("privy_user_id = ?", privyID).
		Update("wallet_address", normalizedWallet).Error
}

// SetWalletAddressIfNull implements store.UserRepo (OREF-09). Backfills
// users.wallet_address ONLY when it is still NULL — the join-time capture must
// never overwrite the canonical Privy embedded wallet set at registration. The
// WHERE wallet_address IS NULL guard makes this a no-op (0 rows) when a wallet is
// already present, so it is safe to call unconditionally on every join.
func (r *gormUserRepo) SetWalletAddressIfNull(ctx context.Context, privyID models.UserID, normalizedWallet string) error {
	return r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("privy_user_id = ? AND wallet_address IS NULL", privyID).
		Update("wallet_address", normalizedWallet).Error
}

// SetLeagueWalletAddressIfNull implements store.UserRepo.
func (r *gormUserRepo) SetLeagueWalletAddressIfNull(ctx context.Context, privyID models.UserID, normalizedWallet string) error {
	return r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("privy_user_id = ? AND league_wallet_address IS NULL", privyID).
		Update("league_wallet_address", normalizedWallet).Error
}

// ListWalletBindings implements store.UserRepo. The total order keeps offset
// pagination stable while the command changes wallet_address values.
func (r *gormUserRepo) ListWalletBindings(ctx context.Context, limit, offset int) ([]store.WalletBinding, error) {
	var rows []store.WalletBinding
	err := r.db.WithContext(ctx).
		Model(&models.User{}).
		Select("privy_user_id, wallet_address").
		Order("privy_user_id ASC").
		Limit(limit).
		Offset(offset).
		Scan(&rows).Error
	return rows, err
}

// CompareAndSwapWalletAddress implements store.UserRepo. The old-value guard
// prevents a stale preview from overwriting a newer binding.
func (r *gormUserRepo) CompareAndSwapWalletAddress(ctx context.Context, privyID models.UserID, oldWallet, newWallet string) (bool, error) {
	result := r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("privy_user_id = ? AND wallet_address = ?", privyID, oldWallet).
		Update("wallet_address", newWallet)
	return result.RowsAffected == 1, result.Error
}

// SetXHandle implements store.UserRepo (issue #61 A3). A plain column write —
// the verification that makes the value trustworthy happens in the handler,
// which reads it from Privy rather than from the caller.
func (r *gormUserRepo) SetXHandle(ctx context.Context, privyID models.UserID, handle *string) error {
	return r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("privy_user_id = ?", privyID).
		Update("x_handle", handle).Error
}

// SnapshotGlobalRanks implements store.UserRepo (issue #61 C1).
//
// The ordering inside the window function is EXACTLY ListRankedGlobal's
// (xp DESC, privy_user_id ASC) and must stay that way: the arrow compares a
// rank captured here against a rank assigned there, and two different sort
// orders would manufacture movement out of a tiebreak.
//
// ONE statement, whole-table, guarded by its own data. There is no incremental
// version, because a rank is a position in a total ordering — one player's XP
// changing moves other people's ranks, so a partial refresh would leave the
// board internally inconsistent.
//
// The COALESCE is what makes the first run work without a second code path: a
// table nobody has ever snapshotted has MAX(rank_snapshot_at) = NULL, which
// becomes the epoch and is therefore always stale. After that the same
// comparison owns the cadence. A run that is too early writes 0 rows and costs
// one aggregate.
//
// The guard lives in SQL rather than in the scheduler's ticker on purpose: a
// ticker resets on every restart, so a restart-heavy day would snapshot far
// more often than intended and silently shrink every player's arrow to "since
// ten minutes ago". Asking the data when it was last captured is the only
// version of the period that survives a redeploy.
func (r *gormUserRepo) SnapshotGlobalRanks(ctx context.Context, now time.Time, staleAfter time.Duration) (int64, error) {
	res := r.db.WithContext(ctx).Exec(`
		UPDATE users AS u
		SET previous_global_rank = ranked.rank,
		    rank_snapshot_at     = ?
		FROM (
			SELECT privy_user_id,
			       ROW_NUMBER() OVER (ORDER BY xp DESC, privy_user_id ASC) AS rank
			FROM users
		) AS ranked
		WHERE u.privy_user_id = ranked.privy_user_id
		  AND COALESCE(
		        (SELECT MAX(rank_snapshot_at) FROM users),
		        'epoch'::timestamptz
		      ) <= ?
	`, now, now.Add(-staleAfter))
	return res.RowsAffected, res.Error
}

// MarkOnboardedIfNull implements store.UserRepo (issue #61 A1). The WHERE
// clause is the write-once guard — no read, no transaction, no race: two
// concurrent requests both issue the same UPDATE and the second matches 0
// rows. NOW() is the database's clock; nothing about this value may come from
// the request.
func (r *gormUserRepo) MarkOnboardedIfNull(ctx context.Context, privyID models.UserID) error {
	return r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("privy_user_id = ? AND onboarded_at IS NULL", privyID).
		Update("onboarded_at", gorm.Expr("NOW()")).Error
}

// ListUnresolvedDue implements store.UserRepo (WALL-03). Returns users with a
// NULL wallet_address whose next resolution attempt is due, oldest-attempt-first
// (never-attempted users lead). The backoff formula lives in ONE place —
// pkg/walletresolve exports BackoffBase (15m) and BackoffCap (24h) and callers
// pass them in, so this SQL and the Go arithmetic can never drift. Covered by
// the idx_users_wallet_unresolved partial index (D-13).
func (r *gormUserRepo) ListUnresolvedDue(ctx context.Context, now time.Time, backoffBase, backoffCap time.Duration, limit int) ([]store.UnresolvedWalletRow, error) {
	var rows []store.UnresolvedWalletRow
	err := r.db.WithContext(ctx).
		Model(&models.User{}).
		Select("privy_user_id, wallet_resolution_attempts, wallet_resolution_last_attempt_at, wallet_resolution_last_error").
		Where("wallet_address IS NULL").
		Where("wallet_resolution_last_attempt_at IS NULL OR wallet_resolution_last_attempt_at + LEAST(CAST(? AS interval) * POWER(2, LEAST(GREATEST(wallet_resolution_attempts - 1, 0), ?)), CAST(? AS interval)) <= ?",
			fmt.Sprintf("%d seconds", int(backoffBase.Seconds())),
			capExponent(backoffBase, backoffCap),
			fmt.Sprintf("%d seconds", int(backoffCap.Seconds())),
			now).
		Order("wallet_resolution_last_attempt_at ASC NULLS FIRST").
		Limit(limit).
		Scan(&rows).Error
	return rows, err
}

// capExponent is the smallest n with base·2^n >= ceiling. A larger exponent
// changes nothing under LEAST, but from n = 34 with a 15m base it overflows the
// Postgres interval and fails the whole query (Sentry BACKEND-15).
func capExponent(base, ceiling time.Duration) int {
	n := 0
	for d := base; d > 0 && d < ceiling && n < 62; d <<= 1 {
		n++
	}
	return n
}

// RecordWalletResolutionAttempt implements store.UserRepo (WALL-04 substrate).
// A single UPDATE, no read-modify-write, so it is race-safe under concurrent
// attempts (D-10). Never touches wallet_address.
func (r *gormUserRepo) RecordWalletResolutionAttempt(ctx context.Context, privyID models.UserID, at time.Time, bucket *string) error {
	return r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("privy_user_id = ?", privyID).
		Updates(map[string]any{
			"wallet_resolution_attempts":        gorm.Expr("wallet_resolution_attempts + 1"),
			"wallet_resolution_last_attempt_at": at,
			"wallet_resolution_last_error":      bucket,
		}).Error
}

// ListUnresolvedWallets implements store.UserRepo (WALL-04 admin surface,
// D-17.1). Same WHERE wallet_address IS NULL base predicate as
// ListUnresolvedDue, but no due filter and paginated instead of capped.
// Ordered wallet_resolution_last_attempt_at ASC NULLS FIRST, privy_user_id ASC
// — the secondary key makes pagination stable across calls sharing a
// timestamp. Limit/offset validation is the handler's responsibility.
func (r *gormUserRepo) ListUnresolvedWallets(ctx context.Context, limit, offset int) ([]store.UnresolvedWalletRow, error) {
	var rows []store.UnresolvedWalletRow
	err := r.db.WithContext(ctx).
		Model(&models.User{}).
		Select("privy_user_id, wallet_resolution_attempts, wallet_resolution_last_attempt_at, wallet_resolution_last_error").
		Where("wallet_address IS NULL").
		Order("wallet_resolution_last_attempt_at ASC NULLS FIRST, privy_user_id ASC").
		Limit(limit).
		Offset(offset).
		Scan(&rows).Error
	return rows, err
}

// CountUnresolvedWallets implements store.UserRepo (WALL-04 admin surface).
func (r *gormUserRepo) CountUnresolvedWallets(ctx context.Context) (int64, error) {
	var count int64
	err := r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("wallet_address IS NULL").
		Count(&count).Error
	return count, err
}

// CountUnresolvedWalletsByBucket implements store.UserRepo (WALL-04 admin
// surface, D-18), over users with at least minAttempts attempts. COALESCE maps a
// NULL wallet_resolution_last_error (never attempted) to the "never_attempted"
// bucket key, matching the closed bucket set definition exactly.
func (r *gormUserRepo) CountUnresolvedWalletsByBucket(ctx context.Context, minAttempts int, seenSince time.Time) (map[string]int64, error) {
	var pairs []struct {
		Bucket string
		N      int64
	}
	q := r.db.WithContext(ctx).
		Model(&models.User{}).
		Select("COALESCE(wallet_resolution_last_error, 'never_attempted') AS bucket, COUNT(*) AS n").
		Where("wallet_address IS NULL AND wallet_resolution_attempts >= ?", minAttempts)
	if !seenSince.IsZero() {
		q = q.Where("wallet_resolution_last_error IS DISTINCT FROM ? OR EXISTS (SELECT 1 FROM user_seen_days s WHERE s.user_id = users.privy_user_id AND s.day >= ?::date)",
			string(walletresolve.BucketNoEmbeddedWallet), seenSince.UTC().Format("2006-01-02"))
	}
	err := q.Group("wallet_resolution_last_error").Scan(&pairs).Error
	if err != nil {
		return nil, err
	}
	out := make(map[string]int64, len(pairs))
	for _, p := range pairs {
		out[p.Bucket] = p.N
	}
	return out, nil
}

// GetByWallet implements store.UserRepo (OREF-04). Resolves a user by their
// canonical on-chain wallet (users.wallet_address), set on join (OREF-02).
// Comparison is case-insensitive via LOWER(...) so a checksummed chain address
// matches the normalized stored value. Returns gorm.ErrRecordNotFound on miss.
//
// FIRST BINDER WINS, and the ORDER BY is load-bearing — do not drop it.
//
// There is no unique index on users.wallet_address (confirmed against
// db/schema.snapshot.txt: users carries only users_pkey, idx_users_referral_code,
// idx_users_referrer_user_id, idx_users_wallet_unresolved and idx_users_xp_id).
// Two users CAN therefore share one address: requireWalletOwnership gates every
// binding, but Privy can legitimately report the same EXTERNAL wallet for two
// DIDs — one person linking one MetaMask to two accounts. Embedded wallets are
// per-DID and cannot collide, so this is rare, not impossible.
//
// Without an ORDER BY, `LIMIT 1` returns whatever Postgres hands back first.
// The scheduler's ProBought and ReferralClaimed handlers credit whichever user
// this returns, so an ambiguous wallet silently paid an arbitrary account.
//
// The tie-break is created_at ASC (privy_user_id ASC to make the order total —
// created_at can collide). Oldest binding wins, for two reasons:
//
//  1. It matches the normal write model. SetWalletAddressIfNull is first-write-
//     wins per user. The one-shot reconciliation command uses a guarded update
//     only after Privy confirms both addresses. SetWalletAddress remains a
//     dev-only seam (handlers/dev.go, registered only when cfg.DevAPI).
//  2. It is the direction that cannot be gamed. Newest-wins would let a freshly
//     registered account displace an existing user's binding and collect their
//     mirrored referral and PRO credits; oldest-wins cannot be attacked by
//     creating accounts.
//
// created_at is the user row's creation, not the binding moment — we do not
// record when a wallet was bound. It is the best available proxy and it is
// stable, which is the property that was actually missing.
//
// Whether users.wallet_address should carry a partial unique index instead is a
// separate decision that needs a production data audit first: if duplicates
// already exist the index cannot be created, and it would turn a rare legitimate
// binding into a write error. Deterministic ordering is correct either way.
func (r *gormUserRepo) GetByWallet(ctx context.Context, normalizedWallet string) (models.User, error) {
	out, err := gorm.G[models.User](r.db).
		Where("LOWER(wallet_address) = LOWER(?)", normalizedWallet).
		Order("created_at ASC, privy_user_id ASC").
		Limit(1).
		Find(ctx)
	if err != nil {
		return models.User{}, err
	} else if len(out) == 0 {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return out[0], nil
}

// GetByReferralWallet implements store.UserRepo.
func (r *gormUserRepo) GetByReferralWallet(ctx context.Context, normalizedWallet string) (models.User, error) {
	out, err := gorm.G[models.User](r.db).
		Where("LOWER(league_wallet_address) = LOWER(?)", normalizedWallet).
		Limit(1).
		Find(ctx)
	if err != nil {
		return models.User{}, err
	}
	if len(out) > 0 {
		return out[0], nil
	}
	user, err := r.GetByWallet(ctx, normalizedWallet)
	if !errors.Is(err, gorm.ErrRecordNotFound) {
		return user, err
	}
	address, err := hex.DecodeString(strings.TrimPrefix(normalizedWallet, "0x"))
	if err != nil {
		return models.User{}, gorm.ErrRecordNotFound
	}
	// A wallet that two users own names no one: a guess would move one user's
	// claim onto the other.
	var owners []models.User
	err = r.db.WithContext(ctx).
		Where("privy_user_id IN (?)", r.db.Model(&models.UserChainWallet{}).Select("user_id").
			Where("family = ? AND address_bytes = ?", uint8(chainidentity.FamilyEVM), address)).
		Limit(2).Find(&owners).Error
	switch {
	case err != nil:
		return models.User{}, err
	case len(owners) == 0:
		return models.User{}, gorm.ErrRecordNotFound
	case len(owners) > 1:
		return models.User{}, fmt.Errorf("wallet %s has more than one owner in user_chain_wallets", normalizedWallet)
	}
	return owners[0], nil
}

// LatestParticipantWallet implements store.UserRepo (issue #222). Returns the
// user's most-recent confirmed league_participants.wallet_address, or "" when
// the user has never confirmed a join.
func (r *gormUserRepo) LatestParticipantWallet(ctx context.Context, userID models.UserID) (string, error) {
	var wallets []string
	err := r.db.WithContext(ctx).
		Model(&models.LeagueParticipant{}).
		Where("user_id = ?", userID).
		Order("joined_at DESC, league_id").
		Limit(1).
		Pluck("wallet_address", &wallets).Error
	if err != nil {
		return "", err
	}
	if len(wallets) == 0 {
		return "", nil
	}
	return wallets[0], nil
}

// ClaimBadgeAtomic implements store.UserRepo.
//
// D-31 / HI-01 fix: read+decide+write all execute inside a single transaction
// holding a SELECT FOR UPDATE lock on the user row, so the caller's
// no-downgrade / threshold check runs against fresh DB state under the lock.
// Sequence:
//  1. BEGIN tx; SELECT ... FOR UPDATE on the user.
//  2. Invoke `decide(locked)` — the caller inspects the LOCKED row's
//     claimed_badge and returns a ClaimDecision (write / no-op / domain error).
//  3. If Write=true, UPDATE claimed_badge + claimed_at, RETURNING the new row.
//     If Write=false + ErrCode=="", commit and return the locked row unchanged
//     (idempotent no-op). If ErrCode!="", roll back via a sentinel error and
//     surface ErrCode through the third return.
//
// Returns (updated, errCode, err):
//   - On domain error: (zero User, errCode, nil).
//   - On transport error: (zero User, "", err) — caller treats as 5xx.
//   - On idempotent no-op: (lockedUser, "", nil).
//   - On success: (updatedUser, "", nil).
func (r *gormUserRepo) ClaimBadgeAtomic(
	ctx context.Context,
	userID models.UserID,
	decide store.ClaimDecider,
	claimedAt time.Time,
) (models.User, string, error) {
	var (
		result   models.User
		errCode  string
		decision store.ClaimDecision
	)
	err := r.db.Transaction(func(tx *gorm.DB) error {
		// 1. Lock the row (D-31).
		var locked models.User
		if err := tx.WithContext(ctx).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("privy_user_id = ?", userID).
			First(&locked).Error; err != nil {
			return err
		}
		// 2. Decide under the lock.
		d, derr := decide(locked)
		if derr != nil {
			return derr
		}
		decision = d
		if d.ErrCode != "" {
			errCode = d.ErrCode
			// Domain error: nothing to write. Return errClaimDomain so the tx
			// rolls back cleanly without writing; we surface errCode via the
			// closed-over variable.
			return errClaimDomain
		}
		if !d.Write {
			// Idempotent no-op: return the locked row unchanged.
			result = locked
			return nil
		}
		// 3. Write claimed_badge + claimed_at within the same tx; return the
		//    updated row via Returning clause.
		updates := badgeClaimUpdates(locked, d, claimedAt)
		return tx.WithContext(ctx).
			Model(&result).
			Clauses(clause.Returning{}).
			Where("privy_user_id = ?", userID).
			Updates(updates).Error
	})
	if err == errClaimDomain {
		// Domain error short-circuits the tx; surface errCode, no transport err.
		return models.User{}, errCode, nil
	}
	if err != nil {
		return models.User{}, "", err
	}
	_ = decision // documented above; kept for clarity / debugger inspection.
	return result, "", nil
}

// ClaimBadgeAtomicWithReferralCode implements store.UserRepo (Phase 2 D-03/D-04).
//
// Mirrors ClaimBadgeAtomic's tri-tuple semantics. Additionally, when the
// decision writes Tier=BadgeTierPro AND the locked row's referral_code is NULL,
// generates and assigns a Crockford-32 code in the SAME transaction (Phase 2 D-03).
//
// Both writes commit together; code-gen failure (ErrCodeGenerationExhausted)
// rolls back the badge claim per Phase 2 D-07.
//
// REF-04 / Phase 2 D-04: writes users.referral_code from UserRepo as a NARROW
// EXCEPTION to Phase 1 D-08 — see the interface doc in store/store.go for
// rationale.
//
// FUTURE PAID-PRO PATH: same hook as ClaimBadgeAtomic — the paid-pro endpoint
// will route through this method when it lands.
func (r *gormUserRepo) ClaimBadgeAtomicWithReferralCode(
	ctx context.Context,
	userID models.UserID,
	decide store.ClaimDecider,
	claimedAt time.Time,
) (models.User, string, error) {
	var (
		result  models.User
		errCode string
	)
	err := r.db.Transaction(func(tx *gorm.DB) error {
		// 1. Lock the row (mirrors ClaimBadgeAtomic).
		var locked models.User
		if err := tx.WithContext(ctx).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("privy_user_id = ?", userID).
			First(&locked).Error; err != nil {
			return err
		}
		// 2. Decide under the lock.
		d, derr := decide(locked)
		if derr != nil {
			return derr
		}
		if d.ErrCode != "" {
			errCode = d.ErrCode
			return errClaimDomain
		}
		if !d.Write {
			// Idempotent no-op: return the locked row unchanged. No code-gen.
			result = locked
			return nil
		}
		// 3. Write claimed_badge + claimed_at in this tx (mirrors ClaimBadgeAtomic).
		updates := badgeClaimUpdates(locked, d, claimedAt)
		if err := tx.WithContext(ctx).
			Model(&result).
			Clauses(clause.Returning{}).
			Where("privy_user_id = ?", userID).
			Updates(updates).Error; err != nil {
			return err
		}
		// 4. If target is Pro AND no code yet, generate+assign in the SAME tx.
		//    Skip otherwise (non-Pro tier or already-assigned code preserved).
		if d.Tier != models.BadgeTierPro || locked.ReferralCode != nil {
			return nil
		}
		// Inner code-gen loop: mirrors gormReferralRepo.GenerateAndAssignCode's
		// retry shape (referral.go:49-81) but bound to `tx` (NOT r.db) so the
		// UPDATE shares this transaction's lifetime (D-03).
		const maxAttempts = 5
		for attempt := 0; attempt < maxAttempts; attempt++ {
			code := referral.GenerateCode()
			res := tx.WithContext(ctx).
				Model(&models.User{}).
				Where("privy_user_id = ? AND referral_code IS NULL", userID).
				Update("referral_code", code)
			if res.Error != nil {
				if store.IsUniqueViolation(res.Error) {
					continue
				}
				return res.Error
			}
			if res.RowsAffected == 0 {
				// Race: another goroutine assigned a code between our SELECT
				// FOR UPDATE and this UPDATE. The lock should prevent this in
				// practice; if it happens, treat as success (code exists).
				return nil
			}
			// Reflect the new code on the returned struct.
			result.ReferralCode = &code
			return nil
		}
		// 5 attempts all collided — abort the badge claim too (Phase 2 D-07).
		return errCodeGenExhausted
	})
	if err == errClaimDomain {
		return models.User{}, errCode, nil
	}
	if err == errCodeGenExhausted {
		return models.User{}, "", store.ErrCodeGenerationExhausted
	}
	if err != nil {
		return models.User{}, "", err
	}
	return result, "", nil
}

// badgeClaimUpdates is the column set both claim writers apply.
func badgeClaimUpdates(locked models.User, d store.ClaimDecision, claimedAt time.Time) map[string]any {
	updates := map[string]any{
		"claimed_badge": d.Tier,
		"claimed_at":    claimedAt,
		"badge_since":   (*time.Time)(nil),
		"updated_at":    gorm.Expr("NOW()"),
	}
	if since := badges.MultiplierSince(locked.BadgeSince, locked.ClaimedAt); d.KeepBadgeSince && locked.ClaimedBadge != nil && since != nil {
		if *locked.ClaimedBadge == d.Tier {
			// The tier does not change, so neither time does.
			delete(updates, "claimed_at")
			delete(updates, "badge_since")
		} else {
			updates["badge_since"] = *since
		}
	}
	// Issue #155: co-write pro_via_dev in the SAME UPDATE when the decider
	// set it (badge-scoped per ME-02/ME-03; nil leaves the column untouched).
	if d.ProViaDev != nil {
		updates["pro_via_dev"] = *d.ProViaDev
	}
	if d.ProViaPurchase != nil {
		updates["pro_via_purchase"] = *d.ProViaPurchase
	}
	return updates
}

// errClaimDomain is a sentinel returned from inside the ClaimBadgeAtomic
// transaction to abort the tx (no write) when the caller's decider returns a
// domain error (e.g. "downgrade_not_allowed"). It is never surfaced to callers
// — the surrounding wrapper translates it to a (zero User, errCode, nil) tuple.
var errClaimDomain = errors.New("claim badge: domain error (handled via errCode)")

// errCodeGenExhausted is a package-private sentinel returned from inside the
// ClaimBadgeAtomicWithReferralCode transaction to abort the tx (no badge, no
// code) when 5 fresh GenerateCode() calls all collide on the UNIQUE constraint.
// The outer wrapper translates it to the public
// store.ErrCodeGenerationExhausted (Phase 2 D-07).
var errCodeGenExhausted = errors.New("claim badge: referral code generation exhausted retries")

// ClearClaimedBadge implements store.UserRepo. Used by /dev/user/remove_pro (D-28).
// Bypasses no-downgrade and earned-tier rules; production endpoints MUST NOT call this.
//
// REF-04: MUST NOT clear referral_code or referrer_user_id. Premium-loss retains
// the code; the referrer link is immutable post-signup per REF-06. The current
// implementation only touches claimed_badge + claimed_at + updated_at — this
// invariant is pinned by an integration test in Plan 02-05 (Phase 2 D-14
// mechanism 2). Future badge-clearing paths (expiration, admin-revoke, paid-pro
// grace-period expiry) MUST add the same comment at their write site (D-15).
func (r *gormUserRepo) ClearClaimedBadge(ctx context.Context, userID models.UserID) (models.User, error) {
	var updated models.User
	err := r.db.WithContext(ctx).
		Model(&updated).
		Clauses(clause.Returning{}).
		Where("privy_user_id = ?", userID).
		Updates(map[string]any{
			"claimed_badge": (*models.BadgeTier)(nil),
			"claimed_at":    (*time.Time)(nil),
			"badge_since":   (*time.Time)(nil),
			// Issue #155: clearing the badge also clears the dev-pro and
			// paid-pro exemptions. Covers dev removePro (HandleDevRemovePro) and
			// the demotion paths (lazy MaybeEmitBadgeTransitions + eager
			// wave-close pass): once a user has no badge, there is no pro to
			// exempt. Badge-scoped per ME-02/ME-03 — only badge-related columns
			// are touched.
			"pro_via_dev":      false,
			"pro_via_purchase": false,
			"updated_at":       gorm.Expr("NOW()"),
		}).Error
	return updated, err
}

// GetClaimedBadgesBulk implements store.UserRepo. Returns a map keyed by
// privy_user_id; users absent from the input or with no row are simply absent
// from the result. Single SELECT.
func (r *gormUserRepo) GetClaimedBadgesBulk(ctx context.Context, userIDs []models.UserID) (map[models.UserID]store.ClaimedBadgeRow, error) {
	out := make(map[models.UserID]store.ClaimedBadgeRow, len(userIDs))
	if len(userIDs) == 0 {
		return out, nil
	}
	var rows []store.ClaimedBadgeRow
	err := r.db.WithContext(ctx).
		Table("users").
		Select("privy_user_id, claimed_badge, claimed_at, badge_since").
		Where("privy_user_id IN ?", userIDs).
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		out[row.PrivyUserID] = row
	}
	return out, nil
}

// GetByPrivyIDs implements store.UserRepo. Returns a map keyed by privy_user_id
// for the supplied ids in a single SELECT; ids with no row are simply absent
// from the result.
func (r *gormUserRepo) GetByPrivyIDs(ctx context.Context, ids []models.UserID) (map[models.UserID]models.User, error) {
	out := make(map[models.UserID]models.User, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	var users []models.User
	if err := r.db.WithContext(ctx).Where("privy_user_id IN ?", ids).Find(&users).Error; err != nil {
		return nil, err
	}
	for _, u := range users {
		out[u.PrivyUserID] = u
	}
	return out, nil
}

// SetLastNotifiedStreak implements store.UserRepo. Writes the value
// unconditionally — MaybeEmitBadgeTransitions only calls this after a delta is
// detected, so a no-change call would be redundant but not incorrect.
func (r *gormUserRepo) SetLastNotifiedStreak(ctx context.Context, userID models.UserID, streak int) error {
	return r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("privy_user_id = ?", userID).
		Update("last_notified_streak", streak).Error
}

// ListEagerDemotionCandidates implements store.UserRepo (issue #155). Returns
// the privy_user_ids of badge-holders eligible for the scheduler's eager
// wave-close demotion pass: claimed_badge IS NOT NULL AND pro_via_dev = FALSE
// AND pro_via_purchase = FALSE. Dev-granted pros (pro_via_dev = TRUE) and
// bought pros (pro_via_purchase = TRUE) are both excluded. The set is small
// (only badge-holders), so a plain SELECT of the id column is sufficient; the
// caller re-evaluates each via MaybeEmitBadgeTransitions.
func (r *gormUserRepo) ListEagerDemotionCandidates(ctx context.Context) ([]models.UserID, error) {
	ids := make([]models.UserID, 0)
	err := r.db.WithContext(ctx).
		Model(&models.User{}).
		Where("claimed_badge IS NOT NULL AND pro_via_dev = FALSE AND pro_via_purchase = FALSE").
		Pluck("privy_user_id", &ids).Error
	if err != nil {
		return nil, err
	}
	return ids, nil
}
