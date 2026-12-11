package main

import (
	"context"
	"math/big"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"gorm.io/gorm"
)

// These tests cover two handleProBought rules the deno suite does not exercise
// (the integration tests use dev become_pro, not the on-chain buyPRO/ProBought
// path):
//
//   - ConfirmFromPending must persist the ACTUAL on-chain amount (ev.Amount),
//     not the init-time quote on the pending row.
//   - on an event replay where the purchase row already exists, the
//     (idempotent) PRO badge must be RE-AFFIRMED — not silently skipped — so a
//     prior pass that committed the purchase but died before the badge write
//     is healed.
//
// The fakes implement only what handleProBought touches; everything else is a
// panic stub. proboughtStore embeds the package's fakeStore (for the promoted
// IsErrNotFound → gorm.ErrRecordNotFound) and overrides the two repos in play.

type fakeProPurchaseRepo struct {
	existing   *models.ProPurchase // GetByTxHash returns this when non-nil, else ErrRecordNotFound
	userID     models.UserID       // user_id ConfirmFromPending resolves to
	confirms   int                 // ConfirmFromPending call count
	confirmAmt string              // onChainAmount captured by the last ConfirmFromPending
	lookedUp   []string            // deployment of each GetByTxHash and ConfirmFromPending call
}

func (r *fakeProPurchaseRepo) GetByTxHash(_ context.Context, deployment, _ string) (models.ProPurchase, error) {
	r.lookedUp = append(r.lookedUp, deployment)
	if r.existing != nil {
		return *r.existing, nil
	}
	return models.ProPurchase{}, gorm.ErrRecordNotFound
}

func (r *fakeProPurchaseRepo) ConfirmFromPending(_ context.Context, deployment, _, txHash, onChainAmount string, blockNumber uint64, _ time.Time) (models.ProPurchase, models.UserID, error) {
	r.lookedUp = append(r.lookedUp, deployment)
	r.confirms++
	r.confirmAmt = onChainAmount
	return models.ProPurchase{UserID: r.userID, Amount: onChainAmount, TxHash: txHash, BlockNumber: blockNumber}, r.userID, nil
}

func (r *fakeProPurchaseRepo) CreatePending(context.Context, models.PendingProPurchase) (models.PendingProPurchase, error) {
	panic("fakeProPurchaseRepo: CreatePending not used")
}
func (r *fakeProPurchaseRepo) GetPendingByWallet(context.Context, string, string) (models.PendingProPurchase, error) {
	panic("fakeProPurchaseRepo: GetPendingByWallet not used")
}
func (r *fakeProPurchaseRepo) DeleteStalePendingBefore(context.Context, time.Time) (int64, error) {
	panic("fakeProPurchaseRepo: DeleteStalePendingBefore not used")
}

type fakeUserRepo struct {
	proAwards          int
	lastProViaDev      *bool
	lastProViaPurchase *bool
	lastKeepBadgeSince bool
}

func (r *fakeUserRepo) ListWalletBindings(context.Context, int, int) ([]store.WalletBinding, error) {
	panic("fakeUserRepo: ListWalletBindings")
}

func (r *fakeUserRepo) CompareAndSwapWalletAddress(context.Context, models.UserID, string, string) (bool, error) {
	panic("fakeUserRepo: CompareAndSwapWalletAddress")
}

func (r *fakeUserRepo) ClaimBadgeAtomicWithReferralCode(_ context.Context, _ models.UserID, decide store.ClaimDecider, _ time.Time) (models.User, string, error) {
	// Exercise the decider the way the real atomic would, so a regression that
	// stops requesting a PRO write is caught here too.
	d, err := decide(models.User{})
	if err != nil {
		return models.User{}, "", err
	}
	r.lastProViaDev = d.ProViaDev
	r.lastProViaPurchase = d.ProViaPurchase
	r.lastKeepBadgeSince = d.KeepBadgeSince
	r.proAwards++
	return models.User{}, "", nil
}

func (r *fakeUserRepo) GetByPrivyID(context.Context, models.UserID) (models.User, error) {
	panic("fakeUserRepo: GetByPrivyID not used")
}
func (r *fakeUserRepo) GetByUsername(context.Context, string) (models.User, error) {
	panic("fakeUserRepo: GetByUsername not used")
}

func (r *fakeUserRepo) SetNote(context.Context, models.UserID, string) (models.User, error) {
	panic("fakeUserRepo: SetNote not used")
}
func (r *fakeUserRepo) GetByPrivyIDs(context.Context, []models.UserID) (map[models.UserID]models.User, error) {
	panic("fakeUserRepo: GetByPrivyIDs not used")
}
func (r *fakeUserRepo) Create(context.Context, models.UserID, string, *models.UserID) (models.User, error) {
	panic("fakeUserRepo: Create not used")
}
func (r *fakeUserRepo) UpdateProfile(context.Context, models.UserID, map[string]any) (models.User, error) {
	panic("fakeUserRepo: UpdateProfile not used")
}
func (r *fakeUserRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	panic("fakeUserRepo: ListRankedGlobal not used")
}
func (r *fakeUserRepo) CountRankedGlobal(context.Context) (int64, error) {
	panic("fakeUserRepo: CountRankedGlobal not used")
}
func (r *fakeUserRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	panic("fakeUserRepo: GetGlobalRank not used")
}
func (r *fakeUserRepo) TotalVolume(context.Context, models.UserID) (uint64, error) {
	panic("fakeUserRepo: TotalVolume not used")
}
func (r *fakeUserRepo) TotalVolumeBatch(context.Context, []models.UserID) (map[models.UserID]uint64, error) {
	panic("fakeUserRepo: TotalVolumeBatch")
}
func (r *fakeUserRepo) ClaimBadgeAtomic(context.Context, models.UserID, store.ClaimDecider, time.Time) (models.User, string, error) {
	panic("fakeUserRepo: ClaimBadgeAtomic not used")
}
func (r *fakeUserRepo) ClearClaimedBadge(context.Context, models.UserID) (models.User, error) {
	panic("fakeUserRepo: ClearClaimedBadge not used")
}
func (r *fakeUserRepo) GetClaimedBadgesBulk(context.Context, []models.UserID) (map[models.UserID]store.ClaimedBadgeRow, error) {
	panic("fakeUserRepo: GetClaimedBadgesBulk not used")
}
func (r *fakeUserRepo) SetLastNotifiedStreak(context.Context, models.UserID, int) error {
	panic("fakeUserRepo: SetLastNotifiedStreak not used")
}
func (r *fakeUserRepo) ListEagerDemotionCandidates(context.Context) ([]models.UserID, error) {
	panic("fakeUserRepo: ListEagerDemotionCandidates not used")
}

// SetWalletAddress + LatestParticipantWallet are never reached on the ProBought
// path — stubbed so this fake keeps satisfying store.UserRepo.
func (r *fakeUserRepo) SetWalletAddress(context.Context, models.UserID, string) error {
	panic("fakeUserRepo: SetWalletAddress not used")
}

// SetXHandle implements store.UserRepo. Unused by this fake's subject.
func (r *fakeUserRepo) SetXHandle(context.Context, models.UserID, *string) error {
	return nil
}

// SnapshotGlobalRanks is unused by this fake's subject — the daily rank
// capture (issue #61 C1) is driven only by the scheduler.
func (r *fakeUserRepo) SnapshotGlobalRanks(context.Context, time.Time, time.Duration) (int64, error) {
	return 0, nil
}

// MarkOnboardedIfNull is unused by this fake's subject — the onboarding
// stamp (issue #61 A1) is written only by HandleCompleteOnboarding.
func (r *fakeUserRepo) MarkOnboardedIfNull(context.Context, models.UserID) error {
	return nil
}

func (r *fakeUserRepo) SetWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("fakeUserRepo: SetWalletAddressIfNull not used")
}
func (r *fakeUserRepo) GetByWallet(context.Context, string) (models.User, error) {
	panic("fakeUserRepo: GetByWallet not used")
}
func (r *fakeUserRepo) LatestParticipantWallet(context.Context, models.UserID) (string, error) {
	panic("fakeUserRepo: LatestParticipantWallet not used")
}

// ListUnresolvedDue/RecordWalletResolutionAttempt/ListUnresolvedWallets/
// CountUnresolvedWallets/CountUnresolvedWalletsByBucket are never reached on
// the ProBought path — stubbed so this fake keeps satisfying store.UserRepo.
func (r *fakeUserRepo) ListUnresolvedDue(context.Context, time.Time, time.Duration, time.Duration, int) ([]store.UnresolvedWalletRow, error) {
	panic("fakeUserRepo: ListUnresolvedDue not used")
}
func (r *fakeUserRepo) RecordWalletResolutionAttempt(context.Context, models.UserID, time.Time, *string) error {
	panic("fakeUserRepo: RecordWalletResolutionAttempt not used")
}
func (r *fakeUserRepo) ListUnresolvedWallets(context.Context, int, int) ([]store.UnresolvedWalletRow, error) {
	panic("fakeUserRepo: ListUnresolvedWallets not used")
}
func (r *fakeUserRepo) CountUnresolvedWallets(context.Context) (int64, error) {
	panic("fakeUserRepo: CountUnresolvedWallets not used")
}
func (r *fakeUserRepo) CountUnresolvedWalletsByBucket(context.Context, int, time.Time) (map[string]int64, error) {
	panic("fakeUserRepo: CountUnresolvedWalletsByBucket not used")
}

type proboughtStore struct {
	*fakeStore
	pp *fakeProPurchaseRepo
	ur *fakeUserRepo
}

func (s *proboughtStore) ProPurchase() store.ProPurchaseRepo { return s.pp }
func (s *proboughtStore) User() store.UserRepo               { return s.ur }

// WithTx must pass THIS store (not the embedded *fakeStore) into fn, otherwise
// the ProPurchase/User overrides above are lost inside the transaction closure
// and handleProBought hits the embedded panic stubs. The fake models no rollback.
func (s *proboughtStore) WithTx(ctx context.Context, fn func(store.Store) error) error {
	return fn(s)
}

// proboughtBase is the Base deployment the tests register.
const proboughtBase = "lfd1_base"

func withBaseDeployment(t *testing.T) {
	t.Helper()
	previous, deployment := baseDeploymentID, proboughtBase
	baseDeploymentID = &deployment
	t.Cleanup(func() { baseDeploymentID = previous })
}

func newProboughtStore(pp *fakeProPurchaseRepo, ur *fakeUserRepo) *proboughtStore {
	return &proboughtStore{fakeStore: newFakeStore(), pp: pp, ur: ur}
}

func proboughtEvent(buyer string, amount *big.Int, txHash string, block uint64) *gateway.GatewayProBought {
	return &gateway.GatewayProBought{
		Buyer:  common.HexToAddress(buyer),
		Amount: amount,
		Raw:    types.Log{TxHash: common.HexToHash(txHash), BlockNumber: block},
	}
}

// A fresh confirmation persists ev.Amount (the on-chain value), and awards
// PRO exactly once.
func TestHandleProBought_PersistsOnChainAmount(t *testing.T) {
	withBaseDeployment(t)
	pp := &fakeProPurchaseRepo{existing: nil, userID: models.UserID("user-1")}
	ur := &fakeUserRepo{}
	s := newProboughtStore(pp, ur)

	ev := proboughtEvent("0x000000000000000000000000000000000000aBc1", big.NewInt(5_000_000), "0x01", 42)

	if err := handleProBought(context.Background(), s, ev); err != nil {
		t.Fatalf("handleProBought: %v", err)
	}
	if pp.confirms != 1 {
		t.Errorf("ConfirmFromPending calls = %d; want 1", pp.confirms)
	}
	if pp.confirmAmt != "5000000" {
		t.Errorf("persisted amount = %q; want on-chain ev.Amount %q", pp.confirmAmt, "5000000")
	}
	for _, deployment := range pp.lookedUp {
		if deployment != proboughtBase {
			t.Errorf("purchase read on deployment %q; want the Base deployment %q", deployment, proboughtBase)
		}
	}
	if ur.proAwards != 1 {
		t.Errorf("PRO awards = %d; want 1", ur.proAwards)
	}
	// A real purchase must set pro_via_purchase=true so the badge is exempt from
	// streak-based demotion — the entire point of paying for PRO.
	if ur.lastProViaPurchase == nil || !*ur.lastProViaPurchase {
		t.Errorf("expected ProViaPurchase=true on a confirmed purchase, got %v", ur.lastProViaPurchase)
	}
	if ur.lastProViaDev == nil || *ur.lastProViaDev {
		t.Errorf("expected ProViaDev=false on a confirmed purchase, got %v", ur.lastProViaDev)
	}
	// A purchase over a held badge must not drop its XP multiplier
	// (docs/DECISIONS.md, 2026-11-27).
	if !ur.lastKeepBadgeSince {
		t.Error("expected KeepBadgeSince=true on a confirmed purchase")
	}
}

// An event replay where the purchase row already exists must RE-AFFIRM the
// badge (idempotent award) without re-confirming the purchase — guarding the
// "USDT debited, no PRO" gap when a prior pass committed the row but died before
// the badge write.
func TestHandleProBought_ReplayReaffirmsBadge(t *testing.T) {
	withBaseDeployment(t)
	existing := &models.ProPurchase{UserID: models.UserID("user-1"), TxHash: "0x01"}
	pp := &fakeProPurchaseRepo{existing: existing, userID: models.UserID("user-1")}
	ur := &fakeUserRepo{}
	s := newProboughtStore(pp, ur)

	ev := proboughtEvent("0x000000000000000000000000000000000000aBc1", big.NewInt(5_000_000), "0x01", 42)

	if err := handleProBought(context.Background(), s, ev); err != nil {
		t.Fatalf("handleProBought (replay): %v", err)
	}
	if pp.confirms != 0 {
		t.Errorf("ConfirmFromPending calls = %d; want 0 on replay", pp.confirms)
	}
	if ur.proAwards != 1 {
		t.Errorf("PRO awards = %d; want 1 (badge re-affirmed on replay)", ur.proAwards)
	}
}

// With no registered Base deployment the purchase has no deployment to record,
// so the handler fails rather than writing an unscoped row.
func TestHandleProBought_NoBaseDeploymentFails(t *testing.T) {
	previous := baseDeploymentID
	baseDeploymentID = nil
	t.Cleanup(func() { baseDeploymentID = previous })
	pp := &fakeProPurchaseRepo{userID: models.UserID("user-1")}
	s := newProboughtStore(pp, &fakeUserRepo{})

	ev := proboughtEvent("0x000000000000000000000000000000000000aBc1", big.NewInt(5_000_000), "0x01", 42)
	if err := handleProBought(context.Background(), s, ev); err == nil {
		t.Fatal("handleProBought recorded a purchase with no Base deployment")
	}
	if len(pp.lookedUp) != 0 {
		t.Fatalf("purchase repo was read %d time(s) with no deployment", len(pp.lookedUp))
	}
}

// Two buyers' buy_pro in one Solana transaction are two purchases.
func TestSolanaPurchaseKeyNamesTheEvent(t *testing.T) {
	first := solanaprogram.Event{Signature: solanatx.Signature{1}, Ordinal: 0}
	second := solanaprogram.Event{Signature: solanatx.Signature{1}, Ordinal: 1}
	if solanaEventKey(first) == solanaEventKey(second) {
		t.Fatalf("both purchases have the key %s", solanaEventKey(first))
	}
}

func (r *fakeUserRepo) SetLeagueWalletAddressIfNull(context.Context, models.UserID, string) error {
	panic("fakeUserRepo: SetLeagueWalletAddressIfNull not used")
}

func (r *fakeUserRepo) GetByReferralWallet(context.Context, string) (models.User, error) {
	panic("fakeUserRepo: GetByReferralWallet not used")
}

func (r *fakeUserRepo) CreateInvited(context.Context, models.UserID, string, models.UserID) (models.User, error) {
	panic("CreateInvited")
}
