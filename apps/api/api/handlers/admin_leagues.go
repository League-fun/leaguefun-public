package handlers

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

const (
	adminLeaguesDefaultLimit = 50
	adminLeaguesMaxLimit     = 200
)

// adminLeagueRow is one confirmed league on the admin surface. It is a local
// response struct with explicit json tags, never a serialized models.League, so
// a column added to the model cannot reach the wire without a decision here.
//
// Unlike the public LeagueResponse this row does not redact entry_code: the
// admin gate is the access control, and an operator checking a stuck private
// league needs the code the player was given.
type adminLeagueRow struct {
	ID         models.LeagueID `json:"id"`
	Name       string          `json:"name"`
	LeagueType string          `json:"league_type"`
	EntryCode  *string         `json:"entry_code"`
	// EntryFee is payment-token minor units (2-decimal cents scale — see
	// models.League.EntryFee); the decimal companion divides by 100.
	EntryFee        uint   `json:"entry_fee"`
	EntryFeeDecimal string `json:"entry_fee_decimal"`
	// PrizePool is the token's atomic units (models.League.PrizePool); the
	// decimal companion applies app.TokenDecimals.
	PrizePool        string `json:"prize_pool"`
	PrizePoolDecimal string `json:"prize_pool_decimal"`
	// SponsorAmountUSDT shares EntryFee's cents scale. "USDT" is historical; see
	// the canonical note on models.LeagueReward.AmountUSDT.
	SponsorAmountUSDT        uint   `json:"sponsor_amount_usdt"`
	SponsorAmountUSDTDecimal string `json:"sponsor_amount_usdt_decimal"`
	// SponsorRequestedUSDT is what the schedule ASKED for, in the same scale.
	// Applied is what the treasury could cover, so requested > applied is a
	// league that opened advertising a prize pool the chain never got.
	//
	// It is a field on the league rather than its own page: any league can be
	// topped up after it starts, so the shortfall is a state of THIS league,
	// not a separate subject (owner, 2026-09-11).
	SponsorRequestedUSDT        uint   `json:"sponsor_requested_usdt"`
	SponsorRequestedUSDTDecimal string `json:"sponsor_requested_usdt_decimal"`
	// SponsorSettledAt is when a non-zero seed actually landed. NULL beside a
	// non-zero request is the alertable state.
	SponsorSettledAt *time.Time `json:"sponsor_settled_at"`
	// SponsorShortfall is requested minus applied: 0 when the league got what
	// it asked for, which includes every league that asked for nothing.
	SponsorShortfall        uint       `json:"sponsor_shortfall"`
	SponsorShortfallDecimal string     `json:"sponsor_shortfall_decimal"`
	EnrollmentStart         time.Time  `json:"enrollment_start"`
	EnrollmentEnd           time.Time  `json:"enrollment_end"`
	StartTime               time.Time  `json:"start_time"`
	EndTime                 time.Time  `json:"end_time"`
	ContractLeagueID        *uint64    `json:"contract_league_id"`
	WaveID                  *uuid.UUID `json:"wave_id"`
	ParticipantCount        int        `json:"participant_count"`
	// Hidden is the operator's own switch, so the panel can show the state it
	// is about to change. Display only: it never reaches scoring, resolution,
	// distribution or a claim.
	Hidden bool `json:"hidden"`
	// Chain is the CAIP-2 chain key and ChainName its display name.
	Chain        string                `json:"chain"`
	ChainName    string                `json:"chain_name"`
	DeploymentID string                `json:"deployment_id"`
	DiscordGate  *adminDiscordGateView `json:"discord_gate"`
	Unlisted     bool                  `json:"unlisted"`
	MinXP        int                   `json:"min_xp"`
}

// adminPendingLeagueRow is one pending_leagues row: the voucher is issued but
// the league is not yet confirmed on-chain. A stuck league sits here, which is
// why the list endpoint always carries them.
type adminPendingLeagueRow struct {
	ID              models.LeagueID       `json:"id"`
	Name            string                `json:"name"`
	LeagueType      string                `json:"league_type"`
	EntryCode       *string               `json:"entry_code"`
	EntryFee        uint                  `json:"entry_fee"`
	EntryFeeDecimal string                `json:"entry_fee_decimal"`
	EnrollmentStart time.Time             `json:"enrollment_start"`
	EnrollmentEnd   time.Time             `json:"enrollment_end"`
	StartTime       time.Time             `json:"start_time"`
	EndTime         time.Time             `json:"end_time"`
	CreatedAt       time.Time             `json:"created_at"`
	WaveID          *uuid.UUID            `json:"wave_id"`
	Chain           *string               `json:"chain"`
	ChainName       *string               `json:"chain_name"`
	DeploymentID    *string               `json:"deployment_id"`
	DiscordGate     *adminDiscordGateView `json:"discord_gate"`
	Unlisted        bool                  `json:"unlisted"`
	MinXP           int                   `json:"min_xp"`
}

// adminLeaguesResponse is GET /admin/leagues's body. Total counts every
// confirmed league matching the filter, not the page, so the client can
// paginate. PendingLeagues always carries the full pending set whatever
// limit/offset say: the TTL sweep bounds it, and a partial view of what is
// stuck would defeat its purpose.
type adminLeaguesResponse struct {
	Total          int                     `json:"total"`
	Leagues        []adminLeagueRow        `json:"leagues"`
	PendingLeagues []adminPendingLeagueRow `json:"pending_leagues"`
}

// parseAdminPagination validates ?limit in [1, 200] (default 50) and ?offset
// >= 0 (default 0). It writes the 400 itself, so callers must return when ok
// is false.
func parseAdminPagination(c *gin.Context) (limit, offset int, ok bool) {
	limit = adminLeaguesDefaultLimit
	if v := c.Query("limit"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 1 || parsed > adminLeaguesMaxLimit {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid limit"})
			return 0, 0, false
		}
		limit = parsed
	}
	if v := c.Query("offset"); v != "" {
		parsed, err := strconv.Atoi(v)
		if err != nil || parsed < 0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid offset"})
			return 0, 0, false
		}
		offset = parsed
	}
	return limit, offset, true
}

func (app *App) buildAdminLeagueRow(league models.League, participantCount int) adminLeagueRow {
	chain := app.chainFieldsOf(league.DeploymentID)
	return adminLeagueRow{
		Chain:                    chain.Chain,
		ChainName:                chain.ChainName,
		DeploymentID:             chain.DeploymentID,
		ID:                       league.ID,
		Name:                     league.Name,
		LeagueType:               league.LeagueType,
		EntryCode:                league.EntryCode,
		EntryFee:                 league.EntryFee,
		EntryFeeDecimal:          formatAtomicAsDecimal(strconv.FormatUint(uint64(league.EntryFee), 10), 2),
		PrizePool:                league.PrizePool,
		PrizePoolDecimal:         formatAtomicAsDecimal(league.PrizePool, app.TokenDecimals),
		SponsorAmountUSDT:        league.SponsorAmountUSDT,
		SponsorAmountUSDTDecimal: formatAtomicAsDecimal(strconv.FormatUint(uint64(league.SponsorAmountUSDT), 10), 2),
		SponsorRequestedUSDT:     league.SponsorRequestedUSDT,
		SponsorRequestedUSDTDecimal: formatAtomicAsDecimal(
			strconv.FormatUint(uint64(league.SponsorRequestedUSDT), 10), 2),
		SponsorSettledAt:        league.SponsorSettledAt,
		SponsorShortfall:        sponsorShortfall(league),
		SponsorShortfallDecimal: formatAtomicAsDecimal(strconv.FormatUint(uint64(sponsorShortfall(league)), 10), 2),
		EnrollmentStart:         league.EnrollmentStart,
		EnrollmentEnd:           league.EnrollmentEnd,
		StartTime:               league.StartTime,
		EndTime:                 league.EndTime,
		ContractLeagueID:        league.ContractLeagueID,
		WaveID:                  league.WaveID,
		ParticipantCount:        participantCount,
		Hidden:                  league.Hidden,
		DiscordGate:             discordGateAdminView(league.DiscordGuildID, league.DiscordGuildName, league.DiscordChannelID, league.DiscordInviteURL, league.DiscordRoleIDs, league.DiscordRoleNames),
		Unlisted:                league.Unlisted,
		MinXP:                   league.MinXP,
	}
}

// HandleAdminListLeagues implements GET /admin/leagues, the read-only league
// overview (see docs/DECISIONS.md, "Read-only admin league views").
//
// The /admin group gate (mw.RequireAdmin) is the single source of truth for
// access, so no per-handler check exists.
//
// The store call passes a nil viewer, which is LeagueRepo's trusted-internal
// path and bypasses the visibility predicate. Player-facing reads must resolve
// a viewer so private leagues cannot leak; on this surface seeing private
// leagues is the requirement, and the admin gate is the access control.
//
// Query params:
//   - limit  in [1, 200], default 50
//   - offset >= 0, default 0
//   - enrollment_status — optional, same closed set as the public GET /leagues
//     (store.ValidEnrollmentStatus)
//   - league_type — optional, "scheduled" | "custom"
//   - chain — optional, a CAIP-2 chain key from GET /admin/deployments
//   - deployment_id — optional, a registered deployment
//
// The chain filter runs in SQL, through the league's deployment.
//
// Pagination slices in the handler after one unfiltered List. The leagues table
// grows by roughly 50 to 150 waves a year plus customs, so the full scan is
// small and reusing LeagueRepo.List adds no new SQL.
//
// Responses:
//
//	200 — { total, leagues, pending_leagues }
//	400 — invalid pagination or filter params
func (app *App) HandleAdminListLeagues(c *gin.Context) {
	limit, offset, ok := parseAdminPagination(c)
	if !ok {
		return
	}

	var filter store.LeagueFilter
	enrollmentStatus := c.Query("enrollment_status")
	if !store.ValidEnrollmentStatus(enrollmentStatus) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid enrollment_status"})
		return
	}
	filter.EnrollmentStatus = store.EnrollmentStatus(enrollmentStatus)

	switch leagueType := c.Query("league_type"); leagueType {
	case "scheduled", "custom", "":
		filter.LeagueType = leagueType
	default:
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid league_type"})
		return
	}

	// Searched in the database, not in the page. The list is paginated, so a
	// client-side filter would search the 50 rows it happens to hold and report
	// "no results" for a league that exists.
	filter.Name = strings.TrimSpace(c.Query("q"))

	chain, err := app.adminChainFilter(c.Request.Context(), c.Query("chain"), c.Query("deployment_id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	filter.Chain = chain

	leagues, err := app.store.League().List(c.Request.Context(), filter, nil)
	if err != nil {
		c.Error(err)
		return
	}

	// LeagueRepo.List carries no ORDER BY, so sort newest start first with an id
	// tiebreak to keep limit/offset pages stable between requests.
	sort.Slice(leagues, func(i, j int) bool {
		if !leagues[i].StartTime.Equal(leagues[j].StartTime) {
			return leagues[i].StartTime.After(leagues[j].StartTime)
		}
		return leagues[i].ID.String() < leagues[j].ID.String()
	})

	total := len(leagues)
	page := leagues[min(offset, total):min(offset+limit, total)]

	pageIDs := make([]models.LeagueID, len(page))
	for i, l := range page {
		pageIDs[i] = l.ID
	}
	counts, err := app.store.LeagueParticipant().CountBulkByLeagues(c.Request.Context(), pageIDs)
	if err != nil {
		c.Error(err)
		return
	}

	rows := make([]adminLeagueRow, 0, len(page))
	for i, l := range page {
		rows = append(rows, app.buildAdminLeagueRow(l, counts[i]))
	}

	pending, err := app.store.PendingLeague().List(c.Request.Context())
	if err != nil {
		c.Error(err)
		return
	}
	pendingRows := make([]adminPendingLeagueRow, 0, len(pending))
	for _, p := range pending {
		var chain chainFields
		if p.DeploymentID != nil {
			chain = app.chainFieldsOf(*p.DeploymentID)
		}
		pendingRows = append(pendingRows, adminPendingLeagueRow{
			Chain:           optionalText(chain.Chain),
			ChainName:       optionalText(chain.ChainName),
			DeploymentID:    optionalText(chain.DeploymentID),
			ID:              p.ID,
			Name:            p.Name,
			LeagueType:      p.LeagueType,
			EntryCode:       p.EntryCode,
			EntryFee:        p.EntryFee,
			EntryFeeDecimal: formatAtomicAsDecimal(strconv.FormatUint(uint64(p.EntryFee), 10), 2),
			EnrollmentStart: p.EnrollmentStart,
			EnrollmentEnd:   p.EnrollmentEnd,
			StartTime:       p.StartTime,
			EndTime:         p.EndTime,
			CreatedAt:       p.CreatedAt,
			WaveID:          p.WaveID,
			DiscordGate:     discordGateAdminView(p.DiscordGuildID, p.DiscordGuildName, p.DiscordChannelID, p.DiscordInviteURL, p.DiscordRoleIDs, p.DiscordRoleNames),
			Unlisted:        p.Unlisted,
			MinXP:           p.MinXP,
		})
	}

	c.JSON(http.StatusOK, adminLeaguesResponse{
		Total:          total,
		Leagues:        rows,
		PendingLeagues: pendingRows,
	})
}

// adminParticipantRow is one league_participants row plus the username resolved
// from users. This surface links username to wallet address, which is wider
// than admin_wallets.go's minimum. That is a product decision, not drift: see
// docs/DECISIONS.md, "Read-only admin league views". It stays behind the same
// admin gate as every other /admin read.
type adminParticipantRow struct {
	UserID        models.UserID `json:"user_id"`
	Username      string        `json:"username"`
	WalletAddress string        `json:"wallet_address"`
	Captain       models.CoinID `json:"captain"`
	Players       []string      `json:"players"`
	// The full set, reserves included: the admin gate allows it, and every
	// player-facing surface filters to the starters.
	ShortCoins []models.CoinID `json:"short_coins"`
	JoinedAt   time.Time       `json:"joined_at"`
	// IsBot marks a bot player (docs/DECISIONS.md, 2026-12-03). Only the
	// admin panel names bots.
	IsBot bool `json:"is_bot"`
}

// adminLeaderboardRow is one league_leaderboards row (written at finalization;
// empty until the league is scored).
type adminLeaderboardRow struct {
	Rank          int           `json:"rank"`
	UserID        models.UserID `json:"user_id"`
	Username      string        `json:"username"`
	WalletAddress string        `json:"wallet_address"`
	TotalPoints   float32       `json:"total_points"`
	LpEarned      float64       `json:"lp_earned"`
}

// adminRewardRow is one league_rewards row: who won, and whether they were
// paid. Rank comes from the winner's league_leaderboards row and is nil when
// that row is missing, which is itself a data-integrity signal worth seeing.
type adminRewardRow struct {
	Rank          *int          `json:"rank"`
	UserID        models.UserID `json:"user_id"`
	Username      string        `json:"username"`
	WalletAddress string        `json:"wallet_address"`
	AmountBps     int           `json:"amount_bps"`
	// Amount is atomic token units (league_rewards.amount_usdt). "USDT" is
	// historical; see models.LeagueReward.AmountUSDT.
	Amount        string     `json:"amount"`
	AmountDecimal string     `json:"amount_decimal"`
	Claimed       bool       `json:"claimed"`
	ClaimedAt     *time.Time `json:"claimed_at"`
	ClaimedTxHash *string    `json:"claimed_tx_hash"`
	// Kind is "prize" or "refund" for a row of a settlement list, and empty for a
	// league_rewards row.
	Kind string `json:"kind,omitempty"`
}

type adminMatchParticipant struct {
	UserID   models.UserID `json:"user_id"`
	Username string        `json:"username"`
	Score    *float64      `json:"score"`
	Points   *float32      `json:"points"`
}
type adminMatchRow struct {
	ID             uuid.UUID               `json:"id"`
	RoundNumber    int                     `json:"round_number"`
	MatchTime      time.Time               `json:"match_time"`
	IsAutomaticWin *bool                   `json:"is_automatic_win"`
	Participants   []adminMatchParticipant `json:"participants"`
}

type adminLeagueDetailResponse struct {
	Matches      []adminMatchRow       `json:"matches"`
	League       adminLeagueRow        `json:"league"`
	Participants []adminParticipantRow `json:"participants"`
	Leaderboard  []adminLeaderboardRow `json:"leaderboard"`
	Rewards      []adminRewardRow      `json:"rewards"`
}

// HandleAdminGetLeague implements GET /admin/leagues/:league_id, the drill-down
// behind HandleAdminListLeagues: the league row plus its full roster, its
// finalized leaderboard, and its rewards with claim state.
//
// It uses the same nil-viewer visibility bypass and the same group-gate auth
// contract as the list handler.
//
// Responses:
//
//	200 — { league, participants, leaderboard, rewards }; arrays are always
//	      [], never null, so an unfinalized league has an empty leaderboard
//	400 — malformed league id
//	404 — no such league
func (app *App) HandleAdminGetLeague(c *gin.Context) {
	leagueID, ok := parseLeagueID(c)
	if !ok {
		return
	}

	league, err := app.store.League().GetByID(c.Request.Context(), models.LeagueID(leagueID), nil)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
			return
		}
		c.Error(err)
		return
	}

	participants, err := app.store.LeagueParticipant().ListByLeague(c.Request.Context(), league.ID)
	if err != nil {
		c.Error(err)
		return
	}
	leaderboard, err := app.store.Leaderboard().GetByLeagueID(c.Request.Context(), league.ID)
	if err != nil {
		c.Error(err)
		return
	}
	rewards, err := app.store.Reward().GetByLeagueID(c.Request.Context(), league.ID)
	if err != nil {
		c.Error(err)
		return
	}

	matches, matchParticipants, err := app.store.Match().ListByLeague(c.Request.Context(), league.ID)
	if err != nil {
		c.Error(err)
		return
	}
	usernames, err := app.adminResolveUsernames(c, participants, leaderboard, rewards, matchParticipants)
	if err != nil {
		c.Error(err)
		return
	}

	participantRows := make([]adminParticipantRow, 0, len(participants))
	for _, p := range participants {
		participantRows = append(participantRows, adminParticipantRow{
			UserID:        p.UserID,
			Username:      usernames[p.UserID],
			WalletAddress: wallet.Checksum(p.WalletAddress),
			Captain:       p.Captain,
			Players:       p.Players,
			ShortCoins:    coinsOrEmpty(models.NormalizeShortCoins(p.ShortCoins)),
			JoinedAt:      p.JoinedAt,
			IsBot:         models.IsBotUserID(p.UserID),
		})
	}

	rankByUser := make(map[models.UserID]int, len(leaderboard))
	leaderboardRows := make([]adminLeaderboardRow, 0, len(leaderboard))
	for _, row := range leaderboard {
		rankByUser[row.UserID] = row.Rank
		leaderboardRows = append(leaderboardRows, adminLeaderboardRow{
			Rank:          row.Rank,
			UserID:        row.UserID,
			Username:      usernames[row.UserID],
			WalletAddress: wallet.Checksum(row.WalletAddress),
			TotalPoints:   row.TotalPoints,
			LpEarned:      row.LpEarned,
		})
	}

	rewardRows, settled, err := app.settlementRewardRows(c.Request.Context(), league, participants, rankByUser)
	if err != nil {
		c.Error(err)
		return
	}
	if !settled {
		rewardRows = app.legacyRewardRows(rewards, rankByUser)
	}
	for i := range rewardRows {
		rewardRows[i].Username = usernames[rewardRows[i].UserID]
	}

	matchParticipantsByID := make(map[uuid.UUID][]adminMatchParticipant)
	for _, p := range matchParticipants {
		matchParticipantsByID[p.MatchID] = append(matchParticipantsByID[p.MatchID], adminMatchParticipant{
			UserID: p.UserID, Username: usernames[p.UserID], Score: p.Score, Points: p.Points,
		})
	}
	matchRows := make([]adminMatchRow, 0, len(matches))
	for _, match := range matches {
		rows := matchParticipantsByID[match.ID]
		if rows == nil {
			rows = []adminMatchParticipant{}
		}
		matchRows = append(matchRows, adminMatchRow{ID: match.ID, RoundNumber: match.RoundNumber,
			MatchTime: match.MatchTime, IsAutomaticWin: match.IsAutomaticWin, Participants: rows})
	}
	c.JSON(http.StatusOK, adminLeagueDetailResponse{
		Matches:      matchRows,
		League:       app.buildAdminLeagueRow(league, len(participants)),
		Participants: participantRows,
		Leaderboard:  leaderboardRows,
		Rewards:      rewardRows,
	})
}

// legacyRewardRows are a legacy league's league_rewards rows.
func (app *App) legacyRewardRows(rewards []models.LeagueReward, rankByUser map[models.UserID]int) []adminRewardRow {
	rewardRows := make([]adminRewardRow, 0, len(rewards))
	for _, r := range rewards {
		var rank *int
		if v, ok := rankByUser[r.UserID]; ok {
			rank = &v
		}
		rewardRows = append(rewardRows, adminRewardRow{
			Rank:          rank,
			UserID:        r.UserID,
			WalletAddress: wallet.Checksum(r.WalletAddress),
			AmountBps:     r.AmountBps,
			Amount:        r.AmountUSDT,
			AmountDecimal: formatAtomicAsDecimal(r.AmountUSDT, app.TokenDecimals),
			Claimed:       r.Claimed,
			ClaimedAt:     r.ClaimedAt,
			ClaimedTxHash: r.ClaimedTxHash,
		})
	}
	return rewardRows
}

// settlementRewardRows are the leaves of a Merkle or Solana league's stored
// list, which is what that league pays; league_rewards holds only legacy
// payouts. settled is false for a legacy league. A leaf whose wallet no
// participant joined with, such as a sponsor's refund, has no user.
func (app *App) settlementRewardRows(ctx context.Context, league models.League, participants []models.LeagueParticipant, rankByUser map[models.UserID]int) ([]adminRewardRow, bool, error) {
	route, bound, err := app.routeLeague(ctx, league)
	if errors.Is(err, errSettlementModeUnknown) {
		return nil, false, nil
	}
	if err != nil || !bound {
		return nil, false, err
	}
	rows := []adminRewardRow{}
	list, err := app.store.Settlement().GetList(ctx, league.ID)
	if err != nil || list == nil {
		return rows, true, err
	}
	leaves, err := app.store.Settlement().Leaves(ctx, league.ID)
	if err != nil {
		return nil, true, err
	}
	userByAccount := map[string]models.UserID{}
	for _, p := range participants {
		if w, ok := parseJoinWallet(route.family, p.WalletAddress); ok {
			userByAccount[w.text] = p.UserID
		}
	}
	decimals := app.TokenDecimals
	if route.family == chainidentity.FamilySolana {
		decimals = solanaPaymentDecimals
	}
	kind := "prize"
	if list.Kind == models.SettlementKindRefund {
		kind = "refund"
	}
	for _, leaf := range leaves {
		userID := userByAccount[leaf.Account]
		var rank *int
		if v, ok := rankByUser[userID]; ok && userID != "" {
			rank = &v
		}
		rows = append(rows, adminRewardRow{
			Rank: rank, UserID: userID, WalletAddress: wallet.Checksum(leaf.Account),
			Amount: leaf.Amount, AmountDecimal: formatAtomicAsDecimal(leaf.Amount, decimals),
			Claimed: leaf.ClaimTx != nil, ClaimedAt: leaf.ClaimedAt, ClaimedTxHash: leaf.ClaimTx, Kind: kind,
		})
	}
	return rows, true, nil
}

// adminResolveUsernames hydrates usernames for every user id in the detail
// response with one GetByPrivyIDs query, avoiding an N+1. A user id absent from
// the users table maps to "", so the client renders the DID and a
// data-integrity gap degrades instead of returning 500.
func (app *App) adminResolveUsernames(
	c *gin.Context,
	participants []models.LeagueParticipant,
	leaderboard []models.LeagueLeaderboard,
	rewards []models.LeagueReward,
	matchParticipants []models.MatchParticipant,
) (map[models.UserID]string, error) {
	seen := make(map[models.UserID]struct{})
	ids := make([]models.UserID, 0, len(participants))
	add := func(id models.UserID) {
		if _, ok := seen[id]; !ok {
			seen[id] = struct{}{}
			ids = append(ids, id)
		}
	}
	for _, p := range participants {
		add(p.UserID)
	}
	for _, row := range leaderboard {
		add(row.UserID)
	}
	for _, r := range rewards {
		add(r.UserID)
	}

	for _, p := range matchParticipants {
		add(p.UserID)
	}
	usernames := make(map[models.UserID]string, len(ids))
	if len(ids) == 0 {
		return usernames, nil
	}
	users, err := app.store.User().GetByPrivyIDs(c.Request.Context(), ids)
	if err != nil {
		return nil, err
	}
	for id, u := range users {
		usernames[id] = u.Username
	}
	return usernames, nil
}

// sponsorShortfall is what a league asked the treasury for and did not get.
//
// The scheduler degrades to unseeded rather than reverting on chain when the
// allocable pool is short — that trade is right, because a league nobody can
// join is worse than a league with a smaller prize. The cost is that the
// degradation used to be a WARN somebody had to be reading. It is a number on
// the row now.
//
// Zero for every league that asked for nothing, and for every league that got
// what it asked for.
func sponsorShortfall(league models.League) uint {
	if league.SponsorRequestedUSDT <= league.SponsorAmountUSDT {
		return 0
	}
	return league.SponsorRequestedUSDT - league.SponsorAmountUSDT
}
