package errtrack

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	sentry "github.com/getsentry/sentry-go"
)

// Realistic sample values. These are shaped exactly like the real thing and are
// NOT real credentials — the private key is anvil's well-known account #0, the
// JWT is hand-built with a throwaway signature.
const (
	samplePrivyJWT = "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9." +
		"eyJzaWQiOiJjbTdzZXNzaW9uIiwiaXNzIjoicHJpdnkuaW8iLCJzdWIiOiJkaWQ6cHJpdnk6Y203dTFxOGZ2MDAxMSJ9." +
		"3s9Xk1rF6mQpZ2vLnT8bWc0dYhJgAeRu7iOx4KsNlPz"
	sampleSignerKey  = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
	sampleWallet     = "0xF87f11BD607Fac8144eb7A3f0696f8b114686820"
	sampleTxHash     = "0x8f2a559e5f0d3a9b0c2d1e4f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f7"
	sampleDID        = "did:privy:cm7u1q8fv0011l40mabcd1234"
	sampleLeagueUUID = "3f2b1c8e-9d4a-4e6f-8a1b-2c3d4e5f6a7b"
	sampleAdminEmail = "ops@league.fun"
	sampleTOTPSecret = "JBSWY3DPEHPK3PXPGJQWEZLTORXW4Z3M"
	sampleSessionTok = "s8Kd0pQvL3nR7yTgB2mXwZaF6hJcE1uY"
	sampleCoinGecko  = "CG-9xTqLm4RvPkN2wZbY7dHfA3s"
	sampleRPCURL     = "https://base-mainnet.g.alchemy.com/v2/Kx7pQm2LvR9tN4wZbY6dHfA3sJcE1uY0"
)

// mustNotContain fails the test if any needle survives in got. Reported one by
// one so a failure names the exact rule that let something through.
func mustNotContain(t *testing.T, got string, needles ...string) {
	t.Helper()
	for _, n := range needles {
		if strings.Contains(got, n) {
			t.Errorf("scrubbed output still contains %q\n  got: %s", n, got)
		}
	}
}

func mustContain(t *testing.T, got string, needles ...string) {
	t.Helper()
	for _, n := range needles {
		if !strings.Contains(got, n) {
			t.Errorf("scrubbed output dropped %q, which must be KEPT\n  got: %s", n, got)
		}
	}
}

// ---------------------------------------------------------------------------
// Redaction: the things that must never leave the process.
// ---------------------------------------------------------------------------

func TestScrubString_RedactsAuthorizationAndBearerTokens(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	cases := []struct {
		name string
		in   string
	}{
		{
			"privy user jwt in an authorization header dump",
			`request failed: map[Authorization:Bearer ` + samplePrivyJWT + ` Content-Type:application/json]`,
		},
		{
			"admin machine key as a bearer credential",
			`admin auth rejected: Authorization: Bearer lf_admin_9c2Ke7RvPqZm4TnW`,
		},
		{
			"lowercase header name, as a proxy would render it",
			`upstream sent authorization: bearer ` + samplePrivyJWT,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ScrubString(tc.in)
			mustNotContain(t, got, samplePrivyJWT, "lf_admin_9c2Ke7RvPqZm4TnW")
			if !strings.Contains(strings.ToLower(got), "bearer [redacted]") {
				t.Errorf("expected a Bearer [REDACTED] placeholder, got: %s", got)
			}
		})
	}
}

func TestScrubString_RedactsBareJWTsAnywhere(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	// A JWT with no "Bearer" in front of it: a cookie value, a struct dump, a
	// error string from the verifier.
	in := `privy token verification failed for token ` + samplePrivyJWT + ` (exp in the past)`
	got := ScrubString(in)

	mustNotContain(t, got, samplePrivyJWT)
	mustContain(t, got, "[JWT]", "verification failed")
}

func TestScrubString_RedactsAdminSessionCookie(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	// The exact shape api/handlers/admin_auth.go sets (AdminSessionCookie =
	// "lf_admin_session"), as it would appear in a Cookie header dump.
	in := `Cookie: lf_admin_session=` + sampleSessionTok + `; privy-token=` + samplePrivyJWT + `; theme=dark`
	got := ScrubString(in)

	mustNotContain(t, got, sampleSessionTok, samplePrivyJWT)
	if !strings.Contains(got, "lf_admin_session=[REDACTED]") {
		t.Errorf("admin session cookie not redacted by name\n  got: %s", got)
	}
	// A benign cookie is left alone — over-scrubbing everything would make the
	// remaining context useless.
	mustContain(t, got, "theme=dark")
}

func TestScrubString_RedactsTOTPMaterial(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	t.Run("otpauth enrolment uri carries both the seed and the admin email", func(t *testing.T) {
		in := `qr encode failed for otpauth://totp/League.fun:` + sampleAdminEmail +
			`?secret=` + sampleTOTPSecret + `&issuer=League.fun&algorithm=SHA1`
		got := ScrubString(in)

		mustNotContain(t, got, sampleTOTPSecret, sampleAdminEmail, "otpauth://totp")
		mustContain(t, got, "[OTPAUTH_URI]")
	})

	t.Run("bare base32 seed", func(t *testing.T) {
		got := ScrubString(`decrypted totp seed ` + sampleTOTPSecret + ` for admin`)
		mustNotContain(t, got, sampleTOTPSecret)
		mustContain(t, got, "[TOTP_SECRET]")
	})

	t.Run("six digit verification code in a request body", func(t *testing.T) {
		got := ScrubString(`bind failed for body {"code":"483920"}`)
		mustNotContain(t, got, "483920")
		mustContain(t, got, "[TOTP_CODE]")
	})
}

func TestScrubString_RedactsAdminEmail(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	got := ScrubString(`admin login failed for ` + sampleAdminEmail + `: bad password`)
	mustNotContain(t, got, sampleAdminEmail, "ops@")
	mustContain(t, got, "[EMAIL]", "bad password")
}

func TestScrubString_RedactsRegisteredLiteralSecrets(t *testing.T) {
	t.Cleanup(resetSecretsForTest)
	resetSecretsForTest()

	// What pkg/config registers at boot, including the 0x-stripped rendering of
	// the signer key (crypto.FromECDSA + hex.EncodeToString produces that form).
	RegisterSecrets(
		sampleSignerKey,
		strings.TrimPrefix(sampleSignerKey, "0x"),
		sampleCoinGecko,
		sampleRPCURL,
	)

	t.Run("gateway signer private key, 0x-prefixed", func(t *testing.T) {
		got := ScrubString(`failed to init VoucherService with key ` + sampleSignerKey)
		mustNotContain(t, got, sampleSignerKey, strings.TrimPrefix(sampleSignerKey, "0x"))
		mustContain(t, got, "[REDACTED]")
	})

	t.Run("gateway signer private key, bare hex", func(t *testing.T) {
		bare := strings.TrimPrefix(sampleSignerKey, "0x")
		got := ScrubString(`crypto.HexToECDSA(` + bare + `): invalid length`)
		mustNotContain(t, got, bare)
	})

	t.Run("coingecko key, which has no recognisable shape", func(t *testing.T) {
		got := ScrubString(`coingecko 401 for x-cg-pro-api-key ` + sampleCoinGecko)
		mustNotContain(t, got, sampleCoinGecko)
	})

	t.Run("rpc url with the provider key in the path", func(t *testing.T) {
		got := ScrubString(`dial ` + sampleRPCURL + `: connection refused`)
		mustNotContain(t, got, sampleRPCURL, "Kx7pQm2LvR9tN4wZbY6dHfA3sJcE1uY0")
		mustContain(t, got, "connection refused")
	})
}

func TestRegisterSecrets_IgnoresBlankAndTooShortValues(t *testing.T) {
	t.Cleanup(resetSecretsForTest)
	resetSecretsForTest()

	// An unset optional secret is the common case (gateway_signer_private_key
	// is empty in read-only mode). Registering "" must not turn every event
	// into a wall of [REDACTED]; registering "abc" must not shred every message
	// containing that substring.
	RegisterSecrets("", "   ", "abc", "\n")

	got := ScrubString("league abc created, prize pool 1000000")
	if got != "league abc created, prize pool 1000000" {
		t.Errorf("blank/short secret registration corrupted output: %s", got)
	}
}

func TestScrubString_RedactsPostgresDSN(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	t.Run("url form used by pgnotify", func(t *testing.T) {
		got := ScrubString(`pgnotify: failed to connect to postgres://root:hunter2@db:5432/leaguefun?sslmode=disable`)
		mustNotContain(t, got, "hunter2", "postgres://")
		mustContain(t, got, "[DB_DSN]")
	})

	t.Run("libpq keyword form used by gorm", func(t *testing.T) {
		got := ScrubString(`gorm open: host=db user=root password=hunter2 dbname=leaguefun sslmode=disable`)
		mustNotContain(t, got, "hunter2")
	})
}

func TestScrubString_StripsURLQueryStringsButKeepsTheRoute(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	got := ScrubString(`GET https://api.league.fun/leagues?cursor=abc&access_token=s3cr3tvalue123 -> 500`)
	mustNotContain(t, got, "s3cr3tvalue123")
	// The half an operator actually reads survives.
	mustContain(t, got, "https://api.league.fun/leagues", "[QUERY]", "500")
}

func TestScrubString_RedactsLeagueEntryCodes(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	got := ScrubString(`no league for GET /leagues/by-code/PHX9QT`)
	mustNotContain(t, got, "PHX9QT")
	mustContain(t, got, "/by-code/[REDACTED]")
}

// TestScrubString_LeavesGinRouteTemplatesIntact guards the entry-code rule
// against gin's "/leagues/by-code/:code" TEMPLATE, which
// api/middleware/errors.go sends as the `path` tag — matching it would
// silently destroy the endpoint label on every event from that route. Route
// templates are structure, not data.
func TestScrubString_LeavesGinRouteTemplatesIntact(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	for _, tmpl := range []string{
		"/leagues/by-code/:code",
		"/leagues/:league_id/join",
		"/leagues/:league_id/teams/:user_id",
		"/admin/auth/totp/verify",
	} {
		if got := ScrubString(tmpl); got != tmpl {
			t.Errorf("route template mangled:\n got: %s\nwant: %s", got, tmpl)
		}
	}
}

// ---------------------------------------------------------------------------
// The other half of the contract: what must SURVIVE. These are the assertions
// that stop a future "make it safer" edit from quietly gutting the debugging
// value that justifies running error tracking at all.
// ---------------------------------------------------------------------------

func TestScrubString_KeepsWalletAddressesAndDIDs(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	in := `applyLeague reverted for wallet ` + sampleWallet + ` (user ` + sampleDID + `)`
	got := ScrubString(in)

	mustContain(t, got, sampleWallet, sampleDID)
}

func TestScrubString_KeepsOnChainAndDomainIdentifiers(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	// The indexer keys every event by txHash|logIndex (CLAUDE.md invariant 4)
	// and resolves pending leagues by UUID; amounts are atomic USDC. Redacting
	// any of these blinds the code most worth instrumenting.
	in := `handleLeagueCreated: tx ` + sampleTxHash + ` logIndex 3 league ` +
		sampleLeagueUUID + ` prizePool 25000000 block 21458891`
	got := ScrubString(in)

	mustContain(t, got, sampleTxHash, sampleLeagueUUID, "25000000", "21458891")
}

// TestScrubString_TOTPRuleDoesNotEatOnChainHex pins the one place where the
// base32 seed rule could plausibly collide with data we keep. go-ethereum
// renders hashes lowercase and addresses in mixed-case EIP-55, so neither can
// satisfy the rule's unbroken-uppercase requirement — but that is an invariant
// of a dependency, so it gets a test rather than a comment.
func TestScrubString_TOTPRuleDoesNotEatOnChainHex(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	for _, v := range []string{sampleTxHash, sampleWallet, sampleSignerKey} {
		if got := ScrubString(v); strings.Contains(got, "[TOTP_SECRET]") {
			t.Errorf("base32 rule matched on-chain hex %q -> %s", v, got)
		}
	}

	// Go SCREAMING_CASE constants must survive too: "_" is outside the base32
	// class, so real identifiers split into runs well under the threshold.
	got := ScrubString("signer lacks DEFAULT_ADMIN_ROLE and MAINTAINER_ROLE")
	mustContain(t, got, "DEFAULT_ADMIN_ROLE", "MAINTAINER_ROLE")
}

// ---------------------------------------------------------------------------
// Event-level structure: the parts no string rule can reach.
// ---------------------------------------------------------------------------

func TestScrub_FullEventEndToEnd(t *testing.T) {
	t.Cleanup(resetSecretsForTest)
	resetSecretsForTest()
	RegisterSecrets(sampleSignerKey, sampleCoinGecko)

	event := &sentry.Event{
		Message: "request failed: POST /leagues/:league_id/join -> 500: " +
			"voucher sign failed with key " + sampleSignerKey + " for " + sampleDID,
		Exception: []sentry.Exception{{
			Type:  "*errors.errorString",
			Value: "privy: verify " + samplePrivyJWT + " for " + sampleAdminEmail,
			Stacktrace: &sentry.Stacktrace{Frames: []sentry.Frame{{
				Function:    "handlers.HandleJoinLeague",
				Filename:    "api/handlers/leagues.go",
				ContextLine: `token := "` + samplePrivyJWT + `"`,
				Vars: map[string]interface{}{
					"wallet":        sampleWallet,
					"authorization": "Bearer " + samplePrivyJWT,
					"totp_seed":     sampleTOTPSecret,
				},
			}}},
		}},
		Contexts: map[string]sentry.Context{
			"league": {
				"id":          sampleLeagueUUID,
				"entry_fee":   int64(5000000),
				"creator":     sampleWallet,
				"private_key": sampleSignerKey,
				"nested": map[string]interface{}{
					"admin_email": sampleAdminEmail,
					"tx":          sampleTxHash,
				},
			},
		},
		Breadcrumbs: []*sentry.Breadcrumb{{
			Message: "GET https://api.league.fun/users/self?token=" + sampleSessionTok,
			Data:    map[string]interface{}{"cookie": "lf_admin_session=" + sampleSessionTok},
		}},
		Tags: map[string]string{
			"request_id": sampleLeagueUUID,
			"path":       "/leagues/:league_id/join",
			"status":     "500",
		},
		User: sentry.User{
			ID:        sampleDID,
			Email:     sampleAdminEmail,
			IPAddress: "203.0.113.44",
		},
		Request: &sentry.Request{
			URL:         "https://api.league.fun/leagues/by-code/PHX9QT",
			Method:      "POST",
			QueryString: "access_token=" + sampleSessionTok,
			Cookies:     "lf_admin_session=" + sampleSessionTok,
			Headers:     map[string]string{"Authorization": "Bearer " + samplePrivyJWT},
			Data:        `{"code":"483920","email":"` + sampleAdminEmail + `"}`,
			Env:         map[string]string{"REMOTE_ADDR": "203.0.113.44"},
		},
		Attachments: []*sentry.Attachment{{Filename: "dump.txt", Payload: []byte(sampleSignerKey)}},
	}

	out := Scrub(event, nil)
	if out == nil {
		t.Fatal("Scrub returned nil for a non-nil event")
	}

	// Nothing sensitive anywhere in the serialised event.
	flat := flatten(t, out)
	mustNotContain(t, flat,
		sampleSignerKey,
		samplePrivyJWT,
		sampleAdminEmail,
		sampleTOTPSecret,
		sampleSessionTok,
		"483920",
		"PHX9QT",
		"203.0.113.44",
	)

	// Structural guarantees.
	if out.User.ID != "" || out.User.Email != "" || out.User.IPAddress != "" ||
		out.User.Username != "" || out.User.Name != "" || len(out.User.Data) != 0 {
		t.Errorf("User must be force-zeroed, got %+v", out.User)
	}
	if out.Attachments != nil {
		t.Error("Attachments must be dropped — they are separate envelope items no field rule can reach")
	}
	if out.Request.Headers != nil || out.Request.Cookies != "" ||
		out.Request.QueryString != "" || out.Request.Data != "" || out.Request.Env != nil {
		t.Errorf("Request must keep only Method + scrubbed URL, got %+v", out.Request)
	}
	if out.Request.Method != "POST" {
		t.Errorf("Request.Method should survive, got %q", out.Request.Method)
	}
	if got := out.Contexts["league"]["private_key"]; got != "[REDACTED]" {
		t.Errorf("private_key context key should be dropped by name, got %v", got)
	}
	if got := out.Breadcrumbs[0].Data["cookie"]; got != "[REDACTED]" {
		t.Errorf("cookie breadcrumb key should be dropped by name, got %v", got)
	}
	vars := out.Exception[0].Stacktrace.Frames[0].Vars
	if vars["authorization"] != "[REDACTED]" || vars["totp_seed"] != "[REDACTED]" {
		t.Errorf("sensitive stack-frame vars should be dropped by name, got %v", vars)
	}

	// And the debugging value is still there.
	mustContain(t, flat,
		sampleWallet,                // wallet address: kept on purpose
		sampleDID,                   // Privy DID: kept on purpose
		sampleTxHash,                // tx hash: kept on purpose
		sampleLeagueUUID,            // league id / request_id tag
		"5000000",                   // atomic USDC
		"/leagues/:league_id/join",  // route template tag
		"handlers.HandleJoinLeague", // stack frame identity
		"api/handlers/leagues.go",   // stack frame file
	)
	if out.Tags["request_id"] != sampleLeagueUUID {
		t.Errorf("request_id tag must survive byte-for-byte to join against the logs, got %q", out.Tags["request_id"])
	}
	if out.Tags["status"] != "500" {
		t.Errorf("status tag corrupted: %q", out.Tags["status"])
	}
}

func TestScrub_NilEventIsSafe(t *testing.T) {
	if got := Scrub(nil, nil); got != nil {
		t.Errorf("Scrub(nil) = %v, want nil", got)
	}
}

func TestScrub_DeepNestingIsBounded(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	// BeforeSend runs on the submission path; a pathologically deep context
	// must terminate rather than spin.
	deep := map[string]interface{}{"v": samplePrivyJWT}
	for i := 0; i < 200; i++ {
		deep = map[string]interface{}{"next": deep}
	}
	event := &sentry.Event{Contexts: map[string]sentry.Context{"deep": {"root": deep}}}

	out := Scrub(event, nil)
	if out == nil {
		t.Fatal("Scrub returned nil")
	}
	mustNotContain(t, flatten(t, out), samplePrivyJWT)
}

func TestScrubValue_HandlesErrorsAndStringers(t *testing.T) {
	t.Cleanup(resetSecretsForTest)

	got := scrubValue(errors.New("privy verify failed for "+sampleAdminEmail), 0)
	s, ok := got.(string)
	if !ok {
		t.Fatalf("error value should scrub to a string, got %T", got)
	}
	mustNotContain(t, s, sampleAdminEmail)
}

// flatten renders every reachable string on the event into one blob so a test
// can assert "this value appears nowhere" without hand-walking the struct — the
// point being that a field nobody remembered to check still gets covered.
func flatten(t *testing.T, e *sentry.Event) string {
	t.Helper()
	var b strings.Builder
	b.WriteString(e.Message)
	b.WriteString(" " + e.Transaction + " " + e.ServerName)
	b.WriteString(" " + e.User.ID + " " + e.User.Email + " " + e.User.IPAddress + " " + e.User.Name)
	for _, ex := range e.Exception {
		b.WriteString(" " + ex.Type + " " + ex.Value)
		if ex.Stacktrace != nil {
			for _, f := range ex.Stacktrace.Frames {
				b.WriteString(" " + f.Function + " " + f.Filename + " " + f.ContextLine)
				for k, v := range f.Vars {
					b.WriteString(" " + k + "=" + valueString(v))
				}
			}
		}
	}
	for _, ctx := range e.Contexts {
		for k, v := range ctx {
			b.WriteString(" " + k + "=" + valueString(v))
		}
	}
	for _, c := range e.Breadcrumbs {
		b.WriteString(" " + c.Message)
		for k, v := range c.Data {
			b.WriteString(" " + k + "=" + valueString(v))
		}
	}
	for k, v := range e.Tags {
		b.WriteString(" " + k + "=" + v)
	}
	if e.Request != nil {
		b.WriteString(" " + e.Request.URL + " " + e.Request.Method + " " + e.Request.Data +
			" " + e.Request.QueryString + " " + e.Request.Cookies)
		for k, v := range e.Request.Headers {
			b.WriteString(" " + k + ":" + v)
		}
		for k, v := range e.Request.Env {
			b.WriteString(" " + k + ":" + v)
		}
	}
	for _, a := range e.Attachments {
		b.WriteString(" " + a.Filename + " " + string(a.Payload))
	}
	return b.String()
}

func valueString(v interface{}) string {
	switch t := v.(type) {
	case string:
		return t
	case map[string]interface{}:
		var b strings.Builder
		for k, vv := range t {
			b.WriteString(k + "=" + valueString(vv) + " ")
		}
		return b.String()
	case []interface{}:
		var b strings.Builder
		for _, vv := range t {
			b.WriteString(valueString(vv) + " ")
		}
		return b.String()
	default:
		return fmt.Sprintf("%v", v)
	}
}
