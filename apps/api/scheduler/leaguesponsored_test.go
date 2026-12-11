package main

// The chain listener is the only thing that moves a league's prizepool for a
// sponsorship, and it must move it exactly once.
//
// Both properties matter for the same reason: `sponsorLeague` is permissionless,
// so a sponsorship can arrive from a wallet this backend never asked, and the WS
// subscription and the catch-up scan can both deliver the same one.

import (
	"context"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func sponsoredEvent(contractLeagueID uint64, atomic int64, logIndex uint) *gateway.GatewayLeagueSponsored {
	return &gateway.GatewayLeagueSponsored{
		LeagueId: new(big.Int).SetUint64(contractLeagueID),
		Sponsor:  common.HexToAddress("0x000000000000000000000000000000000000beef"),
		Amount:   big.NewInt(atomic),
		Raw: types.Log{
			BlockNumber: 42,
			TxHash:      common.HexToHash("0xfeed"),
			Index:       logIndex,
		},
	}
}

func storeWithChainLeague(t *testing.T, contractLeagueID uint64) (*fakeStore, models.LeagueID) {
	t.Helper()
	s := newFakeStore()
	id := models.LeagueID(uuid.New())
	cid := contractLeagueID
	s.leagues[id] = models.League{
		ID:               id,
		Name:             "Local League - #1",
		ContractLeagueID: &cid,
	}
	return s, id
}

// 25 USDC on chain is 2500 cents of sponsored share, and the whole atomic
// amount reaches the prizepool.
func TestLeagueSponsored_CreditsThePoolAndTheSponsoredShare(t *testing.T) {
	s, id := storeWithChainLeague(t, 7)

	if err := handleLeagueSponsored(context.Background(), s, sponsoredEvent(7, 25_000_000, 1), true); err != nil {
		t.Fatalf("handleLeagueSponsored: %v", err)
	}

	if len(s.prizeCredits) != 1 || s.prizeCredits[0].league != id || s.prizeCredits[0].atomic != "25000000" {
		t.Fatalf("prize credits = %+v, want one of 25000000 for %s", s.prizeCredits, id)
	}
	if len(s.sponsorCredits) != 1 || s.sponsorCredits[0].cents != 2500 {
		t.Fatalf("sponsor credits = %+v, want one of 2500 cents", s.sponsorCredits)
	}
}

// The WS subscription and the catch-up scan both deliver every event. The
// second delivery must credit nothing — invariant 4.
func TestLeagueSponsored_AReplayCreditsNothing(t *testing.T) {
	s, _ := storeWithChainLeague(t, 7)
	ev := sponsoredEvent(7, 25_000_000, 1)

	for i := range 2 {
		if err := handleLeagueSponsored(context.Background(), s, ev, true); err != nil {
			t.Fatalf("delivery %d: %v", i+1, err)
		}
	}

	if len(s.prizeCredits) != 1 {
		t.Fatalf("prize credited %d times, want 1 — a replay double-paid the pool", len(s.prizeCredits))
	}
	if len(s.sponsorCredits) != 1 {
		t.Fatalf("sponsorship credited %d times, want 1", len(s.sponsorCredits))
	}
}

// A sponsorship that lands before its league row exists is RETRIED, not
// dropped.
//
// The subscriptions are independent, so LeagueSponsored can beat LeagueCreated
// to the row. Dropping it claims no marker and nothing heals it afterwards:
// reconcilePrizePools rewrites prize_pool only, so the sponsored share and the
// shortfall badge would stay wrong on a league that has the money.
func TestLeagueSponsored_ALeagueRowThatDoesNotExistYetIsRetried(t *testing.T) {
	s, _ := storeWithChainLeague(t, 7)

	err := handleLeagueSponsored(context.Background(), s, sponsoredEvent(999, 25_000_000, 1), true)
	if err == nil {
		t.Fatal("a missing league row must be an error, or the delivery is never retried")
	}

	// The catch-up path is the other half: that scan runs this chunk's
	// LeagueCreated events first, so a row still missing there is never coming
	// and retrying it forever would stall every later event in the chunk.
	if cerr := handleLeagueSponsored(
		context.Background(), s, sponsoredEvent(999, 25_000_000, 1), false); cerr != nil {
		t.Fatalf("the catch-up path must skip a permanently missing row, not stall on it: %v", cerr)
	}
	if len(s.prizeCredits) != 0 || len(s.sponsorCredits) != 0 {
		t.Fatal("a league with no row was credited anyway")
	}

	// Once the row exists, the retry credits it.
	id := models.LeagueID(uuid.New())
	cid := uint64(999)
	s.leagues[id] = models.League{ID: id, Name: "Late - #1", ContractLeagueID: &cid}
	if err := handleLeagueSponsored(context.Background(), s, sponsoredEvent(999, 25_000_000, 1), true); err != nil {
		t.Fatalf("the retry after the row landed: %v", err)
	}
	if len(s.prizeCredits) != 1 || s.prizeCredits[0].league != id {
		t.Fatalf("prize credits = %+v, want one for the league that appeared", s.prizeCredits)
	}
}

// Two rows sharing one contract id is not a timing problem, so retrying it
// forever helps nobody. Logged and skipped.
func TestLeagueSponsored_AnAmbiguousContractIDIsSkipped(t *testing.T) {
	s, _ := storeWithChainLeague(t, 7)
	twin := models.LeagueID(uuid.New())
	cid := uint64(7)
	s.leagues[twin] = models.League{ID: twin, Name: "Twin - #1", ContractLeagueID: &cid}

	if err := handleLeagueSponsored(context.Background(), s, sponsoredEvent(7, 25_000_000, 1), true); err != nil {
		t.Fatalf("an ambiguous contract id must not be retried forever: %v", err)
	}
	if len(s.prizeCredits) != 0 {
		t.Fatal("an ambiguous league was credited anyway")
	}
}

// Dust below a cent credits the pool in full and rounds to nothing in the
// sponsored share, which understates rather than claiming money that is not
// there.
func TestLeagueSponsored_SubCentDustDoesNotInventASponsoredCent(t *testing.T) {
	s, _ := storeWithChainLeague(t, 7)

	if err := handleLeagueSponsored(context.Background(), s, sponsoredEvent(7, 9_999, 1), true); err != nil {
		t.Fatalf("handleLeagueSponsored: %v", err)
	}
	if len(s.prizeCredits) != 1 || s.prizeCredits[0].atomic != "9999" {
		t.Fatalf("prize credits = %+v, want the full atomic amount", s.prizeCredits)
	}
	if len(s.sponsorCredits) != 1 || s.sponsorCredits[0].cents != 0 {
		t.Fatalf("sponsor credits = %+v, want 0 cents", s.sponsorCredits)
	}
}
