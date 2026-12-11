package webpush

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"time"
)

// VAPIDKey is the server's stable identity to push services — RFC 8292.
//
// It is NOT an encryption key and never touches the message body. Its whole
// job is to let a push service attribute traffic to us: we sign a short-lived
// JWT with the private half, hand over the public half in the same header, and
// the service pins the pair. That pinning is why the key must OUTLIVE
// deployments: rotating it invalidates every subscription in the database at
// once, because a browser's subscription is bound to the applicationServerKey
// it was created with.
type VAPIDKey struct {
	private *ecdsa.PrivateKey
	// publicBytes is the uncompressed P-256 point (0x04 || X || Y). This exact
	// byte string is what the browser passes as applicationServerKey and what
	// travels in the `k=` parameter, so it is computed once and reused.
	publicBytes []byte
}

// vapidTokenTTL is how long a signed token stays valid. RFC 8292 §2 caps `exp`
// at 24 hours from now; 12 keeps us clear of clock skew at either end without
// signing a fresh token being expensive (one ECDSA op per push).
const vapidTokenTTL = 12 * time.Hour

// ParseVAPIDKeys loads the pair from the unpadded-base64url form that every
// VAPID generator emits (`npx web-push generate-vapid-keys`, and the same
// shape the browser wants for applicationServerKey):
//
//	privateKey — the raw 32-byte P-256 scalar
//	publicKey  — the uncompressed 65-byte point
//
// The public key is REDERIVED from the private one and compared, rather than
// trusted. A mismatched pair — the classic outcome of rotating one env var and
// not the other — produces pushes that are signed correctly, advertised under
// the wrong key, and rejected by every push service with a 403. Failing at
// boot is the difference between a config error and a silent outage.
func ParseVAPIDKeys(publicKey, privateKey string) (*VAPIDKey, error) {
	privBytes, err := decodeBase64URL(privateKey)
	if err != nil {
		return nil, fmt.Errorf("webpush: decode VAPID private key: %w", err)
	}
	if len(privBytes) != 32 {
		return nil, fmt.Errorf("webpush: VAPID private key is %d bytes, want 32", len(privBytes))
	}
	pubBytes, err := decodeBase64URL(publicKey)
	if err != nil {
		return nil, fmt.Errorf("webpush: decode VAPID public key: %w", err)
	}
	if len(pubBytes) != uncompressedP256Len {
		return nil, fmt.Errorf("webpush: VAPID public key is %d bytes, want %d", len(pubBytes), uncompressedP256Len)
	}

	curve := elliptic.P256()
	d := new(big.Int).SetBytes(privBytes)
	if d.Sign() == 0 || d.Cmp(curve.Params().N) >= 0 {
		return nil, errors.New("webpush: VAPID private key is not a valid P-256 scalar")
	}
	x, y := curve.ScalarBaseMult(privBytes)
	priv := &ecdsa.PrivateKey{
		PublicKey: ecdsa.PublicKey{Curve: curve, X: x, Y: y},
		D:         d,
	}

	derived := elliptic.Marshal(curve, x, y) //nolint:staticcheck // ecdh.PublicKey.Bytes needs an ecdh key; this is the ecdsa one.
	if string(derived) != string(pubBytes) {
		return nil, errors.New("webpush: VAPID public key does not match the private key")
	}

	return &VAPIDKey{private: priv, publicBytes: pubBytes}, nil
}

// PublicKeyBase64 is what the browser needs as `applicationServerKey` when it
// calls pushManager.subscribe(). Served by GET /notifications/push so the
// key lives in exactly one place — a second copy baked into the web build
// could drift from the one the API signs with, and the failure would only show
// up as pushes nobody receives.
func (k *VAPIDKey) PublicKeyBase64() string {
	return base64.RawURLEncoding.EncodeToString(k.publicBytes)
}

// AuthorizationHeader builds the RFC 8292 §3.1 single-header form:
//
//	Authorization: vapid t=<signed JWT>, k=<public key>
//
// The token's audience is the ORIGIN of the endpoint (scheme + host, no path),
// which is what stops a token captured by one push service being replayed at
// another.
func (k *VAPIDKey) AuthorizationHeader(endpoint, subject string, now time.Time) (string, error) {
	audience, err := originOf(endpoint)
	if err != nil {
		return "", err
	}
	token, err := k.signToken(audience, subject, now)
	if err != nil {
		return "", err
	}
	return "vapid t=" + token + ", k=" + k.PublicKeyBase64(), nil
}

func originOf(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return "", fmt.Errorf("webpush: parse endpoint: %w", err)
	}
	if u.Scheme != "https" || u.Host == "" {
		// Plain http would put the (bearer-capability) endpoint path on the
		// wire in clear text. No real push service offers one.
		return "", fmt.Errorf("webpush: endpoint must be an https URL, got %q", u.Scheme)
	}
	return u.Scheme + "://" + u.Host, nil
}

// signToken produces the ES256 JWT. Assembled by hand rather than through a
// JWT library because it is three base64url segments and one signature, and
// because the ES256 signature encoding is the one place a generic library
// would be a liability: JWT wants the raw r||s pair, while crypto/ecdsa's
// Sign returns ASN.1 DER. ecdsa.Sign (not SignASN1) gives us the integers
// directly, which we left-pad to 32 bytes each — a short r or s that is not
// padded produces a signature every push service rejects roughly 1 time in
// 256, which is exactly the kind of bug that reaches production.
func (k *VAPIDKey) signToken(audience, subject string, now time.Time) (string, error) {
	header, err := json.Marshal(map[string]string{"typ": "JWT", "alg": "ES256"})
	if err != nil {
		return "", fmt.Errorf("webpush: marshal JWT header: %w", err)
	}
	claims, err := json.Marshal(map[string]any{
		"aud": audience,
		"exp": now.Add(vapidTokenTTL).Unix(),
		"sub": subject,
	})
	if err != nil {
		return "", fmt.Errorf("webpush: marshal JWT claims: %w", err)
	}

	signingInput := base64.RawURLEncoding.EncodeToString(header) + "." +
		base64.RawURLEncoding.EncodeToString(claims)

	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, k.private, digest[:])
	if err != nil {
		return "", fmt.Errorf("webpush: sign JWT: %w", err)
	}

	signature := make([]byte, 64)
	r.FillBytes(signature[:32])
	s.FillBytes(signature[32:])

	return signingInput + "." + base64.RawURLEncoding.EncodeToString(signature), nil
}
