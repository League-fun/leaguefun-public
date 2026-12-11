package kpireport

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/cloudflare"
	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const (
	// Entry fees use cents, but KPI money uses atomic USDC with 6 decimals.
	entryFeeAtomicMultiplier int64 = 10_000

	CoverageReasonBaseTransferIndex   = "Base transfer index"
	CoverageReasonSolanaTransferIndex = "Solana transfer index"
	CoverageReasonWalletSync          = "users created by day end are not wallet-synced"
	CloudflareNotConfiguredReason     = "cloudflare not configured"
	CloudflareNoDataReason            = "cloudflare has no data for day"
	SolanaNotConfiguredReason         = "solana not configured"
)

// botUserIDLike leaves bot players out of every metric (docs/DECISIONS.md,
// 2026-12-03). It is a SQL literal, so it adds no argument to the queries.
const botUserIDLike = "'" + models.BotUserIDLike + "'"

type dayWindow struct {
	start        time.Time
	end          time.Time
	rollingStart time.Time
}

type userMetricValues struct {
	TransactingDAUBase   int64
	TransactingDAUSolana int64
	TransactingDAUTotal  int64
	TransactingMAUBase   int64
	TransactingMAUSolana int64
	TransactingMAUTotal  int64
	ActiveDAU            int64
	ActiveMAU            int64
	NewSignups           int64
	FirstSeenDay         *time.Time
}

type familyMetricValues struct {
	Base   int64
	Solana int64
}

type nullableFamilyMetricValues struct {
	Base   *int64
	Solana *int64
}

func (v familyMetricValues) split() Split {
	return split(v.Base, v.Solana, v.Base+v.Solana)
}

type entryMetricValues struct {
	FreeEntries     familyMetricValues
	PaidEntries     familyMetricValues
	ConversionBps   nullableFamilyMetricValues
	ConversionTotal *int64
	FeeDay          familyMetricValues
	FeeRolling      familyMetricValues
}

type transferMetricValues struct {
	DepositCount     familyMetricValues
	DepositVolume    familyMetricValues
	WithdrawalCount  familyMetricValues
	WithdrawalVolume familyMetricValues
}

type transferCoverage struct {
	BaseReason          string
	SolanaReason        string
	SolanaNotConfigured bool
}

func ComputeDay(ctx context.Context, db *gorm.DB, day time.Time, visits VisitsReader) (Row, map[string]string, error) {
	return ComputeDayForChains(ctx, db, day, visits, true)
}

func ComputeDayForChains(ctx context.Context, db *gorm.DB, day time.Time, visits VisitsReader, solanaConfigured bool) (Row, map[string]string, error) {
	window := newDayWindow(day)
	row := Row{Day: window.start.Format(time.DateOnly)}
	missing := make(map[string]string)

	coverage, walletSyncErrors, err := loadTransferCoverage(ctx, db, window.end, solanaConfigured)
	if err != nil {
		return Row{}, nil, err
	}
	if walletSyncErrors > 0 {
		missing["wallet_sync_errors"] = fmt.Sprintf("%d", walletSyncErrors)
	}
	users, err := loadUserMetrics(ctx, db, window)
	if err != nil {
		return Row{}, nil, err
	}
	entries, err := loadEntryMetrics(ctx, db, window)
	if err != nil {
		return Row{}, nil, err
	}
	proDay, proRolling, err := loadProRevenue(ctx, db, window)
	if err != nil {
		return Row{}, nil, err
	}

	row.NewSignups = int64Pointer(users.NewSignups)
	setEntryAndRevenueMetrics(&row, missing, entries, proDay)
	setUserMetrics(&row, missing, users, entries, proRolling, window, coverage)
	transfers, transferErr := loadTransferMetrics(ctx, db, window)
	if transferErr != nil {
		return Row{}, nil, transferErr
	}
	setTransferMetrics(&row, missing, transfers, coverage)
	setVisits(ctx, &row, missing, visits, window.start)
	return row, missing, nil
}

func newDayWindow(day time.Time) dayWindow {
	utc := day.UTC()
	start := time.Date(utc.Year(), utc.Month(), utc.Day(), 0, 0, 0, 0, time.UTC)
	return dayWindow{start: start, end: start.AddDate(0, 0, 1), rollingStart: start.AddDate(0, 0, -29)}
}

func loadUserMetrics(ctx context.Context, db *gorm.DB, window dayWindow) (userMetricValues, error) {
	var values userMetricValues
	err := db.WithContext(ctx).Raw(`
WITH actions AS (
	SELECT lp.user_id, d.family, lp.joined_at AS occurred_at
	FROM league_participants AS lp
	JOIN leagues AS l ON l.id = lp.league_id
	JOIN chain_deployments AS d ON d.id = l.deployment_id
	WHERE lp.joined_at >= ? AND lp.joined_at < ?
		AND lp.user_id NOT LIKE `+botUserIDLike+`
	UNION ALL
	SELECT pp.user_id, d.family, pp.purchased_at AS occurred_at
	FROM pro_purchases AS pp
	JOIN chain_deployments AS d ON d.id = pp.deployment_id
	WHERE pp.purchased_at >= ? AND pp.purchased_at < ?
	UNION ALL
	SELECT kt.user_id, kt.family, kt.block_time AS occurred_at
	FROM kpi_transfers AS kt
	WHERE kt.block_time >= ? AND kt.block_time < ?
		AND NOT EXISTS (
			SELECT 1 FROM kpi_wallets AS kw
			WHERE kw.family = kt.family AND kw.address = kt.counterparty
		)
), seen_window AS (
	SELECT user_id, day
	FROM user_seen_days
	WHERE day >= ?::date AND day < ?::date
), active_events AS (
	SELECT user_id, (occurred_at AT TIME ZONE 'UTC')::date AS event_day FROM actions
	UNION
	SELECT user_id, day AS event_day FROM seen_window
)
SELECT
	COUNT(DISTINCT user_id) FILTER (WHERE family = ? AND occurred_at >= ?) AS transacting_dau_base,
	COUNT(DISTINCT user_id) FILTER (WHERE family = ? AND occurred_at >= ?) AS transacting_dau_solana,
	COUNT(DISTINCT user_id) FILTER (WHERE occurred_at >= ?) AS transacting_dau_total,
	COUNT(DISTINCT user_id) FILTER (WHERE family = ?) AS transacting_mau_base,
	COUNT(DISTINCT user_id) FILTER (WHERE family = ?) AS transacting_mau_solana,
	COUNT(DISTINCT user_id) AS transacting_mau_total,
	(SELECT COUNT(DISTINCT user_id) FROM active_events WHERE event_day = ?::date) AS active_dau,
	(SELECT COUNT(DISTINCT user_id) FROM active_events) AS active_mau,
	(SELECT COUNT(*) FROM users WHERE created_at >= ? AND created_at < ? AND privy_user_id NOT LIKE `+botUserIDLike+`) AS new_signups,
	(SELECT MIN(day) FROM user_seen_days) AS first_seen_day
FROM actions`,
		window.rollingStart, window.end,
		window.rollingStart, window.end,
		window.rollingStart, window.end,
		window.rollingStart, window.end,
		chainidentity.FamilyEVM, window.start,
		chainidentity.FamilySolana, window.start,
		window.start,
		chainidentity.FamilyEVM, chainidentity.FamilySolana,
		window.start, window.start, window.end,
	).Scan(&values).Error
	if err != nil {
		return userMetricValues{}, fmt.Errorf("compute user metrics: %w", err)
	}
	return values, nil
}

func loadEntryMetrics(ctx context.Context, db *gorm.DB, window dayWindow) (entryMetricValues, error) {
	type row struct {
		Family        int
		FreeEntries   int64
		PaidEntries   int64
		ConversionBps *int64
		FeeDay        int64
		FeeRolling    int64
	}
	var rows []row
	err := db.WithContext(ctx).Raw(`
WITH referral_totals AS (
	SELECT DISTINCT ON (league_id, referee_user_id) league_id, referee_user_id, amount_usdt::bigint AS amount
	FROM referral_credits
	ORDER BY league_id, referee_user_id, created_at, id
), joins AS (
	SELECT lp.user_id, lp.joined_at, l.entry_fee, l.cancelled_at, d.family,
		COALESCE(rt.amount, 0) AS referral_amount
	FROM league_participants AS lp
	JOIN leagues AS l ON l.id = lp.league_id
	JOIN chain_deployments AS d ON d.id = l.deployment_id
	LEFT JOIN referral_totals AS rt ON rt.league_id = lp.league_id AND rt.referee_user_id = lp.user_id
	WHERE lp.joined_at < ? AND lp.user_id NOT LIKE `+botUserIDLike+`
), user_family_conversion AS (
	SELECT user_id, family,
		BOOL_OR(entry_fee = 0) AS joined_free,
		BOOL_OR(entry_fee > 0) AS joined_paid
	FROM joins
	GROUP BY user_id, family
), user_total_conversion AS (
	SELECT user_id,
		BOOL_OR(joined_free) AS joined_free,
		BOOL_OR(joined_paid) AS joined_paid
	FROM user_family_conversion
	GROUP BY user_id
), conversion AS (
	SELECT family,
		COUNT(*) FILTER (WHERE joined_free AND joined_paid) * 10000 /
			NULLIF(COUNT(*) FILTER (WHERE joined_free), 0) AS conversion_bps
	FROM (
		-- Chain splits require the free and paid joins on the same chain.
		SELECT family, user_id, joined_free, joined_paid FROM user_family_conversion
		UNION ALL
		SELECT 0, user_id, joined_free, joined_paid FROM user_total_conversion
	) AS user_conversion
	GROUP BY family
), scopes(family) AS (VALUES (0), (?), (?))
SELECT s.family,
	COUNT(*) FILTER (WHERE j.joined_at >= ? AND j.entry_fee = 0) AS free_entries,
	COUNT(*) FILTER (WHERE j.joined_at >= ? AND j.entry_fee > 0) AS paid_entries,
	c.conversion_bps,
	COALESCE(SUM(CASE WHEN j.entry_fee > 0 AND j.joined_at >= ? THEN
		CASE WHEN j.cancelled_at IS NOT NULL THEN 0
			ELSE (j.entry_fee::bigint * ? * ? / 10000) - j.referral_amount END
		ELSE 0 END), 0)::bigint AS fee_day,
	COALESCE(SUM(CASE WHEN j.entry_fee > 0 AND j.joined_at >= ? THEN
		CASE WHEN j.cancelled_at IS NOT NULL THEN 0
			ELSE (j.entry_fee::bigint * ? * ? / 10000) - j.referral_amount END
		ELSE 0 END), 0)::bigint AS fee_rolling
FROM scopes AS s
LEFT JOIN joins AS j ON s.family = 0 OR j.family = s.family
LEFT JOIN conversion AS c ON c.family = s.family
GROUP BY s.family, c.conversion_bps
ORDER BY s.family`,
		window.end, chainidentity.FamilyEVM, chainidentity.FamilySolana,
		window.start, window.start,
		window.start, entryFeeAtomicMultiplier, distribution.OwnerFeeBps,
		window.rollingStart, entryFeeAtomicMultiplier, distribution.OwnerFeeBps,
	).Scan(&rows).Error
	if err != nil {
		return entryMetricValues{}, fmt.Errorf("compute entry metrics: %w", err)
	}
	var values entryMetricValues
	for _, metric := range rows {
		if metric.Family == 0 {
			values.ConversionTotal = metric.ConversionBps
			continue
		}
		assignEntryFamily(&values, metric.Family, metric.FreeEntries, metric.PaidEntries, metric.ConversionBps, metric.FeeDay, metric.FeeRolling)
	}
	return values, nil
}

func assignEntryFamily(values *entryMetricValues, family int, free, paid int64, conversion *int64, feeDay, feeRolling int64) {
	if family == int(chainidentity.FamilyEVM) {
		values.FreeEntries.Base = free
		values.PaidEntries.Base = paid
		values.ConversionBps.Base = conversion
		values.FeeDay.Base = feeDay
		values.FeeRolling.Base = feeRolling
		return
	}
	if family == int(chainidentity.FamilySolana) {
		values.FreeEntries.Solana = free
		values.PaidEntries.Solana = paid
		values.ConversionBps.Solana = conversion
		values.FeeDay.Solana = feeDay
		values.FeeRolling.Solana = feeRolling
	}
}

func loadProRevenue(ctx context.Context, db *gorm.DB, window dayWindow) (familyMetricValues, familyMetricValues, error) {
	type row struct {
		Family  int
		Day     int64
		Rolling int64
	}
	var rows []row
	err := db.WithContext(ctx).Raw(`
SELECT d.family,
	COALESCE(SUM(pp.amount) FILTER (WHERE pp.purchased_at >= ?), 0)::bigint AS day,
	COALESCE(SUM(pp.amount), 0)::bigint AS rolling
FROM pro_purchases AS pp
JOIN chain_deployments AS d ON d.id = pp.deployment_id
WHERE pp.purchased_at >= ? AND pp.purchased_at < ?
GROUP BY 1`,
		window.start, window.rollingStart, window.end,
	).Scan(&rows).Error
	if err != nil {
		return familyMetricValues{}, familyMetricValues{}, fmt.Errorf("compute PRO revenue: %w", err)
	}
	var dayValues, rollingValues familyMetricValues
	for _, metric := range rows {
		assignFamilyValue(&dayValues, metric.Family, metric.Day)
		assignFamilyValue(&rollingValues, metric.Family, metric.Rolling)
	}
	return dayValues, rollingValues, nil
}

func loadTransferMetrics(ctx context.Context, db *gorm.DB, window dayWindow) (transferMetricValues, error) {
	type row struct {
		Family           int
		DepositCount     int64
		DepositVolume    int64
		WithdrawalCount  int64
		WithdrawalVolume int64
	}
	var rows []row
	err := db.WithContext(ctx).Raw(`
SELECT family,
	COUNT(*) FILTER (WHERE direction = 'deposit') AS deposit_count,
	COALESCE(SUM(amount) FILTER (WHERE direction = 'deposit'), 0)::bigint AS deposit_volume,
	COUNT(*) FILTER (WHERE direction = 'withdrawal') AS withdrawal_count,
	COALESCE(SUM(amount) FILTER (WHERE direction = 'withdrawal'), 0)::bigint AS withdrawal_volume
FROM kpi_transfers AS kt
WHERE block_time >= ? AND block_time < ?
	AND NOT EXISTS (
		SELECT 1 FROM kpi_wallets AS kw
		WHERE kw.family = kt.family AND kw.address = kt.counterparty
	)
GROUP BY family`, window.start, window.end).Scan(&rows).Error
	if err != nil {
		return transferMetricValues{}, fmt.Errorf("compute transfer metrics: %w", err)
	}
	var values transferMetricValues
	for _, metric := range rows {
		assignFamilyValue(&values.DepositCount, metric.Family, metric.DepositCount)
		assignFamilyValue(&values.DepositVolume, metric.Family, metric.DepositVolume)
		assignFamilyValue(&values.WithdrawalCount, metric.Family, metric.WithdrawalCount)
		assignFamilyValue(&values.WithdrawalVolume, metric.Family, metric.WithdrawalVolume)
	}
	return values, nil
}

func assignFamilyValue(values *familyMetricValues, family int, value int64) {
	if family == int(chainidentity.FamilyEVM) {
		values.Base = value
	}
	if family == int(chainidentity.FamilySolana) {
		values.Solana = value
	}
}

func loadTransferCoverage(ctx context.Context, db *gorm.DB, dayEnd time.Time, solanaConfigured bool) (transferCoverage, int64, error) {
	var coverage struct {
		BaseCursor       *string
		SolanaCursor     *string
		Unsynced         int64
		WalletSyncErrors int64
	}
	err := db.WithContext(ctx).Raw(`
WITH wallet_coverage AS (
	SELECT
		COUNT(*) FILTER (
			WHERE s.user_id IS NULL OR (s.error <> '' AND u.created_at >= ?)
		) AS unsynced,
		COUNT(*) FILTER (
			WHERE s.error <> '' AND u.created_at < ?
		) AS wallet_sync_errors
	FROM users AS u
	LEFT JOIN kpi_wallet_sync AS s ON s.user_id = u.privy_user_id
	WHERE u.created_at < ? AND u.privy_user_id NOT LIKE `+botUserIDLike+`
)
SELECT
	(SELECT value FROM kpi_cursors WHERE key = 'base:indexed_through') AS base_cursor,
	(SELECT value FROM kpi_cursors WHERE key = 'solana:indexed_through') AS solana_cursor,
	unsynced,
	wallet_sync_errors
FROM wallet_coverage`, dayEnd.AddDate(0, 0, -7), dayEnd.AddDate(0, 0, -7), dayEnd).Scan(&coverage).Error
	if err != nil {
		return transferCoverage{}, 0, fmt.Errorf("check transfer coverage: %w", err)
	}
	baseReason, err := cursorCoverageReason(CoverageReasonBaseTransferIndex, coverage.BaseCursor, dayEnd)
	if err != nil {
		return transferCoverage{}, 0, err
	}
	solanaReason := ""
	if solanaConfigured {
		solanaReason, err = cursorCoverageReason(CoverageReasonSolanaTransferIndex, coverage.SolanaCursor, dayEnd)
		if err != nil {
			return transferCoverage{}, 0, err
		}
	}
	if coverage.Unsynced > 0 {
		walletReason := fmt.Sprintf("%d %s", coverage.Unsynced, CoverageReasonWalletSync)
		baseReason = joinReasons(baseReason, walletReason)
		solanaReason = joinReasons(solanaReason, walletReason)
	}
	return transferCoverage{
		BaseReason: baseReason, SolanaReason: solanaReason, SolanaNotConfigured: !solanaConfigured,
	}, coverage.WalletSyncErrors, nil
}

func cursorCoverageReason(name string, value *string, dayEnd time.Time) (string, error) {
	if value == nil {
		return name + " has no indexed-through cursor", nil
	}
	indexedThrough, err := time.Parse(time.RFC3339, *value)
	if err != nil {
		return "", fmt.Errorf("parse %s cursor %q: %w", name, *value, err)
	}
	if indexedThrough.Before(dayEnd) {
		return fmt.Sprintf("%s covers through %s", name, indexedThrough.UTC().Format(time.RFC3339)), nil
	}
	return "", nil
}

func setEntryAndRevenueMetrics(row *Row, missing map[string]string, entries entryMetricValues, proDay familyMetricValues) {
	row.FreeEntries = entries.FreeEntries.split()
	row.PaidEntries = entries.PaidEntries.split()
	row.FreeToPaidConversionBps = Split{
		Base: entries.ConversionBps.Base, Solana: entries.ConversionBps.Solana, Total: entries.ConversionTotal,
	}
	if hasMissingValue(row.FreeToPaidConversionBps) {
		missing["free_to_paid_conversion_bps"] = "no free players in one or more splits"
	}
	row.ProtocolFeeRevenue = entries.FeeDay.split()
	row.ProRevenue = proDay.split()
	row.TotalRevenue = addFamilyValues(entries.FeeDay, proDay).split()
}

func setUserMetrics(row *Row, missing map[string]string, users userMetricValues, entries entryMetricValues, proRolling familyMetricValues, window dayWindow, coverage transferCoverage) {
	row.TransactingDAU = coveredSplit(users.TransactingDAUBase, users.TransactingDAUSolana, users.TransactingDAUTotal, coverage)
	row.TransactingMAU = coveredSplit(users.TransactingMAUBase, users.TransactingMAUSolana, users.TransactingMAUTotal, coverage)
	rollingRevenue := addFamilyValues(entries.FeeRolling, proRolling)
	row.RevenuePerTransactingUser = Split{
		Base:   coveredValue(perUser(rollingRevenue.Base, users.TransactingMAUBase), coverage.BaseReason),
		Solana: coveredValue(perUser(rollingRevenue.Solana, users.TransactingMAUSolana), coverage.SolanaReason),
		Total:  coveredTotal(perUser(rollingRevenue.Base+rollingRevenue.Solana, users.TransactingMAUTotal), coverage),
	}
	coverageReason := joinReasons(coverage.BaseReason, coverage.SolanaReason)
	if coverageReason != "" {
		markUserMetricsMissing(missing, coverageReason)
	}
	if hasMissingValue(row.RevenuePerTransactingUser) {
		if missing["revenue_per_transacting_user"] == "" {
			missing["revenue_per_transacting_user"] = "no transacting users in one or more 30-day splits"
		}
	}
	if coverageReason != "" {
		return
	}
	setActiveMetrics(row, missing, users, window)
}

func setActiveMetrics(row *Row, missing map[string]string, users userMetricValues, window dayWindow) {
	if users.FirstSeenDay == nil || !window.start.After(*users.FirstSeenDay) {
		missing["active_dau"] = "seen data is not available for day"
	} else {
		row.ActiveDAU = int64Pointer(users.ActiveDAU)
	}
	if users.FirstSeenDay == nil || !window.rollingStart.After(*users.FirstSeenDay) {
		missing["active_mau"] = "30 days of seen data are not available"
	} else {
		row.ActiveMAU = int64Pointer(users.ActiveMAU)
	}
}

func setTransferMetrics(row *Row, missing map[string]string, values transferMetricValues, coverage transferCoverage) {
	row.DepositCount = coveredTransferSplit(values.DepositCount, coverage)
	row.DepositVolume = coveredTransferSplit(values.DepositVolume, coverage)
	row.WithdrawalCount = coveredTransferSplit(values.WithdrawalCount, coverage)
	row.WithdrawalVolume = coveredTransferSplit(values.WithdrawalVolume, coverage)
	net := familyMetricValues{
		Base:   values.DepositVolume.Base - values.WithdrawalVolume.Base,
		Solana: values.DepositVolume.Solana - values.WithdrawalVolume.Solana,
	}
	row.NetDeposits = coveredTransferSplit(net, coverage)
	reason := joinReasons(coverage.BaseReason, coverage.SolanaReason)
	if coverage.SolanaNotConfigured {
		reason = joinReasons(reason, SolanaNotConfiguredReason)
	}
	if reason != "" {
		markTransferMetricsMissing(missing, reason)
	}
}

func coveredSplit(base, solana, total int64, coverage transferCoverage) Split {
	return Split{
		Base:   coveredValue(int64Pointer(base), coverage.BaseReason),
		Solana: coveredValue(int64Pointer(solana), coverage.SolanaReason),
		Total:  coveredTotal(int64Pointer(total), coverage),
	}
}

func coveredTransferSplit(values familyMetricValues, coverage transferCoverage) Split {
	solanaReason := coverage.SolanaReason
	total := values.Base + values.Solana
	if coverage.SolanaNotConfigured {
		solanaReason = SolanaNotConfiguredReason
		total = values.Base
	}
	return Split{
		Base:   coveredValue(int64Pointer(values.Base), coverage.BaseReason),
		Solana: coveredValue(int64Pointer(values.Solana), solanaReason),
		Total:  coveredTotal(int64Pointer(total), coverage),
	}
}

func coveredValue(value *int64, reason string) *int64 {
	if reason != "" {
		return nil
	}
	return value
}

func coveredTotal(value *int64, coverage transferCoverage) *int64 {
	if coverage.BaseReason != "" || coverage.SolanaReason != "" {
		return nil
	}
	return value
}

func joinReasons(values ...string) string {
	var reasons []string
	for _, value := range values {
		if value != "" && !slices.Contains(reasons, value) {
			reasons = append(reasons, value)
		}
	}
	return strings.Join(reasons, "; ")
}

func markUserMetricsMissing(missing map[string]string, reason string) {
	for _, name := range []string{"transacting_dau", "transacting_mau", "revenue_per_transacting_user", "active_dau", "active_mau"} {
		missing[name] = reason
	}
}

func markTransferMetricsMissing(missing map[string]string, reason string) {
	for _, name := range []string{"deposit_count", "deposit_volume", "withdrawal_count", "withdrawal_volume", "net_deposits"} {
		missing[name] = reason
	}
}

func setVisits(ctx context.Context, row *Row, missing map[string]string, reader VisitsReader, day time.Time) {
	if reader == nil || !reader.Configured() {
		missing["visits"] = CloudflareNotConfiguredReason
		return
	}
	visits, err := reader.DailyVisits(ctx, day)
	if err != nil {
		if errors.Is(err, cloudflare.ErrNoData) {
			missing["visits"] = CloudflareNoDataReason
		} else {
			missing["visits"] = err.Error()
		}
		return
	}
	row.PageViews = int64Pointer(visits.PageViews)
	row.Visits = int64Pointer(visits.Visits)
	row.VisitsSource = visits.Source
}

func addFamilyValues(left, right familyMetricValues) familyMetricValues {
	return familyMetricValues{Base: left.Base + right.Base, Solana: left.Solana + right.Solana}
}

func perUser(revenue, users int64) *int64 {
	if users == 0 {
		return nil
	}
	return int64Pointer(revenue / users)
}

func hasMissingValue(values Split) bool {
	return values.Base == nil || values.Solana == nil || values.Total == nil
}

func split(base, solana, total int64) Split {
	return Split{Base: int64Pointer(base), Solana: int64Pointer(solana), Total: int64Pointer(total)}
}

func int64Pointer(value int64) *int64 { return &value }
