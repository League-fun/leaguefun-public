package privy

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func farcasterServer(t *testing.T, status int, body string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestGetFarcasterFID_ReturnsTheLinkedFid(t *testing.T) {
	srv := farcasterServer(t, http.StatusOK, `{"linked_accounts": [
		{"type": "wallet", "address": "0x73907Cd7720F87e81ef94aD8c00151c72474EddE", "wallet_client_type": "unknown"},
		{"type": "farcaster", "fid": 3350541, "username": "leaguedotfun"}
	]}`)

	got, err := newTestClient(srv).GetFarcasterFID(context.Background(), testDID)
	if err != nil || got != 3350541 {
		t.Fatalf("got (%d, %v), want (3350541, nil)", got, err)
	}
}

func TestGetFarcasterFID_NoAccount(t *testing.T) {
	for name, body := range map[string]string{
		"not linked": `{"linked_accounts": [{"type": "email", "address": "user@example.com"}]}`,
		"null fid":   `{"linked_accounts": [{"type": "farcaster", "fid": null}]}`,
		"zero fid":   `{"linked_accounts": [{"type": "farcaster", "fid": 0}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			_, err := newTestClient(farcasterServer(t, http.StatusOK, body)).GetFarcasterFID(context.Background(), testDID)
			if !errors.Is(err, ErrNoFarcasterAccount) {
				t.Fatalf("got %v, want ErrNoFarcasterAccount", err)
			}
		})
	}
}

func TestGetFarcasterFID_StatusError(t *testing.T) {
	_, err := newTestClient(farcasterServer(t, http.StatusInternalServerError, "")).GetFarcasterFID(context.Background(), testDID)
	var status *StatusError
	if !errors.As(err, &status) || status.StatusCode != http.StatusInternalServerError {
		t.Fatalf("got %v, want a 500 StatusError", err)
	}
}

func TestMockResolver_FarcasterFID(t *testing.T) {
	m := &MockResolver{}
	if _, err := m.GetFarcasterFID(context.Background(), testDID); !errors.Is(err, ErrNoFarcasterAccount) {
		t.Fatalf("unset DID: got %v, want ErrNoFarcasterAccount", err)
	}
	m.SetFarcasterFID(testDID, 194)
	if got, err := m.GetFarcasterFID(context.Background(), testDID); err != nil || got != 194 {
		t.Fatalf("got (%d, %v), want (194, nil)", got, err)
	}
}
