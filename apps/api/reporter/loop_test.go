package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"gopkg.in/yaml.v3"

	"github.com/League-fun/leaguefun/apps/api/pkg/kpireport"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func TestDaysToComputeBackfillsAndRestatesSeven(t *testing.T) {
	launch := time.Date(2026, time.October, 1, 0, 0, 0, 0, time.UTC)
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	existing := make(map[string]bool)
	for day := launch; day.Before(now); day = day.AddDate(0, 0, 1) {
		existing[day.Format(time.DateOnly)] = true
	}

	got := DaysToCompute(existing, launch, now)
	want := []time.Time{
		time.Date(2026, time.November, 5, 0, 0, 0, 0, time.UTC),
		time.Date(2026, time.November, 6, 0, 0, 0, 0, time.UTC),
		time.Date(2026, time.November, 7, 0, 0, 0, 0, time.UTC),
		time.Date(2026, time.November, 8, 0, 0, 0, 0, time.UTC),
		time.Date(2026, time.November, 9, 0, 0, 0, 0, time.UTC),
		time.Date(2026, time.November, 10, 0, 0, 0, 0, time.UTC),
		time.Date(2026, time.November, 11, 0, 0, 0, 0, time.UTC),
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("DaysToCompute() = %v, want %v", got, want)
	}
}

func TestDaysToComputeNeverToday(t *testing.T) {
	launch := time.Date(2026, time.November, 10, 14, 30, 0, 0, time.FixedZone("CET", 3600))
	now := time.Date(2026, time.November, 12, 0, 30, 0, 0, time.FixedZone("CET", 3600))

	foundNovember10 := false
	for _, day := range DaysToCompute(nil, launch, now) {
		if day.Equal(time.Date(2026, time.November, 10, 0, 0, 0, 0, time.UTC)) {
			foundNovember10 = true
		}
		if day.Equal(time.Date(2026, time.November, 11, 0, 0, 0, 0, time.UTC)) {
			t.Fatalf("DaysToCompute() included the current UTC day %s", day)
		}
	}
	if !foundNovember10 {
		t.Fatal("DaysToCompute() omitted 2026-11-10")
	}
}

func TestExistingRowsWithRecoverableGapsAreRecomputedAfterRestateWindow(t *testing.T) {
	launch := time.Date(2026, time.October, 1, 0, 0, 0, 0, time.UTC)
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	gapDay := time.Date(2026, time.October, 2, 0, 0, 0, 0, time.UTC)
	completeDay := gapDay.AddDate(0, 0, 1)
	existing, err := existingDaysFromRows([]models.KPIDay{
		{Day: gapDay, Missing: `{"deposit_count":"Base transfer index covers through 2026-10-01T23:00:00Z"}`},
		{Day: completeDay, Missing: `{}`},
	})
	if err != nil {
		t.Fatal(err)
	}

	got := DaysToCompute(existing, launch, now)
	if !slices.Contains(got, gapDay) {
		t.Fatalf("days = %v, want old coverage-gap day %s", got, gapDay)
	}
	if slices.Contains(got, completeDay) {
		t.Fatalf("days = %v, old complete day %s must stay frozen", got, completeDay)
	}
}

func TestRecoverableMissingReasons(t *testing.T) {
	tests := []struct {
		name    string
		missing map[string]string
		want    bool
	}{
		{"wallet step", map[string]string{"wallet_sync": "wallet sync failed during reporter run"}, true},
		{"Solana coverage", map[string]string{"deposit_count": kpireport.CoverageReasonSolanaTransferIndex + " has no indexed-through cursor"}, true},
		{"visits error", map[string]string{"visits": "Cloudflare request failed"}, false},
		{"not configured", map[string]string{"visits": kpireport.CloudflareNotConfiguredReason}, false},
		{"no data", map[string]string{"visits": kpireport.CloudflareNoDataReason}, false},
		{"Solana not configured", map[string]string{"deposit_count": kpireport.SolanaNotConfiguredReason}, false},
		{"partial active data", map[string]string{"active_dau": "seen data is not available for day"}, false},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := hasRecoverableMissing(test.missing); got != test.want {
				t.Fatalf("hasRecoverableMissing() = %t, want %t", got, test.want)
			}
		})
	}
}

func TestCloudflareNoDataIsNotRecoverable(t *testing.T) {
	missing := map[string]string{"visits": kpireport.CloudflareNoDataReason}
	if hasRecoverableMissing(missing) {
		t.Fatal("Cloudflare no-data remained recoverable outside the seven-day restate window")
	}
}

func TestRunOnceContinuesAfterIndexerError(t *testing.T) {
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	var calls []string
	deps := Deps{
		LaunchDate: now.AddDate(0, 0, -1),
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		SyncWallets: func(context.Context) error {
			calls = append(calls, "wallets")
			return nil
		},
		IndexBaseTransfers: func(context.Context) error {
			calls = append(calls, "base")
			return errors.New("base RPC unavailable")
		},
		IndexSolanaTransfers: func(context.Context, time.Time, bool) error {
			calls = append(calls, "solana")
			return nil
		},
		LoadExisting: func(context.Context) (map[string]bool, error) {
			calls = append(calls, "existing")
			return map[string]bool{}, nil
		},
		ComputeDay: func(_ context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			calls = append(calls, "compute:"+day.Format(time.DateOnly))
			return kpireport.Row{Day: day.Format(time.DateOnly)}, map[string]string{
				"deposit_count": kpireport.CoverageReasonBaseTransferIndex + " is incomplete",
			}, nil
		},
		UpsertDay: func(_ context.Context, day time.Time, _ kpireport.Row, missing map[string]string, _ time.Time) error {
			calls = append(calls, "upsert:"+day.Format(time.DateOnly))
			if missing["base_indexer"] == "" {
				t.Error("base indexer failure was not recorded in the affected day")
			}
			return nil
		},
	}

	err := RunOnce(context.Background(), deps, now)
	if err == nil || !errors.Is(err, errBaseIndexer) {
		t.Fatalf("RunOnce() error = %v, want joined Base indexer error", err)
	}
	want := []string{"wallets", "base", "solana", "existing", "compute:2026-11-11", "upsert:2026-11-11"}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls = %v, want %v", calls, want)
	}
}

func TestFailedIndexerMarksDayWithCompleteCoverage(t *testing.T) {
	failures := map[string]string{
		"base_indexer":   "base indexer failed during reporter run",
		"solana_indexer": "solana indexer failed during reporter run",
		"wallet_sync":    "wallet sync failed during reporter run",
	}
	missing := addAffectedStepFailures(map[string]string{}, failures)
	if missing["base_indexer"] == "" || missing["solana_indexer"] == "" {
		t.Fatalf("missing = %v, want both indexer failures on a day with complete coverage", missing)
	}
	if _, ok := missing["wallet_sync"]; ok {
		t.Fatalf("missing = %v, wallet sync failure must need a wallet coverage reason", missing)
	}
	if !hasRecoverableMissing(missing) {
		t.Fatal("a day marked by a failed indexer must be recomputed after the restate window")
	}
}

func TestRunOnceTimesOutStepAndContinues(t *testing.T) {
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	var calls []string
	assertDeadline := func(ctx context.Context, step string) {
		t.Helper()
		if _, ok := ctx.Deadline(); !ok {
			t.Errorf("%s context has no deadline", step)
		}
	}
	deps := Deps{
		LaunchDate:  now.AddDate(0, 0, -1),
		StepTimeout: 20 * time.Millisecond,
		Logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		SyncWallets: func(ctx context.Context) error {
			calls = append(calls, "wallets")
			assertDeadline(ctx, "wallets")
			<-ctx.Done()
			return ctx.Err()
		},
		IndexBaseTransfers: func(ctx context.Context) error {
			calls = append(calls, "base")
			assertDeadline(ctx, "base")
			return nil
		},
		IndexSolanaTransfers: func(ctx context.Context, _ time.Time, _ bool) error {
			calls = append(calls, "solana")
			assertDeadline(ctx, "solana")
			return nil
		},
		LoadExisting: func(ctx context.Context) (map[string]bool, error) {
			calls = append(calls, "existing")
			assertDeadline(ctx, "existing")
			return nil, nil
		},
		ComputeDay: func(ctx context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			calls = append(calls, "compute")
			assertDeadline(ctx, "compute")
			return kpireport.Row{Day: day.Format(time.DateOnly)}, nil, nil
		},
		UpsertDay: func(ctx context.Context, _ time.Time, _ kpireport.Row, _ map[string]string, _ time.Time) error {
			calls = append(calls, "upsert")
			assertDeadline(ctx, "upsert")
			return nil
		},
	}

	err := RunOnce(context.Background(), deps, now)
	if err == nil || !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, errWalletSync) {
		t.Fatalf("RunOnce() error = %v, want wallet-sync deadline", err)
	}
	want := []string{"wallets", "base", "solana", "existing", "compute", "upsert"}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls = %v, want %v", calls, want)
	}
}

func TestPendingRecomputeUsesExactRequestedDays(t *testing.T) {
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	request := &models.KPIRecomputeRequest{
		ID:      uuid.New(),
		FromDay: time.Date(2026, time.October, 2, 0, 0, 0, 0, time.UTC),
		ToDay:   time.Date(2026, time.October, 4, 0, 0, 0, 0, time.UTC),
	}
	var calls []string
	var finishedError string
	var finishedAt time.Time
	deps := Deps{
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimRecompute: func(context.Context, time.Time) (*models.KPIRecomputeRequest, error) {
			return request, nil
		},
		FinishRecompute: func(_ context.Context, id uuid.UUID, at time.Time, runError string) error {
			if id != request.ID {
				t.Errorf("finished ID = %s, want %s", id, request.ID)
			}
			finishedAt = at
			finishedError = runError
			return nil
		},
		SyncWallets:          func(context.Context) error { calls = append(calls, "wallets"); return nil },
		IndexBaseTransfers:   func(context.Context) error { calls = append(calls, "base"); return nil },
		IndexSolanaTransfers: func(context.Context, time.Time, bool) error { calls = append(calls, "solana"); return nil },
		LoadExisting: func(context.Context) (map[string]bool, error) {
			t.Fatal("pending recompute loaded frozen days")
			return nil, nil
		},
		ComputeDay: func(_ context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			calls = append(calls, "compute:"+day.Format(time.DateOnly))
			return kpireport.Row{Day: day.Format(time.DateOnly)}, nil, nil
		},
		UpsertDay: func(_ context.Context, day time.Time, _ kpireport.Row, _ map[string]string, _ time.Time) error {
			calls = append(calls, "upsert:"+day.Format(time.DateOnly))
			return nil
		},
	}

	handled, err := RunPendingRecompute(context.Background(), deps, now)
	if err != nil || !handled {
		t.Fatalf("RunPendingRecompute() = %t, %v; want handled success", handled, err)
	}
	want := []string{
		"wallets", "base", "solana",
		"compute:2026-10-02", "upsert:2026-10-02",
		"compute:2026-10-03", "upsert:2026-10-03",
		"compute:2026-10-04", "upsert:2026-10-04",
	}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls = %v, want %v", calls, want)
	}
	if finishedError != "" {
		t.Fatalf("finished error = %q, want empty", finishedError)
	}
	if !finishedAt.Equal(now) {
		t.Fatalf("finished at = %s, want injected time %s", finishedAt, now)
	}
}

func TestOnlyAManualRecomputeForcesTheSolanaPoll(t *testing.T) {
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	type call struct {
		at    time.Time
		force bool
	}
	var calls []call
	deps := Deps{
		LaunchDate: now.AddDate(0, 0, -1),
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		IndexSolanaTransfers: func(_ context.Context, at time.Time, force bool) error {
			calls = append(calls, call{at, force})
			return nil
		},
		LoadExisting: func(context.Context) (map[string]bool, error) { return map[string]bool{}, nil },
		ComputeDay: func(_ context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			return kpireport.Row{Day: day.Format(time.DateOnly)}, nil, nil
		},
		UpsertDay: func(context.Context, time.Time, kpireport.Row, map[string]string, time.Time) error { return nil },
		ClaimRecompute: func(context.Context, time.Time) (*models.KPIRecomputeRequest, error) {
			return &models.KPIRecomputeRequest{ID: uuid.New(), FromDay: now.AddDate(0, 0, -1), ToDay: now.AddDate(0, 0, -1)}, nil
		},
		FinishRecompute: func(context.Context, uuid.UUID, time.Time, string) error { return nil },
	}

	if err := RunOnce(context.Background(), deps, now); err != nil {
		t.Fatal(err)
	}
	if _, err := RunPendingRecompute(context.Background(), deps, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	want := []call{{now, false}, {now.Add(time.Minute), true}}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("Solana indexer calls = %v, want %v", calls, want)
	}
}

func TestPendingRecomputeStoresOnlyGenericFailureSteps(t *testing.T) {
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	request := &models.KPIRecomputeRequest{ID: uuid.New(), FromDay: now.AddDate(0, 0, -2), ToDay: now.AddDate(0, 0, -1)}
	var finishedError string
	deps := Deps{
		Logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimRecompute: func(context.Context, time.Time) (*models.KPIRecomputeRequest, error) { return request, nil },
		FinishRecompute: func(_ context.Context, _ uuid.UUID, _ time.Time, runError string) error {
			finishedError = runError
			return nil
		},
		SyncWallets: func(context.Context) error { return nil },
		IndexBaseTransfers: func(context.Context) error {
			return &url.Error{Op: "Post", URL: "https://base.example/v2/SECRETKEY", Err: errors.New("base unavailable")}
		},
		IndexSolanaTransfers: func(context.Context, time.Time, bool) error { return nil },
		ComputeDay: func(_ context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			if day.Format(time.DateOnly) == request.ToDay.Format(time.DateOnly) {
				return kpireport.Row{}, nil, errors.New("query failed")
			}
			return kpireport.Row{Day: day.Format(time.DateOnly)}, nil, nil
		},
		UpsertDay: func(context.Context, time.Time, kpireport.Row, map[string]string, time.Time) error { return nil },
	}

	handled, err := RunPendingRecompute(context.Background(), deps, now)
	if !handled || err == nil {
		t.Fatalf("RunPendingRecompute() = %t, %v; want handled error", handled, err)
	}
	for _, part := range []string{"base transfer indexer", "daily KPI recompute"} {
		if !strings.Contains(finishedError, part) {
			t.Errorf("finished error %q does not contain %q", finishedError, part)
		}
	}
	for _, secret := range []string{"SECRETKEY", "base.example", "query failed"} {
		if strings.Contains(finishedError, secret) {
			t.Errorf("finished error %q contains private error text %q", finishedError, secret)
		}
	}
}

func TestRunLoopRestartsStaleRequestAtBoot(t *testing.T) {
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	started := now.Add(-time.Hour)
	request := &models.KPIRecomputeRequest{ID: uuid.New(), FromDay: now.AddDate(0, 0, -1), ToDay: now.AddDate(0, 0, -1), StartedAt: &started}
	ctx, cancel := context.WithCancel(context.Background())
	var claims atomic.Int32
	deps := Deps{
		LaunchDate: now.AddDate(0, 0, -1),
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimRecompute: func(context.Context, time.Time) (*models.KPIRecomputeRequest, error) {
			if claims.Add(1) == 1 {
				return request, nil
			}
			return nil, nil
		},
		FinishRecompute: func(context.Context, uuid.UUID, time.Time, string) error { cancel(); return nil },
		ComputeDay: func(_ context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			return kpireport.Row{Day: day.Format(time.DateOnly)}, nil, nil
		},
		UpsertDay: func(context.Context, time.Time, kpireport.Row, map[string]string, time.Time) error { return nil },
	}

	RunLoop(ctx, deps, time.Hour, time.Minute, func() time.Time { return now })
	if claims.Load() == 0 {
		t.Fatal("stale request was not claimed at boot")
	}
}

func TestRunLoopRunsRegularAfterBootRecompute(t *testing.T) {
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	request := &models.KPIRecomputeRequest{
		ID: uuid.New(), FromDay: now.AddDate(0, 0, -1), ToDay: now.AddDate(0, 0, -1),
	}
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	var regularRuns atomic.Int32
	deps := Deps{
		LaunchDate: now.AddDate(0, 0, -1),
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimRecompute: func(context.Context, time.Time) (*models.KPIRecomputeRequest, error) {
			return request, nil
		},
		FinishRecompute: func(context.Context, uuid.UUID, time.Time, string) error { return nil },
		LoadExisting: func(context.Context) (map[string]bool, error) {
			regularRuns.Add(1)
			cancel()
			return map[string]bool{}, nil
		},
		ComputeDay: func(_ context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			return kpireport.Row{Day: day.Format(time.DateOnly)}, nil, nil
		},
		UpsertDay: func(context.Context, time.Time, kpireport.Row, map[string]string, time.Time) error { return nil },
	}

	RunLoop(ctx, deps, time.Hour, time.Hour, func() time.Time { return now })
	if regularRuns.Load() != 1 {
		t.Fatalf("regular runs = %d, want 1 after the boot recompute", regularRuns.Load())
	}
}

func TestRunLoopRunsRegularAfterHourlyRecompute(t *testing.T) {
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	request := &models.KPIRecomputeRequest{
		ID: uuid.New(), FromDay: now.AddDate(0, 0, -1), ToDay: now.AddDate(0, 0, -1),
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	var claims atomic.Int32
	var regularRuns atomic.Int32
	deps := Deps{
		LaunchDate: now.AddDate(0, 0, -1),
		Logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimRecompute: func(context.Context, time.Time) (*models.KPIRecomputeRequest, error) {
			if claims.Add(1) == 2 {
				return request, nil
			}
			return nil, nil
		},
		FinishRecompute: func(context.Context, uuid.UUID, time.Time, string) error {
			cancel()
			return nil
		},
		LoadExisting: func(context.Context) (map[string]bool, error) {
			regularRuns.Add(1)
			return map[string]bool{}, nil
		},
		ComputeDay: func(_ context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			return kpireport.Row{Day: day.Format(time.DateOnly)}, nil, nil
		},
		UpsertDay: func(context.Context, time.Time, kpireport.Row, map[string]string, time.Time) error { return nil },
	}

	RunLoop(ctx, deps, time.Millisecond, time.Hour, func() time.Time { return now })
	if regularRuns.Load() != 2 {
		t.Fatalf("regular runs = %d, want boot and hourly runs", regularRuns.Load())
	}
}

func TestRunLoopNeverRunsConcurrently(t *testing.T) {
	now := time.Date(2026, time.November, 12, 3, 0, 0, 0, time.UTC)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var active atomic.Int32
	var maximum atomic.Int32
	var claims atomic.Int32
	var finishes atomic.Int32
	var mu sync.Mutex
	requests := make([]models.KPIRecomputeRequest, 4)
	for index := range requests {
		requests[index] = models.KPIRecomputeRequest{ID: uuid.New(), FromDay: now.AddDate(0, 0, -1), ToDay: now.AddDate(0, 0, -1)}
	}
	deps := Deps{
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		ClaimRecompute: func(context.Context, time.Time) (*models.KPIRecomputeRequest, error) {
			mu.Lock()
			defer mu.Unlock()
			index := int(claims.Add(1)) - 1
			if index >= len(requests) {
				return nil, nil
			}
			return &requests[index], nil
		},
		FinishRecompute: func(context.Context, uuid.UUID, time.Time, string) error {
			if finishes.Add(1) == int32(len(requests)) {
				cancel()
			}
			return nil
		},
		SyncWallets: func(context.Context) error {
			current := active.Add(1)
			for {
				seen := maximum.Load()
				if current <= seen || maximum.CompareAndSwap(seen, current) {
					break
				}
			}
			time.Sleep(5 * time.Millisecond)
			active.Add(-1)
			return nil
		},
		ComputeDay: func(_ context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			return kpireport.Row{Day: day.Format(time.DateOnly)}, nil, nil
		},
		UpsertDay: func(context.Context, time.Time, kpireport.Row, map[string]string, time.Time) error { return nil },
	}

	RunLoop(ctx, deps, time.Hour, time.Millisecond, func() time.Time { return now })
	if maximum.Load() != 1 {
		t.Fatalf("maximum concurrent runs = %d, want 1", maximum.Load())
	}
}

func TestBaseRPCClientTimesOutStalledRequest(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		time.Sleep(250 * time.Millisecond)
	}))
	defer server.Close()

	client, err := newBaseClient(server.URL, "0x0000000000000000000000000000000000000000", &http.Client{Timeout: 20 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	started := time.Now()
	_, err = client.EthClient.BlockNumber(context.Background())
	if err == nil {
		t.Fatal("BlockNumber() succeeded for a stalled RPC")
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("BlockNumber() took %s, want the HTTP timeout", elapsed)
	}
}

func TestComposeFilesRunReporter(t *testing.T) {
	repo := repositoryRoot(t)
	tests := []struct {
		path    string
		command any
		restart string
	}{
		{"dev/compose.yaml", []any{"bash", "/workspace/dev/entrypoints/run-logged.sh", "reporter", "go", "run", "./reporter"}, "unless-stopped"},
		{"deploy/test/compose.yaml", "/usr/local/bin/reporter", "unless-stopped"},
		{"deploy/prod/compose.yaml", "/usr/local/bin/reporter", "unless-stopped"},
	}
	for _, test := range tests {
		t.Run(test.path, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(repo, filepath.FromSlash(test.path)))
			if err != nil {
				t.Fatal(err)
			}
			var doc struct {
				Services map[string]struct {
					Command   any            `yaml:"command"`
					Restart   string         `yaml:"restart"`
					DependsOn map[string]any `yaml:"depends_on"`
				} `yaml:"services"`
			}
			if err := yaml.Unmarshal(raw, &doc); err != nil {
				t.Fatal(err)
			}
			service, ok := doc.Services["reporter"]
			if !ok {
				t.Fatal("reporter service is missing")
			}
			if !reflect.DeepEqual(service.Command, test.command) {
				t.Fatalf("reporter command = %#v, want %#v", service.Command, test.command)
			}
			if service.Restart != test.restart {
				t.Errorf("reporter restart = %q, want %q", service.Restart, test.restart)
			}
			if _, ok := service.DependsOn["fake-discord"]; ok {
				t.Error("reporter depends on fake-discord")
			}
		})
	}
}

func repositoryRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate test file")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", ".."))
}
