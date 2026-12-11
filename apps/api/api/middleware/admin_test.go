package middleware

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

// TestRequireAdmin drives real HTTP requests through RequireAdmin to prove the
// /admin auth gate: only a bearer token present in the ADMIN_KEYS
// map passes, it resolves to the admin name in context, and every other case
// 401s and aborts before the handler runs.
func TestRequireAdmin(t *testing.T) {
	gin.SetMode(gin.TestMode)

	// adminKeys is unexported; build the Manager directly (same package) with a
	// single known key → name.
	m := &Manager{adminKeys: map[string]string{"testkey": "ops"}}

	newEngine := func() (*gin.Engine, *string) {
		engine := gin.New()
		var sawAdmin string
		engine.GET("/admin/ping", m.RequireAdmin(), func(c *gin.Context) {
			// Record the resolved admin name so we can assert it was set, and
			// prove the handler is only reached on success.
			if v, ok := c.Get("admin_name"); ok {
				sawAdmin = v.(string)
			}
			c.JSON(http.StatusOK, gin.H{"ok": true})
		})
		return engine, &sawAdmin
	}

	cases := []struct {
		name       string
		authHeader string // "" means no Authorization header at all
		wantStatus int
		wantAdmin  string // expected admin_name when 200
	}{
		{"no header", "", http.StatusUnauthorized, ""},
		{"bearer unknown key", "Bearer nope", http.StatusUnauthorized, ""},
		{"key without Bearer prefix", "testkey", http.StatusUnauthorized, ""},
		{"empty bearer", "Bearer ", http.StatusUnauthorized, ""},
		{"valid key resolves name", "Bearer testkey", http.StatusOK, "ops"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			engine, sawAdmin := newEngine()
			req := httptest.NewRequest(http.MethodGet, "/admin/ping", nil)
			if tc.authHeader != "" {
				req.Header.Set("Authorization", tc.authHeader)
			}
			rec := httptest.NewRecorder()
			engine.ServeHTTP(rec, req)

			if rec.Code != tc.wantStatus {
				t.Errorf("status = %d, want %d (body %s)", rec.Code, tc.wantStatus, rec.Body.String())
			}
			if *sawAdmin != tc.wantAdmin {
				t.Errorf("admin_name in ctx = %q, want %q (handler should only run on success)", *sawAdmin, tc.wantAdmin)
			}
		})
	}
}

// TestRequireAdmin_EmptyKeysFailClosed confirms an empty ADMIN_KEYS map (the
// production default) rejects every request — the admin surface is disabled,
// never open.
func TestRequireAdmin_EmptyKeysFailClosed(t *testing.T) {
	gin.SetMode(gin.TestMode)
	m := &Manager{adminKeys: map[string]string{}}

	engine := gin.New()
	engine.GET("/admin/ping", m.RequireAdmin(), func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})

	req := httptest.NewRequest(http.MethodGet, "/admin/ping", nil)
	req.Header.Set("Authorization", "Bearer anything")
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Errorf("empty adminKeys: status = %d, want 401 (fail-closed)", rec.Code)
	}
}
