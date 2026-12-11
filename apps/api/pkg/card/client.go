package card

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"sync"
	"time"
)

const maxBody = 64 * 1024

// Aurea refuses a timestamp more than 300 s from its clock (Authentication, "HMAC Request Signing").
const signatureWindow = 300

type client struct {
	baseURL, apiKey, secret string
	http                    *http.Client
	mu                      sync.Mutex
	used                    map[string]int64
}

type response struct {
	status int
	body   []byte
}

// timestamp keeps two identical requests in one second from sharing a
// signature, which Aurea accepts only once.
func (c *client) timestamp(request string) (int64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now().Unix()
	for key, last := range c.used {
		if last < now-signatureWindow {
			delete(c.used, key)
		}
	}
	next := now
	if last, ok := c.used[request]; ok && last >= next {
		next = last + 1
	}
	if next > now+60 {
		return 0, &Error{Code: CodeBusy, Reason: "signature_clock"}
	}
	c.used[request] = next
	return next, nil
}

func (c *client) do(ctx context.Context, method, path string, body []byte, header http.Header) (response, error) {
	digest := sha256.Sum256(body)
	request := fmt.Sprintf("%s\n%s\n%x", method, path, digest)
	unix, err := c.timestamp(request)
	if err != nil {
		return response{}, err
	}
	timestamp := strconv.FormatInt(unix, 10)
	mac := hmac.New(sha256.New, []byte(c.secret))
	_, _ = fmt.Fprintf(mac, "%s\n%s\n%s\n%x", method, path, timestamp, digest)

	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, bytes.NewReader(body))
	if err != nil {
		return response{}, providerFailure("request")
	}
	for key, values := range header {
		req.Header[key] = values
	}
	req.Header.Set("Accept", "application/json")
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("x-tenant-api-key", c.apiKey)
	req.Header.Set("x-timestamp", timestamp)
	req.Header.Set("x-signature", hex.EncodeToString(mac.Sum(nil)))
	res, err := c.http.Do(req)
	if err != nil {
		return response{}, providerFailure("network")
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, maxBody+1))
	if err != nil || len(raw) > maxBody {
		return response{}, providerFailure("body")
	}
	return response{status: res.StatusCode, body: raw}, nil
}

var providerCode = regexp.MustCompile(`^[A-Z0-9_]{1,64}$`)

// refusal maps a provider refusal to a fixed code. Only details.code is read:
// the rest of the body is provider text that must not reach logs or players.
func refusal(res response) error {
	var body struct {
		Details struct {
			Code string `json:"code"`
		} `json:"details"`
	}
	_ = json.Unmarshal(res.body, &body)
	reason := strconv.Itoa(res.status)
	if providerCode.MatchString(body.Details.Code) {
		reason = body.Details.Code
	}
	code := CodeProvider
	switch {
	case reason == "CARD_ONRAMP_OFF", reason == "CARD_ONRAMP_TENANT_WALLETS_OFF":
		code = CodeOff
	case reason == "CARD_ONRAMP_PAIR_UNAVAILABLE", reason == "CARD_ONRAMP_PAIR_NOT_SOLD_IN_CURRENCY":
		code = CodePairUnavailable
	case reason == "CARD_ONRAMP_CUSTOMER_UNSUPPORTED":
		code = CodeCustomerUnsupported
	case reason == "RETURN_URL_NOT_ALLOWED":
		code = CodeReturnURL
	case reason == "CARD_ONRAMP_CUSTOMER_IP_INVALID":
		code = CodeCustomerIP
	case reason == "CARD_ONRAMP_CUSTOMER_ID_INVALID":
		code = CodeUnavailable
	case reason == "CARD_ONRAMP_SESSION_NOT_FOUND", reason == "CARD_ONRAMP_CUSTOMER_NOT_FOUND":
		code = CodeNotFound
	case reason == "IDEMPOTENCY_KEY_REUSED":
		code = CodeConflict
	// A signature refusal carries no details.code, so a 401 that names one is that code.
	case reason == "401":
		code = CodeSignature
	case res.status == http.StatusTooManyRequests:
		code = CodeBusy
	}
	return &Error{Code: code, Reason: reason}
}
