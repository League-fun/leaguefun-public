// Package webpush implements Web Push message delivery: RFC 8291 (Message
// Encryption for Web Push) over RFC 8188 (aes128gcm content encoding), signed
// with RFC 8292 (VAPID).
//
// # Why this is hand-rolled rather than a dependency
//
// Every byte here is a standard primitive from the Go standard library —
// crypto/ecdh, crypto/hkdf, crypto/aes, crypto/ecdsa — assembled in the order
// three RFCs specify. Nothing is invented. What that buys us is that the one
// code path capable of addressing every user's lock screen has no third-party
// supply-chain surface, and that CI's govulncheck has nothing new to watch.
//
// What makes it safe to do this is that RFC 8291 §5 publishes a COMPLETE
// worked example — every intermediate value from the ECDH secret to the final
// body — and webpush_test.go reproduces it byte for byte. An implementation
// pinned to the specification's own vector is not "rolling your own crypto";
// it is the same check a library would have to pass.
//
// # The shape of a push
//
//	POST <endpoint>
//	Authorization: vapid t=<JWT signed by our VAPID key>, k=<our public key>
//	Content-Encoding: aes128gcm
//	TTL: <seconds>
//
//	<salt(16) || rs(4) || idlen(1) || ephemeral public key(65) || AEAD ciphertext>
//
// The push service can route the body but never read it: the content key is
// derived from an ECDH between a key pair we mint per message and the
// browser's own subscription key, salted with a secret only the browser has.
package webpush

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"time"
)

// recordSize is the RFC 8188 `rs` header — the maximum size of one encrypted
// record. We only ever emit a single record, so this just has to be larger
// than the whole ciphertext; 4096 is the value every other implementation
// sends and the smallest a push service is required to accept.
const recordSize uint32 = 4096

// maxPayloadBytes is the plaintext ceiling. RFC 8291 §4 guarantees a push
// service accepts 4096 bytes of ENCRYPTED payload; the aes128gcm framing costs
// 86 header bytes plus 1 delimiter plus the 16-byte GCM tag, leaving 3993.
// A notification that exceeds this is a bug in the caller's copy, not
// something to discover as a 413 from a push service.
const maxPayloadBytes = int(recordSize) - 103

// uncompressedP256Len is the length of a P-256 point in the uncompressed
// form (0x04 || X || Y) that both the subscription key and our ephemeral key
// travel in.
const uncompressedP256Len = 65

var (
	// ErrPayloadTooLarge is returned before any network call — see maxPayloadBytes.
	ErrPayloadTooLarge = errors.New("webpush: payload exceeds the 3993-byte limit")

	// ErrSubscriptionGone means the push service has permanently retired this
	// endpoint (404/410): the browser uninstalled the app, cleared its storage,
	// or revoked permission. The caller must DELETE the subscription rather
	// than retry it — see push.Dispatcher.
	ErrSubscriptionGone = errors.New("webpush: subscription is gone")
)

// Subscription is the browser's PushSubscription, as its own toJSON() spells
// it: an endpoint URL plus two unpadded-base64url keys.
type Subscription struct {
	Endpoint string
	// P256dh is the browser's public key — an uncompressed P-256 point.
	P256dh string
	// Auth is a 16-byte shared secret that salts the key derivation. Without
	// it, anyone holding the (public) p256dh could encrypt to this endpoint.
	Auth string
}

// Options tune one send. Zero values are sensible: a 24-hour TTL and normal
// urgency.
type Options struct {
	// TTL is how long the push service should hold the message for a browser
	// that is currently offline. Zero means "deliver only if connected now",
	// which is why the default is a day rather than the zero value.
	TTL time.Duration
	// Urgency is RFC 8030 §5.3: "very-low", "low", "normal" or "high". A phone
	// on a metered connection may defer anything below "high".
	Urgency string
}

// Client sends encrypted pushes signed with one VAPID identity.
//
// Safe for concurrent use: every send derives fresh keying material and shares
// nothing but the immutable VAPID key and the HTTP client.
type Client struct {
	vapid *VAPIDKey
	// subject is the RFC 8292 `sub` claim — a mailto: or https: URL a push
	// service operator can use to contact us about our traffic.
	subject string
	http    *http.Client
	// permitAddr decides which addresses the client connects to. It is a seam
	// for the tests, whose servers listen on loopback. Nil means isPublicAddr.
	permitAddr func(netip.Addr) bool

	// randRead and ephemeralKey are seams for the RFC test vector, which fixes
	// both the salt and the server's ephemeral key. Nil in production, where
	// they fall back to crypto/rand and a freshly generated key.
	randRead     func([]byte) (int, error)
	ephemeralKey *ecdh.PrivateKey
}

// NewClient builds a sender. subject must be a mailto: or https: URL (RFC 8292
// §2.1); an empty or malformed one is rejected here rather than surfacing as
// an opaque 403 from a push service later.
func NewClient(vapid *VAPIDKey, subject string, httpClient *http.Client) (*Client, error) {
	if vapid == nil {
		return nil, errors.New("webpush: nil VAPID key")
	}
	if err := validateSubject(subject); err != nil {
		return nil, err
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 10 * time.Second}
	}
	// The guard lives in the transport's dialer, so the client must own a
	// transport that has one.
	base, ok := httpClient.Transport.(*http.Transport)
	if httpClient.Transport == nil {
		base, ok = http.DefaultTransport.(*http.Transport)
	}
	if !ok {
		return nil, errors.New("webpush: the HTTP client must use an *http.Transport")
	}
	c := &Client{vapid: vapid, subject: subject}
	// A redirect would send the request to a host the endpoint check never
	// saw, including an internal plain-HTTP address. Push services answer
	// directly, so the redirect response is treated as the answer.
	hc := *httpClient
	hc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	hc.Transport = guardedTransport(base, c.permit)
	c.http = &hc
	return c, nil
}

func (c *Client) permit(addr netip.Addr) bool {
	if c.permitAddr != nil {
		return c.permitAddr(addr)
	}
	return isPublicAddr(addr)
}

func validateSubject(subject string) error {
	u, err := url.Parse(subject)
	if err != nil || u.Scheme == "" {
		return fmt.Errorf("webpush: subject %q must be a mailto: or https: URL", subject)
	}
	if u.Scheme != "mailto" && u.Scheme != "https" {
		return fmt.Errorf("webpush: subject scheme %q must be mailto or https", u.Scheme)
	}
	if u.Opaque == "" && u.Host == "" {
		return fmt.Errorf("webpush: subject %q has no address", subject)
	}
	return nil
}

// Send encrypts payload to sub and POSTs it.
//
// Error taxonomy, because the caller acts differently on each:
//
//   - ErrSubscriptionGone (404/410) — delete the row; this browser is never
//     coming back.
//   - ErrEndpointRefused — the endpoint is not a public https address. No
//     request was sent.
//   - any other error — transient or our fault. The row stays; the next
//     notification retries it naturally.
//
// There is deliberately no retry loop here. A push is a best-effort
// interruption whose durable record already sits in the user's inbox, so
// spending a scheduler tick retrying one phone is the wrong trade.
func (c *Client) Send(ctx context.Context, sub Subscription, payload []byte, opts Options) error {
	// A row stored before the subscribe check existed gets the same check
	// here, before any request is built.
	if err := checkEndpoint(sub.Endpoint, c.permit); err != nil {
		return err
	}
	return c.post(ctx, sub, payload, opts)
}

func (c *Client) post(ctx context.Context, sub Subscription, payload []byte, opts Options) error {
	body, err := c.encrypt(sub, payload)
	if err != nil {
		return err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, sub.Endpoint, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("webpush: build request: %w", err)
	}

	auth, err := c.vapid.AuthorizationHeader(sub.Endpoint, c.subject, time.Now())
	if err != nil {
		return err
	}
	ttl := opts.TTL
	if ttl <= 0 {
		ttl = 24 * time.Hour
	}
	urgency := opts.Urgency
	if urgency == "" {
		urgency = "normal"
	}

	req.Header.Set("Authorization", auth)
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Content-Length", strconv.Itoa(len(body)))
	req.Header.Set("TTL", strconv.Itoa(int(ttl.Seconds())))
	req.Header.Set("Urgency", urgency)

	resp, err := c.http.Do(req)
	if err != nil {
		// A *url.Error prints the full endpoint, whose path is a credential.
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return fmt.Errorf("webpush: POST %s: %w", endpointHost(sub.Endpoint), err)
	}
	defer resp.Body.Close()
	// Drain so the connection can be reused; the body is diagnostic only and
	// a misbehaving service must not be able to make us read forever.
	detail, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))

	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return nil
	case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone:
		return ErrSubscriptionGone
	default:
		// The host, never the full endpoint: the path segment IS the
		// subscription's bearer credential and must not reach a log.
		return fmt.Errorf("webpush: %s returned %d: %s",
			endpointHost(sub.Endpoint), resp.StatusCode, bytes.TrimSpace(detail))
	}
}

// endpointHost reduces an endpoint to something loggable. The path of a push
// endpoint is a capability — anyone holding it can send to that browser — so
// it must never appear in an error string, a log line or a Sentry event.
func endpointHost(endpoint string) string {
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" {
		return "push service"
	}
	return u.Host
}

// encrypt produces the complete aes128gcm body of RFC 8188 §2:
//
//	salt(16) || record size(4) || key id length(1) || key id(65) || ciphertext
//
// where the key id is our per-message ephemeral public key, and the ciphertext
// is one record: the payload followed by the 0x02 last-record delimiter.
func (c *Client) encrypt(sub Subscription, payload []byte) ([]byte, error) {
	if len(payload) > maxPayloadBytes {
		return nil, fmt.Errorf("%w: %d bytes", ErrPayloadTooLarge, len(payload))
	}

	uaPublicBytes, err := decodeBase64URL(sub.P256dh)
	if err != nil {
		return nil, fmt.Errorf("webpush: decode p256dh: %w", err)
	}
	authSecret, err := decodeBase64URL(sub.Auth)
	if err != nil {
		return nil, fmt.Errorf("webpush: decode auth: %w", err)
	}
	// RFC 8291 §3.2 fixes the auth secret at 16 bytes. Checking it here turns
	// a corrupt subscription into a clear error instead of an undecryptable
	// message the browser silently drops.
	if len(authSecret) != 16 {
		return nil, fmt.Errorf("webpush: auth secret is %d bytes, want 16", len(authSecret))
	}

	curve := ecdh.P256()
	uaPublic, err := curve.NewPublicKey(uaPublicBytes)
	if err != nil {
		return nil, fmt.Errorf("webpush: p256dh is not a valid P-256 point: %w", err)
	}

	asPrivate := c.ephemeralKey
	if asPrivate == nil {
		// A FRESH key pair per message, never a long-lived one: reuse would
		// make every message to a given browser share a content key.
		asPrivate, err = curve.GenerateKey(rand.Reader)
		if err != nil {
			return nil, fmt.Errorf("webpush: generate ephemeral key: %w", err)
		}
	}
	asPublicBytes := asPrivate.PublicKey().Bytes()

	ecdhSecret, err := asPrivate.ECDH(uaPublic)
	if err != nil {
		return nil, fmt.Errorf("webpush: ECDH: %w", err)
	}

	salt := make([]byte, 16)
	if err := c.readRandom(salt); err != nil {
		return nil, fmt.Errorf("webpush: salt: %w", err)
	}

	cek, nonce, err := deriveKeys(ecdhSecret, authSecret, uaPublicBytes, asPublicBytes, salt)
	if err != nil {
		return nil, err
	}

	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, fmt.Errorf("webpush: aes: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("webpush: gcm: %w", err)
	}

	// RFC 8188 §2: every record ends with a padding delimiter — 0x02 for the
	// last (here, only) record, 0x01 otherwise. It is INSIDE the encryption,
	// which is what stops a push service from truncating the stream unnoticed.
	plaintext := make([]byte, 0, len(payload)+1)
	plaintext = append(plaintext, payload...)
	plaintext = append(plaintext, 0x02)

	header := make([]byte, 0, 16+4+1+uncompressedP256Len+len(plaintext)+aead.Overhead())
	header = append(header, salt...)
	header = binary.BigEndian.AppendUint32(header, recordSize)
	header = append(header, byte(len(asPublicBytes)))
	header = append(header, asPublicBytes...)

	return aead.Seal(header, nonce, plaintext, nil), nil
}

// deriveKeys is RFC 8291 §3.4 verbatim — the two-stage derivation that binds
// the content key to BOTH public keys, so a message encrypted for one
// subscription cannot be replayed at another.
//
//	PRK_key = HKDF-Extract(salt = auth_secret, IKM = ECDH shared secret)
//	IKM     = HKDF-Expand(PRK_key, "WebPush: info" || 0x00 || ua_public || as_public, 32)
//	PRK     = HKDF-Extract(salt = message salt, IKM)
//	CEK     = HKDF-Expand(PRK, "Content-Encoding: aes128gcm" || 0x00, 16)
//	NONCE   = HKDF-Expand(PRK, "Content-Encoding: nonce" || 0x00, 12)
//
// The trailing 0x00 on each info string is the RFC 8188 context separator, not
// a C-style terminator — it is part of the input and dropping it produces keys
// that are perfectly valid and that no browser can reproduce.
func deriveKeys(ecdhSecret, authSecret, uaPublic, asPublic, salt []byte) (cek, nonce []byte, err error) {
	prkKey, err := hkdf.Extract(sha256.New, ecdhSecret, authSecret)
	if err != nil {
		return nil, nil, fmt.Errorf("webpush: extract PRK_key: %w", err)
	}

	keyInfo := make([]byte, 0, len("WebPush: info")+1+len(uaPublic)+len(asPublic))
	keyInfo = append(keyInfo, "WebPush: info"...)
	keyInfo = append(keyInfo, 0x00)
	keyInfo = append(keyInfo, uaPublic...)
	keyInfo = append(keyInfo, asPublic...)

	ikm, err := hkdf.Expand(sha256.New, prkKey, string(keyInfo), 32)
	if err != nil {
		return nil, nil, fmt.Errorf("webpush: expand IKM: %w", err)
	}

	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, nil, fmt.Errorf("webpush: extract PRK: %w", err)
	}

	cek, err = hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, nil, fmt.Errorf("webpush: expand CEK: %w", err)
	}
	nonce, err = hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, nil, fmt.Errorf("webpush: expand nonce: %w", err)
	}
	return cek, nonce, nil
}

func (c *Client) readRandom(b []byte) error {
	read := c.randRead
	if read == nil {
		read = rand.Read
	}
	if _, err := read(b); err != nil {
		return err
	}
	return nil
}

// decodeBase64URL accepts both the padded and unpadded base64url a browser may
// produce. Chrome emits unpadded; some polyfills and the RFC's own examples
// pad. Trying strict-unpadded first and falling back keeps both working
// without silently accepting standard (non-URL) base64, which would decode a
// different key.
func decodeBase64URL(s string) ([]byte, error) {
	if b, err := base64.RawURLEncoding.DecodeString(s); err == nil {
		return b, nil
	}
	return base64.URLEncoding.DecodeString(s)
}

// ValidateSubscriptionKeys checks that a browser's reported keys are usable
// BEFORE they are stored.
//
// It exists because the alternative is a subscription row that can never be
// delivered to: encrypt() would reject the same input on every future send,
// once per notification, forever, with nobody able to fix it — the browser
// that produced the keys is long gone by then. Validating at the door turns
// that into a 400 the client can still act on.
//
// Checks exactly what RFC 8291 §3.2 fixes: the p256dh is a point on P-256 (the
// strict check — a random 65-byte string passes a length test and fails an
// ECDH), and the auth secret is 16 bytes.
func ValidateSubscriptionKeys(p256dh, auth string) error {
	pub, err := decodeBase64URL(p256dh)
	if err != nil {
		return fmt.Errorf("webpush: p256dh is not base64url: %w", err)
	}
	if _, err := ecdh.P256().NewPublicKey(pub); err != nil {
		return fmt.Errorf("webpush: p256dh is not a valid P-256 point: %w", err)
	}
	secret, err := decodeBase64URL(auth)
	if err != nil {
		return fmt.Errorf("webpush: auth is not base64url: %w", err)
	}
	if len(secret) != 16 {
		return fmt.Errorf("webpush: auth secret is %d bytes, want 16", len(secret))
	}
	return nil
}
