package farcaster

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

const testDID = models.UserID("did:privy:fc")

// The shape api.farcaster.xyz answered for fid 194 on 2026-09-14: one labeled
// client wallet, older unlabeled verifications, a Solana one.
func TestClientWallets_KeepsOnlyTheLabeledClientWallet(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v2/verifications" || r.URL.Query().Get("fid") != "194" {
			t.Errorf("unexpected request %q", r.URL.String())
		}
		_, _ = w.Write([]byte(`{"result":{"verifications":[
			{"fid":194,"address":"0x11d5d3F2fecCb882947BF8Ff6599BEB823986E75","protocol":"ethereum","isPrimary":true,"labels":["warpcastWallet"]},
			{"fid":194,"address":"9HVQS8Q4cR2yTdTcwDJKG4GBkp9wKVMwmHkzXfER62ik","protocol":"solana","labels":["warpcastWallet"]},
			{"fid":194,"address":"0x11D5D3F2FECCB882947BF8FF6599BEB823986E75","protocol":"ethereum","labels":["warpcastWallet"]},
			{"fid":194,"address":"0xE9e261852EA62150EEe685807df8fE3F211310a0","protocol":"ethereum","isPrimary":false,"labels":[]},
			{"fid":194,"address":"0x6bbC2356B89952bc89145B3648f6FbdB1bF458E2","protocol":"ethereum","labels":["smartWallet"]},
			{"fid":194,"address":"not-an-address","protocol":"ethereum","labels":["warpcastWallet"]}
		]}}`))
	}))
	defer srv.Close()

	got, err := New(srv.URL+"/", srv.Client()).ClientWallets(context.Background(), 194)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if want := []string{"0x11d5d3f2feccb882947bf8ff6599beb823986e75"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestClientWallets_KeepsOnlyTheNewestLabeledWallet(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"result":{"verifications":[
			{"address":"0x11d5d3F2fecCb882947BF8Ff6599BEB823986E75","protocol":"ethereum","labels":["warpcastWallet"],"timestamp":1757738682978},
			{"address":"0xE9e261852EA62150EEe685807df8fE3F211310a0","protocol":"ethereum","labels":["warpcastWallet"],"timestamp":1693509897723},
			{"address":"0x6bbC2356B89952bc89145B3648f6FbdB1bF458E2","protocol":"ethereum","labels":[],"timestamp":1779987852749},
			{"address":"0x11D5D3F2FECCB882947BF8FF6599BEB823986E75","protocol":"ethereum","labels":["warpcastWallet"],"timestamp":1757738682978}
		]}}`))
	}))
	defer srv.Close()

	got, err := New(srv.URL, srv.Client()).ClientWallets(context.Background(), 194)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if want := []string{"0x11d5d3f2feccb882947bf8ff6599beb823986e75"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want only the newest labeled wallet %v", got, want)
	}
}

func TestClientWallets_NoLabeledWalletIsEmpty(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"result":{"verifications":[
			{"address":"0xE9e261852EA62150EEe685807df8fE3F211310a0","protocol":"ethereum"}
		]}}`))
	}))
	defer srv.Close()

	got, err := New(srv.URL, srv.Client()).ClientWallets(context.Background(), 1)
	if err != nil || len(got) != 0 {
		t.Fatalf("got (%v, %v), want no wallets and no error", got, err)
	}
}

func TestClientWallets_StatusError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()

	_, err := New(srv.URL, srv.Client()).ClientWallets(context.Background(), 1)
	var status *StatusError
	if !errors.As(err, &status) || status.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("got %v, want a 429 StatusError", err)
	}
}

func TestClientWallets_DecodeError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{not json`))
	}))
	defer srv.Close()

	_, err := New(srv.URL, srv.Client()).ClientWallets(context.Background(), 1)
	if !errors.Is(err, ErrDecode) {
		t.Fatalf("got %v, want ErrDecode", err)
	}
}

func TestClientWallets_TransportError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	srv.Close()

	_, err := New(srv.URL, nil).ClientWallets(context.Background(), 1)
	if !errors.Is(err, ErrTransport) {
		t.Fatalf("got %v, want ErrTransport", err)
	}
}

func TestNew_EmptyBaseURLIsTheDefault(t *testing.T) {
	if got := New("  ", nil).baseURL; got != DefaultBaseURL {
		t.Fatalf("baseURL = %q, want %q", got, DefaultBaseURL)
	}
}

func TestAccountWallets_NoFarcasterAccountReadsNothing(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("Farcaster was called for a user with no linked account")
	}))
	defer srv.Close()

	got, err := NewAccountWallets(&privy.MockResolver{}, New(srv.URL, srv.Client())).ClientWallets(context.Background(), testDID)
	if err != nil || got != nil {
		t.Fatalf("got (%v, %v), want (nil, nil)", got, err)
	}
}

func TestAccountWallets_ReadsTheFidPrivyReports(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fid := r.URL.Query().Get("fid"); fid != "3350541" {
			t.Errorf("fid = %q, want 3350541", fid)
		}
		_, _ = w.Write([]byte(`{"result":{"verifications":[{"address":"0x73907Cd7720F87e81ef94aD8c00151c72474EddE","protocol":"ethereum","labels":["warpcastWallet"]}]}}`))
	}))
	defer srv.Close()

	fids := &privy.MockResolver{}
	fids.SetFarcasterFID(testDID, 3350541)

	got, err := NewAccountWallets(fids, New(srv.URL, srv.Client())).ClientWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if want := []string{"0x73907cd7720f87e81ef94ad8c00151c72474edde"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

type failingFIDs struct{ err error }

func (f failingFIDs) GetFarcasterFID(context.Context, models.UserID) (uint64, error) {
	return 0, f.err
}

func TestAccountWallets_PrivyFailureIsAnError(t *testing.T) {
	boom := &privy.StatusError{StatusCode: http.StatusBadGateway}
	_, err := NewAccountWallets(failingFIDs{err: boom}, New("", nil)).ClientWallets(context.Background(), testDID)
	if !errors.Is(err, boom) {
		t.Fatalf("got %v, want the Privy error", err)
	}
}
