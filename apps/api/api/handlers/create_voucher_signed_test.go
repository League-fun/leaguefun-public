package handlers

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
)

// The scheduler's cleanup deletes a Base pending league once its last voucher
// signing is older than the voucher validity plus a buffer. A create voucher
// signed without the stamp can be sent after the cleanup deleted its league,
// and LeagueCreated then finds no pending row to promote.

// createReplay replays a Base create whose stored voucher has expired, so the
// handler signs a new one for the stored pending league.
func createReplay(t *testing.T, pendingLeagues *fakeMembershipPendingLeagueRepo) (*httptest.ResponseRecorder, models.PendingLeague, *fakeMembershipVoucherRepo) {
	t.Helper()
	user := models.User{PrivyUserID: "did:privy:create-resign"}
	wallet := "0x555555555555555555555555555555555555555e"
	pending := baseCreatePending()
	pending.Name, pending.CreatorUserID = "Re-signed League", &user.PrivyUserID
	pending.EnrollmentEnd = time.Now().Add(time.Hour).Truncate(time.Second)
	issuer := &App{
		store:          &fakeMembershipStore{voucherRepo: &fakeMembershipVoucherRepo{}, pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{}},
		VoucherService: newMembershipTestVoucherService(t),
	}
	if _, err := issuer.issueBaseCreateVoucher(context.Background(), wallet, pending); err != nil {
		t.Fatal(err)
	}
	expired := issuer.store.(*fakeMembershipStore).voucherRepo.created[0]
	expired.Deadline = time.Now().Add(-time.Minute)
	vouchers := &fakeMembershipVoucherRepo{unconsumedByWalletAndLeague: expired}
	pendingLeagues.byName = pending
	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{},
		pendingLeagueRepo: pendingLeagues, voucherRepo: vouchers,
	}
	app := &App{store: fs, VoucherService: newMembershipTestVoucherService(t),
		WalletMembership: &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}}
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.POST("/leagues", func(c *gin.Context) { c.Set("user", user); c.Next() }, app.HandleCreateLeague)
	return doCreateLeague(engine, createRequestBody(t, pending.Name, wallet)), pending, vouchers
}

func TestBaseCreateReplayStampsThePendingLeagueItReSignsFor(t *testing.T) {
	pendingLeagues := &fakeMembershipPendingLeagueRepo{}
	rec, pending, vouchers := createReplay(t, pendingLeagues)
	if rec.Code != http.StatusOK || len(vouchers.created) != 1 || len(pendingLeagues.marked) != 1 || pendingLeagues.marked[0] != pending.ID {
		t.Fatalf("create = %d %s, vouchers = %d, stamped = %v, want one voucher and one stamp on %s",
			rec.Code, rec.Body.String(), len(vouchers.created), pendingLeagues.marked, pending.ID)
	}
}

// The cleanup can delete the pending league between the replay's read and the
// stamp. No voucher may leave then: nothing could promote its league.
func TestBaseCreateReplaySignsNothingForALeagueTheCleanupDeleted(t *testing.T) {
	rec, _, vouchers := createReplay(t, &fakeMembershipPendingLeagueRepo{markMissing: true})
	if rec.Code != http.StatusConflict || rec.Body.String() != `{"error":"pending_league_expired"}` || len(vouchers.created) != 0 {
		t.Fatalf("create = %d %s, vouchers = %d, want 409 and no voucher", rec.Code, rec.Body.String(), len(vouchers.created))
	}
}
