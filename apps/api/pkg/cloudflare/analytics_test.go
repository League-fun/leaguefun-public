package cloudflare

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const (
	testToken     = "cloudflare-test-token"
	testAccountID = "account-id"
	testSiteTag   = "site-tag"
	testHost      = "league.fun"
)

type testGraphQLRequest struct {
	Query     string            `json:"query"`
	Variables map[string]string `json:"variables"`
}

func testClient(server *httptest.Server) *Client {
	client := New(testToken, testAccountID, testSiteTag, testHost, server.Client())
	client.endpoint = server.URL
	return client
}

func decodeGraphQLRequest(t *testing.T, request *http.Request) testGraphQLRequest {
	t.Helper()
	var body testGraphQLRequest
	if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return body
}

func writeJSON(t *testing.T, writer http.ResponseWriter, body string) {
	t.Helper()
	writer.Header().Set("Content-Type", "application/json")
	if _, err := writer.Write([]byte(body)); err != nil {
		t.Fatal(err)
	}
}

func TestDailyVisitsUsesHostFilteredWebAnalytics(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		body := decodeGraphQLRequest(t, request)
		for _, fragment := range []string{"rumPageloadEventsAdaptiveGroups", "requestHost: $host", "sum { visits }", "count"} {
			if !strings.Contains(body.Query, fragment) {
				t.Errorf("query does not contain %q: %s", fragment, body.Query)
			}
		}
		if body.Variables["accountTag"] != testAccountID || body.Variables["siteTag"] != testSiteTag || body.Variables["host"] != testHost {
			t.Errorf("variables = %#v", body.Variables)
		}
		writeJSON(t, writer, `{"data":{"viewer":{"accounts":[{"rumPageloadEventsAdaptiveGroups":[{"count":41,"sum":{"visits":17}}]}]}}}`)
	}))
	defer server.Close()
	got, err := testClient(server).DailyVisits(t.Context(), time.Date(2026, 11, 12, 23, 0, 0, 0, time.FixedZone("UTC-2", -2*60*60)))
	if err != nil {
		t.Fatal(err)
	}
	want := Visits{PageViews: 41, Visits: 17, Source: "web_analytics"}
	if got != want {
		t.Fatalf("visits = %+v, want %+v", got, want)
	}
}

func TestDailyVisitsWebAnalyticsNoRowsReturnsNoData(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writeJSON(t, writer, `{"data":{"viewer":{"accounts":[{"rumPageloadEventsAdaptiveGroups":[]}]}}}`)
	}))
	defer server.Close()
	_, err := testClient(server).DailyVisits(t.Context(), time.Date(2026, 11, 12, 0, 0, 0, 0, time.UTC))
	if !errors.Is(err, ErrNoData) {
		t.Fatalf("error = %v, want ErrNoData", err)
	}
}

func TestDailyVisitsReturnsWebAnalyticsErrorsWithoutResponseBody(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusBadGateway)
		writeJSON(t, writer, `{"error":"private response body"}`)
	}))
	defer server.Close()
	_, err := testClient(server).DailyVisits(t.Context(), time.Date(2026, 11, 12, 0, 0, 0, 0, time.UTC))
	if err == nil || err.Error() != "cloudflare: query Web Analytics: HTTP status 502" {
		t.Fatalf("error = %v", err)
	}
	if strings.Contains(err.Error(), "private response body") {
		t.Fatalf("error contains response body: %v", err)
	}
}

func TestDailyVisitsLimitsResponseBody(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writeJSON(t, writer, `{"data":{"padding":"`+strings.Repeat("x", (1<<20)+1)+`"}}`)
	}))
	defer server.Close()
	_, err := testClient(server).DailyVisits(context.Background(), time.Now())
	if err == nil || !strings.Contains(err.Error(), "decode response") {
		t.Fatalf("error = %v", err)
	}
}

func TestTokenOnlyInAuthorizationHeader(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Authorization") != "Bearer "+testToken {
			t.Errorf("Authorization = %q", request.Header.Get("Authorization"))
		}
		body := decodeGraphQLRequest(t, request)
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(encoded), testToken) {
			t.Fatal("token appears in request body")
		}
		writer.WriteHeader(http.StatusInternalServerError)
		writeJSON(t, writer, `{"error":"`+testToken+`"}`)
	}))
	defer server.Close()
	_, err := testClient(server).DailyVisits(t.Context(), time.Now())
	if err == nil || strings.Contains(err.Error(), testToken) {
		t.Fatalf("error = %v", err)
	}
}

func TestConfiguredRequiresAllWebAnalyticsFields(t *testing.T) {
	tests := []struct {
		name   string
		client *Client
		want   bool
	}{
		{name: "complete", client: New("token", "account", "site", "league.fun", nil), want: true},
		{name: "no token", client: New("", "account", "site", "league.fun", nil)},
		{name: "no account", client: New("token", "", "site", "league.fun", nil)},
		{name: "no site", client: New("token", "account", "", "league.fun", nil)},
		{name: "no host", client: New("token", "account", "site", "", nil)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := test.client.Configured(); got != test.want {
				t.Fatalf("Configured = %v, want %v", got, test.want)
			}
		})
	}
}
