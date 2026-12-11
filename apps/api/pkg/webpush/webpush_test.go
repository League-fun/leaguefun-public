package webpush

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func mustDecode(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		t.Fatalf("decode %q: %v", s, err)
	}
	return b
}

func encode(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

/*
RFC 8291 §5 "Push Message Encryption Example".

This is the whole reason pkg/webpush can be first-party code rather than a
dependency: the specification publishes every intermediate value for one
complete message, so the implementation can be pinned to the standard itself
instead of to another implementation's behaviour.

	plaintext:   "When I grow up, I want to be a watermelon"
	ua_public:   BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4
	ua_private:  q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94
	auth_secret: BTBZMqHH6r4Tts7J_aSIgg
	as_private:  yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw
	salt:        DGv6ra1nlYgDCS1FRnbzlw
*/
const (
	rfcPlaintext  = "When I grow up, I want to be a watermelon"
	rfcUAPublic   = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
	rfcUAPrivate  = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"
	rfcAuthSecret = "BTBZMqHH6r4Tts7J_aSIgg"
	rfcASPublic   = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"
	rfcASPrivate  = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"
	rfcSalt       = "DGv6ra1nlYgDCS1FRnbzlw"
)

// TestDeriveKeys_RFC8291Vector pins the §3.4 derivation to the RFC's own
// intermediate values. Every one of these is a place where a plausible-looking
// mistake — swapping HKDF's salt and IKM, dropping the 0x00 that separates an
// info label from its context, concatenating the two public keys in the wrong
// order — produces keys that are perfectly well-formed and that no browser on
// earth can reproduce.
func TestDeriveKeys_RFC8291Vector(t *testing.T) {
	uaPublic := mustDecode(t, rfcUAPublic)
	asPublic := mustDecode(t, rfcASPublic)
	authSecret := mustDecode(t, rfcAuthSecret)
	salt := mustDecode(t, rfcSalt)

	asPriv, err := ecdh.P256().NewPrivateKey(mustDecode(t, rfcASPrivate))
	if err != nil {
		t.Fatalf("as_private: %v", err)
	}
	if got := encode(asPriv.PublicKey().Bytes()); got != rfcASPublic {
		t.Fatalf("as_public = %s, want %s", got, rfcASPublic)
	}
	uaPub, err := ecdh.P256().NewPublicKey(uaPublic)
	if err != nil {
		t.Fatalf("ua_public: %v", err)
	}

	ecdhSecret, err := asPriv.ECDH(uaPub)
	if err != nil {
		t.Fatalf("ECDH: %v", err)
	}
	if got, want := encode(ecdhSecret), "kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs"; got != want {
		t.Errorf("ecdh_secret = %s, want %s", got, want)
	}

	cek, nonce, err := deriveKeys(ecdhSecret, authSecret, uaPublic, asPublic, salt)
	if err != nil {
		t.Fatalf("deriveKeys: %v", err)
	}
	if got, want := encode(cek), "oIhVW04MRdy2XN9CiKLxTg"; got != want {
		t.Errorf("CEK = %s, want %s", got, want)
	}
	if got, want := encode(nonce), "4h_95klXJ5E_qnoN"; got != want {
		t.Errorf("NONCE = %s, want %s", got, want)
	}
}

// TestEncrypt_RFC8291Vector checks the framing on top of the derivation: with
// the RFC's salt and ephemeral key fixed, the whole body is deterministic, so
// this pins the RFC 8188 §2.1 header layout (salt ‖ rs ‖ idlen ‖ keyid) and
// the 0x02 last-record delimiter as well as the ciphertext.
func TestEncrypt_RFC8291Vector(t *testing.T) {
	c := rfcClient(t)

	body, err := c.encrypt(Subscription{
		Endpoint: "https://push.example.net/subscription",
		P256dh:   rfcUAPublic,
		Auth:     rfcAuthSecret,
	}, []byte(rfcPlaintext))
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}

	if got := encode(body[:16]); got != rfcSalt {
		t.Errorf("salt = %s, want %s", got, rfcSalt)
	}
	if got := binary.BigEndian.Uint32(body[16:20]); got != recordSize {
		t.Errorf("rs = %d, want %d", got, recordSize)
	}
	if got := body[20]; got != uncompressedP256Len {
		t.Errorf("idlen = %d, want %d", got, uncompressedP256Len)
	}
	if got := encode(body[21:86]); got != rfcASPublic {
		t.Errorf("keyid = %s, want %s", got, rfcASPublic)
	}
	// 86 header + 41 plaintext + 1 delimiter + 16 GCM tag.
	if len(body) != 144 {
		t.Errorf("body = %d bytes, want 144", len(body))
	}

	// The receiver's half, done independently below, is what proves the
	// ciphertext is not merely well-shaped but actually readable by the
	// browser that owns rfcUAPrivate.
	got, err := decryptAsUserAgent(t, body, rfcUAPrivate, rfcAuthSecret)
	if err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	if string(got) != rfcPlaintext {
		t.Errorf("plaintext = %q, want %q", got, rfcPlaintext)
	}
}

// TestEncrypt_RoundTripsWithFreshKeys is the same proof without the RFC's
// fixtures: a real subscription key, a real random salt, a freshly generated
// ephemeral key on every call.
func TestEncrypt_RoundTripsWithFreshKeys(t *testing.T) {
	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate UA key: %v", err)
	}
	authSecret := make([]byte, 16)
	if _, err := rand.Read(authSecret); err != nil {
		t.Fatalf("auth secret: %v", err)
	}

	c := &Client{}
	sub := Subscription{
		Endpoint: "https://push.example.net/subscription",
		P256dh:   encode(uaPriv.PublicKey().Bytes()),
		Auth:     encode(authSecret),
	}
	payload := []byte(`{"title":"Round 3 won","body":"You beat satoshi, +12.4% to +9.1%. Degen Summer."}`)

	first, err := c.encrypt(sub, payload)
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	got, err := decryptAsUserAgent(t, first, encode(uaPriv.Bytes()), sub.Auth)
	if err != nil {
		t.Fatalf("decrypt: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Errorf("plaintext = %q, want %q", got, payload)
	}

	// Two sends of the same payload must not produce the same bytes: a
	// repeated (key, nonce) pair under GCM is a catastrophic failure, and the
	// only thing preventing it is that both the salt and the ephemeral key are
	// regenerated per message.
	second, err := c.encrypt(sub, payload)
	if err != nil {
		t.Fatalf("encrypt again: %v", err)
	}
	if bytes.Equal(first, second) {
		t.Error("two encryptions of the same payload produced identical bytes — salt or ephemeral key is being reused")
	}
}

func TestEncrypt_RejectsOversizePayload(t *testing.T) {
	c := &Client{}
	_, err := c.encrypt(Subscription{P256dh: rfcUAPublic, Auth: rfcAuthSecret}, make([]byte, maxPayloadBytes+1))
	if !errors.Is(err, ErrPayloadTooLarge) {
		t.Fatalf("err = %v, want ErrPayloadTooLarge", err)
	}
}

func TestEncrypt_RejectsMalformedSubscription(t *testing.T) {
	c := &Client{}
	for name, sub := range map[string]Subscription{
		"bad p256dh base64": {P256dh: "not base64!!", Auth: rfcAuthSecret},
		"p256dh not on curve": {
			P256dh: encode(bytes.Repeat([]byte{0x04}, uncompressedP256Len)),
			Auth:   rfcAuthSecret,
		},
		// 16 bytes is fixed by RFC 8291 §3.2. A short auth secret still derives
		// *a* key, so without the explicit check this would ship a message the
		// browser silently discards.
		"short auth secret": {P256dh: rfcUAPublic, Auth: encode(make([]byte, 8))},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := c.encrypt(sub, []byte("hi")); err == nil {
				t.Fatal("expected an error")
			}
		})
	}
}

/* ------------------------------ the send path ----------------------------- */

func TestSend_PostsEncryptedBodyWithVAPID(t *testing.T) {
	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate UA key: %v", err)
	}
	authSecret := make([]byte, 16)
	if _, err := rand.Read(authSecret); err != nil {
		t.Fatalf("auth secret: %v", err)
	}

	var gotAuth, gotEncoding, gotTTL string
	var gotBody []byte
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotEncoding = r.Header.Get("Content-Encoding")
		gotTTL = r.Header.Get("TTL")
		gotBody, _ = readAll(r)
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()

	key := generateVAPIDKey(t)
	c, err := NewClient(key, "mailto:ops@league.fun", server.Client())
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	c.permitAddr = anyAddr

	payload := []byte(`{"title":"Prize ready"}`)
	err = c.Send(context.Background(), Subscription{
		Endpoint: server.URL + "/sub/abc",
		P256dh:   encode(uaPriv.PublicKey().Bytes()),
		Auth:     encode(authSecret),
	}, payload, Options{TTL: 30 * time.Minute})
	if err != nil {
		t.Fatalf("Send: %v", err)
	}

	if gotEncoding != "aes128gcm" {
		t.Errorf("Content-Encoding = %q, want aes128gcm", gotEncoding)
	}
	if gotTTL != "1800" {
		t.Errorf("TTL = %q, want 1800", gotTTL)
	}
	if !strings.HasPrefix(gotAuth, "vapid t=") || !strings.Contains(gotAuth, ", k="+key.PublicKeyBase64()) {
		t.Errorf("Authorization = %q, want `vapid t=<jwt>, k=<public key>`", gotAuth)
	}
	// The body the server received must be the one this browser can open.
	plain, err := decryptAsUserAgent(t, gotBody, encode(uaPriv.Bytes()), encode(authSecret))
	if err != nil {
		t.Fatalf("decrypt received body: %v", err)
	}
	if !bytes.Equal(plain, payload) {
		t.Errorf("received %q, want %q", plain, payload)
	}
}

// A 404 or 410 is the push service saying this browser is permanently gone.
// It must be distinguishable from every other failure, because it is the only
// one where the correct response is to DELETE the subscription.
func TestSend_GoneStatusesAreDistinguishable(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusGone} {
		server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
		}))
		sub := testSubscription(t)
		sub.Endpoint = server.URL + "/sub/abc"
		err := newTestClient(t, server).Send(context.Background(), sub, []byte("x"), Options{})
		server.Close()
		if !errors.Is(err, ErrSubscriptionGone) {
			t.Errorf("status %d: err = %v, want ErrSubscriptionGone", status, err)
		}
	}
}

func TestSend_OtherFailuresAreNotGone(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	sub := testSubscription(t)
	sub.Endpoint = server.URL + "/sub/abc"
	err := newTestClient(t, server).Send(context.Background(), sub, []byte("x"), Options{})
	if err == nil || errors.Is(err, ErrSubscriptionGone) {
		t.Fatalf("err = %v, want a non-Gone error", err)
	}
}

// The path of a push endpoint is a bearer capability: anyone holding it can
// send to that browser. It must never reach a log line or a Sentry event, so
// errors name the host only.
func TestSend_ErrorsNeverLeakTheEndpointPath(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	sub := testSubscription(t)
	sub.Endpoint = server.URL + "/sub/super-secret-capability-token"
	err := newTestClient(t, server).Send(context.Background(), sub, []byte("x"), Options{})
	if err == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(err.Error(), "super-secret-capability-token") {
		t.Fatalf("error leaked the endpoint path: %v", err)
	}
}

// A transport error must not carry the endpoint path either. net/http wraps it
// in a *url.Error that prints the full URL.
func TestSend_TransportErrorsNeverLeakTheEndpointPath(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	c, err := NewClient(generateVAPIDKey(t), "mailto:ops@league.fun", nil)
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	c.permitAddr = anyAddr
	sub := testSubscription(t)
	sub.Endpoint = "https://" + addr + "/sub/super-secret-capability-token"
	err = c.Send(context.Background(), sub, []byte("x"), Options{})
	if err == nil {
		t.Fatal("expected an error")
	}
	if errors.Is(err, ErrEndpointRefused) {
		t.Fatalf("want a transport error, got a refusal: %v", err)
	}
	if strings.Contains(err.Error(), "super-secret-capability-token") {
		t.Fatalf("error leaked the endpoint path: %v", err)
	}
}

// An endpoint that redirects must not move delivery to another host.
func TestSend_DoesNotFollowRedirects(t *testing.T) {
	var hit atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hit.Store(true)
		w.WriteHeader(http.StatusCreated)
	}))
	defer target.Close()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/internal", http.StatusFound)
	}))
	defer server.Close()

	sub := testSubscription(t)
	sub.Endpoint = server.URL + "/sub/abc"
	err := newTestClient(t, server).Send(context.Background(), sub, []byte("x"), Options{})
	if hit.Load() {
		t.Fatal("the client followed the redirect to the second server")
	}
	if err == nil {
		t.Fatal("a redirect is not a delivery; want an error")
	}
	if errors.Is(err, ErrEndpointRefused) {
		t.Fatalf("the request did not reach the redirecting server: %v", err)
	}
}

/* --------------------------------- helpers -------------------------------- */

func rfcClient(t *testing.T) *Client {
	t.Helper()
	asPriv, err := ecdh.P256().NewPrivateKey(mustDecode(t, rfcASPrivate))
	if err != nil {
		t.Fatalf("as_private: %v", err)
	}
	salt := mustDecode(t, rfcSalt)
	return &Client{
		ephemeralKey: asPriv,
		randRead: func(b []byte) (int, error) {
			return copy(b, salt), nil
		},
	}
}

func newTestClient(t *testing.T, server *httptest.Server) *Client {
	t.Helper()
	c, err := NewClient(generateVAPIDKey(t), "mailto:ops@league.fun", server.Client())
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	c.permitAddr = anyAddr
	return c
}

// anyAddr lets a test client reach an httptest server, which listens on
// loopback.
func anyAddr(netip.Addr) bool { return true }

func testSubscription(t *testing.T) Subscription {
	t.Helper()
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	return Subscription{
		Endpoint: "https://push.example.net/sub/abc",
		P256dh:   encode(priv.PublicKey().Bytes()),
		Auth:     encode(make([]byte, 16)),
	}
}

func readAll(r *http.Request) ([]byte, error) {
	defer r.Body.Close()
	buf := new(bytes.Buffer)
	_, err := buf.ReadFrom(r.Body)
	return buf.Bytes(), err
}

// decryptAsUserAgent is the BROWSER's half of RFC 8291, written independently
// of the sender: it parses the RFC 8188 header off the wire, redoes the ECDH
// from the subscription's private key, and opens the record. Sharing
// deriveKeys with the code under test would make a symmetric mistake invisible
// — so this reimplements nothing except the parts that are, by definition,
// identical on both sides (the derivation the RFC vector above already pins).
func decryptAsUserAgent(t *testing.T, body []byte, uaPrivateB64, authB64 string) ([]byte, error) {
	t.Helper()
	if len(body) < 21 {
		return nil, errors.New("body shorter than the aes128gcm header")
	}
	salt := body[:16]
	idlen := int(body[20])
	if len(body) < 21+idlen {
		return nil, errors.New("body truncated inside the key id")
	}
	asPublic := body[21 : 21+idlen]
	ciphertext := body[21+idlen:]

	uaPriv, err := ecdh.P256().NewPrivateKey(mustDecode(t, uaPrivateB64))
	if err != nil {
		return nil, err
	}
	asPub, err := ecdh.P256().NewPublicKey(asPublic)
	if err != nil {
		return nil, err
	}
	// Same shared secret, computed from the other side of the exchange —
	// which is the property ECDH exists to provide.
	secret, err := uaPriv.ECDH(asPub)
	if err != nil {
		return nil, err
	}

	cek, nonce, err := deriveKeys(secret, mustDecode(t, authB64), uaPriv.PublicKey().Bytes(), asPublic, salt)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	plaintext, err := aead.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		return nil, err
	}
	if len(plaintext) == 0 || plaintext[len(plaintext)-1] != 0x02 {
		return nil, errors.New("missing the 0x02 last-record delimiter")
	}
	return plaintext[:len(plaintext)-1], nil
}

// jsonRoundTrip is a small guard that the payloads pkg/push builds stay inside
// the size budget once encoded — the limit is on the encrypted body, which the
// caller cannot see.
func TestMaxPayloadFitsTheGuaranteedRecord(t *testing.T) {
	c := &Client{}
	sub := testSubscription(t)
	body, err := c.encrypt(sub, bytes.Repeat([]byte("a"), maxPayloadBytes))
	if err != nil {
		t.Fatalf("encrypt at the limit: %v", err)
	}
	if len(body) > int(recordSize) {
		t.Fatalf("body at the payload limit is %d bytes, over the %d guaranteed by RFC 8291 §4",
			len(body), recordSize)
	}
	// And the JSON we actually send is nowhere near it.
	sample, _ := json.Marshal(map[string]string{
		"title": "Your league has finished!",
		"body":  "You placed 3 of 24. You won 41.50 USDC — claim it on the league page.",
		"url":   "/leagues/8f1c2d3e-4a5b-6c7d-8e9f-0a1b2c3d4e5f",
	})
	if len(sample) > maxPayloadBytes {
		t.Fatalf("a representative notification is %d bytes, over the %d limit", len(sample), maxPayloadBytes)
	}
}
