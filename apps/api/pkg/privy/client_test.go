package privy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const (
	testAppID     = "test-app-id"
	testAppSecret = "test-app-secret"
	testDID       = models.UserID("did:privy:abc123")
	// embeddedWallet is the checksummed form Privy returns; the client must
	// normalize it to lowercase via pkg/wallet.Normalize.
	embeddedWallet = "0xAbC0000000000000000000000000000000000001"
	embeddedLower  = "0xabc0000000000000000000000000000000000001"
)

// newTestClient builds a client pointed at the given httptest server.
func newTestClient(srv *httptest.Server) *Client {
	c := New(testAppID, testAppSecret, srv.Client())
	c.baseURL = srv.URL
	return c
}

func TestGetDiscordUserID_ReturnsSubject(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"linked_accounts":[{"type":"email"},{"type":"discord_oauth","subject":"175928847299117063"}]}`))
	}))
	defer srv.Close()

	got, err := newTestClient(srv).GetDiscordUserID(context.Background(), testDID)
	if err != nil || got != "175928847299117063" {
		t.Fatalf("GetDiscordUserID() = %q, %v", got, err)
	}
}

// The X account's ID is Privy's subject, X's own user ID, so a rename keeps
// the ID while the handle changes.
func TestGetXAccount_ReadsTheSubject(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"linked_accounts":[{"type":"email"},{"type":"twitter_oauth","subject":"1460283925","username":"@Alice"}]}`))
	}))
	defer srv.Close()

	got, err := newTestClient(srv).GetXAccount(context.Background(), testDID)
	if err != nil || got.ID != "1460283925" || got.Handle != "Alice" {
		t.Fatalf("GetXAccount() = %+v, %v; want ID 1460283925 and handle Alice", got, err)
	}
}

func TestGetDiscordUserID_NoAccount(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"linked_accounts":[{"type":"email"}]}`))
	}))
	defer srv.Close()

	_, err := newTestClient(srv).GetDiscordUserID(context.Background(), testDID)
	if !errors.Is(err, ErrNoDiscordAccount) {
		t.Fatalf("error = %v, want ErrNoDiscordAccount", err)
	}
}

// TestGetEmbeddedWallet_HappyPath: among several linked accounts (an external
// wallet, an email, and the privy embedded wallet) the client picks the privy
// embedded wallet and returns it lowercase-normalized. It also asserts the
// credentials ride Basic auth + the privy-app-id header (and the secret is on the
// auth header only).
func TestGetEmbeddedWallet_HappyPath(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/users/"+string(testDID) {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		user, pass, ok := r.BasicAuth()
		if !ok || user != testAppID || pass != testAppSecret {
			t.Errorf("basic auth = (%q,%q,%v), want (%q,%q,true)", user, pass, ok, testAppID, testAppSecret)
		}
		if got := r.Header.Get("privy-app-id"); got != testAppID {
			t.Errorf("privy-app-id header = %q, want %q", got, testAppID)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee99", "wallet_client_type": "metamask"},
				{"type": "email", "address": "user@example.com"},
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy"}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetEmbeddedWallet(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != embeddedLower {
		t.Errorf("wallet = %q, want %q (lowercase-normalized)", got, embeddedLower)
	}
}

// TestGetEmbeddedWallet_NoEmbeddedWallet: a user with only an external wallet and
// an email (no privy embedded wallet) → ErrNoEmbeddedWallet.
func TestGetEmbeddedWallet_NoEmbeddedWallet(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee99", "wallet_client_type": "metamask"},
				{"type": "email", "address": "user@example.com"}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	_, err := c.GetEmbeddedWallet(context.Background(), testDID)
	if !errors.Is(err, ErrNoEmbeddedWallet) {
		t.Fatalf("err = %v, want ErrNoEmbeddedWallet", err)
	}
}

// TestGetEmbeddedWallet_Non200: a non-200 (e.g. 404 unknown DID) → error, and it
// must NOT be ErrNoEmbeddedWallet (a different failure mode).
func TestGetEmbeddedWallet_Non200(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":"not found"}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	_, err := c.GetEmbeddedWallet(context.Background(), testDID)
	if err == nil {
		t.Fatal("expected an error on non-200")
	}
	if errors.Is(err, ErrNoEmbeddedWallet) {
		t.Errorf("non-200 should not surface as ErrNoEmbeddedWallet, got %v", err)
	}
}

// ---------------------------------------------------------------------------
// GetEmbeddedWallets — returns EVERY privy embedded wallet, not just
// the first array match. Mirrors the httptest-server-per-case idiom above.
// ---------------------------------------------------------------------------

// intPtr is a small test helper: Go has no int-literal-to-pointer syntax.
func intPtr(v int) *int { return &v }

// TestGetEmbeddedWallets_MultipleWallets: three linked accounts — two privy
// embedded wallets and one external (metamask) — returns exactly the two
// privy wallets, in response order, normalized lowercase, and decodes their
// wallet_index values (0 and null) correctly.
func TestGetEmbeddedWallets_MultipleWallets(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/users/"+string(testDID) {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		user, pass, ok := r.BasicAuth()
		if !ok || user != testAppID || pass != testAppSecret {
			t.Errorf("basic auth = (%q,%q,%v), want (%q,%q,true)", user, pass, ok, testAppID, testAppSecret)
		}
		if got := r.Header.Get("privy-app-id"); got != testAppID {
			t.Errorf("privy-app-id header = %q, want %q", got, testAppID)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy", "wallet_index": 0},
				{"type": "wallet", "address": "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee99", "wallet_client_type": "metamask"},
				{"type": "wallet", "address": "0x5eC0BdE2BeDd00000000000000000000000000A2", "wallet_client_type": "privy", "wallet_index": null}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetEmbeddedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("len(got) = %d, want 2: %+v", len(got), got)
	}
	if got[0].Address != embeddedLower {
		t.Errorf("got[0].Address = %q, want %q", got[0].Address, embeddedLower)
	}
	if got[0].WalletIndex == nil || *got[0].WalletIndex != 0 {
		t.Errorf("got[0].WalletIndex = %v, want pointer to 0", got[0].WalletIndex)
	}
	wantSecond := "0x5ec0bde2bedd00000000000000000000000000a2"
	if got[1].Address != wantSecond {
		t.Errorf("got[1].Address = %q, want %q", got[1].Address, wantSecond)
	}
	if got[1].WalletIndex != nil {
		t.Errorf("got[1].WalletIndex = %v, want nil (explicit null)", got[1].WalletIndex)
	}
}

// TestGetEmbeddedWallets_SkipsExternal: an external wallet_client_type is never
// returned, and an entry with an empty address is skipped.
func TestGetEmbeddedWallets_SkipsExternal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee99", "wallet_client_type": "metamask"},
				{"type": "email", "address": "user@example.com"},
				{"type": "wallet", "address": "", "wallet_client_type": "privy"},
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy"}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetEmbeddedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 || got[0].Address != embeddedLower {
		t.Fatalf("got = %+v, want exactly one entry %q", got, embeddedLower)
	}
}

func TestManagedWalletClientTypes(t *testing.T) {
	for _, tc := range []struct {
		name     string
		client   string
		imported bool
		want     bool
	}{
		{name: "privy", client: "privy", want: true},
		{name: "privy-v2", client: "privy-v2", want: true},
		{name: "imported", client: "privy", imported: true},
		{name: "imported-v2", client: "privy-v2", imported: true},
		{name: "metamask", client: "metamask"},
		{name: "embedded-label", client: "not-privy"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := isEVMEmbeddedWallet(linkedAccount{
				Type: "wallet", Address: embeddedWallet, ChainType: "ethereum",
				WalletClientType: tc.client, Imported: tc.imported,
			})
			if got != tc.want {
				t.Errorf("managed = %t, want %t", got, tc.want)
			}
		})
	}
}

// TestGetEmbeddedWallets_NullWalletIndex: an explicit JSON null wallet_index
// decodes to a nil *int (not a false zero).
func TestGetEmbeddedWallets_NullWalletIndex(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy", "wallet_index": null}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetEmbeddedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("len(got) = %d, want 1", len(got))
	}
	if got[0].WalletIndex != nil {
		t.Errorf("WalletIndex = %v, want nil for explicit null", got[0].WalletIndex)
	}
}

// TestGetEmbeddedWallets_AbsentWalletIndex: an entry with NO wallet_index key
// at all decodes to nil, not a false 0 (the whole reason the field is *int and
// not int).
func TestGetEmbeddedWallets_AbsentWalletIndex(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy"}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetEmbeddedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("len(got) = %d, want 1", len(got))
	}
	if got[0].WalletIndex != nil {
		t.Errorf("WalletIndex = %v, want nil for absent key", got[0].WalletIndex)
	}
}

// TestGetEmbeddedWallets_ZeroIndexIsNonNil: a wallet_index of 0 must decode to
// a non-nil pointer pointing at 0 — distinguishing "reported as 0" from "not
// reported at all" is the entire point of *int.
func TestGetEmbeddedWallets_ZeroIndexIsNonNil(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy", "wallet_index": 0}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetEmbeddedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("len(got) = %d, want 1", len(got))
	}
	want := intPtr(0)
	if got[0].WalletIndex == nil || *got[0].WalletIndex != *want {
		t.Errorf("WalletIndex = %v, want pointer to 0", got[0].WalletIndex)
	}
}

// TestGetEmbeddedWallets_NoEmbeddedWallet: only external/email accounts → nil
// slice and ErrNoEmbeddedWallet.
func TestGetEmbeddedWallets_NoEmbeddedWallet(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee99", "wallet_client_type": "metamask"},
				{"type": "email", "address": "user@example.com"}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetEmbeddedWallets(context.Background(), testDID)
	if !errors.Is(err, ErrNoEmbeddedWallet) {
		t.Fatalf("err = %v, want ErrNoEmbeddedWallet", err)
	}
	if got != nil {
		t.Errorf("got = %+v, want nil slice", got)
	}
}

// TestGetEmbeddedWallets_EmptyLinkedAccounts: an empty linked_accounts array →
// ErrNoEmbeddedWallet.
func TestGetEmbeddedWallets_EmptyLinkedAccounts(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"linked_accounts": []}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetEmbeddedWallets(context.Background(), testDID)
	if !errors.Is(err, ErrNoEmbeddedWallet) {
		t.Fatalf("err = %v, want ErrNoEmbeddedWallet", err)
	}
	if got != nil {
		t.Errorf("got = %+v, want nil slice", got)
	}
}

// pkg/walletresolve branches on this error taxonomy: *StatusError carries the
// HTTP status, ErrDecode and ErrTransport wrap the other failures. No error
// text may carry the response body, which can hold a DID.
func TestGetEmbeddedWallets_ErrorTaxonomy(t *testing.T) {
	const leak = "did:privy:LEAKME"
	for _, tc := range []struct {
		name       string
		status     int
		body       string
		closeFirst bool
		wantStatus int
		wantIs     error
	}{
		{"StatusError429", http.StatusTooManyRequests, `{"error":"rate limited","did":"` + leak + `"}`, false, http.StatusTooManyRequests, nil},
		{"StatusError500", http.StatusInternalServerError, `internal error`, false, http.StatusInternalServerError, nil},
		{"NoBodyLeak", http.StatusInternalServerError, `{"error":"internal","did":"` + leak + `"}`, false, http.StatusInternalServerError, nil},
		{"DecodeError", http.StatusOK, `{not valid json`, false, 0, ErrDecode},
		{"TransportError", http.StatusOK, ``, true, 0, ErrTransport},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		}))
		c := newTestClient(srv)
		if tc.closeFirst {
			srv.Close() // the dial itself fails
		}
		_, err := c.GetEmbeddedWallets(context.Background(), testDID)
		srv.Close()

		if err == nil {
			t.Errorf("%s: want an error, got nil", tc.name)
			continue
		}
		if tc.wantIs != nil && !errors.Is(err, tc.wantIs) {
			t.Errorf("%s: err = %v, want errors.Is %v", tc.name, err, tc.wantIs)
		}
		if tc.wantStatus != 0 {
			var statusErr *StatusError
			if !errors.As(err, &statusErr) || statusErr.StatusCode != tc.wantStatus {
				t.Errorf("%s: err = %v, want *StatusError{%d}", tc.name, err, tc.wantStatus)
			}
		}
		if strings.Contains(err.Error(), leak) {
			t.Errorf("%s: error text leaked the response body: %v", tc.name, err)
		}
	}
}

// ---------------------------------------------------------------------------
// GetVerifiedWallets — returns EVERY type=="wallet" linked account, embedded
// AND external alike. GetEmbeddedWallets' own behaviour must stay unchanged
// (proven by the tests above).
// ---------------------------------------------------------------------------

// TestGetVerifiedWallets_IncludesEmbeddedAndExternal: one embedded
// (wallet_index 0) and one external (metamask, no wallet_index) — both come
// back, in response order, each carrying its own WalletClientType.
func TestGetVerifiedWallets_IncludesEmbeddedAndExternal(t *testing.T) {
	const (
		embedded = "0x2841beeC802817773354954b6196De5DFA4925cE"
		external = "0x0a61Ab26dbE3f63bA1cF7a1F530Fd0A0Ca15aE34"
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "` + embedded + `", "wallet_client_type": "privy", "wallet_index": 0},
				{"type": "wallet", "address": "` + external + `", "wallet_client_type": "metamask"},
				{"type": "email", "address": "user@example.com"}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetVerifiedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("len(got) = %d, want 2: %+v", len(got), got)
	}
	if got[0].Address != strings.ToLower(embedded) || got[0].WalletClientType != "privy" {
		t.Errorf("got[0] = %+v, want embedded/privy", got[0])
	}
	if got[0].WalletIndex == nil || *got[0].WalletIndex != 0 {
		t.Errorf("got[0].WalletIndex = %v, want pointer to 0", got[0].WalletIndex)
	}
	if got[1].Address != strings.ToLower(external) || got[1].WalletClientType != "metamask" {
		t.Errorf("got[1] = %+v, want external/metamask", got[1])
	}
	if got[1].WalletIndex != nil {
		t.Errorf("got[1].WalletIndex = %v, want nil for an external wallet", got[1].WalletIndex)
	}
}

// TestGetVerifiedWallets_SkipsNonWalletAndEmptyAddress: an email account and
// an empty-address wallet entry are both skipped, regardless of client type.
func TestGetVerifiedWallets_SkipsNonWalletAndEmptyAddress(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "email", "address": "user@example.com"},
				{"type": "wallet", "address": "", "wallet_client_type": "metamask"},
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy"}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetVerifiedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 || got[0].Address != embeddedLower {
		t.Fatalf("got = %+v, want exactly one entry %q", got, embeddedLower)
	}
}

// TestGetVerifiedWallets_NoWalletAtAll: only an email account -> nil slice and
// ErrNoEmbeddedWallet (the same not-found sentinel every method uses).
func TestGetVerifiedWallets_NoWalletAtAll(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"linked_accounts": [{"type": "email", "address": "user@example.com"}]}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	got, err := c.GetVerifiedWallets(context.Background(), testDID)
	if !errors.Is(err, ErrNoEmbeddedWallet) {
		t.Fatalf("err = %v, want ErrNoEmbeddedWallet", err)
	}
	if got != nil {
		t.Errorf("got = %+v, want nil", got)
	}
}

// TestGetVerifiedWallets_StatusError429AndDecodeError_ShareTaxonomy: the same
// typed-error taxonomy as the other two methods, body never leaked.
func TestGetVerifiedWallets_StatusError429AndDecodeError_ShareTaxonomy(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":"rate limited","did":"did:privy:secret123"}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)
	_, err := c.GetVerifiedWallets(context.Background(), testDID)

	var statusErr *StatusError
	if !errors.As(err, &statusErr) {
		t.Fatalf("err = %v, want errors.As match for *StatusError", err)
	}
	if statusErr.StatusCode != http.StatusTooManyRequests {
		t.Errorf("StatusCode = %d, want %d", statusErr.StatusCode, http.StatusTooManyRequests)
	}
	if strings.Contains(err.Error(), "did:privy:secret123") {
		t.Errorf("error text leaked response body: %v", err)
	}
}

// TestGetEmbeddedWallets_UnaffectedByGetVerifiedWallets: byte-for-byte proof
// that GetEmbeddedWallets still excludes the external wallet a GetVerifiedWallets
// call against the SAME response includes — same fixture, both methods, one
// server. This is the central invariant: widening the trust set for
// membership must never widen what wallet resolution sees as "embedded".
func TestGetEmbeddedWallets_UnaffectedByGetVerifiedWallets(t *testing.T) {
	const external = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee99"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy"},
				{"type": "wallet", "address": "` + external + `", "wallet_client_type": "metamask"}
			]
		}`))
	}))
	defer srv.Close()

	c := newTestClient(srv)

	verified, err := c.GetVerifiedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("GetVerifiedWallets: unexpected error: %v", err)
	}
	if len(verified) != 2 {
		t.Fatalf("GetVerifiedWallets got = %+v, want 2 entries", verified)
	}

	embedded, err := c.GetEmbeddedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("GetEmbeddedWallets: unexpected error: %v", err)
	}
	if len(embedded) != 1 || embedded[0].Address != embeddedLower {
		t.Fatalf("GetEmbeddedWallets got = %+v, want exactly the embedded wallet only", embedded)
	}
}

// --- EVM-only wallet filtering ----------------------------------------------

// solanaAccount is a Privy-embedded SOLANA wallet: the SAME type=="wallet" &&
// wallet_client_type=="privy" shape as the EVM one, separated only by chain_type.
// Its address is base58 — feeding it to common.HexToAddress() yields silent
// garbage that would then be signed into a voucher (join/create wallet binding, or
// the apply-league referrer), which is why every accessor must filter on
// chain_type (and hex shape).
const solanaAccount = `{"type": "wallet", "address": "7cVfgArCheMR6Cs4t6vz5rfnqd56vZq4ndaBrY5xkxXy", "wallet_client_type": "privy", "chain_type": "solana"}`

// ethAccount is the EVM Privy-embedded wallet, with chain_type present.
const ethAccount = `{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy", "chain_type": "ethereum"}`

// serveAccounts returns a test server answering any DID with the given
// linked_accounts JSON array body.
func serveAccounts(accounts string) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"linked_accounts": [` + accounts + `]}`))
	}))
}

// TestGetEmbeddedWallet_PrefersEthereumOverSolana: with both a Solana and an
// Ethereum Privy-embedded wallet linked, the ETHEREUM one must be returned —
// regardless of which comes first in linked_accounts. Array order is Privy's
// choice and must never decide which address we sign into a voucher.
func TestGetEmbeddedWallet_PrefersEthereumOverSolana(t *testing.T) {
	cases := []struct {
		name     string
		accounts string
	}{
		{"SolanaFirst", solanaAccount + "," + ethAccount},
		{"EthereumFirst", ethAccount + "," + solanaAccount},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := serveAccounts(tc.accounts)
			defer srv.Close()

			got, err := newTestClient(srv).GetEmbeddedWallet(context.Background(), testDID)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != embeddedLower {
				t.Errorf("wallet = %q, want the ethereum wallet %q", got, embeddedLower)
			}
		})
	}
}

// TestGetEmbeddedWallet_SolanaOnly: a user whose ONLY Privy-embedded wallet is
// Solana has no EVM wallet → ErrNoEmbeddedWallet. Returning the base58 address
// here is the latent money-misrouting bug this filter closes.
func TestGetEmbeddedWallet_SolanaOnly(t *testing.T) {
	srv := serveAccounts(solanaAccount)
	defer srv.Close()

	got, err := newTestClient(srv).GetEmbeddedWallet(context.Background(), testDID)
	if !errors.Is(err, ErrNoEmbeddedWallet) {
		t.Fatalf("err = %v, want ErrNoEmbeddedWallet (got wallet %q)", err, got)
	}
}

// TestGetVerifiedWallets_ExcludesSolana: the membership trust set must never
// contain a non-EVM address either — a Solana embedded wallet in the verified
// set would let requireWalletOwnership approve a garbage hex-decode.
func TestGetVerifiedWallets_ExcludesSolana(t *testing.T) {
	srv := serveAccounts(solanaAccount + "," + ethAccount)
	defer srv.Close()

	got, err := newTestClient(srv).GetVerifiedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 || got[0].Address != embeddedLower {
		t.Fatalf("verified = %+v, want exactly the ethereum wallet %q", got, embeddedLower)
	}
}

// TestGetEmbeddedWallet_AbsentChainTypeStillEthereum pins the backward-compatible
// half of the filter: a response that omits chain_type entirely must still
// resolve, or the hardening would regress every production user to "no
// wallet".
func TestGetEmbeddedWallet_AbsentChainTypeStillEthereum(t *testing.T) {
	srv := serveAccounts(`{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy"}`)
	defer srv.Close()

	got, err := newTestClient(srv).GetEmbeddedWallet(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != embeddedLower {
		t.Errorf("wallet = %q, want %q", got, embeddedLower)
	}
}

// TestGetEmbeddedWallet_NonHexAddressRejected: the backstop guard. Even with
// chain_type absent or claiming ethereum, an address that is not a well-formed
// 20-byte hex address must be rejected rather than handed to
// common.HexToAddress().
func TestGetEmbeddedWallet_NonHexAddressRejected(t *testing.T) {
	srv := serveAccounts(`{"type": "wallet", "address": "7cVfgArCheMR6Cs4t6vz5rfnqd56vZq4ndaBrY5xkxXy", "wallet_client_type": "privy"}`)
	defer srv.Close()

	got, err := newTestClient(srv).GetEmbeddedWallet(context.Background(), testDID)
	if !errors.Is(err, ErrNoEmbeddedWallet) {
		t.Fatalf("err = %v, want ErrNoEmbeddedWallet (got wallet %q)", err, got)
	}
}

// TestGetEmbeddedWallet_CanonicalOrderMatchesFrontend pins the selection rule
// for a user with two embedded wallets: lowest HD wallet_index wins regardless
// of response order OR address sort, nil index sorts last, and the address
// decides only on an index tie. The mirror rule lives in
// packages/core/src/host/embeddedWallet.ts (byStableOrder); the two MUST agree
// or the web signs from one wallet while the backend records and pays another.
func TestGetEmbeddedWallet_CanonicalOrderMatchesFrontend(t *testing.T) {
	// idx1 sorts BEFORE idx0 alphabetically — an address-only sort or
	// response-order pick would choose it.
	const idx0 = "0xFFF0000000000000000000000000000000000000"
	const idx1 = "0x1110000000000000000000000000000000000000"
	const noIdx = "0x0000000000000000000000000000000000000aaa"

	acct := func(addr string, idx string) string {
		return `{"type": "wallet", "address": "` + addr + `", "wallet_client_type": "privy", "wallet_index": ` + idx + `}`
	}

	cases := []struct {
		name     string
		accounts string
		want     string
	}{
		{"index 0 beats index 1 even listed last", acct(idx1, "1") + "," + acct(idx0, "0"), strings.ToLower(idx0)},
		{"index 0 beats index 1 listed first", acct(idx0, "0") + "," + acct(idx1, "1"), strings.ToLower(idx0)},
		{"nil index sorts last", acct(noIdx, "null") + "," + acct(idx1, "1"), strings.ToLower(idx1)},
		{"address breaks a tie among nil indexes", acct(idx0, "null") + "," + acct(noIdx, "null"), strings.ToLower(noIdx)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := serveAccounts(tc.accounts)
			defer srv.Close()

			got, err := newTestClient(srv).GetEmbeddedWallet(context.Background(), testDID)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Errorf("wallet = %q, want %q", got, tc.want)
			}
		})
	}
}

func captureWarnings(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return &buf
}

func TestGetEmbeddedWallet_WarnsOnDuplicate(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB01", "wallet_client_type": "privy", "chain_type": "ethereum", "wallet_index": 1},
				{"type": "wallet", "address": "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA00", "wallet_client_type": "privy-v2", "chain_type": "ethereum", "wallet_index": 0},
				{"type": "wallet", "address": "0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC02", "wallet_client_type": "metamask", "chain_type": "ethereum"},
				` + solanaAccount + `
			]
		}`))
	}))
	defer srv.Close()
	buf := captureWarnings(t)

	got, err := newTestClient(srv).GetEmbeddedWallet(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if want := "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa00"; got != want {
		t.Errorf("wallet = %q, want %q", got, want)
	}

	var line map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(buf.Bytes()), &line); err != nil {
		t.Fatalf("no single warning logged for a duplicate-wallet DID: %v (%q)", err, buf.String())
	}
	if line["level"] != "WARN" || line["user"] != string(testDID) || line["count"] != float64(2) {
		t.Errorf("warning = %v, want WARN for %s with count 2", line, testDID)
	}
	addresses, _ := line["addresses"].(string)
	if !strings.Contains(addresses, "0xaaaa") || !strings.Contains(addresses, "0xbbbb") || strings.Contains(addresses, "0xcccc") {
		t.Errorf("addresses = %q, want both managed wallets and not the external one", addresses)
	}
}

func TestGetEmbeddedWallet_QuietOnSingleManagedWallet(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy", "chain_type": "ethereum", "wallet_index": 0},
				{"type": "wallet", "address": "0xCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC02", "wallet_client_type": "metamask", "chain_type": "ethereum"},
				` + solanaAccount + `
			]
		}`))
	}))
	defer srv.Close()
	buf := captureWarnings(t)

	if _, err := newTestClient(srv).GetEmbeddedWallet(context.Background(), testDID); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if buf.Len() != 0 {
		t.Errorf("logged %q for a single managed wallet, want nothing", buf.String())
	}
}

func TestGetSolanaWallets_WarnsOnDuplicateManagedWallets(t *testing.T) {
	const first = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
	const second = "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs"
	srv := serveAccounts(
		`{"type":"wallet","address":"` + first + `","wallet_client_type":"privy","chain_type":"solana","wallet_index":0},` +
			`{"type":"wallet","address":"` + second + `","wallet_client_type":"privy-v2","chain_type":"solana","wallet_index":1},` +
			`{"type":"wallet","address":"ExternalSolana","wallet_client_type":"phantom","chain_type":"solana"},` +
			`{"type":"wallet","address":"ImportedSolana","wallet_client_type":"privy","chain_type":"solana","imported":true}`,
	)
	defer srv.Close()
	buf := captureWarnings(t)

	if _, err := newTestClient(srv).GetSolanaWallets(context.Background(), testDID); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	var line map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(buf.Bytes()), &line); err != nil {
		t.Fatalf("no warning logged for duplicate Solana wallets: %v (%q)", err, buf.String())
	}
	if line["level"] != "WARN" || line["count"] != float64(2) {
		t.Errorf("warning = %v, want WARN with count 2", line)
	}
	addresses, _ := line["addresses"].(string)
	if !strings.Contains(addresses, first) || !strings.Contains(addresses, second) || strings.Contains(addresses, "External") || strings.Contains(addresses, "Imported") {
		t.Errorf("addresses = %q, want only managed Solana wallets", addresses)
	}
}

func TestGetSolanaWallets_OnlySolanaWallets(t *testing.T) {
	const solana = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"linked_accounts": [
				{"type": "wallet", "address": "` + embeddedWallet + `", "wallet_client_type": "privy", "chain_type": "ethereum"},
				{"type": "wallet", "address": "` + solana + `", "wallet_client_type": "privy", "chain_type": "solana"},
				{"type": "email", "address": "user@example.com", "chain_type": "solana"}
			]
		}`))
	}))
	defer srv.Close()

	got, err := newTestClient(srv).GetSolanaWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 || got[0] != solana {
		t.Fatalf("got %v, want [%s]", got, solana)
	}
}

func TestGetSolanaEmbeddedWalletsSkipsExternal(t *testing.T) {
	const embedded = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
	const external = "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs"
	srv := serveAccounts(
		`{"type":"wallet","address":"` + external + `","wallet_client_type":"phantom","chain_type":"solana"},` +
			`{"type":"wallet","address":"` + embedded + `","wallet_client_type":"privy","chain_type":"solana"}`,
	)
	defer srv.Close()

	got, err := newTestClient(srv).GetSolanaEmbeddedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("GetSolanaEmbeddedWallets: %v", err)
	}
	if len(got) != 1 || got[0] != embedded {
		t.Fatalf("wallets = %v, want [%s]", got, embedded)
	}
}

// The deposit tells a managed wallet from a brought one with this lookup
// alone, so each role and a missing HD index must survive the decode.
func TestGetSolanaLinkedWalletsGivesEachRole(t *testing.T) {
	const managed = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
	const brought = "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs"
	const imported = "DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy"
	const unindexed = "So11111111111111111111111111111111111111112"
	srv := serveAccounts(
		ethAccount + `,` +
			`{"type":"wallet","address":"` + managed + `","wallet_client_type":"privy","chain_type":"solana","wallet_index":0},` +
			`{"type":"wallet","address":"` + brought + `","wallet_client_type":"phantom","chain_type":"solana"},` +
			`{"type":"wallet","address":"` + imported + `","wallet_client_type":"privy","chain_type":"solana","imported":true,"wallet_index":1},` +
			`{"type":"wallet","address":"` + unindexed + `","wallet_client_type":"privy","chain_type":"solana","wallet_index":null},` +
			`{"type":"email","address":"user@example.com","chain_type":"solana"}`,
	)
	defer srv.Close()

	got, err := newTestClient(srv).GetSolanaLinkedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("GetSolanaLinkedWallets: %v", err)
	}
	zero, one := 0, 1
	want := []SolanaLinkedWallet{
		{Address: managed, Embedded: true, WalletIndex: &zero},
		{Address: brought},
		{Address: imported, Imported: true, WalletIndex: &one},
		{Address: unindexed, Embedded: true},
	}
	if len(got) != len(want) {
		t.Fatalf("wallets = %+v, want %+v", got, want)
	}
	for i := range want {
		g, w := got[i], want[i]
		if g.Address != w.Address || g.Embedded != w.Embedded || g.Imported != w.Imported ||
			(g.WalletIndex == nil) != (w.WalletIndex == nil) || (g.WalletIndex != nil && *g.WalletIndex != *w.WalletIndex) {
			t.Errorf("wallet %d = %+v, want %+v", i, g, w)
		}
	}
}

func TestGetSolanaLinkedWalletsWithoutSolanaIsEmpty(t *testing.T) {
	srv := serveAccounts(ethAccount)
	defer srv.Close()
	got, err := newTestClient(srv).GetSolanaLinkedWallets(context.Background(), testDID)
	if err != nil || len(got) != 0 {
		t.Fatalf("wallets = %v, err = %v; want none and no error", got, err)
	}
}

// warnings decodes every JSON log line captured by captureWarnings.
func warnings(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	var lines []map[string]any
	for _, raw := range bytes.Split(bytes.TrimSpace(buf.Bytes()), []byte("\n")) {
		if len(raw) == 0 {
			continue
		}
		var line map[string]any
		if err := json.Unmarshal(raw, &line); err != nil {
			t.Fatalf("log line %q: %v", raw, err)
		}
		lines = append(lines, line)
	}
	return lines
}

// A Farcaster account with only its EVM wallet is counted once, however
// often the API fetches it.
func TestFetch_WarnsOncePerDIDWithoutSolanaWallet(t *testing.T) {
	srv := serveAccounts(`{"type": "farcaster", "fid": 3350541},` + ethAccount)
	defer srv.Close()
	buf := captureWarnings(t)
	c := newTestClient(srv)

	for range 3 {
		if _, err := c.GetVerifiedWallets(context.Background(), testDID); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if _, err := c.GetEmbeddedWallet(context.Background(), "did:privy:other"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	lines := warnings(t, buf)
	if len(lines) != 2 {
		t.Fatalf("logged %d lines, want one per DID: %q", len(lines), buf.String())
	}
	for i, want := range []string{string(testDID), "did:privy:other"} {
		if lines[i]["msg"] != "privy: logged in, no Solana wallet" || lines[i]["user"] != want {
			t.Errorf("line %d = %v, want the Solana counter for %s", i, lines[i], want)
		}
	}
}

// An account with no League.fun EVM wallet, such as a mini-app-only one, is
// not counted: the web creates Solana only after EVM.
func TestFetch_NoEVMWalletIsNotCounted(t *testing.T) {
	srv := serveAccounts(`{"type": "farcaster", "fid": 3350541},` +
		`{"type": "wallet", "address": "0xFFFF000000000000000000000000000000000001", "wallet_client_type": "unknown", "chain_type": "ethereum"}`)
	defer srv.Close()
	buf := captureWarnings(t)

	if _, err := newTestClient(srv).GetVerifiedWallets(context.Background(), testDID); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if buf.Len() != 0 {
		t.Errorf("logged %q for an account with no EVM wallet, want nothing", buf.String())
	}
}

// A Client built as a struct literal still counts.
func TestFetch_StructLiteralClientCounts(t *testing.T) {
	srv := serveAccounts(ethAccount)
	defer srv.Close()
	buf := captureWarnings(t)
	c := &Client{appID: testAppID, appSecret: testAppSecret, baseURL: srv.URL, httpClient: srv.Client()}

	if _, err := c.GetEmbeddedWallet(context.Background(), testDID); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if lines := warnings(t, buf); len(lines) != 1 {
		t.Fatalf("logged %q, want the Solana counter once", buf.String())
	}
}

// A full set skips new DIDs and never forgets one it holds, so no DID is
// logged twice.
func TestDIDSet_FullSetSkipsAndKeeps(t *testing.T) {
	var s didSet
	if !s.add("did:privy:first") {
		t.Fatal("first add was refused")
	}
	for i := 1; i < didSetMax; i++ {
		s.add(models.UserID("did:privy:fill-" + strconv.Itoa(i)))
	}
	if s.add("did:privy:late") {
		t.Error("a full set added a new DID")
	}
	if s.add("did:privy:first") {
		t.Error("a full set forgot a DID and would log it twice")
	}
}

// An imported or external Solana wallet is not the League.fun one.
func TestFetch_ExternalSolanaWalletStillCounts(t *testing.T) {
	srv := serveAccounts(ethAccount +
		`,{"type": "wallet", "address": "7cVfgArCheMR6Cs4t6vz5rfnqd56vZq4ndaBrY5xkxXy", "wallet_client_type": "phantom", "chain_type": "solana"}` +
		`,{"type": "wallet", "address": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "wallet_client_type": "privy", "chain_type": "solana", "imported": true}`)
	defer srv.Close()
	buf := captureWarnings(t)

	if _, err := newTestClient(srv).GetEmbeddedWallet(context.Background(), testDID); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if lines := warnings(t, buf); len(lines) != 1 {
		t.Fatalf("logged %q, want the Solana counter once", buf.String())
	}
}

// A Solana wallet in the linked accounts never becomes a session or voucher
// wallet, beside a Farcaster account and its verified address.
func TestSolanaWalletIsNeverASessionOrVoucherWallet(t *testing.T) {
	farcasterAddr := "0xFFFF000000000000000000000000000000000001"
	srv := serveAccounts(`{"type": "farcaster", "fid": 3350541},` +
		`{"type": "wallet", "address": "` + farcasterAddr + `", "wallet_client_type": "unknown", "chain_type": "ethereum"},` +
		solanaAccount + "," + ethAccount)
	defer srv.Close()
	c := newTestClient(srv)

	embedded, err := c.GetEmbeddedWallets(context.Background(), testDID)
	if err != nil || len(embedded) != 1 || embedded[0].Address != embeddedLower {
		t.Fatalf("embedded = %+v, %v; want only the EVM wallet", embedded, err)
	}
	verified, err := c.GetVerifiedWallets(context.Background(), testDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, w := range verified {
		if !strings.HasPrefix(w.Address, "0x") {
			t.Fatalf("verified set holds the Solana address %q", w.Address)
		}
	}
	if len(verified) != 2 {
		t.Fatalf("verified = %+v, want the EVM wallet and the Farcaster address", verified)
	}
}
