package main

// LeagueCreated handler: league lifecycle, pending-league promotion, and
// crash-recovery correlation.
//
// The scheduleLeague loop owns the pending->leagues mapping write; this handler
// is the idempotent backstop that recovers the mapping when the scheduler
// crashed between tx-send and ConfirmFromPending. Path 1 recovers exactly, from
// the voucher correlation id the contract echoes back. Path 2 is the
// legacy-topic heuristic; its creator fallback can mis-map a contract id,
// which is why path 1 never falls back to it when the correlation id is
// present.

import (
	"bytes"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"html"
	"math/big"
	"reflect"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/google/uuid"
)

// handleLeagueCreated is the WebSocket subscription handler for the
// LeagueCreated event. The scheduleLeague loop owns the pending->leagues mapping
// write through ConfirmFromPending, so by the time this handler runs the mapping
// is normally committed and the handler no-ops. That makes it idempotent against
// both a catch-up replay of an old event and a live race with the scheduler's own
// write.
//
// The fallback covers the crash-recovery case, where the scheduler died between
// tx-send and ConfirmFromPending. Which path runs depends on whether the event
// carried the voucher correlation id:
//
//	Path 1 — exact, for the current 3-param LeagueCreated. The contract echoes
//	  back `voucher.leagueId`, and the backend always signs the pending league's
//	  UUID into that field (pkg/gateway/voucher.go reads the 16 UUID bytes
//	  big-endian as a uint256). That encoding is lossless, so the pending row is
//	  read by primary key, with no guessing.
//
//	Path 2 — heuristic, for the legacy 2-param LeagueCreated, which carried no
//	  correlation id (VoucherLeagueId == nil). It recovers the pending UUID by
//	  decoding the source tx calldata for the voucher signature, then by matching
//	  the creator wallet's latest unconsumed createLeague voucher. Both are
//	  inference, and the creator fallback is what mis-mapped the 9 corrupted ids.
//
// Path 2 serves the legacy event, and every deployed Gateway still emits it, so
// it is live today rather than historical. Delete it with
// recoverPendingFromTxWithClient, recoverPendingByCreator and the legacy topic
// machinery in gatewaylogs.go once no deployment emits the legacy topic;
// legacytopic_retirement_test.go fails the build on that day and lists the
// deletions. Path 1 is a strict improvement and needs no fallback.
//
// The scheduler's own receipt path (leagues.go step 6) needs neither path: it
// promotes the pending row it already holds, under either event shape. Both
// paths here serve the crash-recovery case, where that context is gone.
func handleLeagueCreated(ctx context.Context, s store.Store, gwClient *gateway.Client, ev *gateway.GatewayLeagueCreated) error {
	contractId := ev.LeagueId.Uint64()

	// nil user skips the visibility predicate; this is a trusted internal caller,
	// and the on-chain signature is the authorization.
	_, lookupErr := s.League().GetByContractID(ctx, contractId, nil)
	if lookupErr == nil {
		// The mapping exists, so the scheduler-side write succeeded.
		return nil
	}
	if errors.Is(lookupErr, store.ErrAmbiguousContractID) {
		// Two or more rows share this contract id. Writing another row compounds
		// the duplicate, so log loudly and stop; the rows need a data cleanup.
		logf("ERROR: handleLeagueCreated: contract id %d has ambiguous (multi-row) mapping — refusing to write another row. Phase 2 cleanup required. tx=%s\n",
			contractId, ev.Raw.TxHash.Hex())
		return nil
	}
	if !s.IsErrNotFound(lookupErr) {
		return fmt.Errorf("GetByContractID for contract id %d: %w", contractId, lookupErr)
	}

	// Not found: the scheduler-side write never happened, so this is the
	// crash-recovery path. Recover the pending UUID by one of the two paths in
	// the doc comment.

	// Path 1. A non-nil VoucherLeagueId means the log used the current 3-param
	// topic; parseLegacyLeagueCreated leaves it nil.
	if ev.VoucherLeagueId != nil {
		if pendingID, ok := pendingIDFromVoucherLeagueID(ev.VoucherLeagueId); ok {
			return confirmByVoucherLeagueID(ctx, s, ev, contractId, pendingID)
		}
		// Wider than 128 bits, so it is not a UUID. The backend only signs
		// pending-league UUIDs into this field, so this league was created with a
		// voucher another issuer signed. Nothing to correlate against, so let the
		// heuristics try.
		logf("WARN: handleLeagueCreated: contract id %d carries a non-UUID voucherLeagueId (%s) — not a voucher this backend issued; falling back to heuristic recovery. tx=%s\n",
			contractId, ev.VoucherLeagueId.String(), ev.Raw.TxHash.Hex())
	}

	// Path 2, legacy topic only: infer the pending UUID from the tx calldata.
	pendingID, voucherDigest, recoverErr := recoverPendingFromTxWithClient(ctx, s, gwClient, ev)
	if recoverErr != nil {
		// The outer tx is not a direct Gateway.createLeague call — a smart-account
		// wallet, multisig, or relayer, for example — so the calldata parse cannot
		// recover the voucher signature. Recover from the event's `creator` topic
		// instead: it is msg.sender at the Gateway, which the EIP-712 contract makes
		// equal to the voucher's `caller`. The scheduler's own broadcasts always use
		// the direct createLeague selector, so this path is reached only for
		// externally submitted wrapped calls and cannot race a scheduler wave.
		altID, altDigest, altErr := recoverPendingByCreator(ctx, s, ev.Creator.Hex())
		if altErr == nil {
			logf("handleLeagueCreated: calldata-parse failed (%v) — recovered via creator address %s -> pending %s\n",
				recoverErr, ev.Creator.Hex(), altID)
			pendingID, voucherDigest = altID, altDigest
		} else {
			// Both paths exhausted. Never propagate this error to the WS
			// subscription loop: it would reconnect, re-deliver the same bad event
			// and livelock chain sync. Lose the event and leave the ERROR line for
			// an operator.
			logf("ERROR: handleLeagueCreated: cannot recover pending UUID for contract id %d (tx=%s): calldata-parse: %v; creator-fallback: %v — event SKIPPED\n",
				contractId, ev.Raw.TxHash.Hex(), recoverErr, altErr)
			return nil
		}
	}

	return confirmPendingLeague(ctx, s, contractId, pendingID, voucherDigest, ev.Raw.TxHash.Hex(), "calldata/creator heuristic")
}

// pendingIDFromVoucherLeagueID reverses the UUID-to-uint256 encoding the voucher
// signer applies in pkg/gateway/voucher.go: the 16 UUID bytes read big-endian.
// FillBytes writes the value right-aligned and zero-padded into 16 bytes, the
// exact inverse for any value that fits.
//
// ok is false when the value cannot be a UUID, meaning negative or wider than
// 128 bits. FillBytes panics rather than truncate in that case, so the width
// check is load-bearing.
func pendingIDFromVoucherLeagueID(voucherLeagueID *big.Int) (models.LeagueID, bool) {
	if voucherLeagueID == nil || voucherLeagueID.Sign() < 0 || voucherLeagueID.BitLen() > 128 {
		return uuid.Nil, false
	}
	var raw [16]byte
	voucherLeagueID.FillBytes(raw[:])
	return models.LeagueID(raw), true
}

// confirmByVoucherLeagueID is path 1 of handleLeagueCreated's recovery: the
// event carried the correlation id, so the pending league is known exactly.
//
// The voucher digest is resolved separately because ConfirmFromPending consumes
// the voucher by digest and the event carries none. That lookup is scoped by
// both creator wallet and pending league, so it cannot select another league's
// voucher even under a concurrent wave. A miss is not fatal: the promotion is
// what matters, and the TTL sweep reaps an unconsumed voucher row.
func confirmByVoucherLeagueID(ctx context.Context, s store.Store, ev *gateway.GatewayLeagueCreated, contractId uint64, pendingID models.LeagueID) error {
	if _, err := s.PendingLeague().GetByID(ctx, pendingID); err != nil {
		if s.IsErrNotFound(err) {
			// The correlation id is authoritative, so a miss must not fall back to
			// guessing — guessing is what corrupted contract ids 19, 25, 26, 27, 28,
			// 29, 31, 34 and 38. Either the TTL sweep reaped the pending row before
			// the tx mined, or it was promoted under a different contract id. Log
			// loudly and return nil: propagating reconnects the WS and re-delivers
			// this event forever.
			logf("ERROR: handleLeagueCreated: voucherLeagueId %s (contract id %d, tx=%s) matches no pending_leagues row — event SKIPPED, manual reconciliation required\n",
				pendingID, contractId, ev.Raw.TxHash.Hex())
			return nil
		}
		return fmt.Errorf("PendingLeague GetByID(%s) for contract id %d: %w", pendingID, contractId, err)
	}

	voucherDigest := ""
	var err error
	// A pending league holds a createLeague or a createLeagueV2 voucher, never both.
	for _, selector := range [][]byte{gateway.SelectorCreateLeague, gateway.SelectorCreateLeagueV2} {
		var voucher models.Voucher
		voucher, err = s.Voucher().GetLatestUnconsumedByWalletAndLeague(ctx, ev.Creator.Hex(), pendingID, "0x"+hex.EncodeToString(selector))
		if err == nil {
			voucherDigest = voucher.Digest
			break
		}
	}
	if voucherDigest == "" {
		logf("Warning: handleLeagueCreated: no unconsumed createLeague voucher for wallet %s / pending %s (%v) — promoting anyway; the voucher row stays unconsumed for the TTL sweep\n",
			ev.Creator.Hex(), pendingID, err)
	}

	return confirmPendingLeague(ctx, s, contractId, pendingID, voucherDigest, ev.Raw.TxHash.Hex(), "voucher correlation id")
}

// promoteLeague is the one place a pending league becomes a live, announced one.
// Confirming and announcing are bundled here so they cannot become two facts a
// caller has to keep in sync; every promotion path must go through this
// function.
//
// It returns the promoted league and ConfirmFromPending's error uninterpreted:
// createOneTier logs it and continues to the next league, while
// confirmPendingLeague treats a UNIQUE violation from a racing writer as an
// idempotent replay. Only a nil error announces.
//
// Known gap: confirming and announcing are two writes, not one transaction, so a
// crash between them loses that league's push, inbox and Telegram announcement
// permanently. A transaction would let the advisory announce path roll back a
// promotion that has already committed on-chain, which is worse.
//
// Confirmed is not joinable. A scheduled league's EnrollmentStart is typically
// one to three EnrollmentDurations in the future at confirm time:
// scheduleEnrollment anchors a new wave at the previous wave's last slot's
// EnrollmentEnd, and createOneTier shifts each league further by its stagger
// offset. Announcing then links every push and Telegram post to a league whose
// card still says "Not open yet", so announce inline only when the league is
// already joinable — the common case for a custom league, whose EnrollmentStart
// defaults to now. runAnnounceOpenLeagues covers the rest.
func promoteLeague(ctx context.Context, s store.Store, pendingID models.LeagueID, contractLeagueID *uint64, deploymentID *string, voucherDigest string) (models.League, error) {
	league, err := s.League().ConfirmFromPending(ctx, pendingID, contractLeagueID, deploymentID, voucherDigest)
	if err != nil {
		return league, err
	}
	if err := s.Notify(ctx, "league_confirmed", pendingID.String()); err != nil {
		logf("Warning: pg_notify league_confirmed failed for %s: %v\n", pendingID, err)
	}
	// The league exists on chain, so its fire is minted however the confirmation
	// got here.
	//
	// createOneTier settles the fire it claimed, but only on the paths that
	// return: a WaitMined timeout returns tierIndeterminate and DELIBERATELY
	// leaves the row claimed, because the transaction may still mine. When it
	// does mine, this is where we find out — and without this the row stays
	// claimed forever. Nothing settles a claimed row later: retryFailedFires
	// steps past it and ClaimForManualMint refuses it as on-the-wire, so an
	// operator could not even mint it by hand.
	settleFireForLeague(ctx, s, league)
	// Plant the schedule's bots once the league is on chain. A custom league
	// has no ScheduleJobID and is a no-op.
	applyScheduledBots(ctx, s, league, time.Now().UTC())

	if !time.Now().Before(league.EnrollmentStart) {
		announcePublishedLeague(ctx, s, pendingID)
	}
	return league, nil
}

// settleFireForLeague records a confirmed league against the fire that produced
// it.
//
// Idempotent by construction: SetOutcome is an unconditional write keyed on
// (job_id, fire_at), and a league that already settled minted writes the same
// row again. A league with no schedule identity — every custom league, and
// everything the wave planner minted — has no fire to settle.
func settleFireForLeague(ctx context.Context, s store.Store, league models.League) {
	if league.ScheduleJobID == nil || league.ScheduledFireAt == nil {
		return
	}
	leagueID := uuid.UUID(league.ID)
	if err := s.ScheduledJobFire().SetOutcome(ctx,
		*league.ScheduleJobID, *league.ScheduledFireAt,
		models.FireMinted, "confirmed on chain", &leagueID, nil); err != nil {
		logErrorf("WARN: settling fire %s for %s: %v\n",
			league.ScheduledFireAt.Format(time.RFC3339), league.Name, err)
	}
}

// confirmPendingLeague is the crash-recovery tail of handleLeagueCreated's two
// fallback paths: promote the pending row under contractId, and treat a racing
// duplicate insert as an idempotent replay. `via` names the path that produced
// pendingID, so the logs distinguish an exact correlation-id promotion from a
// heuristic one.
func confirmPendingLeague(ctx context.Context, s store.Store, contractId uint64, pendingID models.LeagueID, voucherDigest, txHash, via string) error {
	if _, err := promoteLeague(ctx, s, pendingID, &contractId, baseDeploymentID, voucherDigest); err != nil {
		// ConfirmFromPending absorbs concurrent confirms of the same pending ID.
		// A violation here means another league holds the name, contract ID, or schedule fire.
		// Log the collision at WARN and return nil so the event subscriber does not loop.
		if store.IsUniqueViolation(err) {
			logErrorf("WARN: handleLeagueCreated: unique constraint collision confirming pending %s for contract id %d: %v — pending row and voucher untouched\n", pendingID, contractId, err)
			return nil
		}
		return fmt.Errorf("ConfirmFromPending fallback (contract id %d, pending %s): %w", contractId, pendingID, err)
	}
	logf("handleLeagueCreated recovered pending %s -> contract id %d via %s (tx %s)\n", pendingID, contractId, via, txHash)
	return nil
}

// announcePublishedLeague tells the fleet a league is visible to join.
//
// Confirmed is not joinable (see promoteLeague), so this is called from two
// places at two moments: inline from promoteLeague when a league is already open
// at confirm time, and from the deferred runAnnounceOpenLeagues tick once
// EnrollmentStart arrives for one that was not. MarkAnnouncedIfNull's atomic
// claim makes every call after the first a no-op, from either source: the second
// caller sees claimed=false and returns before it touches Pusher, Telegram or
// the inbox.
//
// Everything after that claim is advisory. A failed re-read or fan-out is logged
// and swallowed, because returning an error fails a chain-event handler and
// replays a promotion that has already committed.
//
// Private leagues are claimed, so the tick stops re-fetching them, but never
// announced: an entry code is the invitation, and a broadcast hands the league
// to the people it was withheld from. This filter belongs at the call site
// rather than in pkg/notifications, because the emitter must not have to know
// which league kinds are secret.
func announcePublishedLeague(ctx context.Context, s store.Store, leagueID models.LeagueID) {
	// nil user is an unfiltered read for a trusted internal caller. The privacy
	// decision is the EntryCode check below, made explicitly rather than through a
	// visibility predicate meant for HTTP callers.
	league, err := s.League().GetByID(ctx, leagueID, nil)
	if err != nil {
		logf("Warning: league_published announce: re-read %s failed: %v\n", leagueID, err)
		return
	}

	claimed, err := s.League().MarkAnnouncedIfNull(ctx, leagueID)
	if err != nil {
		logf("Warning: league_published announce: mark announced for %s failed: %v\n", leagueID, err)
		return
	}
	if !claimed {
		// An earlier call announced it. Normal on a repeat tick pass.
		return
	}

	// A hidden league is off the board, so announcing it would push every player
	// a notification and a Telegram post for something they cannot join.
	// MarkAnnouncedIfNull above has already claimed it, which is the right
	// order: the claim is permanent, so a league hidden before its announce
	// moment is never announced later either.
	if league.Hidden {
		return
	}

	if league.EntryCode != nil && *league.EntryCode != "" {
		return
	}
	postDiscordCard(league)
	if league.DiscordGuildID != nil || league.Unlisted {
		return
	}
	sent, err := notifications.EmitLeaguePublished(ctx, s, Pusher, league)
	if err != nil {
		logf("Warning: league_published announce for %s failed: %v\n", leagueID, err)
		return
	}
	logf("league_published: announced %q to %d users\n", league.Name, sent)

	// Telegram keeps its own per-league dedup rather than gate on sent > 0. sent
	// is the inbox recipient count, and it reads zero for two different reasons:
	// a replay of this call, where every eligible user already has a row, or a
	// deployment with few or no registered users. Gating on sent silences the
	// second case, and reaching people who are not users yet is the purpose of a
	// public group broadcast. MarkAnnounced asks whether this league was marked
	// before, which stays correct however many users exist. The league-level claim
	// above already makes a second call a no-op, so this is a second, independent
	// guard for a future caller that bypasses the claim.
	//
	// Called whether or not Telegram is configured: TelegramBot.Announce is
	// nil-receiver-safe, and a conditional here would make the dedup untestable
	// without a live dispatcher.
	if announced, err := s.Telegram().MarkAnnounced(ctx, leagueID); err != nil {
		logf("Warning: telegram: mark announced for %s failed: %v\n", leagueID, err)
	} else if announced {
		// Both the join button and the preview card are paths on
		// TelegramWebAppURL. With no origin the message is a dead button and no
		// card, so it is skipped. MarkAnnounced has already claimed the league,
		// so a later config fix does not resend it.
		if TelegramWebAppURL == "" {
			logf("Telegram: skipping %q — no web_app_url configured for the card preview or the join button\n", league.Name)
		} else {
			text, previewURL := telegramAnnouncement(league)
			TelegramBot.Announce(text, previewURL)
		}
	}
}

// telegramAnnouncement builds the announcement: league name, type, entry fee,
// and a join button (docs/DECISIONS.md, 2026-09-09).
//
// previewURL is this league's own page, while the visible button is the
// leagues list. link_preview_options.url picks the card independently of the
// text, so the card still carries this league's own numbers and art
// (docs/DECISIONS.md, 2026-09-04).
//
// "Public" is not read off a field. announcePublishedLeague returns before
// this point for any league that carries an entry code.
func telegramAnnouncement(league models.League) (text, previewURL string) {
	// TrimSuffix, not a plain concatenation: a web_app_url with a trailing
	// slash doubles up into "https://host//leagues/...".
	base := strings.TrimSuffix(TelegramWebAppURL, "/")
	previewURL = base + "/leagues/" + league.ID.String()
	// The join button lands on the leagues list. "/dashboard" is not a route:
	// it reaches the list only through the SPA catch-all redirect.
	joinURL := base + "/leagues"
	text = fmt.Sprintf(
		"NEW LEAGUE: %s\n\n🫵Public\n💰%s\n\n<a href=\"%s\">CLICK AND JOIN NOW</a>",
		html.EscapeString(league.Name), entryFeeLine(league.EntryFee),
		html.EscapeString(joinURL),
	)
	return text, previewURL
}

// entryFeeLine names the price the way the app does: a free league reads
// "Free entry", not "0 USDC entry fee".
func entryFeeLine(entryFeeCents uint) string {
	if entryFeeCents == 0 {
		return "Free entry"
	}
	return formatEntryFeeUSDC(entryFeeCents) + " USDC entry fee"
}

// formatEntryFeeUSDC renders League.EntryFee, which is cents-scale minor units
// and not USDC's 6-decimal atomic scale (see the field in models.go). Whole
// dollars print as "5", a fractional fee as "4.50".
func formatEntryFeeUSDC(entryFeeCents uint) string {
	whole, cents := entryFeeCents/100, entryFeeCents%100
	if cents == 0 {
		return fmt.Sprintf("%d", whole)
	}
	return fmt.Sprintf("%d.%02d", whole, cents)
}

// runAnnounceOpenLeagues is the deferred half of announcePublishedLeague:
// promoteLeague announces inline only when a league is already joinable at
// confirm time, which a scheduled league rarely is. This tick tells the fleet
// once EnrollmentStart arrives for the leagues promoteLeague skipped.
//
// It re-evaluates a condition on every pass — which leagues are open now —
// rather than reacting to an event, so handing every enrolling league to
// announcePublishedLeague on every tick is safe. It tracks nothing itself:
// MarkAnnouncedIfNull's claim makes a repeat call one UPDATE that matches zero
// rows, so a pass costs one query plus N no-ops and exactly one broadcast on the
// first tick after EnrollmentStart passes.
func runAnnounceOpenLeagues(ctx context.Context, s store.Store) {
	leagues, err := s.League().List(ctx, store.LeagueFilter{EnrollmentStatus: store.EnrollmentEnrolling}, nil)
	if err != nil {
		logf("Warning: runAnnounceOpenLeagues: list failed: %v\n", err)
		return
	}
	for _, league := range leagues {
		announcePublishedLeague(ctx, s, league.ID)
	}
}

// recoverPendingFromTxWithClient fetches the source tx by hash, decodes its
// calldata against the Gateway ABI to recover the createLeague voucher struct,
// then reads the vouchers row by signature to recover the pending UUID. A
// signature is unique by construction: every issued voucher has a fresh nonce
// and payload.
//
// It costs one RPC call, one database lookup and a calldata ABI decode, so only
// handleLeagueCreated's crash-recovery path may call it, never the happy path.
func recoverPendingFromTxWithClient(ctx context.Context, s store.Store, gwClient *gateway.Client, ev *gateway.GatewayLeagueCreated) (models.LeagueID, string, error) {
	// No transport, no calldata. Report an ordinary recovery failure so the
	// caller's creator-address fallback still runs; a nil dereference here takes
	// down the sync goroutine.
	if gwClient == nil || gwClient.EthClient == nil {
		return uuid.Nil, "", fmt.Errorf("no RPC client available to fetch tx %s", ev.Raw.TxHash.Hex())
	}

	tx, _, err := gwClient.EthClient.TransactionByHash(ctx, ev.Raw.TxHash)
	if err != nil {
		return uuid.Nil, "", fmt.Errorf("TransactionByHash(%s): %w", ev.Raw.TxHash.Hex(), err)
	}

	// Decode the createLeague call's input to recover the voucher struct.
	parsedABI, err := abi.JSON(strings.NewReader(gateway.GatewayMetaData.ABI))
	if err != nil {
		return uuid.Nil, "", fmt.Errorf("parsing Gateway ABI: %w", err)
	}
	data := tx.Data()
	if len(data) < 4 {
		return uuid.Nil, "", fmt.Errorf("tx calldata too short (%d bytes)", len(data))
	}
	if !bytes.Equal(data[:4], gateway.SelectorCreateLeague) {
		return uuid.Nil, "", fmt.Errorf("tx selector %x is not createLeague (%x)", data[:4], gateway.SelectorCreateLeague)
	}
	method, err := parsedABI.MethodById(data[:4])
	if err != nil {
		return uuid.Nil, "", fmt.Errorf("MethodById: %w", err)
	}
	args, err := method.Inputs.Unpack(data[4:])
	if err != nil {
		return uuid.Nil, "", fmt.Errorf("Unpack inputs: %w", err)
	}
	if len(args) < 1 {
		return uuid.Nil, "", fmt.Errorf("expected at least 1 calldata arg, got %d", len(args))
	}

	// go-ethereum's Unpack returns an anonymous struct that mirrors
	// IGatewayVoucher but is not the abigen-generated type, so reflect reads the
	// Signature field instead of a type assertion.
	voucherVal := reflect.ValueOf(args[0])
	sigField := voucherVal.FieldByName("Signature")
	if !sigField.IsValid() {
		return uuid.Nil, "", fmt.Errorf("decoded calldata has no Signature field")
	}
	sigBytes, ok := sigField.Interface().([]byte)
	if !ok {
		return uuid.Nil, "", fmt.Errorf("Signature field is not []byte (got %T)", sigField.Interface())
	}
	sigHex := hexutil.Encode(sigBytes)

	voucher, err := s.Voucher().GetBySignature(ctx, sigHex)
	if err != nil {
		return uuid.Nil, "", fmt.Errorf("voucher lookup by signature: %w", err)
	}
	if voucher.LeagueID == nil {
		return uuid.Nil, "", fmt.Errorf("voucher %s has no LeagueID", voucher.Digest)
	}
	return *voucher.LeagueID, voucher.Digest, nil
}

// recoverPendingByCreator is handleLeagueCreated's second fallback, used when
// the calldata parse fails. It reads the latest unconsumed createLeague voucher
// for the wallet in the event's `creator` topic and returns the pending UUID and
// voucher digest ConfirmFromPending needs.
//
// The calldata parse always succeeds for the scheduler's own broadcasts, which
// use the canonical SelectorCreateLeague, so this runs only for externally
// submitted wrapped calls and cannot race a wave with several vouchers in
// flight.
func recoverPendingByCreator(ctx context.Context, s store.Store, creatorAddress string) (models.LeagueID, string, error) {
	createSelector := "0x" + hex.EncodeToString(gateway.SelectorCreateLeague)
	voucher, err := s.Voucher().GetLatestUnconsumedByWallet(ctx, creatorAddress, createSelector)
	if err != nil {
		return uuid.Nil, "", fmt.Errorf("creator-address voucher lookup (%s): %w", creatorAddress, err)
	}
	if voucher.LeagueID == nil {
		return uuid.Nil, "", fmt.Errorf("creator-address voucher %s has no LeagueID", voucher.Digest)
	}
	return *voucher.LeagueID, voucher.Digest, nil
}
