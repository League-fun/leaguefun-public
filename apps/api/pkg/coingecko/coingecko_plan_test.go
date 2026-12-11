package coingecko

import (
	"net/http"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func TestParsePlan(t *testing.T) {
	tests := []struct {
		in      string
		want    Plan
		wantErr bool
	}{
		{in: "demo", want: PlanDemo},
		{in: "pro", want: PlanPro},
		// Absent key in config.yaml — defaults to the free tier, which is the
		// behavior every config predating `coingecko.plan` already had.
		{in: "", want: PlanDemo},
		{in: "  PRO  ", want: PlanPro},
		// A typo must not silently resolve to demo and 400 every call.
		{in: "prod", wantErr: true},
		{in: "paid", wantErr: true},
		{in: "enterprise", wantErr: true},
	}

	for _, tc := range tests {
		got, err := ParsePlan(tc.in)
		if tc.wantErr {
			if err == nil {
				t.Errorf("ParsePlan(%q) = %q, want error", tc.in, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("ParsePlan(%q) unexpected error: %v", tc.in, err)
			continue
		}
		if got != tc.want {
			t.Errorf("ParsePlan(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// TestPlanSelectsHostAndHeader is the point of the whole Plan type: host and
// auth header must move together. Presenting a key to the other tier's host is
// rejected with a 400, which surfaces as blank coin symbols and missing price
// snapshots rather than as an obvious failure.
func TestPlanSelectsHostAndHeader(t *testing.T) {
	tests := []struct {
		plan        Plan
		wantHost    string
		wantHeader  string
		otherHeader string
	}{
		{plan: PlanDemo, wantHost: "api.coingecko.com", wantHeader: "x-cg-demo-api-key", otherHeader: "x-cg-pro-api-key"},
		{plan: PlanPro, wantHost: "pro-api.coingecko.com", wantHeader: "x-cg-pro-api-key", otherHeader: "x-cg-demo-api-key"},
	}

	for _, tc := range tests {
		stub := &stubTransport{
			respond: func(int) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Body:       nopCloser{strings.NewReader(`[]`)},
					Header:     make(http.Header),
				}, nil
			},
		}
		withStub(t, stub)

		if _, err := NewClient("cg-secret", tc.plan).GetCoinsByIDs([]models.CoinID{"bitcoin"}); err != nil {
			t.Fatalf("plan %q: GetCoinsByIDs: %v", tc.plan, err)
		}

		req := stub.firstReq()
		if req == nil {
			t.Fatalf("plan %q: no request issued", tc.plan)
		}
		if req.URL.Host != tc.wantHost {
			t.Errorf("plan %q: host = %q, want %q", tc.plan, req.URL.Host, tc.wantHost)
		}
		if req.URL.Path != "/api/v3/coins/markets" {
			t.Errorf("plan %q: path = %q, want /api/v3/coins/markets", tc.plan, req.URL.Path)
		}
		if got := req.Header.Get(tc.wantHeader); got != "cg-secret" {
			t.Errorf("plan %q: header %s = %q, want the api key", tc.plan, tc.wantHeader, got)
		}
		// The other tier's header must be absent: sending both would let a
		// half-applied config still authenticate and hide the mismatch.
		if got := req.Header.Get(tc.otherHeader); got != "" {
			t.Errorf("plan %q: unexpected %s header = %q", tc.plan, tc.otherHeader, got)
		}
	}
}
