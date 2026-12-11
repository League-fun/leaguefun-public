package handlers_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
)

// A deployment whose VAPID key failed to parse has a nil dispatcher. If the API
// still advertised the key from config, browsers would subscribe, the rows
// would be stored, and nothing would ever be delivered — every one of those
// users believing they were subscribed. api/main.go therefore derives the
// advertised key from the DISPATCHER, and these two tests pin the behaviour
// that depends on it: an empty key means Supported=false and a refused
// subscribe.
//
// gin is exercised directly rather than through a full App: the branch under
// test is a single field, and the alternative is standing up a store fake for
// a path that must return before it touches one.
func TestPushSurface_UnadvertisedKeyCollectsNoSubscriptions(t *testing.T) {
	gin.SetMode(gin.TestMode)

	app := &handlers.App{VAPIDPublicKey: ""}

	t.Run("status reports unsupported", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("user_id", "did:privy:someone")
		c.Request = httptest.NewRequest(http.MethodGet, "/notifications/push", nil)

		app.HandleGetPushStatus(c)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200", rec.Code)
		}
		var body apimodels.PushStatusResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("body: %v", err)
		}
		if body.Supported {
			t.Error("reported push as supported with no usable key")
		}
		if body.VAPIDPublicKey != "" {
			t.Errorf("advertised a key (%q) the server cannot sign with", body.VAPIDPublicKey)
		}
	})

	// 503, not 201: storing the row would leave the browser believing it is
	// subscribed, with nothing to correct it.
	t.Run("subscribe is refused", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("user_id", "did:privy:someone")
		c.Request = httptest.NewRequest(
			http.MethodPost,
			"/notifications/push/subscribe",
			strings.NewReader(`{"endpoint":"https://push.example/x","keys":{"p256dh":"k","auth":"a"}}`),
		)
		c.Request.Header.Set("Content-Type", "application/json")

		app.HandleSubscribePush(c)

		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d, want 503", rec.Code)
		}
	})
}

// The player chooses the endpoint and the server POSTs to it later, so the
// subscribe route must refuse a host inside the server's network. Each refusal
// returns before the store: the App here has none.
func TestSubscribePush_RefusesANonPublicEndpoint(t *testing.T) {
	gin.SetMode(gin.TestMode)
	app := &handlers.App{VAPIDPublicKey: "advertised-key"}

	for name, endpoint := range map[string]string{
		"not https":       "http://fcm.googleapis.com/fcm/send/super-secret-capability-token",
		"loopback":        "https://127.0.0.1/sub/super-secret-capability-token",
		"private address": "https://10.0.0.5:8443/sub/super-secret-capability-token",
		"metadata":        "https://169.254.169.254/latest/meta-data/super-secret-capability-token",
		"localhost":       "https://localhost/sub/super-secret-capability-token",
		"userinfo":        "https://fcm.googleapis.com@10.0.0.5/super-secret-capability-token",
	} {
		t.Run(name, func(t *testing.T) {
			body, err := json.Marshal(map[string]any{
				"endpoint": endpoint,
				"keys":     map[string]string{"p256dh": "k", "auth": "a"},
			})
			if err != nil {
				t.Fatal(err)
			}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Set("user_id", "did:privy:someone")
			c.Request = httptest.NewRequest(http.MethodPost, "/notifications/push/subscribe", strings.NewReader(string(body)))
			c.Request.Header.Set("Content-Type", "application/json")

			app.HandleSubscribePush(c)

			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400", rec.Code)
			}
			if !strings.Contains(rec.Body.String(), "public https URL") {
				t.Fatalf("body = %s, want the endpoint refusal", rec.Body.String())
			}
			if strings.Contains(rec.Body.String(), "super-secret-capability-token") {
				t.Fatalf("the refusal returned the endpoint: %s", rec.Body.String())
			}
		})
	}

	// A public endpoint passes this check and fails at the next one, the keys.
	t.Run("public endpoint passes the check", func(t *testing.T) {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("user_id", "did:privy:someone")
		c.Request = httptest.NewRequest(http.MethodPost, "/notifications/push/subscribe",
			strings.NewReader(`{"endpoint":"https://fcm.googleapis.com/fcm/send/abc","keys":{"p256dh":"k","auth":"a"}}`))
		c.Request.Header.Set("Content-Type", "application/json")

		app.HandleSubscribePush(c)

		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "Invalid subscription keys") {
			t.Fatalf("status = %d, body = %s, want the key refusal", rec.Code, rec.Body.String())
		}
	})
}
