package handlers

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
)

// The scheduler's cleanup deletes a Base pending team once its last voucher
// signing is older than the voucher validity plus a buffer. Each test here
// holds one Base signing site to "stamp the team, then sign": a voucher signed
// without the stamp can be paid after the cleanup deleted its team, and the
// payment then seats no one.

const resignWallet = "0x555555555555555555555555555555555555555e"

func merkleJoin(t *testing.T, pending *fakeMembershipPendingParticipantRepo) (*httptest.ResponseRecorder, *fakeChainStore) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	contractID := uint64(7)
	league := models.League{ID: models.LeagueID(uuid.New()), EntryFee: 500, ContractLeagueID: &contractID}
	app := &App{
		store:          &fakeMembershipStore{userRepo: &fakeMembershipUserRepo{}, pendingParticipantRepo: pending},
		VoucherService: newMembershipTestVoucherService(t), TokenDecimals: 6,
	}
	chain := &fakeChainStore{application: &models.LeagueApplication{ID: uuid.New(), VoucherExpiresAt: noVoucher}}
	app.ConfigureChains(ChainConfig{Store: chain, BaseDeployment: testBaseDeployment})
	w, _ := parseJoinWallet(chainidentity.FamilyEVM, resignWallet)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/", nil)
	route := chainRoute{family: chainidentity.FamilyEVM, deployment: testBaseDeployment}
	app.respondBaseMerkleJoin(c, models.User{PrivyUserID: "did:privy:resign"}, league, route, w, *chain.application, time.Now().Add(time.Hour))
	return rec, chain
}

func TestBaseMerkleJoinStampsThePendingTeamItSignsFor(t *testing.T) {
	pending := &fakeMembershipPendingParticipantRepo{}
	rec, _ := merkleJoin(t, pending)
	if rec.Code != http.StatusOK || len(pending.marked) != 1 || pending.marked[0] != resignWallet {
		t.Fatalf("join = %d %s, stamped wallets = %v, want one stamp on %s", rec.Code, rec.Body.String(), pending.marked, resignWallet)
	}
}

// The cleanup can delete the team between the replay's read and the stamp. No
// voucher may leave then: nothing could seat its payment.
func TestBaseMerkleJoinSignsNothingForATeamTheCleanupDeleted(t *testing.T) {
	rec, chain := merkleJoin(t, &fakeMembershipPendingParticipantRepo{markMissing: true})
	if rec.Code != http.StatusConflict || !chain.application.VoucherExpiresAt.Equal(noVoucher) {
		t.Fatalf("join = %d %s, application expiry = %s, want 409 and no voucher", rec.Code, rec.Body.String(), chain.application.VoucherExpiresAt)
	}
}

// legacyReplay replays a legacy Base join whose stored voucher has expired, so
// the handler signs a new one for the stored team.
func legacyReplay(t *testing.T, pending *fakeMembershipPendingParticipantRepo) (*httptest.ResponseRecorder, *fakeMembershipVoucherRepo) {
	t.Helper()
	league := membershipScheduledLeague()
	pending.exists = true
	pending.panicOnCreate = true
	pending.pending = models.PendingLeagueParticipant{LeagueID: league.ID, WalletAddress: resignWallet}
	stale := resignWallet
	vouchers := &fakeMembershipVoucherRepo{unconsumedByUserAndLeague: models.Voucher{
		Deadline: time.Now().Add(-time.Minute), WalletAddress: &stale,
	}}
	fs := &fakeMembershipStore{
		userRepo:               &fakeMembershipUserRepo{},
		leagueRepo:             &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{exists: false},
		pendingParticipantRepo: pending,
		voucherRepo:            vouchers,
	}
	checker := &spyOwnershipChecker{owned: true, src: walletmembership.SourcePrivy}
	engine := newLeagueMembershipHarness(t, fs, checker, models.User{PrivyUserID: "did:privy:resign", XP: FreeLeagueMinXP})
	rec := doJoinLeague(engine, league.ID, joinRequestBody(t, resignWallet, membershipCaptain, membershipPlayers))
	return rec, vouchers
}

func TestLegacyJoinReplayStampsThePendingTeamItReSignsFor(t *testing.T) {
	pending := &fakeMembershipPendingParticipantRepo{}
	rec, vouchers := legacyReplay(t, pending)
	if rec.Code != http.StatusOK || len(vouchers.created) != 1 || len(pending.marked) != 1 || pending.marked[0] != resignWallet {
		t.Fatalf("join = %d %s, vouchers = %d, stamped wallets = %v, want one voucher and one stamp", rec.Code, rec.Body.String(), len(vouchers.created), pending.marked)
	}
}

func TestLegacyJoinReplaySignsNothingForATeamTheCleanupDeleted(t *testing.T) {
	rec, vouchers := legacyReplay(t, &fakeMembershipPendingParticipantRepo{markMissing: true})
	if rec.Code != http.StatusConflict || len(vouchers.created) != 0 {
		t.Fatalf("join = %d %s, vouchers = %d, want 409 and no voucher", rec.Code, rec.Body.String(), len(vouchers.created))
	}
}
