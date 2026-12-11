package handlers_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/kpireport"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type fakeKPIDayRepo struct {
	rows         []models.KPIDay
	latest       models.KPIRecomputeRequest
	hasLatest    bool
	createResult bool
	createErr    error
	created      *models.KPIRecomputeRequest
	start        time.Time
	end          time.Time
	listCalled   bool
	latestCalled bool
}

func (r *fakeKPIDayRepo) ListByRange(_ context.Context, start, end time.Time) ([]models.KPIDay, error) {
	r.start = start
	r.end = end
	r.listCalled = true
	return r.rows, nil
}

func (r *fakeKPIDayRepo) LatestRecompute(_ context.Context) (models.KPIRecomputeRequest, bool, error) {
	r.latestCalled = true
	return r.latest, r.hasLatest, nil
}

func (r *fakeKPIDayRepo) CreateRecompute(_ context.Context, request models.KPIRecomputeRequest) (models.KPIRecomputeRequest, bool, error) {
	r.created = &request
	if r.createErr != nil {
		return models.KPIRecomputeRequest{}, false, r.createErr
	}
	if !r.createResult {
		return models.KPIRecomputeRequest{}, false, nil
	}
	request.ID = uuid.MustParse("91f82a71-8133-44d1-bcb2-df91356837d3")
	request.RequestedAt = time.Date(2026, time.November, 12, 10, 0, 0, 0, time.UTC)
	return request, true, nil
}

type fakeReportAuditRepo struct {
	rows []models.AdminAuditLog
}

func (r *fakeReportAuditRepo) Insert(_ context.Context, row models.AdminAuditLog) error {
	r.rows = append(r.rows, row)
	return nil
}

func (r *fakeReportAuditRepo) List(context.Context, int, int) ([]models.AdminAuditLog, error) {
	return r.rows, nil
}

type fakeDailyReportStore struct {
	store.Store
	repo  *fakeKPIDayRepo
	audit *fakeReportAuditRepo
}

func (s *fakeDailyReportStore) KPIDay() store.KPIDayRepo { return s.repo }

func (s *fakeDailyReportStore) AdminAudit() store.AdminAuditRepo { return s.audit }

func (s *fakeDailyReportStore) WithTx(ctx context.Context, fn func(store.Store) error) error {
	return fn(s)
}

func newDailyReportEngine(repo *fakeKPIDayRepo) *gin.Engine {
	engine, _ := newDailyReportEngineWithStore(repo)
	return engine
}

func newDailyReportEngineWithStore(repo *fakeKPIDayRepo) (*gin.Engine, *fakeDailyReportStore) {
	return newDailyReportEngineAt(repo, time.Date(2026, time.November, 12, 10, 0, 0, 0, time.UTC))
}

func newDailyReportEngineAt(repo *fakeKPIDayRepo, now time.Time) (*gin.Engine, *fakeDailyReportStore) {
	gin.SetMode(gin.TestMode)
	st := &fakeDailyReportStore{repo: repo, audit: &fakeReportAuditRepo{}}
	app := handlers.New(st, nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 31337)
	app.ReporterLaunchDate = time.Date(2026, time.October, 1, 0, 0, 0, 0, time.UTC)
	app.SetClockForTest(func() time.Time { return now })
	mgr := middleware.New(nil, config.Privy{}, map[string]string{"testkey": "ops"}, nil)
	engine := gin.New()
	admin := engine.Group("/admin", mgr.RequireAdmin())
	admin.GET("/reports/daily", app.HandleAdminDailyReport)
	admin.POST("/reports/recompute", app.HandleAdminRecomputeReport)
	return engine, st
}

func doJSONRequest(engine *gin.Engine, method, path, authHeader, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
	req.Header.Set("Authorization", authHeader)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

func storedReportRow(t *testing.T, day time.Time, row kpireport.Row, missing map[string]string) models.KPIDay {
	t.Helper()
	rowJSON, err := json.Marshal(row)
	if err != nil {
		t.Fatal(err)
	}
	missingJSON, err := json.Marshal(missing)
	if err != nil {
		t.Fatal(err)
	}
	return models.KPIDay{Day: day, Row: string(rowJSON), Missing: string(missingJSON), ComputedAt: day.Add(8 * time.Hour)}
}

func ptr[T any](value T) *T { return &value }

type reportStringSplit struct {
	Base   *string `json:"base"`
	Solana *string `json:"solana"`
	Total  *string `json:"total"`
}

type reportRow struct {
	Day                       string            `json:"day"`
	ComputedAt                time.Time         `json:"computed_at"`
	ActiveDAU                 *int64            `json:"active_dau"`
	ActiveMAU                 *int64            `json:"active_mau"`
	TransactingDAU            kpireport.Split   `json:"transacting_dau"`
	TransactingMAU            kpireport.Split   `json:"transacting_mau"`
	NewSignups                *int64            `json:"new_signups"`
	DepositCount              kpireport.Split   `json:"deposit_count"`
	DepositVolume             reportStringSplit `json:"deposit_volume"`
	WithdrawalCount           kpireport.Split   `json:"withdrawal_count"`
	WithdrawalVolume          reportStringSplit `json:"withdrawal_volume"`
	NetDeposits               reportStringSplit `json:"net_deposits"`
	ProtocolFeeRevenue        reportStringSplit `json:"protocol_fee_revenue"`
	ProRevenue                reportStringSplit `json:"pro_revenue"`
	TotalRevenue              reportStringSplit `json:"total_revenue"`
	FreeEntries               kpireport.Split   `json:"free_entries"`
	PaidEntries               kpireport.Split   `json:"paid_entries"`
	FreeToPaidConversionBps   kpireport.Split   `json:"free_to_paid_conversion_bps"`
	RevenuePerTransactingUser reportStringSplit `json:"revenue_per_transacting_user"`
	PageViews                 *int64            `json:"page_views"`
	Visits                    *int64            `json:"visits"`
	VisitsSource              string            `json:"visits_source"`
}

func TestDailyReportReturnsMonthRows(t *testing.T) {
	firstDay := time.Date(2026, time.October, 3, 0, 0, 0, 0, time.UTC)
	secondDay := firstDay.AddDate(0, 0, 1)
	row := kpireport.Row{
		Day:                       "2026-10-03",
		ActiveDAU:                 ptr[int64](11),
		ActiveMAU:                 ptr[int64](22),
		TransactingDAU:            kpireport.Split{Base: ptr[int64](1), Solana: ptr[int64](2), Total: ptr[int64](3)},
		TransactingMAU:            kpireport.Split{Base: ptr[int64](4), Solana: ptr[int64](5), Total: ptr[int64](6)},
		NewSignups:                ptr[int64](7),
		DepositCount:              kpireport.Split{Base: ptr[int64](8), Total: ptr[int64](9)},
		DepositVolume:             kpireport.Split{Base: ptr[int64](10_000_000), Total: ptr[int64](12_000_000)},
		WithdrawalCount:           kpireport.Split{Solana: ptr[int64](10), Total: ptr[int64](10)},
		WithdrawalVolume:          kpireport.Split{Solana: ptr[int64](2_000_000), Total: ptr[int64](2_000_000)},
		NetDeposits:               kpireport.Split{Base: ptr[int64](10_000_000), Solana: ptr[int64](-2_000_000), Total: ptr[int64](10_000_000)},
		ProtocolFeeRevenue:        kpireport.Split{Base: ptr[int64](300_000), Total: ptr[int64](300_000)},
		ProRevenue:                kpireport.Split{Solana: ptr[int64](400_000), Total: ptr[int64](400_000)},
		TotalRevenue:              kpireport.Split{Base: ptr[int64](300_000), Solana: ptr[int64](400_000), Total: ptr[int64](700_000)},
		FreeEntries:               kpireport.Split{Base: ptr[int64](12), Total: ptr[int64](12)},
		PaidEntries:               kpireport.Split{Solana: ptr[int64](13), Total: ptr[int64](13)},
		FreeToPaidConversionBps:   kpireport.Split{Base: ptr[int64](1400), Total: ptr[int64](1500)},
		RevenuePerTransactingUser: kpireport.Split{Base: ptr[int64](50_000), Total: ptr[int64](60_000)},
		PageViews:                 ptr[int64](16),
		Visits:                    ptr[int64](17),
		VisitsSource:              "web_analytics",
	}
	missing := map[string]string{
		"visits":             "not available",
		"wallet_sync_errors": "2",
		"wallet_sync":        "incomplete",
		"base_indexer":       "behind",
		"solana_indexer":     "behind",
	}
	finished := time.Date(2026, time.November, 11, 9, 0, 0, 0, time.UTC)
	repo := &fakeKPIDayRepo{rows: []models.KPIDay{
		storedReportRow(t, secondDay, kpireport.Row{Day: "2026-10-04"}, map[string]string{}),
		storedReportRow(t, firstDay, row, missing),
	}, hasLatest: true, latest: models.KPIRecomputeRequest{
		ID:          uuid.MustParse("d6efc112-8df6-42cf-a049-482be294a6cd"),
		FromDay:     time.Date(2026, time.November, 1, 0, 0, 0, 0, time.UTC),
		ToDay:       time.Date(2026, time.November, 10, 0, 0, 0, 0, time.UTC),
		RequestedBy: "ops", RequestedAt: finished.Add(-time.Hour), FinishedAt: &finished,
	}}

	rec := doRequest(newDailyReportEngine(repo), "/admin/reports/daily?month=2026-10", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Month     string                       `json:"month"`
		Rows      []reportRow                  `json:"rows"`
		Missing   map[string]map[string]string `json:"missing"`
		Recompute *struct {
			ID          string     `json:"id"`
			From        string     `json:"from"`
			To          string     `json:"to"`
			RequestedBy string     `json:"requested_by"`
			FinishedAt  *time.Time `json:"finished_at"`
		} `json:"recompute"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Month != "2026-10" || len(got.Rows) != 2 || got.Rows[0].Day != "2026-10-03" || got.Rows[1].Day != "2026-10-04" {
		t.Fatalf("report order = %+v", got)
	}
	first := got.Rows[0]
	if first.DepositVolume.Base == nil || *first.DepositVolume.Base != "10000000" || first.DepositVolume.Solana != nil {
		t.Errorf("deposit_volume = %+v", first.DepositVolume)
	}
	if want := firstDay.Add(8 * time.Hour); !first.ComputedAt.Equal(want) {
		t.Errorf("computed_at = %s, want %s", first.ComputedAt, want)
	}
	if first.NetDeposits.Solana == nil || *first.NetDeposits.Solana != "-2000000" {
		t.Errorf("net_deposits = %+v", first.NetDeposits)
	}
	if first.RevenuePerTransactingUser.Total == nil || *first.RevenuePerTransactingUser.Total != "60000" {
		t.Errorf("revenue_per_transacting_user = %+v", first.RevenuePerTransactingUser)
	}
	if first.DepositCount.Base == nil || *first.DepositCount.Base != 8 || first.FreeToPaidConversionBps.Total == nil || *first.FreeToPaidConversionBps.Total != 1500 {
		t.Errorf("numeric splits changed type: deposit_count=%+v conversion=%+v", first.DepositCount, first.FreeToPaidConversionBps)
	}
	if !reflect.DeepEqual(got.Missing["2026-10-03"], missing) {
		t.Errorf("missing = %v, want %v", got.Missing["2026-10-03"], missing)
	}
	if got.Recompute == nil || got.Recompute.From != "2026-11-01" || got.Recompute.To != "2026-11-10" || got.Recompute.RequestedBy != "ops" || got.Recompute.FinishedAt == nil {
		t.Fatalf("recompute = %+v", got.Recompute)
	}
	if want := time.Date(2026, time.October, 1, 0, 0, 0, 0, time.UTC); !repo.start.Equal(want) {
		t.Errorf("start = %s, want %s", repo.start, want)
	}
	if want := time.Date(2026, time.November, 1, 0, 0, 0, 0, time.UTC); !repo.end.Equal(want) {
		t.Errorf("end = %s, want %s", repo.end, want)
	}
}

func TestDailyReportRejectsBadMonth(t *testing.T) {
	repo := &fakeKPIDayRepo{}
	rec := doRequest(newDailyReportEngine(repo), "/admin/reports/daily?month=2026-13", "Bearer testkey")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	if repo.listCalled {
		t.Fatal("invalid month reached the store")
	}
}

func TestDailyReportEmptyMonth(t *testing.T) {
	rec := doRequest(newDailyReportEngine(&fakeKPIDayRepo{}), "/admin/reports/daily?month=2026-10", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	var got struct {
		LaunchMonth string                       `json:"launch_month"`
		Rows        []reportRow                  `json:"rows"`
		Missing     map[string]map[string]string `json:"missing"`
		Recompute   *json.RawMessage             `json:"recompute"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.LaunchMonth != "2026-10" {
		t.Fatalf("launch_month = %q, want the reporter launch month 2026-10", got.LaunchMonth)
	}
	if got.Rows == nil || len(got.Rows) != 0 {
		t.Fatalf("rows = %#v, want []", got.Rows)
	}
	if got.Missing == nil || len(got.Missing) != 0 {
		t.Fatalf("missing = %#v, want {}", got.Missing)
	}
	if got.Recompute != nil {
		t.Fatalf("recompute = %s, want null", *got.Recompute)
	}
}

func TestDailyReportRequiresAdmin(t *testing.T) {
	repo := &fakeKPIDayRepo{}
	rec := doRequest(newDailyReportEngine(repo), "/admin/reports/daily?month=2026-10", "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	if repo.listCalled {
		t.Fatal("unauthorized request reached the store")
	}
}

func TestRecomputeReportCreatesAuditedRequest(t *testing.T) {
	repo := &fakeKPIDayRepo{createResult: true}
	engine, st := newDailyReportEngineWithStore(repo)
	rec := doJSONRequest(engine, http.MethodPost, "/admin/reports/recompute", "Bearer testkey", `{"from":"2026-10-01","to":"2026-11-11"}`)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	if repo.created == nil || repo.created.RequestedBy != "ops" || repo.created.FromDay.Format(time.DateOnly) != "2026-10-01" || repo.created.ToDay.Format(time.DateOnly) != "2026-11-11" {
		t.Fatalf("created = %+v", repo.created)
	}
	if len(st.audit.rows) != 1 || st.audit.rows[0].Action != "kpi_recompute_requested" || st.audit.rows[0].AdminName != "ops" || st.audit.rows[0].Detail == nil || *st.audit.rows[0].Detail != "from=2026-10-01 to=2026-11-11" {
		t.Fatalf("audit rows = %+v", st.audit.rows)
	}
}

func TestRecomputeReportRejectsInvalidRanges(t *testing.T) {
	tests := []struct {
		name string
		body string
	}{
		{"malformed from", `{"from":"2026-10-1","to":"2026-10-02"}`},
		{"malformed to", `{"from":"2026-10-01","to":"not-a-day"}`},
		{"reverse", `{"from":"2026-10-03","to":"2026-10-02"}`},
		{"before launch is empty after clamp", `{"from":"2026-09-01","to":"2026-09-30"}`},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			repo := &fakeKPIDayRepo{createResult: true}
			rec := doJSONRequest(newDailyReportEngine(repo), http.MethodPost, "/admin/reports/recompute", "Bearer testkey", test.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
			}
			if repo.created != nil {
				t.Fatalf("invalid range created %+v", repo.created)
			}
		})
	}
}

func TestRecomputeReportClampsToLaunchAndYesterday(t *testing.T) {
	repo := &fakeKPIDayRepo{createResult: true}
	engine, st := newDailyReportEngineWithStore(repo)
	rec := doJSONRequest(engine, http.MethodPost, "/admin/reports/recompute", "Bearer testkey", `{"from":"2026-09-01","to":"2026-12-31"}`)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	if repo.created == nil || repo.created.FromDay.Format(time.DateOnly) != "2026-10-01" || repo.created.ToDay.Format(time.DateOnly) != "2026-11-11" {
		t.Fatalf("created = %+v", repo.created)
	}
	if len(st.audit.rows) != 1 || st.audit.rows[0].Detail == nil || *st.audit.rows[0].Detail != "from=2026-10-01 to=2026-11-11" {
		t.Fatalf("audit rows = %+v", st.audit.rows)
	}
}

func TestRecomputeReportEnforces92DayLimit(t *testing.T) {
	now := time.Date(2027, time.February, 1, 10, 0, 0, 0, time.UTC)
	tests := []struct {
		name       string
		body       string
		wantStatus int
		wantError  string
	}{
		{
			name:       "93 days",
			body:       `{"from":"2026-10-31","to":"2027-01-31"}`,
			wantStatus: http.StatusBadRequest,
			wantError:  "range must not exceed 92 days",
		},
		{
			name:       "exactly 92 days",
			body:       `{"from":"2026-11-01","to":"2027-01-31"}`,
			wantStatus: http.StatusAccepted,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			repo := &fakeKPIDayRepo{createResult: true}
			engine, _ := newDailyReportEngineAt(repo, now)
			rec := doJSONRequest(engine, http.MethodPost, "/admin/reports/recompute", "Bearer testkey", test.body)
			if rec.Code != test.wantStatus {
				t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
			}
			if test.wantError != "" {
				var response struct {
					Error string `json:"error"`
				}
				if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
					t.Fatal(err)
				}
				if response.Error != test.wantError {
					t.Fatalf("error = %q, want %q", response.Error, test.wantError)
				}
			}
		})
	}
}

func TestRecomputeReportConflictsWithActiveRequest(t *testing.T) {
	repo := &fakeKPIDayRepo{createResult: false}
	rec := doJSONRequest(newDailyReportEngine(repo), http.MethodPost, "/admin/reports/recompute", "Bearer testkey", `{"from":"2026-11-01","to":"2026-11-11"}`)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "already running") {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
}
