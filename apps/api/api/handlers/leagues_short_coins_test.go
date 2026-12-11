package handlers

import (
	"encoding/json"
	"net/http"
	"reflect"
	"testing"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
)

// HandleJoinLeague accepts an optional short_coins set — the coins on the team
// the player bets DOWN on (docs/DECISIONS.md, 2026-09-06). Three rules are pinned here:
//
//   - every entry must be on the team, or the join is a 400 and writes no row;
//   - duplicates inside the field are collapsed, not rejected, because the
//     field is a set;
//   - the stored value is sorted and never nil, because short_coins is a
//     NOT NULL text[] column and a nil array writes SQL NULL.
//
// The harness is leagues_membership_test.go's: a fake store whose
// PendingLeagueParticipant().Create panics when a test says the row must never
// be written, and records the row otherwise.

// joinRequestBodyWithShorts is joinRequestBody plus the short_coins field.
func joinRequestBodyWithShorts(t *testing.T, walletAddress string, reserves, shortCoins []models.CoinID) []byte {
	t.Helper()
	body, err := json.Marshal(apimodels.JoinLeagueRequest{
		Captain:       membershipCaptain,
		Players:       membershipPlayers,
		Reserves:      reserves,
		ShortCoins:    shortCoins,
		WalletAddress: walletAddress,
	})
	if err != nil {
		t.Fatalf("marshal join request: %v", err)
	}
	return body
}

func newShortCoinsHarness(t *testing.T, panicOnCreate bool) (*fakeMembershipStore, models.League, *spyOwnershipChecker) {
	t.Helper()
	league := membershipScheduledLeague()
	fs := &fakeMembershipStore{
		userRepo:               &fakeMembershipUserRepo{},
		leagueRepo:             &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{exists: false},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{exists: false, panicOnCreate: panicOnCreate},
		voucherRepo:            &fakeMembershipVoucherRepo{},
	}
	return fs, league, &spyOwnershipChecker{owned: true, src: walletmembership.SourceStore}
}

// A coin that is not on the team is a client bug: reject it, and write nothing.
func TestHandleJoinLeague_ShortCoinNotOnTheTeam_400(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:short-coins-unknown"}
	fs, league, checker := newShortCoinsHarness(t, true)
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	// "doge" is a supported coin nowhere near this team.
	body := joinRequestBodyWithShorts(t, "0x111111111111111111111111111111111111111a", nil, []models.CoinID{"doge"})
	rec := doJoinLeague(engine, league.ID, body)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d; want 400 (body %s)", rec.Code, rec.Body.String())
	}
	if got := decodeErrorBody(t, rec)["error"]; got != "short_coins must name coins on the team" {
		t.Errorf("error = %v; want the short_coins message", got)
	}
	// panicOnCreate is set: reaching here at all proves no pending row was
	// written for a rejected join.
	if fs.pendingParticipantRepo.createCalled {
		t.Error("a rejected join must write no pending participation row")
	}
	if checker.isOwnedCalls != 0 {
		t.Errorf("wallet ownership was checked %d times; the 400 must fire first", checker.isOwnedCalls)
	}
}

// Naming a coin twice expresses the same intent once. The stored value collapses
// it rather than 400-ing.
func TestHandleJoinLeague_DuplicateShortCoinsCollapse(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:short-coins-duplicate"}
	fs, league, checker := newShortCoinsHarness(t, false)
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	body := joinRequestBodyWithShorts(t, "0x111111111111111111111111111111111111111a", nil,
		[]models.CoinID{"sol", "btc", "sol"})
	rec := doJoinLeague(engine, league.ID, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (body %s)", rec.Code, rec.Body.String())
	}
	if !fs.pendingParticipantRepo.createCalled {
		t.Fatal("no pending participation row was written")
	}
	got := fs.pendingParticipantRepo.createdRow.ShortCoins
	// Sorted and de-duplicated: btc before sol, one entry each.
	if !reflect.DeepEqual([]string(got), []string{"btc", "sol"}) {
		t.Errorf("stored short_coins = %v; want [btc sol] — sorted and de-duplicated", got)
	}
}

// A RESERVE is on the team, so it is a legal direction. Reserves carry a
// direction like every other coin (owner rule 1), and this is what lets a bench
// coin keep its direction when a later swap promotes it.
func TestHandleJoinLeague_ReserveMayBeShort(t *testing.T) {
	proBadge := models.BadgeTierPro
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:short-coins-reserve", ClaimedBadge: &proBadge}
	fs, league, checker := newShortCoinsHarness(t, false)
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	// A scheduled league takes reserves from a PRO user, exactly 3 of them.
	reserves := []models.CoinID{"doge", "ltc", "trx"}
	fs.leagueRepo.league.SupportedCoins = append(append([]models.CoinID{}, membershipSupportedCoins...), reserves...)

	body := joinRequestBodyWithShorts(t, "0x111111111111111111111111111111111111111a", reserves,
		[]models.CoinID{membershipCaptain, "ltc"})
	rec := doJoinLeague(engine, league.ID, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (body %s)", rec.Code, rec.Body.String())
	}
	got := fs.pendingParticipantRepo.createdRow.ShortCoins
	if !reflect.DeepEqual([]string(got), []string{string(membershipCaptain), "ltc"}) {
		t.Errorf("stored short_coins = %v; want [%s ltc] — a reserve is a legal direction", got, membershipCaptain)
	}
}

// The field is optional. Omitting it stores an EMPTY set, never nil — the
// column is NOT NULL and a nil pgarray.StringArray writes SQL NULL.
func TestHandleJoinLeague_OmittedShortCoinsStoresAnEmptySet(t *testing.T) {
	user := models.User{XP: FreeLeagueMinXP, PrivyUserID: "did:privy:short-coins-absent"}
	fs, league, checker := newShortCoinsHarness(t, false)
	engine := newLeagueMembershipHarness(t, fs, checker, user)

	// joinRequestBody carries no short_coins field at all.
	body := joinRequestBody(t, "0x111111111111111111111111111111111111111a", membershipCaptain, membershipPlayers)
	rec := doJoinLeague(engine, league.ID, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (body %s)", rec.Code, rec.Body.String())
	}
	got := fs.pendingParticipantRepo.createdRow.ShortCoins
	if got == nil {
		t.Fatal("stored short_coins is nil; the column is NOT NULL")
	}
	if len(got) != 0 {
		t.Errorf("stored short_coins = %v; want an empty set", got)
	}
}
