package main

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strconv"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlementboot"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"gorm.io/gorm"
)

const solanaPaymentDecimals = 6

const solanaSignaturePage = 1000

// solanaLaggingNodeRetries bounds the rebinds of one pass to a node that is
// behind. Mainnet nodes behind one RPC endpoint differ by 1 to 6 slots.
const solanaLaggingNodeRetries = 3

// solanaChains holds each Solana deployment this scheduler runs, by deployment ID.
var solanaChains map[string]*solanaChain

type solanaChain struct {
	key        string
	chain      string
	genesis    string
	deployment solanaprogram.Deployment
	rpc        *solanatx.RPC
	store      store.Store
	db         *gorm.DB
	// signer and authority are nil when their keys are not set. The authority
	// publishes, cancels, and creates scheduled leagues.
	signer        *solanavoucher.Signer
	authority     ed25519.PrivateKey
	genesisProved bool
	now           func() time.Time
	// rentVaultAlert is the rent vault balance, in lamports, below which
	// checkRentVault alerts.
	rentVaultAlert uint64
}

func (c *solanaChain) clock() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

func buildSolanaChains(s store.Store, db *gorm.DB, settings config.Settlement, active []config.SolanaDeployment) map[string]*solanaChain {
	if len(active) == 0 {
		return nil
	}
	rpc, err := solanatx.NewRPC(settings.SolanaRPCURL, nil)
	if err != nil {
		for _, entry := range active {
			settlementboot.ReportSolanaDisabled(entry.Key, err)
		}
		return nil
	}
	var authority ed25519.PrivateKey
	if settings.SolanaSettlementAuthorityKey != "" {
		if authority, err = settlementboot.ParseSolanaKey("solana_settlement_authority_key", settings.SolanaSettlementAuthorityKey); err != nil {
			authority = nil
			settlementboot.ReportSolanaDisabled("settlement", err)
		}
	}
	signers := settlementboot.SolanaVoucherSigners(settings, active)
	chains := make(map[string]*solanaChain, len(active))
	for _, entry := range active {
		deployment, err := settlementboot.SolanaDeployment(entry)
		var genesis []byte
		if err == nil {
			genesis, err = solanatx.DecodeBase58(entry.GenesisHash)
		}
		var key string
		if err == nil && len(genesis) == 32 {
			key, err = chainidentity.ChainKey(chainidentity.FamilySolana, [32]byte(genesis))
		}
		if err != nil {
			settlementboot.ReportSolanaDisabled(entry.Key, err)
			continue
		}
		chains[string(deployment.ID)] = &solanaChain{
			key: entry.Key, chain: key, genesis: entry.GenesisHash, deployment: deployment, rpc: rpc,
			store: s, db: db, signer: signers[entry.Key], authority: authority,
			rentVaultAlert: entry.RentVaultAlertLamports,
		}
	}
	return chains
}

func (c *solanaChain) authorityKey() solanaprogram.PublicKey {
	return solanatx.PublicKeyOf(c.authority)
}

// readLeague reads a League account. found is false before the create lands.
func (c *solanaChain) readLeague(ctx context.Context, address solanaprogram.PublicKey) (solanaprogram.League, bool, error) {
	accounts, _, err := c.rpc.Accounts(ctx, []solanatx.PublicKey{address}, solanatx.Confirmed)
	if err != nil {
		return solanaprogram.League{}, false, err
	}
	if len(accounts) != 1 || accounts[0] == nil || accounts[0].Owner != c.deployment.Program {
		return solanaprogram.League{}, false, nil
	}
	league, err := solanaprogram.DecodeLeague(accounts[0].Data)
	return league, err == nil, err
}

// signatures returns the finalized signatures naming address, oldest first,
// down to and excluding afterSlot.
func (c *solanaChain) signatures(ctx context.Context, address solanaprogram.PublicKey, afterSlot, minContextSlot uint64) ([]solanaprogram.SignatureInfo, error) {
	var found []solanaprogram.SignatureInfo
	var before *solanatx.Signature
	for {
		page, err := solanaprogram.Signatures(ctx, c.rpc, address, before, solanaSignaturePage, minContextSlot)
		if err != nil {
			return nil, err
		}
		for _, info := range page {
			if info.Slot <= afterSlot {
				slices.Reverse(found)
				return found, nil
			}
			found = append(found, info)
		}
		if len(page) < solanaSignaturePage {
			slices.Reverse(found)
			return found, nil
		}
		before = &page[len(page)-1].Signature
	}
}

// publish publishes a finished or cancelled league's list. The program refuses
// a second publish, and the list is a function of finalized chain and
// leaderboard state, so a retry after any failure is safe.
func (c *solanaChain) publish(ctx context.Context, s store.Store, league models.League) error {
	if c.authority == nil || prizeFiles == nil || len(league.NativeLeagueReference) != 32 {
		return nil
	}
	address := solanaprogram.PublicKey(league.NativeLeagueReference)
	account, found, err := c.readLeague(ctx, address)
	if err != nil || !found || account.Settled {
		return err
	}
	var kind string
	var rows []prizefile.Row
	switch account.State {
	case solanaprogram.LeagueOpen:
		if uint64(c.clock().Unix()) < account.SettlementEligibleAt {
			return nil
		}
		kind = prizefile.KindPrize
		rows, err = prizeRows(ctx, s, league, new(big.Int).SetUint64(account.Pool), c.deployment.ProtocolFeeBPS, solanaRow)
	case solanaprogram.LeagueCancelled:
		kind = prizefile.KindRefund
		if rows, err = c.refundRows(ctx, address); err == nil {
			err = refundCoversPool(rows, new(big.Int).SetUint64(account.TreasurySeed), new(big.Int).SetUint64(account.Pool))
		}
	default:
		return nil
	}
	if err != nil {
		return err
	}
	built, err := storeList(ctx, s, league, kind, rows)
	if err != nil {
		return err
	}
	if !built.Total.IsUint64() {
		return fmt.Errorf("the %s list of league %s exceeds a u64 total", kind, league.ID)
	}
	// Retrying is safe because the program accepts only the first settlement
	// for this league, and storeList builds the same commitment each time.
	signature, err := c.rpc.SendAndConfirm(ctx, c.authority,
		c.deployment.PublishSettlement(c.authorityKey(), address, kind == prizefile.KindRefund, built.Root, built.Total.Uint64(), built.ListHash))
	if err != nil {
		return fmt.Errorf("publish the %s list of league %s: %w", kind, league.ID, err)
	}
	logf("Published the %s list of Solana league %s (%d leaves, tx %s)\n", kind, league.ID, len(rows), signature)
	return nil
}

func solanaRow(wallet string, amount *big.Int) (prizefile.Row, error) {
	key, err := solanatx.ParsePublicKey(wallet)
	return prizefile.Row{Account: key, Text: key.String(), Amount: amount}, err
}

// refundRows returns every positive join and sponsorship of the league, in
// chain order. It runs after the program reports the league cancelled, which
// stops both. The node may not hold the whole history; refundCoversPool checks.
func (c *solanaChain) refundRows(ctx context.Context, league solanaprogram.PublicKey) ([]prizefile.Row, error) {
	signatures, err := c.signatures(ctx, league, 0, 0)
	if err != nil {
		return nil, err
	}
	var rows []prizefile.Row
	for _, info := range signatures {
		if info.Failed {
			continue
		}
		events, err := c.deployment.Events(ctx, c.rpc, info.Signature)
		if err != nil {
			return nil, err
		}
		for _, event := range events {
			amount := event.Refundable
			switch {
			case event.League != league:
				continue
			case event.Name == "LeagueSponsored":
				amount = event.Amount
			case event.Name != "LeagueJoined":
				continue
			}
			if amount > 0 {
				rows = append(rows, prizefile.Row{Account: event.Account, Text: event.Account.String(), Amount: new(big.Int).SetUint64(amount)})
			}
		}
	}
	return rows, nil
}

// settle sends the operators' cancels and publishes the refund lists of
// cancelled leagues.
func (c *solanaChain) settle(ctx context.Context) error {
	if err := c.sendCancels(ctx); err != nil {
		return err
	}
	return publishCancelledLeagues(ctx, c.store, nil, nil, string(c.deployment.ID))
}

// sendCancels sends cancel_league for each operator request whose league is
// still open. The authority key needs the admin or maintainer role.
func (c *solanaChain) sendCancels(ctx context.Context) error {
	var requests []models.LeagueCancelRequest
	err := c.db.WithContext(ctx).Table("league_cancel_requests AS r").Select("r.*").
		Joins("JOIN leagues AS l ON l.id = r.league_id").
		Where("r.deployment_id = ? AND l.cancelled_at IS NULL", string(c.deployment.ID)).Find(&requests).Error
	if err != nil {
		return err
	}
	for _, request := range requests {
		address := solanaprogram.PublicKey(request.NativeLeagueReference)
		account, found, err := c.readLeague(ctx, address)
		if err != nil {
			return err
		}
		if !found || account.State != solanaprogram.LeagueOpen {
			continue
		}
		// Retrying is safe because each pass reads finalized state, and the
		// program accepts cancellation only while the league remains open.
		signature, err := c.rpc.SendAndConfirm(ctx, c.authority, c.deployment.CancelLeague(c.authorityKey(), address))
		if err != nil {
			logErrorf("ERROR: cancel of Solana league %s: %v (will retry next pass)\n", request.LeagueID, err)
			continue
		}
		logf("Cancelled Solana league %s (tx %s)\n", request.LeagueID, signature)
	}
	return nil
}

// readEvents reads the program's finalized transactions after the cursor and
// applies their events. The cursor is the last fully applied slot; a restart
// inside a slot reapplies it, and the contract_events markers make that a
// no-op.
func (c *solanaChain) readEvents(ctx context.Context) error {
	if !c.genesisProved {
		var genesis string
		if err := c.rpc.Call(ctx, "getGenesisHash", []any{}, &genesis); err != nil {
			return err
		}
		if genesis != c.genesis {
			return fmt.Errorf("Solana RPC serves genesis %s, not the configured %s", genesis, c.genesis)
		}
		c.genesisProved = true
	}
	// The signature query must run on a node at least as current as this slot;
	// otherwise a load balancer could pair a new watermark with an old event view.
	finalizedSlot, through, timeErr := c.finalizedTime(ctx)
	if timeErr != nil {
		logf("WARN: Solana %s: no finalized time this pass, so its leagues wait: %v\n", c.key, timeErr)
	}
	cursor, err := c.cursor(ctx)
	if err != nil {
		return err
	}
	signatures, err := c.signatures(ctx, c.deployment.Program, max(cursor, c.deployment.StartSlot), finalizedSlot)
	for attempt := 0; attempt < solanaLaggingNodeRetries; attempt++ {
		behind, ok := solanatx.ContextSlotBehind(err)
		if !ok || behind >= finalizedSlot {
			break
		}
		// The signature node can trail the getSlot node by a few slots. The
		// pass binds to the slot it serves, so the watermark still never passes
		// the event view.
		finalizedSlot = behind
		if timeErr == nil {
			var seconds int64
			if seconds, timeErr = c.rpc.BlockTime(ctx, behind); timeErr == nil {
				through = time.Unix(seconds, 0)
			}
		}
		signatures, err = c.signatures(ctx, c.deployment.Program, max(cursor, c.deployment.StartSlot), finalizedSlot)
	}
	if err != nil {
		return err
	}
	for i, info := range signatures {
		if !info.Failed {
			events, err := c.deployment.Events(ctx, c.rpc, info.Signature)
			if err != nil {
				return err
			}
			for _, event := range events {
				if err := c.apply(ctx, event); err != nil {
					return fmt.Errorf("%s event of %s: %w", event.Name, event.Signature, err)
				}
			}
		}
		if i == len(signatures)-1 || signatures[i+1].Slot != info.Slot {
			if err := c.saveCursor(ctx, info.Slot); err != nil {
				return err
			}
		}
	}
	if timeErr != nil {
		return fmt.Errorf("read finalized Solana time: %w", timeErr)
	}
	if err := c.expirePending(ctx, through); err != nil {
		return err
	}
	if err := c.saveIngested(ctx, cursor, through); err != nil {
		return err
	}
	markIngested(string(c.deployment.ID), through)
	return nil
}

// finalizedTime is the chain time of the finalized slot. Read before the
// signature list, it is a time through which the pass sees every transaction,
// even on a chain where the program was idle.
func (c *solanaChain) finalizedTime(ctx context.Context) (uint64, time.Time, error) {
	slot, err := c.rpc.Slot(ctx, solanatx.Finalized)
	if err != nil {
		return 0, time.Time{}, err
	}
	seconds, err := c.rpc.BlockTime(ctx, slot)
	if err != nil {
		return slot, time.Time{}, err
	}
	return slot, time.Unix(seconds, 0), nil
}

func (c *solanaChain) cursor(ctx context.Context) (uint64, error) {
	var row models.DeploymentCursor
	err := c.db.WithContext(ctx).Where("deployment_id = ?", string(c.deployment.ID)).Take(&row).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return strconv.ParseUint(row.LastProcessedHeight, 10, 64)
}

// saveIngested records how far this pass has read, for the API: an expired
// join voucher is failed only once this time is past its expiry. It never
// moves back, and it leaves the slot cursor alone when the row exists.
func (c *solanaChain) saveIngested(ctx context.Context, cursor uint64, through time.Time) error {
	return c.db.WithContext(ctx).Exec(`INSERT INTO deployment_cursors (deployment_id, last_processed_height, processed_through, updated_at)
		VALUES (?, ?, ?, now()) ON CONFLICT (deployment_id) DO UPDATE SET processed_through = GREATEST(deployment_cursors.processed_through, EXCLUDED.processed_through), updated_at = now()`,
		string(c.deployment.ID), strconv.FormatUint(cursor, 10), through.UTC()).Error
}

func (c *solanaChain) saveCursor(ctx context.Context, slot uint64) error {
	return c.db.WithContext(ctx).Exec(`INSERT INTO deployment_cursors (deployment_id, last_processed_height, updated_at)
		VALUES (?, ?, now()) ON CONFLICT (deployment_id) DO UPDATE SET last_processed_height = EXCLUDED.last_processed_height, updated_at = now()`,
		string(c.deployment.ID), strconv.FormatUint(slot, 10)).Error
}

// leagueAt finds the league row of a League account. A league another server
// created has none, and its events are skipped.
func (c *solanaChain) leagueAt(ctx context.Context, address solanaprogram.PublicKey) (models.League, bool, error) {
	var league models.League
	err := c.db.WithContext(ctx).Where("deployment_id = ? AND native_league_reference = ?", string(c.deployment.ID), address[:]).Take(&league).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return league, false, nil
	}
	return league, err == nil, err
}

func (c *solanaChain) apply(ctx context.Context, event solanaprogram.Event) error {
	marker := eventMarker(event.Slot, event.Signature.String(), uint(event.Ordinal), "Solana"+event.Name)
	switch event.Name {
	case "LeagueCreated":
		return c.onCreated(ctx, event, marker)
	case "ProBought":
		_, err := confirmProPurchase(ctx, c.store, string(c.deployment.ID), event.Account.String(), solanaEventKey(event),
			strconv.FormatUint(event.Amount, 10), event.Slot, marker)
		return err
	case "ReferralClaimed":
		return c.onReferralClaimed(ctx, event, marker)
	}
	league, found, err := c.leagueAt(ctx, event.League)
	if err != nil || !found {
		return err
	}
	switch event.Name {
	case "LeagueJoined":
		return c.onJoined(ctx, league, event, marker)
	case "LeagueSponsored":
		_, err := processOnce(ctx, c.store, marker, func(tx store.Store) error {
			if err := tx.League().CreditPrizePool(ctx, league.ID, strconv.FormatUint(event.Amount, 10)); err != nil {
				return err
			}
			return tx.League().CreditSponsorship(ctx, league.ID, sponsorEventCents(new(big.Int).SetUint64(event.Amount), solanaPaymentDecimals), c.clock().UTC())
		})
		return err
	case "LeagueCancelled":
		return recordCancelled(ctx, c.store, league, marker)
	case "SettlementPublished":
		return recordPublished(ctx, c.store, league, event.Root, event.Refund, strconv.FormatUint(event.Total, 10), event.ListHash, marker)
	case "SettlementClaimed":
		return recordClaimed(ctx, c.store, league, event.Index, marker)
	}
	return nil
}

// solanaEventKey identifies one event. A transaction can carry several
// buyers' buy_pro or joins, so the event, not the signature, is the key.
func solanaEventKey(event solanaprogram.Event) string {
	return fmt.Sprintf("%s:%d", event.Signature, event.Ordinal)
}

// repairSeedCredits gives the seed to a free seeded league that a scheduler
// without the onCreated seed credit promoted. The scheduler runs it at boot,
// after the previous process has stopped, so no create can land in between.
//
// The repair is exact for a free league at '0': a free join adds 0 and a
// LeagueSponsored event credits the pool, so the whole pool is the seed. The
// seed is sponsor_amount_usdt in cents; one cent is 10^4 atomic units.
func (c *solanaChain) repairSeedCredits(ctx context.Context) {
	res := c.db.WithContext(ctx).Exec(`UPDATE leagues SET prize_pool = (sponsor_amount_usdt::numeric * 10000)::text
		WHERE deployment_id = ? AND prize_pool = '0' AND entry_fee = 0 AND sponsor_amount_usdt > 0`, string(c.deployment.ID))
	if res.Error != nil {
		logErrorf("Solana %s: seed credit repair failed: %v\n", c.key, res.Error)
		return
	}
	if res.RowsAffected > 0 {
		logf("Solana %s: credited the treasury seed to %d league(s)\n", c.key, res.RowsAffected)
	}
}

// onCreated promotes the pending league and writes the treasury seed, which
// the program puts in the pool at create. The write commits with the marker,
// not with the promotion, so a retry after a crash between the two still
// writes it. SeedPrizePool writes only over '0', so the boot repair and this
// handler cannot both add the seed.
func (c *solanaChain) onCreated(ctx context.Context, event solanaprogram.Event, marker models.ContractEvent) error {
	var pending models.PendingLeague
	err := c.db.WithContext(ctx).Where("deployment_id = ? AND native_league_reference = ?", string(c.deployment.ID), event.League[:]).Take(&pending).Error
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if err == nil {
		if _, err := promoteLeague(ctx, c.store, pending.ID, nil, nil, ""); err != nil {
			return err
		}
		logf("Solana league %s promoted from its finalized create\n", pending.ID)
	}
	league, found, err := c.leagueAt(ctx, event.League)
	if err != nil {
		return err
	}
	_, err = processOnce(ctx, c.store, marker, func(tx store.Store) error {
		if !found || event.TreasurySeed == 0 {
			return nil
		}
		return tx.League().SeedPrizePool(ctx, league.ID, strconv.FormatUint(event.TreasurySeed, 10))
	})
	return err
}

// onJoined seats the team of the account that holds the wallet's application,
// credits the pool, and records the referral share the join paid. Only that
// account got a voucher, so a pending team of another account on the wallet
// never paid, on the first attempt or on a retry.
//
// The seat, the credit and the marker commit together. Solana has no prize_pool
// reconcile, and the program adds every paid join to its pool, so the credit
// follows the event, not the seat.
func (c *solanaChain) onJoined(ctx context.Context, league models.League, event solanaprogram.Event, marker models.ContractEvent) error {
	if done, err := c.store.ContractEvent().IsProcessed(ctx, marker.TxHash, marker.LogIndex); err != nil || done {
		return err
	}
	wallet := event.Account.String()
	// join_league needs the wallet's token account, so a landed join means the
	// account existed, and the API offers its create no second time
	// (docs/DECISIONS.md, 2026-11-09). The write repeats safely on a retry.
	if err := c.db.WithContext(ctx).Exec(`INSERT INTO solana_sponsored_token_accounts (deployment_id, wallet_address, league_id, offered_until, landed)
		VALUES (?, ?, ?, ?, TRUE) ON CONFLICT (deployment_id, wallet_address) DO UPDATE SET landed = TRUE`,
		string(c.deployment.ID), wallet, league.ID, c.clock().UTC()).Error; err != nil {
		return err
	}
	skip := func(reason string) error {
		logErrorf("ERROR: Solana join of %s in league %s has %s: paid, no seat (tx %s)\n", wallet, league.ID, reason, marker.TxHash)
		_, err := processOnce(ctx, c.store, marker, func(tx store.Store) error { return creditJoin(ctx, tx, league, event) })
		return err
	}
	var application models.LeagueApplication
	err := c.db.WithContext(ctx).Where("deployment_id = ? AND league_id = ? AND wallet_address = ?",
		string(c.deployment.ID), league.ID, wallet).Take(&application).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return skip("no application")
	}
	if err != nil {
		return err
	}
	referee := application.UserID
	pending, err := c.store.PendingLeagueParticipant().GetByLeagueAndUser(ctx, league.ID, referee)
	if err != nil && !c.store.IsErrNotFound(err) {
		return err
	}
	seat := err == nil && pending.WalletAddress == wallet
	if !seat {
		// A second payment on the voucher finds the participant, and still owes
		// the pool and the referral credit.
		var participant models.LeagueParticipant
		err := c.db.WithContext(ctx).Where("league_id = ? AND user_id = ? AND wallet_address = ?", league.ID, referee, wallet).Take(&participant).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return skip("no pending team")
		}
		if err != nil {
			return err
		}
	}
	credit, err := c.referralCredit(ctx, league, referee, event)
	if err != nil {
		return err
	}
	seated := false
	_, err = processOnce(ctx, c.store, marker, func(tx store.Store) error {
		if seat {
			var err error
			if seated, err = seatTeam(ctx, tx, pending, wallet); err != nil {
				return err
			}
		}
		if err := creditJoin(ctx, tx, league, event); err != nil {
			return err
		}
		if credit == nil {
			return nil
		}
		return tx.Referral().MirrorReferralAccrued(ctx, *credit)
	})
	if err != nil {
		return err
	}
	if seated {
		notifyConfirmed(ctx, c.store, pending)
		emitBadges(ctx, c.store, referee)
	}
	return nil
}

// seatTeam promotes a pending team inside a transaction. It reads first: a
// unique violation would abort the transaction. seated is false when the team
// already has its seat.
func seatTeam(ctx context.Context, tx store.Store, pending models.PendingLeagueParticipant, wallet string) (seated bool, err error) {
	exists, err := tx.LeagueParticipant().Exists(ctx, pending.LeagueID, pending.UserID)
	if err != nil {
		return false, err
	}
	if !exists {
		if err := tx.LeagueParticipant().Create(ctx, confirmedParticipant(pending, wallet)); err != nil {
			return false, err
		}
	}
	return !exists, tx.PendingLeagueParticipant().Delete(ctx, pending.LeagueID, pending.UserID)
}

func creditJoin(ctx context.Context, tx store.Store, league models.League, event solanaprogram.Event) error {
	if event.Refundable == 0 {
		return nil
	}
	return tx.League().CreditPrizePool(ctx, league.ID, strconv.FormatUint(event.Refundable, 10))
}

// referralCredit is the product row of a join's referral share, or nil when
// the join paid none or the referee has no referrer on record. The second case
// is a skipped money event: the chain credited a referrer the mirror cannot name.
func (c *solanaChain) referralCredit(ctx context.Context, league models.League, referee models.UserID, event solanaprogram.Event) (*models.ReferralCredit, error) {
	if event.ReferralAmount == 0 {
		return nil, nil
	}
	user, err := c.store.User().GetByPrivyID(ctx, referee)
	if err != nil {
		return nil, err
	}
	if user.ReferrerUserID == nil {
		reportReferralSkip("Solana join in league %s paid a referral share of %d, but %s has no referrer: skipped (tx %s)",
			league.ID, event.ReferralAmount, referee, event.Signature)
		return nil, nil
	}
	var application models.LeagueApplication
	if err := c.db.WithContext(ctx).Where("league_id = ? AND user_id = ?", league.ID, referee).Order("created_at DESC, id DESC").Take(&application).Error; err != nil {
		return nil, err
	}
	fee := int64(event.ProtocolFee)
	deployment := string(c.deployment.ID)
	source := solanaEventKey(event)
	return &models.ReferralCredit{
		LeagueID: league.ID, RefereeUserID: referee, ReferrerUserID: *user.ReferrerUserID,
		AmountUSDT: int64(event.ReferralAmount), GrossFee: &fee, SplitBps: int(application.VoucherReferralBps), DeploymentID: &deployment, SourceEvent: &source,
	}, nil
}

// onReferralClaimed records a claim against the account that verified the
// referrer wallet last: Privy links a wallet to one account at a time
// (DECISIONS 2026-10-16 #4).
func (c *solanaChain) onReferralClaimed(ctx context.Context, event solanaprogram.Event, marker models.ContractEvent) error {
	var owner models.UserChainWallet
	err := c.db.WithContext(ctx).
		Where("family = ? AND address_bytes = ? AND ownership_verified_at IS NOT NULL", uint8(chainidentity.FamilySolana), event.Account[:]).
		Order(`ownership_verified_at DESC, user_id COLLATE "C"`).Take(&owner).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		reportReferralSkip("Solana referral claim by %s has no owning account: skipped (tx %s)", event.Account, marker.TxHash)
		_, err = c.store.ContractEvent().MarkProcessed(ctx, marker)
		return err
	}
	if err != nil {
		return err
	}
	deployment := string(c.deployment.ID)
	_, err = processOnce(ctx, c.store, marker, func(tx store.Store) error {
		return tx.Referral().MirrorReferralClaimed(ctx, models.ReferralClaim{
			ReferrerUserID: owner.UserID, AmountUSDT: int64(event.Amount), TxHash: marker.TxHash, LogIndex: marker.LogIndex,
			BlockNumber: event.Slot, DeploymentID: &deployment,
		})
	})
	return err
}

type expiredSolanaJoin struct {
	ID               string          `gorm:"column:id"`
	VoucherExpiresAt time.Time       `gorm:"column:voucher_expires_at"`
	LeagueID         models.LeagueID `gorm:"column:league_id"`
	UserID           models.UserID   `gorm:"column:user_id"`
}

// solanaUnsignedVoucher is the expiry of an application with no live voucher.
var solanaUnsignedVoucher = time.Unix(0, 0).UTC()

// expirePending releases the pending teams and custom creates whose vouchers
// expired unlanded, and the scheduled creates whose League account never
// appeared. A pending team waits solanavoucher.FinalityMargin past its expiry.
func (c *solanaChain) expirePending(ctx context.Context, through time.Time) error {
	deployment := string(c.deployment.ID)
	err := c.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var rows []expiredSolanaJoin
		err := tx.Raw(`SELECT a.id, a.voucher_expires_at, pp.league_id, pp.user_id
			FROM league_applications AS a
			JOIN pending_league_participants AS pp
				ON pp.league_id = a.league_id AND pp.user_id = a.user_id AND pp.wallet_address = a.wallet_address
			WHERE a.deployment_id = ? AND a.voucher_expires_at > ? AND a.voucher_expires_at < ?
			ORDER BY a.id LIMIT 200 FOR UPDATE OF a, pp`, deployment, solanaUnsignedVoucher, through.Add(-solanavoucher.FinalityMargin)).Scan(&rows).Error
		if err != nil {
			return err
		}
		for _, row := range rows {
			reset := tx.Model(&models.LeagueApplication{}).Where("id = ? AND voucher_expires_at = ?", row.ID, row.VoucherExpiresAt).
				UpdateColumn("voucher_expires_at", solanaUnsignedVoucher)
			if reset.Error != nil {
				return reset.Error
			}
			if reset.RowsAffected != 1 {
				continue
			}
			if err := tx.Delete(&models.PendingLeagueParticipant{}, "league_id = ? AND user_id = ?", row.LeagueID, row.UserID).Error; err != nil {
				return err
			}
			logf("Solana pending team of %s in %s released: its voucher expired unlanded\n", row.UserID, row.LeagueID)
		}
		return nil
	})
	if err != nil {
		return fmt.Errorf("expire Solana joins: %w", err)
	}
	lastVoucher := solanavoucher.CreateSigningWindow + solanavoucher.MaxVoucherLifetime
	var pending []models.PendingLeague
	err = c.db.WithContext(ctx).Where("deployment_id = ? AND created_at < ?", deployment, through.Add(-lastVoucher)).Find(&pending).Error
	if err != nil {
		return err
	}
	return c.reconcileExpiredCreates(ctx, pending)
}

// reconcileExpiredCreates releases pending creates only when finalized state
// proves that their League accounts are absent.
func (c *solanaChain) reconcileExpiredCreates(ctx context.Context, pending []models.PendingLeague) error {
	for _, row := range pending {
		if len(row.NativeLeagueReference) != 32 {
			continue
		}
		if _, found, err := c.readLeague(ctx, solanaprogram.PublicKey(row.NativeLeagueReference)); err != nil || found {
			if err != nil {
				return err
			}
			continue
		}
		if err := c.releaseCreate(ctx, row); err != nil {
			return err
		}
	}
	return nil
}

func (c *solanaChain) releaseCreate(ctx context.Context, row models.PendingLeague) error {
	if row.ScheduleJobID != nil && row.ScheduledFireAt != nil {
		reason := "the create never landed"
		if err := c.store.ScheduledJobFire().SetOutcome(ctx, *row.ScheduleJobID, *row.ScheduledFireAt, models.FireFailed, reason, nil, nil); err != nil {
			return err
		}
	}
	if err := c.store.PendingLeague().Delete(ctx, row.ID); err != nil {
		return err
	}
	logErrorf("WARN: Solana pending league %s released: its create never landed\n", row.Name)
	if row.CreatorUserID != nil && row.ScheduleJobID == nil {
		c.giveBackCreate(ctx, *row.CreatorUserID, row.CreatedAt)
	}
	return nil
}

// giveBackCreate returns a player's daily Solana create when the create never
// landed: it drew no rent from the vault (docs/DECISIONS.md, 2026-11-09). The
// API takes the create on the UTC day it inserts the pending league, so
// created_at names that day. A failed give-back leaves the cap stricter, never
// looser.
func (c *solanaChain) giveBackCreate(ctx context.Context, user models.UserID, createdAt time.Time) {
	creates, ok := c.store.(interface {
		ReleaseSolanaLeagueCreate(context.Context, models.UserID, time.Time) error
	})
	if !ok {
		logErrorf("WARN: could not give back the Solana create of %s: the store keeps no create counts\n", user)
		return
	}
	if err := creates.ReleaseSolanaLeagueCreate(ctx, user, createdAt); err != nil {
		logErrorf("WARN: could not give back the Solana create of %s: %v\n", user, err)
	}
}

// checkRentVault alerts while the rent vault is below its threshold: an empty
// vault makes creates, first referral credits, and new claim pages revert.
func (c *solanaChain) checkRentVault(ctx context.Context) error {
	balance, err := c.rpc.Balance(ctx, c.deployment.RentVault(), solanatx.Confirmed)
	if err != nil {
		return fmt.Errorf("read the rent vault: %w", err)
	}
	if balance < c.rentVaultAlert {
		logErrorf("ALERT: the rent vault %s of Solana deployment %s holds %d lamports, below %d — fund it with fund_rent_vault\n",
			c.deployment.RentVault(), c.key, balance, c.rentVaultAlert)
	}
	return nil
}
