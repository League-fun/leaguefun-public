package main

// PlayerApplied handler: promotes a wallet's pending league participation into
// a confirmed league_participants row when the chain confirms the application.
//
// Two properties dominate this file:
//
//   - On a duplicate-affected contract id the wallet's own
//     pending_league_participants row is the only unambiguous evidence of which
//     league the user joined, so the ambiguous branch picks by that evidence.
//   - No self-healing branch may return a non-nil error: the WS reconnect loop
//     would re-deliver the same event forever. Loud ERROR logs replace error
//     returns.
//
// The handler is the inbox's marker-last exception: its core write is followed
// by a best-effort tail (prize-pool credit, badge transitions, voucher consume)
// that cannot share one Postgres transaction — see inbox.go.

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// handlePlayerApplied resolves the on-chain contract_league_id to a leagues
// row, then promotes the user's pending_league_participants row via
// promotePlayerApplied.
//
// On a duplicate-affected contract id GetByContractID returns
// store.ErrAmbiguousContractID, and the branch picks the candidate where the
// wallet has a pending_league_participants row: the API only writes a pending
// row against the one UUID the user POSTed /join against, so that row is
// unambiguous evidence of which league they joined.
//
// No self-healing branch may return a non-nil error, or the WS reconnect loop
// re-delivers the same event forever. Logs are loud instead.
func handlePlayerApplied(ctx context.Context, s store.Store, ev *gateway.GatewayPlayerApplied) error {
	walletStr := ev.Player.Hex()
	contractLeagueID := ev.LeagueId.Uint64()

	// Marker-last inbox dedup: the best-effort tail cannot share one transaction
	// (any in-tx statement error would abort the whole tx, defeating "log and
	// continue"), so the marker is checked at entry and written after a clean
	// run. Every step is idempotent, so a crash before the marker only re-runs
	// the body.
	if done, derr := s.ContractEvent().IsProcessed(ctx, ev.Raw.TxHash.Hex(), int(ev.Raw.Index)); derr != nil {
		return fmt.Errorf("inbox IsProcessed: %w", derr)
	} else if done {
		logf("PlayerApplied tx %s log %d already processed (inbox) — skipping\n", ev.Raw.TxHash.Hex(), ev.Raw.Index)
		return nil
	}

	// nil skips the visibility predicate: internal caller.
	league, err := s.League().GetByContractID(ctx, contractLeagueID, nil)
	if err == nil {
		// Happy path: single league row for this contract id.
		return promotePlayerApplied(ctx, s, league, ev)
	}
	if !errors.Is(err, store.ErrAmbiguousContractID) {
		return fmt.Errorf("failed to find league for contract id %d: %w", contractLeagueID, err)
	}

	// 2+ rows share this contract_league_id: pick the one where this wallet has
	// a pending participation.
	candidates, listErr := s.League().ListByContractID(ctx, contractLeagueID)
	if listErr != nil {
		return fmt.Errorf("ListByContractID(%d): %w", contractLeagueID, listErr)
	}

	var matched []models.League
	for _, c := range candidates {
		_, perr := s.PendingLeagueParticipant().GetByWalletAndLeague(ctx, walletStr, c.ID)
		if perr == nil {
			matched = append(matched, c)
			continue
		}
		if errors.Is(perr, store.ErrAmbiguousParticipantWallet) {
			logErrorf("ERROR: handlePlayerApplied: league %s has multiple pending participants for wallet %s: paid, no seat (tx=%s)\n",
				c.ID, walletStr, ev.Raw.TxHash.Hex())
			return nil
		}
		if !s.IsErrNotFound(perr) {
			return fmt.Errorf("GetByWalletAndLeague(%s, %s): %w", walletStr, c.ID, perr)
		}
		// Not found — try next candidate.
	}

	if len(matched) == 0 {
		// No pending participation in any candidate: a replay whose pending row was
		// already promoted, or a PlayerApplied that bypassed /join. Nothing to
		// mutate; log loudly, never return an error (livelock).
		candidateIDs := make([]string, 0, len(candidates))
		for _, c := range candidates {
			candidateIDs = append(candidateIDs, c.ID.String())
		}
		logErrorf("ERROR: handlePlayerApplied: ambiguous contract id %d (%d candidates: %v), wallet %s has NO matching pending participation: paid, no seat (tx=%s)\n",
			contractLeagueID, len(candidates), candidateIDs, walletStr, ev.Raw.TxHash.Hex())
		return nil
	}

	if len(matched) > 1 {
		// Several candidates have a pending row for this wallet: the earliest by
		// CreatedAt wins, the user's first expressed intent. Log loudly so an
		// operator can review the rest. CreatedAt is fetched once per candidate,
		// with errors propagated; a lookup inside the comparator would swallow a
		// failure into a zero time and a wrong tie-break.
		createdAt := make(map[uuid.UUID]time.Time, len(matched))
		for _, c := range matched {
			p, perr := s.PendingLeagueParticipant().GetByWalletAndLeague(ctx, walletStr, c.ID)
			if perr != nil {
				return fmt.Errorf("handlePlayerApplied: pending CreatedAt for league %s wallet %s: %w", c.ID, walletStr, perr)
			}
			createdAt[c.ID] = p.CreatedAt
		}
		sort.SliceStable(matched, func(i, j int) bool {
			return createdAt[matched[i].ID].Before(createdAt[matched[j].ID])
		})
		matchedIDs := make([]string, 0, len(matched))
		for _, c := range matched {
			matchedIDs = append(matchedIDs, c.ID.String())
		}
		logf("ERROR: handlePlayerApplied: ambiguous contract id %d, wallet %s has multiple matching pending participations across leagues %v — picking earliest-created %s (tx=%s)\n",
			contractLeagueID, walletStr, matchedIDs, matched[0].ID, ev.Raw.TxHash.Hex())
	}

	return promotePlayerApplied(ctx, s, matched[0], ev)
}

// promotePlayerApplied is the body of handlePlayerApplied once the league row
// is resolved, so the ambiguous branch can run it against its chosen
// candidate. NotFound and UniqueViolation are idempotent replays. The voucher
// consume is best-effort; apply vouchers are per-user-wallet, so they are not
// subject to the contract-id ambiguity.
func promotePlayerApplied(ctx context.Context, s store.Store, league models.League, ev *gateway.GatewayPlayerApplied) error {
	walletStr := ev.Player.Hex()

	// The Gateway admits a wallet to a league once, so a wallet already in it
	// makes this delivery a replay. A pending team that another account wrote on
	// the wallet since then never paid. The voucher stays: the wallet's latest
	// one may be for another league.
	_, err := s.LeagueParticipant().GetByWalletAndLeague(ctx, walletStr, league.ID)
	if err == nil || errors.Is(err, store.ErrAmbiguousParticipantWallet) {
		logf("PlayerApplied replay for %s in league %s: wallet already joined (tx=%s)\n", walletStr, league.ID, ev.Raw.TxHash.Hex())
		markPlayerApplied(ctx, s, ev)
		return nil
	}
	if !s.IsErrNotFound(err) {
		return fmt.Errorf("failed to fetch participant: %w", err)
	}

	pendingParticipation, err := payerTeam(ctx, s, league, walletStr)
	if err != nil {
		if s.IsErrNotFound(err) {
			logErrorf("ERROR: handlePlayerApplied: league %s has no pending participation for wallet %s: paid, no seat (tx=%s)\n", league.ID, walletStr, ev.Raw.TxHash.Hex())
			return nil
		}
		if errors.Is(err, store.ErrAmbiguousParticipantWallet) {
			logErrorf("ERROR: handlePlayerApplied: league %s has multiple pending participants for wallet %s and no application: paid, no seat (tx=%s)\n",
				league.ID, walletStr, ev.Raw.TxHash.Hex())
			return nil
		}
		return fmt.Errorf("failed to fetch pending participation: %w", err)
	}

	if err := confirmParticipation(ctx, s, pendingParticipation, wallet.Normalize(walletStr), ev.PrizePoolContribution.String()); err != nil {
		return fmt.Errorf("create participant block %d: %w", ev.Raw.BlockNumber, err)
	}

	// No referral attribution here: the split is baked into the apply voucher at
	// issuance, the contract accrues it and emits ReferralAccrued, and
	// handleReferralAccrued mirrors that. Recomputing here would diverge from
	// chain.

	voucher, err := s.Voucher().GetLatestUnconsumedByWallet(ctx, walletStr, hexutil.Encode(gateway.SelectorApplyLeague))
	if err == nil {
		if err := s.Voucher().MarkConsumed(ctx, voucher.Digest, time.Now()); err != nil {
			logf("Warning: failed to mark apply voucher %s consumed: %v\n", voucher.Digest, err)
		}
	}

	// Marker last, now that the core write and its tail have run. A failure here
	// only re-runs the idempotent body on the next delivery.
	markPlayerApplied(ctx, s, ev)

	return nil
}

// payerTeam is the pending team that paid. Where the wallet has an application,
// only its owner got a voucher, so no other account's team qualifies. A legacy
// league has no applications, and the wallet alone decides there.
func payerTeam(ctx context.Context, s store.Store, league models.League, walletStr string) (models.PendingLeagueParticipant, error) {
	normalized := wallet.Normalize(walletStr)
	owner, err := s.PendingLeagueParticipant().GetApplicationOwner(ctx, league.DeploymentID, league.ID, normalized)
	if s.IsErrNotFound(err) {
		return s.PendingLeagueParticipant().GetByWalletAndLeague(ctx, walletStr, league.ID)
	}
	if err != nil {
		return models.PendingLeagueParticipant{}, err
	}
	team, err := s.PendingLeagueParticipant().GetByLeagueAndUser(ctx, league.ID, owner)
	if err == nil && wallet.Normalize(team.WalletAddress) != normalized {
		return models.PendingLeagueParticipant{}, gorm.ErrRecordNotFound
	}
	return team, err
}

func markPlayerApplied(ctx context.Context, s store.Store, ev *gateway.GatewayPlayerApplied) {
	if _, err := s.ContractEvent().MarkProcessed(ctx, eventMarker(ev.Raw.BlockNumber, ev.Raw.TxHash.Hex(), ev.Raw.Index, "PlayerApplied")); err != nil {
		logf("Warning: inbox MarkProcessed for PlayerApplied tx %s log %d failed: %v\n", ev.Raw.TxHash.Hex(), ev.Raw.Index, err)
	}
}

// confirmParticipation promotes a Base pending participation to
// league_participants. contribution is the atomic amount the application added
// to the pool. A participant that already exists is an idempotent replay.
func confirmParticipation(ctx context.Context, s store.Store, pendingParticipation models.PendingLeagueParticipant, walletText, contribution string) error {
	mainParticipation := confirmedParticipant(pendingParticipation, walletText)

	if err := s.LeagueParticipant().Create(ctx, mainParticipation); err != nil {
		if !store.IsUniqueViolation(err) {
			return err
		}
		createErr := err
		if _, lookupErr := s.LeagueParticipant().GetByLeagueAndUser(ctx, pendingParticipation.LeagueID, pendingParticipation.UserID); lookupErr != nil {
			if s.IsErrNotFound(lookupErr) {
				return createErr
			}
			return fmt.Errorf("confirm participation replay lookup: %w", lookupErr)
		}
		logf("Participant already exists for league %s, wallet %s — idempotent replay\n", pendingParticipation.LeagueID, walletText)
	} else {
		// Fresh confirmation only, so a replay never double-credits prize_pool.
		// Best-effort: a failure only undercounts the display pool until the
		// reconcile corrects it; the on-chain pool is authoritative.
		if contribution != "" && contribution != "0" {
			if err := s.League().CreditPrizePool(ctx, pendingParticipation.LeagueID, contribution); err != nil {
				logf("Warning: CreditPrizePool league %s by %s failed: %v\n", pendingParticipation.LeagueID, contribution, err)
			}
		}

		if err := s.PendingLeagueParticipant().Delete(ctx, pendingParticipation.LeagueID, pendingParticipation.UserID); err != nil {
			logf("Warning: failed to delete pending participant (league %s, user %s): %v\n", pendingParticipation.LeagueID, pendingParticipation.UserID, err)
		}
		notifyConfirmed(ctx, s, pendingParticipation)
	}

	// The participation may have pushed the streak past a tier threshold.
	// MaybeEmitBadgeTransitions is idempotent on last_notified_streak, so the
	// replay path may fall through here too. Best-effort: never propagate.
	emitBadges(ctx, s, pendingParticipation.UserID)
	return nil
}

func confirmedParticipant(pending models.PendingLeagueParticipant, walletText string) models.LeagueParticipant {
	return models.LeagueParticipant{
		LeagueID:       pending.LeagueID,
		UserID:         pending.UserID,
		Captain:        pending.Captain,
		Players:        pending.Players,
		Reserves:       pending.Reserves,
		WalletAddress:  walletText,
		DiscordUserID:  pending.DiscordUserID,
		ScoringVersion: 2, // issue #34: new participations use segment-sum scoring
		// Normalize guarantees non-nil: a nil pgarray.StringArray encodes as SQL
		// NULL and short_coins is NOT NULL.
		ShortCoins: models.NormalizeShortCoins(pending.ShortCoins),
	}
}

func notifyConfirmed(ctx context.Context, s store.Store, pending models.PendingLeagueParticipant) {
	payload := pending.LeagueID.String() + "|" + string(pending.UserID)
	if err := s.Notify(ctx, "participation_confirmed", payload); err != nil {
		logf("Warning: pg_notify participation_confirmed failed: %v\n", err)
	}
}

func emitBadges(ctx context.Context, s store.Store, user models.UserID) {
	if err := notifications.MaybeEmitBadgeTransitions(ctx, s, Pusher, user, time.Now()); err != nil {
		logf("Warning: badge transition emit for user %s: %v\n", user, err)
	}
}
