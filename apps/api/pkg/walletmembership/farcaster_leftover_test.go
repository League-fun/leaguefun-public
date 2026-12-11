package walletmembership

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/farcaster"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

// Two accounts verified one address. A verification proves control when it was
// made, so only the account whose Farcaster client holds the address today may
// bind it. The other account's leftover verification is refused
// (docs/DECISIONS.md, 2026-09-14).
func TestIsOwned_LeftoverVerificationIsRefused(t *testing.T) {
	const (
		shared      = "0x11d5d3f2feccb882947bf8ff6599beb823986e75"
		aliceClient = "0xa84bc380aeb35836500216c243ab16ef24f9f2f0"
	)
	verifications := map[string]string{
		// Alice verified the shared address long ago; her client holds another.
		"1": `{"result":{"verifications":[
			{"address":"` + shared + `","protocol":"ethereum","labels":[]},
			{"address":"` + aliceClient + `","protocol":"ethereum","labels":["warpcastWallet"]}
		]}}`,
		// Bob's client holds the shared address now.
		"2": `{"result":{"verifications":[
			{"address":"` + shared + `","protocol":"ethereum","labels":["warpcastWallet"]}
		]}}`,
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(verifications[r.URL.Query().Get("fid")]))
	}))
	defer srv.Close()

	fids := &privy.MockResolver{}
	fids.SetFarcasterFID("did-alice", 1)
	fids.SetFarcasterFID("did-bob", 2)
	checker := New(&fakeUserReader{}, fids).
		WithFarcaster(farcaster.NewAccountWallets(fids, farcaster.New(srv.URL, srv.Client())))

	for _, tc := range []struct {
		did     models.UserID
		address string
		want    bool
	}{
		{"did-alice", shared, false},
		{"did-alice", aliceClient, true},
		{"did-bob", shared, true},
	} {
		if got, _ := checker.IsOwned(context.Background(), tc.did, tc.address); got != tc.want {
			t.Errorf("IsOwned(%s, %s) = %v, want %v", tc.did, tc.address, got, tc.want)
		}
	}
}
