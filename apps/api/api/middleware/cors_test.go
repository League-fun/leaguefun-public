package middleware

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func init() {
	gin.SetMode(gin.TestMode)
}

// doCORSRequest drives a single request through a fresh gin engine wired
// with CORSMiddleware(allowedOrigins), returns the recorded response.
func doCORSRequest(allowedOrigins []string, method, origin string) *httptest.ResponseRecorder {
	router := gin.New()
	router.Use(CORSMiddleware(allowedOrigins))
	router.Any("/x", func(c *gin.Context) {
		c.Status(http.StatusOK)
	})

	req := httptest.NewRequest(method, "/x", nil)
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

// A matched origin is echoed as the concrete origin, never the pattern and
// never the literal '*', with credentials allowed. An unmatched origin gets
// neither header.
func TestCORSMiddleware_Origins(t *testing.T) {
	for _, tc := range []struct {
		name    string
		allowed string
		origin  string
		match   bool
	}{
		{"ExactMatch", "https://league.fun", "https://league.fun", true},
		{"WildcardPort", "http://localhost:*", "http://localhost:5173", true},
		{"WildcardSubdomainLabel", "https://*--preview.example.com", "https://deadbeef--preview.example.com", true},
		{"NonMatch", "https://league.fun", "https://evil.com", false},
		// SECURITY: the wildcard never spans a '.', so a crafted path or a
		// multi-label host cannot satisfy a one-label pattern.
		{"WildcardDoesNotSpanDot/path", "https://*--preview.example.com", "https://evil.com/x--preview.example.com", false},
		{"WildcardDoesNotSpanDot/labels", "https://*--preview.example.com", "https://a.b--preview.example.com", false},
		// SECURITY: the wildcard segment must not be empty.
		{"WildcardDoesNotMatchEmpty", "http://localhost:*", "http://localhost:", false},
	} {
		rec := doCORSRequest([]string{tc.allowed}, http.MethodGet, tc.origin)
		wantACAO, wantACAC := "", ""
		if tc.match {
			wantACAO, wantACAC = tc.origin, "true"
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != wantACAO {
			t.Errorf("%s: ACAO = %q, want %q", tc.name, got, wantACAO)
		}
		if got := rec.Header().Get("Access-Control-Allow-Credentials"); got != wantACAC {
			t.Errorf("%s: ACAC = %q, want %q", tc.name, got, wantACAC)
		}
	}
}

func TestCORSMiddleware_VaryOriginSetForMatchedAndUnmatched(t *testing.T) {
	t.Run("matched", func(t *testing.T) {
		rec := doCORSRequest([]string{"https://league.fun"}, http.MethodGet, "https://league.fun")
		vary := rec.Header().Values("Vary")
		if len(vary) != 1 || vary[0] != "Origin" {
			t.Errorf("Vary = %v, want exactly one value \"Origin\"", vary)
		}
	})

	t.Run("unmatched", func(t *testing.T) {
		rec := doCORSRequest([]string{"https://league.fun"}, http.MethodGet, "https://evil.com")
		vary := rec.Header().Values("Vary")
		if len(vary) != 1 || vary[0] != "Origin" {
			t.Errorf("Vary = %v, want exactly one value \"Origin\"", vary)
		}
	})
}

func TestCORSMiddleware_PreflightMaxAge(t *testing.T) {
	rec := doCORSRequest([]string{"https://league.fun"}, http.MethodOptions, "https://league.fun")

	if rec.Code != http.StatusNoContent {
		t.Errorf("status = %d, want 204", rec.Code)
	}
	if got := rec.Header().Get("Access-Control-Max-Age"); got != "86400" {
		t.Errorf("Access-Control-Max-Age = %q, want 86400", got)
	}
}

// TestCORSMiddleware_AllowsTracePropagationHeaders is the regression test for
// the CORS half of distributed tracing.
//
// apps/web sets Sentry's `tracePropagationTargets` to the API origin, which
// makes the browser attach `sentry-trace` and `baggage` to every cross-origin
// API request. A browser refuses to send a header the preflight response does
// not list in Access-Control-Allow-Headers — so if these two ever fall out of
// the list, the failure is NOT "tracing looks worse in the dashboard": it is
// every API call from league.fun failing preflight, i.e. a dead app for anyone
// whose web origin differs from the API origin.
//
// Asserted case-insensitively because header names are case-insensitive and
// the browser's own comparison is too; asserting the literal casing would make
// this test fail on a harmless reformat while still passing on a real break.
func TestCORSMiddleware_AllowsTracePropagationHeaders(t *testing.T) {
	rec := doCORSRequest([]string{"https://league.fun"}, http.MethodOptions, "https://league.fun")

	allowed := strings.ToLower(rec.Header().Get("Access-Control-Allow-Headers"))
	for _, h := range []string{"sentry-trace", "baggage"} {
		if !strings.Contains(allowed, h) {
			t.Errorf("Access-Control-Allow-Headers is missing %q — this breaks every\n"+
				"cross-origin API request from the web app, not just tracing.\ngot: %s", h, allowed)
		}
	}
}
