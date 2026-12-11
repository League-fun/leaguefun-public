package webpush

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"strings"
	"testing"
	"time"
)

// generateVAPIDKey mints a pair in the same shape `web-push
// generate-vapid-keys` emits, so the tests exercise the real parse path rather
// than constructing a VAPIDKey directly.
func generateVAPIDKey(t *testing.T) *VAPIDKey {
	t.Helper()
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	key, err := ParseVAPIDKeys(encode(priv.PublicKey().Bytes()), encode(priv.Bytes()))
	if err != nil {
		t.Fatalf("ParseVAPIDKeys: %v", err)
	}
	return key
}

func TestParseVAPIDKeys_AcceptsAGeneratedPair(t *testing.T) {
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	pub := encode(priv.PublicKey().Bytes())

	key, err := ParseVAPIDKeys(pub, encode(priv.Bytes()))
	if err != nil {
		t.Fatalf("ParseVAPIDKeys: %v", err)
	}
	// The public key the browser is handed as applicationServerKey has to be
	// byte-identical to the one in the `k=` parameter, or the push service
	// rejects every message as signed by the wrong identity.
	if key.PublicKeyBase64() != pub {
		t.Errorf("PublicKeyBase64 = %s, want %s", key.PublicKeyBase64(), pub)
	}
}

// The pair is validated against ITSELF at boot. Rotating one of the two env
// vars and forgetting the other is the realistic failure, and it is invisible
// at runtime: everything signs, and every push service answers 403.
func TestParseVAPIDKeys_RejectsMismatchedPair(t *testing.T) {
	a, _ := ecdh.P256().GenerateKey(rand.Reader)
	b, _ := ecdh.P256().GenerateKey(rand.Reader)

	_, err := ParseVAPIDKeys(encode(a.PublicKey().Bytes()), encode(b.Bytes()))
	if err == nil {
		t.Fatal("expected a mismatched pair to be rejected")
	}
	if !strings.Contains(err.Error(), "does not match") {
		t.Errorf("err = %v, want it to name the mismatch", err)
	}
}

func TestParseVAPIDKeys_RejectsMalformedInput(t *testing.T) {
	valid, _ := ecdh.P256().GenerateKey(rand.Reader)
	for name, tc := range map[string]struct{ pub, priv string }{
		"private too short":  {encode(valid.PublicKey().Bytes()), encode(make([]byte, 16))},
		"public too short":   {encode(make([]byte, 32)), encode(valid.Bytes())},
		"private not base64": {encode(valid.PublicKey().Bytes()), "not base64!!"},
		"public not base64":  {"not base64!!", encode(valid.Bytes())},
		"zero scalar":        {encode(valid.PublicKey().Bytes()), encode(make([]byte, 32))},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := ParseVAPIDKeys(tc.pub, tc.priv); err == nil {
				t.Fatal("expected an error")
			}
		})
	}
}

func TestAuthorizationHeader_SignsAVerifiableES256Token(t *testing.T) {
	key := generateVAPIDKey(t)
	now := time.Unix(1_760_000_000, 0)

	header, err := key.AuthorizationHeader("https://fcm.googleapis.com/fcm/send/abc123", "mailto:ops@league.fun", now)
	if err != nil {
		t.Fatalf("AuthorizationHeader: %v", err)
	}

	token, k, ok := strings.Cut(strings.TrimPrefix(header, "vapid "), ", k=")
	if !ok || !strings.HasPrefix(token, "t=") {
		t.Fatalf("header = %q, want `vapid t=<jwt>, k=<key>`", header)
	}
	token = strings.TrimPrefix(token, "t=")
	if k != key.PublicKeyBase64() {
		t.Errorf("k = %s, want %s", k, key.PublicKeyBase64())
	}

	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("JWT has %d segments, want 3", len(parts))
	}

	var head struct{ Typ, Alg string }
	if err := json.Unmarshal(mustDecode(t, parts[0]), &head); err != nil {
		t.Fatalf("header: %v", err)
	}
	if head.Alg != "ES256" || head.Typ != "JWT" {
		t.Errorf("header = %+v, want {JWT ES256}", head)
	}

	var claims struct {
		Aud string `json:"aud"`
		Sub string `json:"sub"`
		Exp int64  `json:"exp"`
	}
	if err := json.Unmarshal(mustDecode(t, parts[1]), &claims); err != nil {
		t.Fatalf("claims: %v", err)
	}
	// The audience is the ORIGIN, never the full endpoint — a token scoped to
	// the path would leak the subscription capability into the header, and one
	// scoped to nothing could be replayed at a different push service.
	if claims.Aud != "https://fcm.googleapis.com" {
		t.Errorf("aud = %q, want the endpoint origin", claims.Aud)
	}
	if claims.Sub != "mailto:ops@league.fun" {
		t.Errorf("sub = %q", claims.Sub)
	}
	if want := now.Add(vapidTokenTTL).Unix(); claims.Exp != want {
		t.Errorf("exp = %d, want %d", claims.Exp, want)
	}
	// RFC 8292 §2 caps exp at 24h out; a token past that is rejected wholesale.
	if claims.Exp > now.Add(24*time.Hour).Unix() {
		t.Errorf("exp is more than 24h out, which RFC 8292 forbids")
	}

	// Verify the signature the way a push service does: raw r‖s over the
	// signing input, against the advertised public key.
	verifyES256(t, key, parts[0]+"."+parts[1], mustDecode(t, parts[2]))
}

// A signature is r‖s, each left-padded to exactly 32 bytes. Trimming a
// leading zero — which happens for roughly 1 signature in 256 — yields a
// 63-byte signature that every push service rejects, and the bug is invisible
// until it isn't.
func TestSignToken_SignatureIsAlwaysSixtyFourBytes(t *testing.T) {
	key := generateVAPIDKey(t)
	for i := 0; i < 200; i++ {
		token, err := key.signToken("https://push.example.net", "mailto:ops@league.fun", time.Unix(1_760_000_000, 0))
		if err != nil {
			t.Fatalf("signToken: %v", err)
		}
		sig := mustDecode(t, strings.Split(token, ".")[2])
		if len(sig) != 64 {
			t.Fatalf("signature is %d bytes, want 64", len(sig))
		}
	}
}

func TestAuthorizationHeader_RejectsNonHTTPSEndpoint(t *testing.T) {
	key := generateVAPIDKey(t)
	if _, err := key.AuthorizationHeader("http://push.example.net/x", "mailto:a@b.co", time.Now()); err == nil {
		t.Fatal("expected plain http to be rejected")
	}
}

func TestNewClient_ValidatesSubject(t *testing.T) {
	key := generateVAPIDKey(t)
	for name, subject := range map[string]string{
		"empty":        "",
		"bare string":  "ops@league.fun",
		"wrong scheme": "ftp://league.fun",
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := NewClient(key, subject, nil); err == nil {
				t.Fatal("expected an error")
			}
		})
	}
	for name, subject := range map[string]string{
		"mailto": "mailto:ops@league.fun",
		"https":  "https://league.fun",
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := NewClient(key, subject, nil); err != nil {
				t.Fatalf("subject %q rejected: %v", subject, err)
			}
		})
	}
}

func verifyES256(t *testing.T, key *VAPIDKey, signingInput string, sig []byte) {
	t.Helper()
	if len(sig) != 64 {
		t.Fatalf("signature is %d bytes, want 64", len(sig))
	}
	raw, err := base64.RawURLEncoding.DecodeString(key.PublicKeyBase64())
	if err != nil {
		t.Fatalf("public key: %v", err)
	}
	x, y := elliptic.Unmarshal(elliptic.P256(), raw) //nolint:staticcheck // matches the Marshal in ParseVAPIDKeys.
	if x == nil {
		t.Fatal("advertised public key is not a valid P-256 point")
	}
	digest := sha256.Sum256([]byte(signingInput))
	pub := &ecdsa.PublicKey{Curve: elliptic.P256(), X: x, Y: y}
	if !ecdsa.Verify(pub, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("signature does not verify against the advertised public key")
	}
}
