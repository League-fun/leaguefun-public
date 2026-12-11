package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// The dev API's handlers report failures with c.Error(err). Without an errors
// middleware gin still writes 200 with an empty body, so a failed operation
// looks exactly like a successful one — which let the e2e suite proceed
// against state that was never created. These tests pin the contract that a
// recorded error always produces a non-2xx response with an error body.

func devErrorsTestRouter(h gin.HandlerFunc) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(devErrorsMiddleware())
	r.POST("/boom", h)
	return r
}

func TestDevErrorsMiddleware_RecordedErrorIsNot200(t *testing.T) {
	r := devErrorsTestRouter(func(c *gin.Context) {
		// Exactly what the real handlers do.
		c.Error(errors.New("CoinGecko rate-limited (429) after 2 retries"))
	})

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/boom", nil))

	if w.Code == http.StatusOK {
		t.Fatalf("a handler that recorded an error returned 200 — the silent-failure bug is back")
	}
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", w.Code, http.StatusInternalServerError)
	}

	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("response body is not JSON (%q): %v", w.Body.String(), err)
	}
	if body["error"] == nil {
		t.Fatalf("response has no error field: %s", w.Body.String())
	}
	// The dev API is local-only, so it surfaces the real cause rather than
	// making an operator go log-diving.
	details, _ := json.Marshal(body["details"])
	if !strings.Contains(string(details), "rate-limited") {
		t.Fatalf("details did not carry the underlying error: %s", w.Body.String())
	}
}

func TestDevErrorsMiddleware_ContextCancellationIsNot500(t *testing.T) {
	r := devErrorsTestRouter(func(c *gin.Context) {
		c.Error(context.Canceled)
	})

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/boom", nil))

	// A client that went away is not a server fault; mirrors the main API.
	if w.Code != 499 {
		t.Fatalf("status = %d, want 499 for a canceled context", w.Code)
	}
}

func TestDevErrorsMiddleware_SuccessUntouched(t *testing.T) {
	r := devErrorsTestRouter(func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"ok": true})
	})

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/boom", nil))

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 for a successful handler", w.Code)
	}
	if w.Body.String() != `{"ok":true}` {
		t.Fatalf("body = %s, want the handler's own payload", w.Body.String())
	}
}

// A handler that already wrote a response AND recorded an error keeps its own
// response — the middleware must not try to write a second one.
func TestDevErrorsMiddleware_DoesNotOverwriteWrittenResponse(t *testing.T) {
	r := devErrorsTestRouter(func(c *gin.Context) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "bad input"})
		c.Error(errors.New("also logged"))
	})

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/boom", nil))

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want the handler's own 400", w.Code)
	}
}
