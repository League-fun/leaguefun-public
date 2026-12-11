package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

// createRPC is the Solana JSON-RPC a scheduled create sees. It can confirm,
// fail, or lose a sent transaction after its blockhash expires.
type createRPC struct {
	mu       sync.Mutex
	treasury uint64
	fail     bool
	sent     [][]byte
	// late: the cluster is past the blockhash and the create shows as
	// processed for this many status reads before it confirms.
	late           int
	expiredMissing bool
	statuses       int
}

func (c *createRPC) serve(w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var request struct {
		Method string            `json:"method"`
		Params []json.RawMessage `json:"params"`
	}
	_ = json.NewDecoder(r.Body).Decode(&request)
	var result any
	switch request.Method {
	case "getLatestBlockhash":
		result = map[string]any{"value": map[string]any{"blockhash": solanatx.Hash{1}.String(), "lastValidBlockHeight": 150}}
	case "getBlockHeight":
		result = 10
		if c.late > 0 || c.expiredMissing {
			result = 151
		}
	case "getMultipleAccounts":
		data := make([]byte, 165)
		binary.LittleEndian.PutUint64(data[tokenAmountOffset:], c.treasury)
		account := map[string]any{"owner": solanatx.TokenProgram.String(), "lamports": 1, "data": []string{base64.StdEncoding.EncodeToString(data), "base64"}}
		result = map[string]any{"context": map[string]any{"slot": 1}, "value": []any{account}}
	case "sendTransaction":
		var encoded string
		_ = json.Unmarshal(request.Params[0], &encoded)
		wire, _ := base64.StdEncoding.DecodeString(encoded)
		transaction, _ := solanatx.ParseTransaction(wire)
		if len(c.sent) == 0 || !bytes.Equal(c.sent[len(c.sent)-1], wire) {
			c.sent = append(c.sent, wire)
		}
		result = transaction.ID().String()
	case "getSignatureStatuses":
		var status any = map[string]any{"slot": 1, "confirmationStatus": "confirmed", "err": nil}
		c.statuses++
		if c.expiredMissing {
			status = nil
		} else if c.statuses <= c.late {
			status.(map[string]any)["confirmationStatus"] = "processed"
		}
		if c.fail {
			status.(map[string]any)["err"] = map[string]any{"InstructionError": []any{1, "Custom"}}
		}
		result = map[string]any{"value": []any{status}}
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": result})
}

// createStore holds the pending leagues and fire outcomes a scheduled create
// writes.
type createStore struct {
	store.Store
	pending  map[models.LeagueID]models.PendingLeague
	outcomes map[time.Time]string
}

func (s *createStore) League() store.LeagueRepo                     { return createLeagues{} }
func (s *createStore) PendingLeague() store.PendingLeagueRepo       { return createPending{s} }
func (s *createStore) ScheduledJobFire() store.ScheduledJobFireRepo { return createFires{s} }
func (s *createStore) Settlement() store.SettlementRepo             { panic("Settlement") }

type createLeagues struct{ store.LeagueRepo }

func (createLeagues) ExistsByName(context.Context, string) (bool, error) { return false, nil }

type createPending struct{ s *createStore }

func (r createPending) BindCreatorWallet(context.Context, models.LeagueID, string) (string, error) {
	panic("createPending: BindCreatorWallet not used")
}

func (r createPending) ExistsByName(context.Context, string) (bool, error) { return false, nil }
func (r createPending) Create(_ context.Context, row models.PendingLeague) (models.PendingLeague, error) {
	row.CreatedAt = time.Now()
	r.s.pending[row.ID] = row
	return row, nil
}
func (r createPending) Delete(_ context.Context, id models.LeagueID) error {
	delete(r.s.pending, id)
	return nil
}
func (r createPending) List(context.Context) ([]models.PendingLeague, error) {
	var rows []models.PendingLeague
	for _, row := range r.s.pending {
		rows = append(rows, row)
	}
	return rows, nil
}
func (r createPending) GetByID(context.Context, models.LeagueID) (models.PendingLeague, error) {
	panic("unused")
}
func (r createPending) GetByName(context.Context, string) (models.PendingLeague, error) {
	panic("unused")
}
func (r createPending) DeleteStaleBefore(context.Context, time.Time) (int64, error) { panic("unused") }
func (r createPending) MarkVoucherSigned(context.Context, models.LeagueID) (bool, error) {
	panic("unused")
}

type createFires struct{ s *createStore }

func (r createFires) SetOutcome(_ context.Context, _ uuid.UUID, fireAt time.Time, status, _ string, _, _ *uuid.UUID) error {
	r.s.outcomes[fireAt] = status
	return nil
}
func (r createFires) RecordFire(context.Context, models.ScheduledJobFire) error { panic("unused") }

type createHarness struct {
	chain     *solanaChain
	rpc       *createRPC
	store     *createStore
	authority ed25519.PrivateKey
	mint      plannedMint
}

func newCreateHarness(t *testing.T) *createHarness {
	t.Helper()
	id, err := chainidentity.DeploymentIDFromDomain(settlement.Hash{9})
	if err != nil {
		t.Fatal(err)
	}
	voucherKey := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{21}, 32))
	d := solanaprogram.Deployment{
		ID: id, Domain: [32]byte{9}, Program: solanatx.MustPublicKey("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut"),
		Config: solanaprogram.PublicKey{2}, PaymentMint: solanaprogram.PublicKey{3}, TokenProgram: solanatx.TokenProgram,
		TreasuryVault: solanaprogram.PublicKey{5}, FeeDestination: solanaprogram.PublicKey{6},
		VoucherSigner: solanatx.PublicKeyOf(voucherKey), ProtocolFeeBPS: 500, StartSlot: 1,
	}
	signer, err := solanavoucher.NewSigner(d, voucherKey)
	if err != nil {
		t.Fatal(err)
	}
	h := &createHarness{
		rpc:       &createRPC{},
		store:     &createStore{pending: map[models.LeagueID]models.PendingLeague{}, outcomes: map[time.Time]string{}},
		authority: ed25519.NewKeyFromSeed(bytes.Repeat([]byte{22}, 32)),
	}
	server := httptest.NewServer(http.HandlerFunc(h.rpc.serve))
	t.Cleanup(server.Close)
	rpc, err := solanatx.NewRPC(server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	h.chain = &solanaChain{deployment: d, rpc: rpc, store: h.store, signer: signer, authority: h.authority}
	job := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Solana Summer", DeploymentID: string(id), EntryFeeCents: 500, SponsorAmountCents: 5000,
		WinnerShareBps: 3000, PayoutAlphaBps: 6500, RoundDurationNs: int64(time.Hour),
	}
	fireAt := time.Now().Add(-time.Minute).UTC().Truncate(time.Second)
	h.mint = plannedMint{job: job, index: 1, fire: schedule.PlannedFire{
		FireAt: fireAt, EnrollmentStart: fireAt, EnrollmentEnd: fireAt.Add(12 * time.Hour),
		StartTime: fireAt.Add(12 * time.Hour), EndTime: fireAt.Add(84 * time.Hour),
	}}
	return h
}

func (h *createHarness) onlyPending(t *testing.T) models.PendingLeague {
	t.Helper()
	if len(h.store.pending) != 1 {
		t.Fatalf("pending leagues = %d, want 1", len(h.store.pending))
	}
	for _, row := range h.store.pending {
		return row
	}
	panic("unreachable")
}

// sentCreate checks the one sent transaction: signed, the voucher verification
// first, then the create_league the program expects for pending with seed.
func (h *createHarness) sentCreate(t *testing.T, pending models.PendingLeague, seed uint64) {
	t.Helper()
	if len(h.rpc.sent) != 1 {
		t.Fatalf("sent transactions = %d, want 1", len(h.rpc.sent))
	}
	transaction, err := solanatx.ParseTransaction(h.rpc.sent[0])
	if err != nil {
		t.Fatal(err)
	}
	if empty, err := transaction.Verify(); err != nil || len(empty) != 0 {
		t.Fatalf("create is not fully signed: %v %v", empty, err)
	}
	accounts, _ := transaction.Message.Accounts(nil)
	instructions := transaction.Message.Instructions
	if len(instructions) != 2 || accounts[instructions[0].ProgramIndex].Key != solanatx.Ed25519Program {
		t.Fatal("the create is not preceded by its voucher verification")
	}
	data := instructions[1].Data
	want := h.chain.deployment.CreateLeague(solanatx.PublicKeyOf(h.authority), solanaprogram.CreateArgs{
		UUID: [16]byte(pending.ID), EntryFee: 5_000_000, TreasurySeed: seed,
		SettlementEligibleAt: uint64(h.mint.fire.EnrollmentEnd.Unix()), ExpiresAt: binary.LittleEndian.Uint64(data[len(data)-8:]),
	})
	if !bytes.Equal(data, want.Data) {
		t.Fatal("the sent create_league does not carry the pending league's arguments")
	}
}

// A Solana schedule's league is created on its deployment with the schedule's
// sponsor amount as the treasury seed, and its fire stays claimed until the
// event reader promotes it.
func TestSolanaScheduledCreateSeedsFromTheTreasury(t *testing.T) {
	h := newCreateHarness(t)
	h.rpc.treasury = 100_000_000
	if err := h.chain.createTiers(context.Background(), h.store, []plannedMint{h.mint}); err != nil {
		t.Fatal(err)
	}
	pending := h.onlyPending(t)
	league := h.chain.deployment.League([16]byte(pending.ID))
	if pending.DeploymentID == nil || *pending.DeploymentID != string(h.chain.deployment.ID) || !bytes.Equal(pending.NativeLeagueReference, league[:]) ||
		pending.SettlementMode == nil || *pending.SettlementMode != models.SettlementModeMerkle {
		t.Fatal("pending league does not name its deployment, League address, and Merkle mode")
	}
	if pending.SponsorAmountUSDT != 5000 || pending.SponsorRequestedUSDT != 5000 || pending.SponsorSettledAt == nil {
		t.Fatalf("seed record = %d applied of %d requested", pending.SponsorAmountUSDT, pending.SponsorRequestedUSDT)
	}
	h.sentCreate(t, pending, 50_000_000)
	if status, settled := h.store.outcomes[h.mint.fire.FireAt]; settled {
		t.Fatalf("a sent create settled its fire as %s", status)
	}
}

// A treasury vault that cannot cover the seed creates the league unseeded and
// records what the schedule asked for, as Base does.
func TestSolanaScheduledCreateShortfallCreatesUnseededAndRecordsTheRequest(t *testing.T) {
	h := newCreateHarness(t)
	h.rpc.treasury = 49_999_999
	if err := h.chain.createTiers(context.Background(), h.store, []plannedMint{h.mint}); err != nil {
		t.Fatal(err)
	}
	pending := h.onlyPending(t)
	if pending.SponsorAmountUSDT != 0 || pending.SponsorRequestedUSDT != 5000 || pending.SponsorSettledAt != nil {
		t.Fatalf("seed record = %d applied of %d requested", pending.SponsorAmountUSDT, pending.SponsorRequestedUSDT)
	}
	h.sentCreate(t, pending, 0)
}

// A create that fails on chain fails the fire for the retry, and the pending
// league goes.
func TestSolanaScheduledCreateThatFailsOnChainFailsTheFire(t *testing.T) {
	h := newCreateHarness(t)
	h.rpc.fail = true
	if err := h.chain.createTiers(context.Background(), h.store, []plannedMint{h.mint}); err == nil {
		t.Fatal("a failed create reported success")
	}
	if len(h.store.pending) != 0 || h.store.outcomes[h.mint.fire.FireAt] != models.FireFailed {
		t.Fatalf("pending = %d, fire = %q", len(h.store.pending), h.store.outcomes[h.mint.fire.FireAt])
	}
}

// Each fire goes to its schedule's deployment. A deployment this scheduler does
// not create on fails the fire, even another EVM deployment: routing is per
// deployment, never per family.
func TestMintScheduledRoutesEachFireToItsDeployment(t *testing.T) {
	h := newCreateHarness(t)
	base := "evm-base"
	previous := baseDeploymentID
	baseDeploymentID = &base
	t.Cleanup(func() { baseDeploymentID = previous })

	retired, named, unknown := h.mint, h.mint, h.mint
	retired.job.DeploymentID, retired.fire.FireAt = "evm-retired", h.mint.fire.FireAt.Add(-time.Hour)
	named.job.DeploymentID, named.fire.FireAt = base, h.mint.fire.FireAt.Add(-2*time.Hour)
	unknown.job.DeploymentID, unknown.fire.FireAt = "unconfigured", h.mint.fire.FireAt.Add(-3*time.Hour)

	var toBase []plannedMint
	err := mintScheduled(context.Background(), h.store, func(_ context.Context, mints []plannedMint) error {
		toBase = append(toBase, mints...)
		return nil
	}, map[string]*solanaChain{string(h.chain.deployment.ID): h.chain}, []plannedMint{retired, named, unknown, h.mint})
	if err == nil {
		t.Fatal("an unconfigured deployment reported success")
	}
	if len(toBase) != 1 || toBase[0].job.DeploymentID != base {
		t.Fatalf("Base received %+v, want the one Base fire", toBase)
	}
	for _, m := range []plannedMint{retired, unknown} {
		if h.store.outcomes[m.fire.FireAt] != models.FireFailed {
			t.Fatalf("the fire on %s did not fail", m.job.DeploymentID)
		}
	}
	if len(h.rpc.sent) != 1 {
		t.Fatalf("Solana sent %d creates, want 1", len(h.rpc.sent))
	}
}

// A seed of a create the event reader has not promoted is not yet out of the
// finalized vault balance, so the next batch must not spend it again.
func TestSolanaScheduledCreateBudgetExcludesPendingSeeds(t *testing.T) {
	ctx := context.Background()
	h := newCreateHarness(t)
	h.rpc.treasury = 60_000_000
	if err := h.chain.createTiers(ctx, h.store, []plannedMint{h.mint}); err != nil {
		t.Fatal(err)
	}
	next := h.mint
	next.index = 2
	if got := h.chain.treasuryBudget(ctx, h.store, []plannedMint{next}); got.Uint64() != 10_000_000 {
		t.Fatalf("budget with one pending create = %d, want 10000000", got.Uint64())
	}
}

// A create that is processed when its blockhash expires is not a failed
// create: its pending league stays for the event reader to promote.
func TestSolanaScheduledCreateProcessedAtExpiryKeepsItsPendingLeague(t *testing.T) {
	h := newCreateHarness(t)
	h.rpc.late = 2
	if err := h.chain.createTiers(context.Background(), h.store, []plannedMint{h.mint}); err != nil {
		t.Fatal(err)
	}
	if len(h.store.pending) != 1 || h.store.outcomes[h.mint.fire.FireAt] == models.FireFailed {
		t.Fatalf("pending = %d, fire = %q", len(h.store.pending), h.store.outcomes[h.mint.fire.FireAt])
	}
}

// An unconfirmed expiry remains pending until finalized account absence lets
// expiry reconciliation fail the fire and release the create.
func TestSolanaScheduledCreateExpiredUnconfirmedKeepsItsPendingLeague(t *testing.T) {
	ctx := context.Background()
	h := newCreateHarness(t)
	h.rpc.expiredMissing = true
	if err := h.chain.createTiers(ctx, h.store, []plannedMint{h.mint}); err != nil {
		t.Fatal(err)
	}
	if len(h.store.pending) != 1 || h.store.outcomes[h.mint.fire.FireAt] == models.FireFailed {
		t.Fatalf("pending = %d, fire = %q", len(h.store.pending), h.store.outcomes[h.mint.fire.FireAt])
	}
	var pending []models.PendingLeague
	for _, row := range h.store.pending {
		pending = append(pending, row)
	}
	if err := h.chain.reconcileExpiredCreates(ctx, pending); err != nil {
		t.Fatal(err)
	}
	if len(h.store.pending) != 0 || h.store.outcomes[h.mint.fire.FireAt] != models.FireFailed {
		t.Fatalf("pending = %d, fire = %q", len(h.store.pending), h.store.outcomes[h.mint.fire.FireAt])
	}
}
