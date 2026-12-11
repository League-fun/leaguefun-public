package handlers

import (
	"context"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// entryCodeRegex pins the entry-code format for custom leagues.
var entryCodeRegex = regexp.MustCompile(`^[A-Z]{4}[0-9]{2}$`)

// errEntryCodeTaken rejects a create whose entry code an already-open league
// holds. It is a snake_case code rather than prose because it shares 409 with
// the name-conflict error and the client branches on it: roll a new code, not
// pick a new name.
const errEntryCodeTaken = "entry_code_taken"

// entryCodeMatches reports whether supplied equals actual in constant time. A
// plain compare branches on the first differing byte, which leaks how many
// leading characters an attacker guessed of a secret with only ~45.7M values.
// Callers format-check both inputs first; a length mismatch still fails closed
// here, but without the timing guarantee.
func entryCodeMatches(supplied, actual string) bool {
	return subtle.ConstantTimeCompare([]byte(supplied), []byte(actual)) == 1
}

// maxCustomEntryFeeCents caps a custom league's entry fee at 1_000_000
// payment-token minor units (2-decimal cents scale, so 10000.00 units).
// leagues.entry_fee is an INTEGER column, so an oversized value would surface
// as an opaque 500 on INSERT. Enforced on the fresh create path only, because
// the replay branch ignores the request body.
const maxCustomEntryFeeCents uint = 1_000_000

// entryFeeWithinCap reports whether a fee in payment-token minor units is
// within maxCustomEntryFeeCents. A fee of 0 is within cap.
func entryFeeWithinCap(fee uint) bool {
	return fee <= maxCustomEntryFeeCents
}

// entryFeeToTokenAmount converts an entry fee in payment-token minor units
// (2-decimal cents scale) to the token's atomic units at 1:1 — no currency
// conversion and no live exchange rate. For decimals >= 2 the integer division
// is exact, so the big.Int math truncates nothing and never touches a float.
func entryFeeToTokenAmount(entryFeeCents int64, decimals uint8) *big.Int {
	shift := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil)
	amount := new(big.Int).Mul(big.NewInt(entryFeeCents), shift)
	return amount.Quo(amount, big.NewInt(100))
}

// superSubsFor returns &league.SuperSubs for custom leagues and nil for
// scheduled ones, which use the PRO-only-reserves rule and never read the
// column. The JSON null tells "custom league, reserves disabled" (false) apart
// from "scheduled league, does not apply".
func superSubsFor(league models.League) *bool {
	if league.EntryCode == nil {
		return nil
	}
	return &league.SuperSubs
}

// resolveViewer resolves the visibility viewer for mw.Optional() reader routes.
// No user_id, and a valid JWT whose users row is absent, both give the
// anonymous sentinel, which matches only public leagues (entry_code IS NULL).
// An unregistered caller must not 500: mw.Optional() admits them, and they own
// no private leagues. Only a real DB error is returned, for the caller to
// surface as 5xx.
func (app *App) resolveViewer(c *gin.Context) (*models.User, error) {
	userIdVal, ok := c.Get("user_id")
	if !ok {
		return &models.User{PrivyUserID: ""}, nil // anonymous sentinel
	}
	u, err := app.store.User().GetByPrivyID(c.Request.Context(), models.UserID(userIdVal.(string)))
	if err != nil {
		if app.store.IsErrNotFound(err) {
			return &models.User{PrivyUserID: ""}, nil // valid token, unregistered → anonymous
		}
		return nil, err
	}
	return &u, nil
}

// fetchVisibleLeague fetches the league through the visibility predicate. An
// absent row and an invisible one both answer 404, never 403 or 500, so the
// response cannot leak that a private league exists. Returns ok=false when a
// response was written; the caller must return. The viewer is a parameter
// because callers resolve it differently while this cascade must stay identical
// everywhere.
func (app *App) fetchVisibleLeague(c *gin.Context, leagueID models.LeagueID, viewer *models.User) (models.League, bool) {
	league, err := app.store.League().GetByID(c.Request.Context(), leagueID, viewer)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
		} else {
			c.Error(err)
		}
		return models.League{}, false
	}
	return league, true
}

// persistVoucher builds the audit Voucher row from a freshly issued
// SignedVoucher and stores it. The issuer returns the nonce as a string; a
// nonce that does not parse must fail hard, because persisting it as 0 replays
// the voucher with the wrong nonce and reverts on-chain. privyUserID is nil for
// create-league vouchers, which are wallet-scoped rather than user-scoped.
func (app *App) persistVoucher(ctx context.Context, v *gateway.SignedVoucher, privyUserID *string, walletAddress *string, leagueID *models.LeagueID) error {
	// The single place every voucher write normalizes the wallet, so
	// LOWER()-guarded lookups and raw comparisons see one form (see pkg/wallet).
	if walletAddress != nil {
		normalized := wallet.Normalize(*walletAddress)
		walletAddress = &normalized
	}
	dbVoucher := models.Voucher{
		Selector:      v.FunctionSelector,
		Deadline:      time.Unix(v.Deadline, 0),
		ExpectedValue: v.ExpectedValue,
		PrivyUserID:   privyUserID,
		WalletAddress: walletAddress,
		LeagueID:      leagueID,
		Digest:        v.Digest,
		Signature:     v.Signature,
	}
	if _, err := fmt.Sscanf(v.Nonce, "%d", &dbVoucher.Nonce); err != nil {
		return fmt.Errorf("unparseable voucher nonce %q: %w", v.Nonce, err)
	}
	// Persist the signed referral fields so the replay path
	// (signedVoucherFromRow) reproduces the exact EIP-712 digest. The zero
	// referral is stored as the zero address and 0, not NULL, so a replayed
	// voucher rebuilds the same wire fields the signer produced.
	if v.Referrer != "" {
		referrer := wallet.Normalize(v.Referrer)
		dbVoucher.Referrer = &referrer
	}
	if v.ReferralBps != "" {
		var bps int64
		if _, err := fmt.Sscanf(v.ReferralBps, "%d", &bps); err != nil {
			return fmt.Errorf("unparseable voucher referralBps %q: %w", v.ReferralBps, err)
		}
		dbVoucher.ReferralBps = &bps
	}
	return app.store.Voucher().Create(ctx, dbVoucher)
}

func (app *App) HandleGetLeagues(c *gin.Context) {
	filterActive := c.Query("active")
	enrollmentStatus := c.Query("enrollment_status") // enrolling, upcoming, in_progress, ended
	leagueType := c.Query("league_type")             // scheduled, custom
	ended := c.Query("ended")                        // joined
	coins := c.Query("coins")                        // map

	var filter store.LeagueFilter

	if filterActive == "true" {
		active := true
		filter.Active = &active
	} else if filterActive == "false" {
		active := false
		filter.Active = &active
	} else if filterActive != "" {
		c.AbortWithStatus(http.StatusBadRequest)
		return
	}

	if !store.ValidEnrollmentStatus(enrollmentStatus) {
		c.AbortWithStatus(http.StatusBadRequest)
		return
	}
	filter.EnrollmentStatus = store.EnrollmentStatus(enrollmentStatus)

	switch leagueType {
	case "scheduled", "custom", "":
		filter.LeagueType = leagueType
	default:
		c.AbortWithStatus(http.StatusBadRequest)
		return
	}

	switch ended {
	case "":
	case "joined":
		filter.EndedJoinedOnly = true
	default:
		c.AbortWithStatus(http.StatusBadRequest)
		return
	}

	if coins != "" && coins != "map" {
		c.AbortWithStatus(http.StatusBadRequest)
		return
	}

	user, err := app.resolveViewer(c)
	if err != nil {
		c.Error(err)
		return
	}

	leagues, err := app.store.League().List(c.Request.Context(), filter, user)
	if err != nil {
		c.Error(err)
		return
	}

	// Prime the coin-meta cache with one batched CoinGecko call covering every
	// unique coin, so per-league enrichSupportedCoins resolves from cache. The
	// error is ignored: entries degrade to an empty Symbol and Image rather than
	// 500ing the whole list.
	var allCoinIDs []models.CoinID
	seen := make(map[models.CoinID]struct{})
	for _, league := range leagues {
		for _, id := range league.SupportedCoins {
			if _, ok := seen[id]; !ok {
				seen[id] = struct{}{}
				allCoinIDs = append(allCoinIDs, id)
			}
		}
	}
	_, _ = app.CgClient.GetCoinMetaCached(allCoinIDs)

	leagueResponses := make([]apimodels.LeagueResponse, len(leagues))
	for i, league := range leagues {
		// ParticipantCount and Joined are filled by the bulk passes below.
		leagueResponses[i] = app.buildLeagueResponse(league, 0)
	}

	// Participant counts are public, so they are fetched without auth.
	leagueIds := make([]models.LeagueID, len(leagues))
	for i, l := range leagues {
		leagueIds[i] = l.ID
	}

	counts, err := app.store.LeagueParticipant().CountBulkByLeagues(c.Request.Context(), leagueIds)
	if err != nil {
		c.Error(err)
		return
	}
	for i, n := range counts {
		leagueResponses[i].ParticipantCount = n
	}

	// Joined and Revealed only mean something for an authenticated caller. The
	// anonymous sentinel (PrivyUserID == "") leaves both false.
	if user.PrivyUserID != "" {
		memberships, err := app.store.LeagueParticipant().MembershipBulkByUser(c.Request.Context(), user.PrivyUserID, leagueIds)
		if err != nil {
			c.Error(err)
			return
		}

		for i, m := range memberships {
			leagueResponses[i].Joined = m.Joined
			leagueResponses[i].Revealed = m.Revealed
		}
	}

	if coins == "map" {
		c.JSON(http.StatusOK, leagueListWithCoinMap(leagueResponses))
		return
	}
	c.JSON(http.StatusOK, leagueResponses)
}

// leagueListWithCoinMap reshapes enriched responses, so both shapes carry the
// same symbol and image for a coin.
func leagueListWithCoinMap(responses []apimodels.LeagueResponse) apimodels.LeagueListResponse {
	out := apimodels.LeagueListResponse{
		Leagues: make([]apimodels.LeagueListItem, len(responses)),
		Coins:   make(map[models.CoinID]apimodels.CoinMetaEntry),
	}
	for i, r := range responses {
		ids := make([]models.CoinID, len(r.SupportedCoins))
		for j, coin := range r.SupportedCoins {
			ids[j] = coin.Id
			out.Coins[coin.Id] = apimodels.CoinMetaEntry{Symbol: coin.Symbol, Image: coin.Image}
		}
		out.Leagues[i] = apimodels.LeagueListItem{LeagueResponse: r, SupportedCoins: ids}
	}
	return out
}

func (app *App) HandleGetLeague(c *gin.Context) {
	leagueId, ok := parseLeagueID(c)
	if !ok {
		return
	}

	user, err := app.resolveViewer(c)
	if err != nil {
		c.Error(err)
		return
	}

	// An outsider on a private league gets 404, not 403, so the response does
	// not leak that the league exists.
	league, ok := app.fetchVisibleLeague(c, models.LeagueID(leagueId), user)
	if !ok {
		return
	}

	joined, revealed := false, false
	if user.PrivyUserID != "" {
		memberships, err := app.store.LeagueParticipant().MembershipBulkByUser(c.Request.Context(), user.PrivyUserID, []models.LeagueID{league.ID})
		if err != nil {
			c.Error(err)
			return
		}
		joined, revealed = memberships[0].Joined, memberships[0].Revealed
	}

	participantCount, err := app.store.LeagueParticipant().CountByLeague(c.Request.Context(), league.ID)
	if err != nil {
		c.Error(err)
		return
	}

	leagueResponse := app.buildLeagueResponse(league, participantCount)
	leagueResponse.Joined = joined
	leagueResponse.Revealed = revealed

	c.JSON(http.StatusOK, leagueResponse)
}

// HandleGetLeagueByEntryCode resolves an entry_code to the one currently
// enrolling confirmed custom league that uses it, so a caller who knows the code
// but not the league_id can reach POST /leagues/{id}/join.
//
// Status matrix:
//   - 400 — code fails entryCodeRegex, checked before any DB hit so malformed
//     input cannot be used to enumerate.
//   - 404 — no open-enrollment confirmed league matches. Indistinguishable from
//     a pending-only or closed-enrollment match, so nothing leaks.
//   - 409 — two or more open leagues share this code; the caller is told to
//     contact the league creator.
//   - 200 — exactly one match, with EntryCode forced to nil.
//
// This is the only handler that skips the visibility predicate: knowledge of
// the code is the access gate. The ~45.7M keyspace is brute-forceable for an
// unthrottled authenticated caller, so the route wires rl.PerIP(),
// mw.Authenticated() and the app's tightest per-user throttle,
// rl.PerUser(middleware.ClassByCode) — keyspace math on
// rate_limit.bycode_per_user_rpm in config.example.yaml. The response carries no
// participant PII beyond the count and never echoes the code back. Widening the
// rate limit reopens the enumeration risk.
func (app *App) HandleGetLeagueByEntryCode(c *gin.Context) {
	code := c.Param("code")
	if !entryCodeRegex.MatchString(code) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "entry_code must match ^[A-Z]{4}[0-9]{2}$"})
		return
	}

	leagues, err := app.store.League().FindByEntryCodeOpen(c.Request.Context(), code)
	if err != nil {
		c.Error(err)
		return
	}

	switch len(leagues) {
	case 0:
		c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
		return
	case 1:
		// single match — fall through to build the response
	default:
		// two or more concurrently open leagues share this code
		c.JSON(http.StatusConflict, gin.H{"error": "entry code currently ambiguous, contact league creator"})
		return
	}

	league := leagues[0]

	// mw.Authenticated() guarantees a user, so the !ok branch is unreachable.
	userId, ok := authUserID(c)
	if !ok {
		return
	}

	joined, err := app.store.LeagueParticipant().Exists(c.Request.Context(), league.ID, userId)
	if err != nil {
		c.Error(err)
		return
	}

	participantCount, err := app.store.LeagueParticipant().CountByLeague(c.Request.Context(), league.ID)
	if err != nil {
		c.Error(err)
		return
	}

	resp := app.buildLeagueResponse(league, participantCount)
	resp.EntryCode = nil // never echoed back; the caller already has it
	resp.Joined = joined
	c.JSON(http.StatusOK, resp)
}

// HandleAwaitLeagueConfirm blocks until the scheduler has promoted the league
// from pending to the leagues table, which happens when it processes the chain
// event. Returns the league, or 408 after 30 s. The client calls this straight
// after it submits the createLeague voucher transaction.
func (app *App) HandleAwaitLeagueConfirm(c *gin.Context) {
	leagueId, ok := parseLeagueID(c)
	if !ok {
		return
	}

	// Resolved once and reused by the post-wait GetByID below.
	user, err := app.resolveViewer(c)
	if err != nil {
		c.Error(err)
		return
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Second)
	defer cancel()

	// Subscribe before the DB read, or the scheduler can confirm the league in
	// the window between them.
	sub := app.listener.Subscribe("league_confirmed", func(p string) bool {
		return p == leagueId.String()
	})
	defer sub.Cancel()

	// An outsider on a private league gets 404 here too, matching league detail.
	league, err := app.store.League().GetByID(ctx, models.LeagueID(leagueId), user)
	if err != nil && !app.store.IsErrNotFound(err) {
		c.Error(err)
		return
	}
	if err == nil {
		// Already confirmed before we started waiting.
		count, err := app.store.LeagueParticipant().CountByLeague(ctx, league.ID)
		if err != nil {
			c.Error(err)
			return
		}
		c.JSON(http.StatusOK, app.buildLeagueResponse(league, count))
		return
	}

	// The league is not visible in `leagues`: either it is not confirmed yet, or
	// the caller is an outsider on a custom league. Gate the long poll on the
	// pending row's creator so an outsider 404s at once instead of holding a 30 s
	// goroutine, which would amplify a denial-of-service attempt.
	pending, perr := app.store.PendingLeague().GetByID(ctx, models.LeagueID(leagueId))
	if perr != nil {
		if !app.store.IsErrNotFound(perr) {
			// A real DB error must be 5xx, not a misleading 404.
			c.Error(perr)
			return
		}
		// The pending row is gone. The scheduler may have promoted the league in
		// this window — the subscription predates both reads, so its notify is
		// buffered — or the caller is visibility-filtered, or the league never
		// existed. All three fall through to the wait below.
	}
	if pending.CreatorUserID != nil && *pending.CreatorUserID != user.PrivyUserID {
		// Pending row exists, caller is not its creator: 404 without waiting.
		c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
		return
	}

	// Wait on NOTIFY, and poll every 2 s as a fallback. A notification lost in a
	// pgnotify reconnect window would otherwise 408 a league that the DB already
	// shows as confirmed.
	pollTicker := time.NewTicker(2 * time.Second)
	defer pollTicker.Stop()
waitLoop:
	for {
		select {
		case <-sub.Ready():
			break waitLoop
		case <-ctx.Done():
			c.JSON(http.StatusRequestTimeout, gin.H{"error": "timed out waiting for league confirmation"})
			return
		case <-pollTicker.C:
			league, err = app.store.League().GetByID(ctx, models.LeagueID(leagueId), user)
			if err != nil {
				if app.store.IsErrNotFound(err) {
					continue // not confirmed yet
				}
				c.Error(err)
				return
			}
			cnt, cntErr := app.store.LeagueParticipant().CountByLeague(ctx, league.ID)
			if cntErr != nil {
				c.Error(cntErr)
				return
			}
			c.JSON(http.StatusOK, app.buildLeagueResponse(league, cnt))
			return
		}
	}

	league, err = app.store.League().GetByID(ctx, models.LeagueID(leagueId), user)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
			return
		}
		c.Error(err)
		return
	}
	count, err := app.store.LeagueParticipant().CountByLeague(ctx, league.ID)
	if err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, app.buildLeagueResponse(league, count))
}

func (app *App) buildLeagueResponse(league models.League, participantCount int) apimodels.LeagueResponse {
	chain := app.chainFieldsOf(league.DeploymentID)
	shape := distribution.LadderOf(league)
	return apimodels.LeagueResponse{
		Chain:              chain.Chain,
		ChainName:          chain.ChainName,
		DeploymentID:       chain.DeploymentID,
		Settlement:         leagueSettlement(league, chain),
		Id:                 league.ID,
		Name:               league.Name,
		EntryCode:          league.EntryCode,
		EnrollmentStart:    league.EnrollmentStart,
		EnrollmentEnd:      league.EnrollmentEnd,
		StartTime:          league.StartTime,
		EndTime:            league.EndTime,
		EntryFee:           league.EntryFee,
		SupportedCoins:     app.enrichSupportedCoins(league.SupportedCoins),
		LeagueType:         league.LeagueType,
		SponsorAmountUSDT:  league.SponsorAmountUSDT,
		SuperSubs:          superSubsFor(league),
		WinnerShareBps:     shape.WinnerShareBps,
		FixedPrizeSplitBps: append([]int{}, shape.FixedSplitBps...),
		Joined:             false, // creator is not automatically a participant
		ParticipantCount:   participantCount,
		PrizePool:          league.PrizePool,
		CancelledAt:        league.CancelledAt,
		DiscordGate:        discordGateResponse(league),
		Unlisted:           league.Unlisted,
		MinXP:              app.leagueMinXP(league),
	}
}

func discordGateResponse(league models.League) *apimodels.DiscordGateResponse {
	if league.DiscordGuildID == nil {
		return nil
	}
	return &apimodels.DiscordGateResponse{
		GuildName: discordGuildName(league),
		RoleNames: append([]string{}, league.DiscordRoleNames...),
		InviteURL: league.DiscordInviteURL,
	}
}

// voucherExpiryBuffer is the validity a stored voucher must still have before
// it is replayed instead of re-issued, so the client is never handed one that
// expires before it can submit the transaction.
const voucherExpiryBuffer = 30 * time.Second

// signedVoucherFromRow rebuilds the wire SignedVoucher from a persisted row, so
// a client gets back the same voucher it already holds an unconsumed copy of.
// leagueIDStr is the only field the two call sites differ on: a decimal
// contract league id for joins, the pending UUID as a big int for creates. The
// caller must check v.WalletAddress != nil first.
func signedVoucherFromRow(v models.Voucher, leagueIDStr string) *gateway.SignedVoucher {
	// Rebuild the referral fields so the tuple hashes to the persisted digest.
	// NULL columns default to the zero values the signer would have produced,
	// the zero address and "0".
	referrer := common.Address{}.Hex()
	if v.Referrer != nil {
		referrer = common.HexToAddress(*v.Referrer).Hex()
	}
	referralBps := "0"
	if v.ReferralBps != nil {
		referralBps = strconv.FormatInt(*v.ReferralBps, 10)
	}
	return &gateway.SignedVoucher{
		Caller:           *v.WalletAddress,
		LeagueID:         leagueIDStr,
		FunctionSelector: v.Selector,
		Nonce:            strconv.FormatUint(v.Nonce, 10),
		Deadline:         v.Deadline.Unix(),
		ExpectedValue:    v.ExpectedValue,
		// Every voucher that round-trips through here signs initialPrizepool=0,
		// so emit "0" rather than an empty string or the rebuilt tuple stops
		// matching the signed digest.
		InitialPrizepool: "0",
		Referrer:         referrer,
		ReferralBps:      referralBps,
		Digest:           v.Digest,
		Signature:        v.Signature,
	}
}

// enrichSupportedCoins turns CoinGecko ids into SupportedCoin entries carrying
// id, ticker symbol and logo URL, from one cached lookup (long TTL, see
// coinMetaCacheTTL). A lookup failure degrades to an empty Symbol and Image
// rather than failing the response, because the ids stay usable.
//
// The degrade must be logged. A silent one returns a full coin list where every
// symbol is "", which a client renders as "no coins available" so enrolling
// users cannot pick a team, and the long TTL makes it clear up on its own with
// nothing in the logs naming CoinGecko.
//
// Symbol and image come from the same lookup and the same cache, so a logo can
// never be fetched on a path the symbol is not.
func (app *App) enrichSupportedCoins(ids []models.CoinID) []apimodels.SupportedCoin {
	out := make([]apimodels.SupportedCoin, len(ids))
	if len(ids) == 0 {
		return out
	}
	meta, err := app.CgClient.GetCoinMetaCached(ids)
	if err != nil {
		slog.Warn("coin metadata lookup degraded — serving ids with missing tickers and logos",
			"error", err,
			"requested", len(ids),
			"resolved", len(meta),
		)
	}
	for i, id := range ids {
		out[i] = apimodels.SupportedCoin{
			Id:     id,
			Symbol: meta[id].Symbol,
			Image:  meta[id].Image,
		}
	}
	return out
}

// HandleAwaitParticipationConfirm blocks until the user's participation is
// promoted from pending to league_participants. Returns 200, or 408 after 30 s.
// The client calls this straight after it submits the joinLeague voucher
// transaction.
func (app *App) HandleAwaitParticipationConfirm(c *gin.Context) {
	leagueId, ok := parseLeagueID(c)
	if !ok {
		return
	}

	userId, ok := authUserID(c)
	if !ok {
		return
	}

	ctx, cancel := context.WithTimeout(c.Request.Context(), 30*time.Second)
	defer cancel()

	notifyPayload := leagueId.String() + "|" + string(userId)

	// Subscribe before the DB read to close the race window.
	sub := app.listener.Subscribe("participation_confirmed", func(p string) bool {
		return p == notifyPayload
	})
	defer sub.Cancel()

	exists, err := app.store.LeagueParticipant().Exists(ctx, models.LeagueID(leagueId), userId)
	if err != nil {
		c.Error(err)
		return
	}
	if exists {
		c.JSON(http.StatusOK, gin.H{})
		return
	}

	// Wait on NOTIFY, and poll every 2 s in case a notification is lost in a
	// pgnotify reconnect window.
	pollTicker := time.NewTicker(2 * time.Second)
	defer pollTicker.Stop()
	for {
		select {
		case <-sub.Ready():
			c.JSON(http.StatusOK, gin.H{})
			return
		case <-ctx.Done():
			c.JSON(http.StatusRequestTimeout, gin.H{"error": "timed out waiting for participation confirmation"})
			return
		case <-pollTicker.C:
			exists, pollErr := app.store.LeagueParticipant().Exists(ctx, models.LeagueID(leagueId), userId)
			if pollErr != nil {
				c.Error(pollErr)
				return
			}
			if exists {
				c.JSON(http.StatusOK, gin.H{})
				return
			}
		}
	}
}

func (app *App) HandleJoinLeague(c *gin.Context) {
	user := c.MustGet("user").(models.User)

	leagueId, ok := parseLeagueID(c)
	if !ok {
		return
	}

	// This fetch skips the visibility filter (nil viewer) because the entry-code
	// gate below is the access check here: an outsider gets 403 from the gate.
	// Filtering by &user would 404 every first-time joiner, who has neither a
	// creator_user_id match nor a league_participants row yet.
	league, err := app.store.League().GetByID(c.Request.Context(), models.LeagueID(leagueId), nil)
	if err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
			return
		}
		c.Error(err)
		return
	}

	// Hidden takes a league off the board, so nobody NEW pays into it.
	//
	// The read above is deliberately nil-viewer — a first-time joiner is not a
	// member yet — and that also skips the hidden predicate, so the refusal has
	// to be here. Without it an operator hid a league and people kept joining it
	// from a link.
	//
	// Members are unaffected: they already have a participation, and every
	// screen they need still resolves.
	if league.Hidden {
		c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
		return
	}

	route, chainBound, err := app.routeLeague(c.Request.Context(), league)
	if err != nil {
		respondRouteError(c, err)
		return
	}
	if chainBound {
		app.handleChainJoin(c, user, league, route)
		return
	}
	if app.VoucherService == nil {
		app.respondJoinUnavailable(c, league, causeVoucherSignerMissing, nil, gin.H{"error": "Voucher signing service is not available"})
		return
	}

	if league.ContractLeagueID == nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "This league is not yet live on-chain or is a legacy league"})
		return
	}

	// Parse before replay handling so every attempt runs the current gate.
	var joinRequest apimodels.JoinLeagueRequest
	if err := c.ShouldBindJSON(&joinRequest); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// A confirmed participant wins over eligibility changes on a later request.
	existsInMain, err := app.store.LeagueParticipant().Exists(c.Request.Context(), leagueId, user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}
	if existsInMain {
		c.JSON(http.StatusConflict, gin.H{"error": "You have already joined this league"})
		return
	}

	existsInPending, err := app.store.PendingLeagueParticipant().Exists(c.Request.Context(), leagueId, user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}
	discordUserID, refusal, cause := app.checkEligibility(c.Request.Context(), user, league, joinRequest.EntryCode, time.Now())
	if refusal != "" {
		app.respondEligibilityRefusal(c, refusal, cause, league, user)
		return
	}

	now := time.Now()
	if now.Before(league.EnrollmentStart) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Enrollment has not started yet"})
		return
	}
	if now.After(league.EnrollmentEnd) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Enrollment has ended"})
		return
	}

	// walletAddress is what any newly issued voucher binds to. On the fresh path
	// it comes from the request body; on the replay path from the existing
	// pending row, so a retry cannot smuggle in a different team or wallet.
	var walletAddress string

	if existsInPending {
		// Replay after a lost response: return the voucher already issued, which
		// is what makes the join idempotent.
		applySelector := "0x" + hex.EncodeToString(gateway.SelectorApplyLeague)
		existing, err := app.store.Voucher().GetLatestUnconsumedByUserAndLeague(
			c.Request.Context(), user.PrivyUserID, models.LeagueID(leagueId), applySelector,
		)
		if err != nil && !app.store.IsErrNotFound(err) {
			c.Error(err)
			return
		}
		if err == nil && existing.WalletAddress != nil && existing.Deadline.After(now.Add(voucherExpiryBuffer)) {
			c.JSON(http.StatusOK, apimodels.VoucherResponse{
				Voucher: signedVoucherFromRow(existing, new(big.Int).SetUint64(*league.ContractLeagueID).String()),
			})
			return
		}
		// Voucher missing, expired, or inside voucherExpiryBuffer: issue a fresh
		// one bound to the original wallet. The old row stays as audit and is
		// harmless on-chain, where an expired voucher reverts with VoucherExpired.
		pending, err := app.store.PendingLeagueParticipant().GetByLeagueAndUser(
			c.Request.Context(), models.LeagueID(leagueId), user.PrivyUserID,
		)
		if err != nil {
			c.Error(err)
			return
		}
		walletAddress = pending.WalletAddress
	} else {
		if !common.IsHexAddress(joinRequest.WalletAddress) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid wallet address"})
			return
		}

		if !validateJoinTeam(c, league, user, joinRequest) {
			return
		}

		// The caller may only bind a wallet they own. Without this check, naming
		// a victim's address writes a pending row that handlePlayerApplied later
		// matches to the victim's own on-chain applyLeague, taking their slot.
		//
		// Placement is load-bearing. It belongs in this branch only: the resume
		// branch reuses a wallet already proven when the pending row was written,
		// and re-checking it would let a Privy outage break resumption of an
		// in-flight payment. It runs after every 400 check, which are pure and
		// cheap, so client-visible errors stay unchanged. It runs before Create,
		// so a refusal leaves no row behind.
		if !app.requireWalletOwnership(c, user.PrivyUserID, joinRequest.WalletAddress) {
			return
		}
		if !app.requireXFollow(c, league, user.PrivyUserID) {
			return
		}

		pendingParticipation := models.PendingLeagueParticipant{
			LeagueID: leagueId,
			UserID:   user.PrivyUserID,
			Captain:  joinRequest.Captain,
			Players:  joinRequest.Players,
			Reserves: joinRequest.Reserves,
			// Never nil: the column is NOT NULL and a nil pgarray.StringArray
			// encodes as SQL NULL.
			ShortCoins:    models.NormalizeShortCoins(joinRequest.ShortCoins),
			WalletAddress: wallet.Normalize(joinRequest.WalletAddress),
		}
		if discordUserID != "" {
			pendingParticipation.DiscordUserID = &discordUserID
		}

		err = app.store.PendingLeagueParticipant().Create(c.Request.Context(), pendingParticipation)
		if err != nil && store.IsUniqueViolation(err) {
			if league.DiscordGuildID != nil && store.IsUniqueViolationOn(err, "idx_pending_league_participants_discord_user") {
				app.respondEligibilityRefusal(c, RefusalDiscordAlreadyEntered, nil, league, user)
				return
			}
			// Another request created the pending row between Exists and Create.
			// A retry lands in the replay branch above.
			c.JSON(http.StatusConflict, gin.H{"error": "Already have a pending application for this league — please retry"})
			return
		} else if err != nil {
			c.Error(err)
			return
		}

		walletAddress = joinRequest.WalletAddress
	}

	// Issue and persist the voucher: shared by the fresh path and by a replay
	// whose stored voucher expired.
	contractLeagueID := new(big.Int).SetUint64(*league.ContractLeagueID)

	decimals := app.TokenDecimals
	if decimals == 0 {
		_, d, err := app.GatewayClient.GetPaymentTokenMetadata(c.Request.Context())
		if err != nil {
			c.Error(fmt.Errorf("failed to get payment token metadata: %w", err))
			return
		}
		decimals = d
	}

	// league.EntryFee is in payment-token minor units, converted 1:1 to atomic
	// units — no currency conversion and no exchange rate.
	entryFee := entryFeeToTokenAmount(int64(league.EntryFee), decimals)

	// users.wallet_address is usually the Privy embedded wallet, but a
	// Farcaster account keeps its Farcaster address. The join only backfills
	// it when nothing is set: a join with another wallet must not clobber it.
	// SetWalletAddressIfNull is a no-op once a wallet exists. Best effort, since
	// the participant-wallet fallback still covers the resolver.
	if err := app.store.User().SetWalletAddressIfNull(c.Request.Context(), user.PrivyUserID, wallet.Normalize(walletAddress)); err != nil {
		c.Error(fmt.Errorf("set wallet_address for %s: %w", user.PrivyUserID, err))
	}

	// The referral fields baked into the voucher are resolved by the backend and
	// never read from the request body. The resolver logs and returns zeros on
	// failure, because a referral lookup must not block a join.
	referrer, referralBps := app.resolveReferralVoucherFields(c.Request.Context(), user, walletAddress)

	if !app.markJoinVoucherSigned(c, leagueId, user.PrivyUserID, walletAddress) {
		return
	}
	voucher, err := app.VoucherService.IssueApplyLeagueVoucher(
		c.Request.Context(),
		common.HexToAddress(walletAddress),
		contractLeagueID,
		entryFee,
		referrer,
		referralBps,
		league.EnrollmentEnd,
	)
	if errors.Is(err, gateway.ErrVoucherWindowClosed) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Enrollment has ended"})
		return
	}
	if err != nil {
		c.Error(err)
		return
	}

	if err := app.persistVoucher(c.Request.Context(), voucher, &user.PrivyUserID, &walletAddress, &leagueId); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, apimodels.VoucherResponse{
		Voucher: voucher,
	})
}

func (app *App) HandleCreateLeague(c *gin.Context) {
	user := c.MustGet("user").(models.User)

	if app.VoucherService == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "Voucher signing service is not available"})
		return
	}

	var request apimodels.CreateLeagueRequest
	if err := c.ShouldBindJSON(&request); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// binding:"required" rejects a missing or empty code; this rejects a
	// malformed non-empty one with the same 400. Together with the DB CHECK, no
	// custom league row can land with a NULL or malformed entry_code.
	if !entryCodeRegex.MatchString(request.EntryCode) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "entry_code must match ^[A-Z]{4}[0-9]{2}$"})
		return
	}
	if err := validateFixedPrizeSplit(request.FixedPrizeSplitBps); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	solana, ok := app.solanaCreateTarget(c, request)
	if !ok {
		return
	}
	if solana == nil && app.chains != nil && app.chains.config.BaseMerkle && !app.chains.config.BaseMerklePublishing {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "Base league creation is unavailable while Merkle settlement publishing is not configured"})
		return
	}
	if solana == nil && !common.IsHexAddress(request.WalletAddress) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid wallet address"})
		return
	}

	existsInMain, err := app.store.League().ExistsByName(c.Request.Context(), request.Name)
	if err != nil {
		c.Error(err)
		return
	}
	if existsInMain {
		c.JSON(http.StatusConflict, gin.H{"error": "A league with this name already exists"})
		return
	}

	// Replay: a pending league with this name may already exist, and its creator
	// gets the same voucher back so a lost first response is recoverable. The
	// request body is ignored here; a re-issued voucher takes its wallet from the
	// existing voucher row, the same invariant the join path holds.
	existingPending, err := app.store.PendingLeague().GetByName(c.Request.Context(), request.Name)
	if err != nil && !app.store.IsErrNotFound(err) {
		c.Error(err)
		return
	}
	if err == nil {
		// Ownership is `creator_user_id`, not possession of an unconsumed
		// voucher. A voucher is keyed on wallet, and a wallet is a session
		// attribute (invariant 1), so the same person arriving from another
		// surface would read as a stranger. The voucher lookup below answers only
		// "have you already submitted it".
		if existingPending.CreatorUserID == nil || *existingPending.CreatorUserID != user.PrivyUserID {
			c.JSON(http.StatusConflict, gin.H{"error": "A league with this name is already pending creation"})
			return
		}
		// A Solana pending league holds its League account address from create; a
		// Base one gets its reference when the chain assigns the league ID.
		if solana != nil || existingPending.NativeLeagueReference != nil {
			app.replaySolanaCreate(c, user, existingPending, solana)
			return
		}

		existing, err := app.store.Voucher().GetLatestUnconsumedByWalletAndLeague(
			c.Request.Context(), request.WalletAddress, existingPending.ID, app.baseCreateSelector(existingPending),
		)
		if err != nil && !app.store.IsErrNotFound(err) {
			c.Error(err)
			return
		}
		if app.store.IsErrNotFound(err) {
			// The pending league is the caller's, but this wallet holds no unconsumed
			// voucher: either it was consumed and the transaction awaits promotion, or
			// the caller is on a different wallet, which invariant 1 makes legitimate.
			// Re-creating would mint a second on-chain league either way, so the answer
			// is "wait" without asserting a submission that may not have happened. Re-
			// issuing for a new wallet is a real gap; see docs/design/pending-confirm-
			// collapse.md.
			c.JSON(http.StatusConflict, gin.H{"error": "This league is already pending under your account. Wait for it to confirm rather than creating it again."})
			return
		}

		now := time.Now()
		if existing.WalletAddress != nil && existing.Deadline.After(now.Add(voucherExpiryBuffer)) {
			c.JSON(http.StatusOK, app.replayBaseCreate(c.Request.Context(), existing, existingPending))
			return
		}

		// Voucher missing, expired, or inside voucherExpiryBuffer: issue a fresh
		// one bound to the original wallet and the same pending league UUID. The
		// old row stays as audit and is harmless on-chain, where an expired
		// voucher reverts with VoucherExpired.
		if existing.WalletAddress == nil {
			c.Error(fmt.Errorf("create voucher %s of pending %s names no wallet", existing.Digest, existingPending.ID))
			return
		}
		response, err := app.issueBaseCreateVoucher(c.Request.Context(), *existing.WalletAddress, existingPending)
		if errors.Is(err, errPendingLeagueGone) {
			c.JSON(http.StatusConflict, gin.H{"error": errPendingLeagueExpired})
			return
		}
		if err != nil {
			c.Error(err)
			return
		}
		c.JSON(http.StatusOK, response)
		return
	}

	// Fresh path: validate inputs, create pending row, issue voucher.

	// The caller may only get a createLeague voucher bound to a wallet they own.
	// Unlike the join path, the check runs first, because everything below makes
	// a CoinGecko round trip and an unauthorized caller must not drive a
	// third-party API call. Fresh path only: the replay branch re-issues against
	// a wallet already validated, and re-checking it would break voucher refresh
	// during a Privy outage.
	if solana == nil && !app.requireWalletOwnership(c, user.PrivyUserID, request.WalletAddress) {
		return
	}
	if solana != nil && !app.requireChainWalletOwnership(c, user, chainidentity.FamilySolana, solana.creator) {
		return
	}

	// binding:"required" guarantees request.EntryFee is non-nil, and a fee of 0
	// is valid. See maxCustomEntryFeeCents for why the ceiling exists.
	if !entryFeeWithinCap(*request.EntryFee) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "entry_fee exceeds the maximum of 1000000 (10000.00 payment-token units)"})
		return
	}

	// Refuse a code an open league already holds. The client rolls the code out
	// of 45,697,600 values, and a collision hurts the joiners: both leagues get
	// the 409 "ambiguous" from HandleGetLeagueByEntryCode while their enrollment
	// windows overlap, and the code is immutable, so neither is joinable.
	//
	// It runs the same query the join path resolves against, so the two cannot
	// disagree about what "taken" means, and a finished league's code is free
	// again — which is what makes a 6-character space workable.
	//
	// Fresh path only, because the replay branch above returns on every path and
	// a client re-submitting a lost create must still recover its voucher.
	// Two pending rows racing one code is not covered: they live seconds, and
	// the leagues table is where a collision persists.
	openWithCode, err := app.store.League().FindByEntryCodeOpen(c.Request.Context(), request.EntryCode)
	if err != nil {
		c.Error(err)
		return
	}
	if len(openWithCode) > 0 {
		// A code, not prose: the client must tell this apart from the
		// name-conflict 409 that shares this status, because the fixes differ.
		c.JSON(http.StatusConflict, gin.H{"error": errEntryCodeTaken})
		return
	}

	// The league starts the instant enrollment ends, with no client-supplied
	// start_time and no dead gap, mirroring scheduler/leagues.go. A DB CHECK
	// enforces enrollment_end = start_time, so this is the only correct value.
	startTime := request.EnrollmentEnd

	if !request.EnrollmentEnd.After(request.EnrollmentStart) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Enrollment end must be after enrollment start"})
		return
	}
	if !request.EndTime.After(startTime) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "End time must be after start time"})
		return
	}
	// A Solana create voucher's settlement eligibility is the enrollment end,
	// and the signer refuses one in the past. Refusing it here keeps such a
	// create from taking one of the caller's daily creates.
	if solana != nil && !request.EnrollmentEnd.After(time.Now()) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Enrollment end must be in the future"})
		return
	}

	if request.Mode == "manual" && len(request.Coins) < 10 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "At least 10 coins must be provided when mode is manual"})
		return
	} else if request.Mode == "auto" && len(request.Coins) > 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Coins must not be provided when mode is auto"})
		return
	}

	var supportedCoins []models.CoinID
	if request.Mode == "manual" {
		supportedCoins = request.Coins

		result, err := app.CgClient.ValidateCoinsCached(supportedCoins)
		if err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{
				"error": "Failed to validate coins with CoinGecko",
			})
			return
		}

		if !result.AllValid {
			c.JSON(http.StatusBadRequest, gin.H{
				"error":         "Invalid coin IDs provided",
				"invalid_coins": result.Invalid,
			})
			return
		}
	} else {
		// An empty top-200 comes back as ErrEmptyTopCoins (pkg/coingecko), so it
		// lands in the same 503 as a fetch error instead of minting an
		// unjoinable coinless league.
		topIDs, err := app.CgClient.GetTopCoinIDsCached(200)
		if err != nil {
			c.JSON(http.StatusServiceUnavailable, gin.H{
				"error": "Failed to fetch top coins from CoinGecko",
			})
			return
		}
		supportedCoins = topIDs
	}

	entryCode := request.EntryCode

	pendingLeague := models.PendingLeague{
		Name:            request.Name,
		EntryCode:       &entryCode,
		CreatorUserID:   &user.PrivyUserID, // creator from the JWT, never the body
		EnrollmentStart: request.EnrollmentStart,
		EnrollmentEnd:   request.EnrollmentEnd,
		StartTime:       startTime, // == enrollment_end
		EndTime:         request.EndTime,
		EntryFee:        *request.EntryFee, // binding:"required" guarantees non-nil
		SupportedCoins:  supportedCoins,
		LeagueType:      "custom",
		// A missing flag is false, matching the DB default.
		SuperSubs:          request.SuperSubs != nil && *request.SuperSubs,
		FixedPrizeSplitBps: append([]int(nil), request.FixedPrizeSplitBps...),
	}
	if err := app.bindCreateDeployment(&pendingLeague, solana); err != nil {
		c.Error(err)
		return
	}
	app.applyDevLegacySettlement(&pendingLeague, request, solana)
	if len(pendingLeague.FixedPrizeSplitBps) > 0 && !createsMerkle(pendingLeague) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "fixed_prize_split_bps requires Merkle settlement"})
		return
	}

	created, err := app.createPendingLeague(c.Request.Context(), user, pendingLeague, solana != nil)
	if errors.Is(err, errSolanaCreateCapReached) {
		c.JSON(http.StatusTooManyRequests, gin.H{"error": errSolanaCreateLimit})
		return
	}
	if err != nil && store.IsUniqueViolation(err) {
		// Another request created the pending row between GetByName and Create.
		// A retry lands in the replay branch above.
		c.JSON(http.StatusConflict, gin.H{"error": "A league with this name was just created — please retry"})
		return
	} else if err != nil {
		c.Error(err)
		return
	}
	if solana != nil {
		app.respondSolanaCreate(c, http.StatusCreated, created, solana)
		return
	}

	response, err := app.issueBaseCreateVoucher(c.Request.Context(), request.WalletAddress, created)
	if err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusCreated, response)
}

// solanaLeagueCreatesPerDay caps each user's Solana league creates per UTC day.
// Each create draws about 0.0046 SOL of rent from the program's rent vault,
// and an empty vault blocks joins and claims (docs/DECISIONS.md, 2026-11-09).
const solanaLeagueCreatesPerDay = 3

// errSolanaCreateLimit is the error code for a user past the daily cap.
// packages/core API_ERROR_CODES lists it.
const errSolanaCreateLimit = "solana_create_limit"

var errSolanaCreateCapReached = errors.New("the user created today's maximum of Solana leagues")

// createPendingLeague inserts the pending league. A Solana create first takes
// one of the caller's daily creates, and gives it back when the insert fails,
// so a lost name race costs the caller nothing.
func (app *App) createPendingLeague(ctx context.Context, user models.User, pending models.PendingLeague, solana bool) (models.PendingLeague, error) {
	if !solana {
		return app.store.PendingLeague().Create(ctx, pending)
	}
	day := time.Now().UTC()
	ok, err := app.chainStore().TakeSolanaLeagueCreate(ctx, user.PrivyUserID, day, solanaLeagueCreatesPerDay)
	if err != nil {
		return models.PendingLeague{}, err
	}
	if !ok {
		return models.PendingLeague{}, errSolanaCreateCapReached
	}
	created, err := app.store.PendingLeague().Create(ctx, pending)
	if err != nil {
		// A failed give-back leaves the cap stricter, never looser.
		if releaseErr := app.chainStore().ReleaseSolanaLeagueCreate(context.WithoutCancel(ctx), user.PrivyUserID, day); releaseErr != nil {
			slog.Warn("could not give back a Solana league create", "user", user.PrivyUserID, "error", releaseErr)
		}
	}
	return created, err
}

// baseCreateSelector is the create function a Base pending league calls.
func (app *App) baseCreateSelector(pending models.PendingLeague) string {
	if createsMerkle(pending) {
		return "0x" + hex.EncodeToString(gateway.SelectorCreateLeagueV2)
	}
	return "0x" + hex.EncodeToString(gateway.SelectorCreateLeague)
}

// errPendingLeagueGone is a Base create replay whose pending league the cleanup
// deleted. The replay answers 409 with the code errPendingLeagueExpired. The
// client offers a retry, because the same request then creates the league
// again; a name conflict on the same status offers none.
var errPendingLeagueGone = errors.New("pending league is gone")

const errPendingLeagueExpired = "pending_league_expired"

// issueBaseCreateVoucher signs and records the create voucher of a Base pending
// league. The pending league UUID makes each digest unique, so two vouchers
// cannot collide on a shared nonce and deadline. A Merkle league becomes
// eligible for settlement at its enrollment end, when applications close.
//
// It stamps the pending league before it signs. The cleanup keeps a pending
// league for the voucher validity plus a buffer after its last stamp, so a
// create sent with any voucher signed for it still finds it. A stamp after
// the signature could find the league already deleted, with the voucher
// signed.
func (app *App) issueBaseCreateVoucher(ctx context.Context, walletAddress string, pending models.PendingLeague) (apimodels.VoucherResponse, error) {
	found, err := app.store.PendingLeague().MarkVoucherSigned(ctx, pending.ID)
	if err != nil {
		return apimodels.VoucherResponse{}, err
	}
	if !found {
		return apimodels.VoucherResponse{}, errPendingLeagueGone
	}
	caller := common.HexToAddress(walletAddress)
	if !createsMerkle(pending) {
		voucher, err := app.VoucherService.IssueCreateLeagueVoucher(ctx, caller, [16]byte(pending.ID))
		if err != nil {
			return apimodels.VoucherResponse{}, err
		}
		if err := app.persistVoucher(ctx, voucher, nil, &walletAddress, &pending.ID); err != nil {
			return apimodels.VoucherResponse{}, err
		}
		return apimodels.VoucherResponse{Voucher: voucher, LeagueID: &pending.ID}, nil
	}
	if pending.EnrollmentEnd.Unix() <= 0 {
		return apimodels.VoucherResponse{}, fmt.Errorf("pending league %s has no enrollment end", pending.ID)
	}
	voucher, err := app.VoucherService.IssueCreateLeagueVoucherV2(ctx, caller, [16]byte(pending.ID), uint64(pending.EnrollmentEnd.Unix()))
	if err != nil {
		return apimodels.VoucherResponse{}, err
	}
	row := &gateway.SignedVoucher{
		FunctionSelector: voucher.FunctionSelector, Nonce: voucher.Nonce, Deadline: voucher.Deadline,
		ExpectedValue: voucher.ExpectedValue, Referrer: voucher.Referrer, ReferralBps: voucher.ReferralBps,
		Digest: voucher.Digest, Signature: voucher.Signature,
	}
	if err := app.persistVoucher(ctx, row, nil, &walletAddress, &pending.ID); err != nil {
		return apimodels.VoucherResponse{}, err
	}
	response := apimodels.VoucherResponse{Voucher: voucher, LeagueID: &pending.ID, Encoding: encodingEVM}
	if app.chains != nil {
		deployment := app.chains.config.BaseDeployment
		chain, _ := app.deploymentOf(ctx, deployment)
		response.Chain, response.DeploymentID = chain.key, &deployment
	}
	return response, nil
}

// validateJoinTeam applies the reserves regime and the coin rules to a fresh
// join. It writes the 400 and returns false on the first failure.
func validateJoinTeam(c *gin.Context, league models.League, user models.User, joinRequest apimodels.JoinLeagueRequest) bool {
	// Reserves regime: a custom league with super_subs requires exactly 3 from
	// everyone, without it allows none from anyone including PRO, and a
	// scheduled league keeps the PRO-only rule.
	isCustom := league.EntryCode != nil
	if isCustom {
		if league.SuperSubs {
			if len(joinRequest.Reserves) != 3 {
				c.JSON(http.StatusBadRequest, gin.H{"error": "This league requires exactly 3 reserves"})
				return false
			}
		} else {
			if len(joinRequest.Reserves) > 0 {
				c.JSON(http.StatusBadRequest, gin.H{"error": "This league does not allow reserves"})
				return false
			}
		}
	} else {
		if !badges.UserIsPro(user) && len(joinRequest.Reserves) > 0 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Only pro users can provide reserves"})
			return false
		} else if badges.UserIsPro(user) && len(joinRequest.Reserves) != 3 {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Pro users must provide exactly 3 reserves"})
			return false
		}
	}

	supportedCoinsLookup := make(map[models.CoinID]bool)
	for _, coin := range league.SupportedCoins {
		supportedCoinsLookup[coin] = true
	}

	allTeamCoins := append([]models.CoinID{joinRequest.Captain}, joinRequest.Players[:]...)
	allTeamCoins = append(allTeamCoins, joinRequest.Reserves[:]...)

	for _, coin := range allTeamCoins {
		if !supportedCoinsLookup[coin] {
			c.JSON(http.StatusBadRequest, gin.H{"error": "One or more selected coins are not supported by this league"})
			return false
		}
	}

	teamSet := make(map[models.CoinID]bool)
	for _, coin := range allTeamCoins {
		teamSet[coin] = true
	}

	if len(teamSet) != len(allTeamCoins) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Duplicate coins are not allowed in team"})
		return false
	}

	// short_coins names the coins on this team the player bets DOWN on. Every
	// entry must be on the team, or a direction with no coin persists as
	// unreadable state. This runs after the uniqueness check because teamSet
	// is only a correct membership answer once duplicates are ruled out.
	// Duplicates inside short_coins collapse in NormalizeShortCoins: the
	// field is a set.
	for _, coin := range joinRequest.ShortCoins {
		if !teamSet[coin] {
			c.JSON(http.StatusBadRequest, gin.H{"error": "short_coins must name coins on the team"})
			return false
		}
	}
	return true
}
