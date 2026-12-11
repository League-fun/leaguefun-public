package settlementboot

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math/big"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

type recordingRegistrar struct {
	registered []chainidentity.Registration
	failKey    string
}

func (r *recordingRegistrar) RegisterChainDeployment(_ context.Context, registration chainidentity.Registration) error {
	if registration.RegistryKey == r.failKey {
		return chainidentity.ErrRegistrationConflict
	}
	r.registered = append(r.registered, registration)
	return nil
}

func solanaKey(t *testing.T, last byte) string {
	t.Helper()
	address, err := chainidentity.ParseNativeAddress(chainidentity.FamilySolana, append(make([]byte, 31), last))
	if err != nil {
		t.Fatal(err)
	}
	return address.String()
}

func solanaEntry(t *testing.T) config.SolanaDeployment {
	t.Helper()
	return config.SolanaDeployment{
		Key: "local-solana", GenesisHash: solanaKey(t, 1), Program: solanaKey(t, 2), Config: solanaKey(t, 3),
		PaymentMint: solanaKey(t, 4), TokenProgram: solanaKey(t, 5), TreasuryVault: solanaKey(t, 6),
		FeeDestination: solanaKey(t, 7), VoucherSigner: solanaKey(t, 8), ProtocolFeeBps: 500, StartSlot: 10,
	}
}

func TestRegisterConfiguredRegistersBaseThenEachSolanaDeployment(t *testing.T) {
	registrar := &recordingRegistrar{}
	entry := solanaEntry(t)
	settings := config.Settlement{Solana: []config.SolanaDeployment{entry}}
	id, active, err := RegisterConfigured(t.Context(), registrar, big.NewInt(31337), "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0", settings)
	if err != nil {
		t.Fatal(err)
	}
	if len(registrar.registered) != 2 || registrar.registered[0].Identity.ID != id || len(active) != 1 ||
		registrar.registered[1].Identity.Family != chainidentity.FamilySolana {
		t.Fatalf("registered = %+v, active %d", registrar.registered, len(active))
	}
	if id != "lfd1_a315a38eef516559ab7e4d28f3bb9bcbc79d16d0b15e38f837bf1fb88c353b96" {
		t.Fatalf("local Base deployment ID = %s", id)
	}
	if _, _, err := RegisterConfigured(t.Context(), registrar, big.NewInt(31337), "not-an-address", settings); err == nil {
		t.Fatal("an invalid gateway address was registered")
	}
}

// A Solana conflict or a malformed Solana entry disables that deployment only.
func TestRegisterConfiguredKeepsBaseBootingOnASolanaProblem(t *testing.T) {
	registrar := &recordingRegistrar{failKey: "local-solana"}
	broken := solanaEntry(t)
	broken.Key, broken.Program = "broken", "not-base58-0OIl"
	settings := config.Settlement{
		Solana:         []config.SolanaDeployment{solanaEntry(t), broken},
		SolanaProblems: []config.SolanaProblem{{Key: "settlement.solana[2]", Reason: "the key is empty or duplicated"}},
	}
	id, active, err := RegisterConfigured(t.Context(), registrar, big.NewInt(31337), "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0", settings)
	if err != nil || id == "" || len(active) != 0 || len(registrar.registered) != 1 {
		t.Fatalf("Base id %s, active %d, registered %d, err %v", id, len(active), len(registrar.registered), err)
	}
	registrar = &recordingRegistrar{failKey: "evm-31337-a51c1fc2f0d1a1b8494ed1fe312d7c3a78ed91c0"}
	if _, _, err := RegisterConfigured(t.Context(), registrar, big.NewInt(31337), "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0", settings); !errors.Is(err, chainidentity.ErrRegistrationConflict) {
		t.Fatalf("a Base conflict did not stop the boot: %v", err)
	}
}

func TestSolanaDeploymentMatchesItsRegistration(t *testing.T) {
	entry := solanaEntry(t)
	deployment, err := SolanaDeployment(entry)
	if err != nil {
		t.Fatal(err)
	}
	registration, err := chainidentity.SolanaRegistration(entry.Key, entry.GenesisHash, entry.Program, entry.Config)
	if err != nil {
		t.Fatal(err)
	}
	if deployment.ID != registration.Identity.ID || deployment.Domain != [32]byte(registration.Identity.Domain) || deployment.StartSlot != 10 {
		t.Fatalf("deployment = %+v", deployment)
	}
	entry.TreasuryVault = "0x01"
	if _, err := SolanaDeployment(entry); err == nil {
		t.Fatal("a non-base58 address was accepted")
	}
}

func TestLoopSurvivesPanicsAndBacksOff(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var runs atomic.Int32
	done := make(chan struct{})
	go func() {
		defer close(done)
		Loop{Name: "test", Interval: time.Millisecond, MaxBackoff: 4 * time.Millisecond}.Run(ctx, func(context.Context) error {
			switch runs.Add(1) {
			case 1:
				panic("chain worker defect")
			case 2:
				return errors.New("rpc unavailable")
			case 4:
				cancel()
			}
			return nil
		})
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("loop did not stop after its context ended")
	}
	if runs.Load() < 4 {
		t.Fatalf("loop ran %d times after a panic and an error", runs.Load())
	}
}

func TestLoopDoesNotRunAfterItsContextEnds(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	Loop{Name: "test", Interval: time.Microsecond, MaxBackoff: time.Microsecond}.Run(ctx, func(context.Context) error {
		t.Error("work ran after the context ended")
		return nil
	})
}

func TestLoopReportsOnceAfterThreeFailuresInARow(t *testing.T) {
	var reports []int
	original := reportFailing
	reportFailing = func(_ context.Context, loop string, failures int, _ error) {
		if loop != "test" {
			t.Errorf("reported loop %q", loop)
		}
		reports = append(reports, failures)
	}
	defer func() { reportFailing = original }()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	// Two failures and a success is a transient reset; five failures is an outage.
	outcomes := []bool{false, false, true, false, false, false, false, false, true}
	runs := 0
	Loop{Name: "test", Interval: time.Microsecond, MaxBackoff: time.Microsecond}.Run(ctx, func(context.Context) error {
		ok := outcomes[runs]
		runs++
		if runs == len(outcomes) {
			cancel()
		}
		if ok {
			return nil
		}
		return errors.New("read tcp 172.18.0.5:51168: connection reset by peer")
	})
	if len(reports) != 1 || reports[0] != failingAfter {
		t.Fatalf("reports = %v, want one at %d consecutive failures", reports, failingAfter)
	}
}

func TestParseSolanaKeyRegistersEveryRenderingForRedaction(t *testing.T) {
	private := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{42}, 32))
	numbers := make([]int, len(private))
	for i, value := range private {
		numbers[i] = int(value)
	}
	text, _ := json.Marshal(numbers)
	key, err := ParseSolanaKey("solana_settlement_authority_key", string(text))
	if err != nil || !bytes.Equal(key, private) {
		t.Fatalf("parse = %v", err)
	}
	for _, rendering := range []string{solanatx.EncodeBase58(private), solanatx.EncodeBase58(private.Seed()), hex.EncodeToString(private.Seed())} {
		if strings.Contains(errtrack.ScrubString("key "+rendering), rendering) {
			t.Fatalf("rendering %s is not redacted", rendering)
		}
	}
	if _, err = ParseSolanaKey("solana_settlement_authority_key", "not-a-key"); err == nil || strings.Contains(err.Error(), "not-a-key") {
		t.Fatalf("malformed key error = %v", err)
	}
}

func TestSolanaVoucherSignersBindOnlyTheDeploymentsTheKeySignsFor(t *testing.T) {
	private := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{77}, 32))
	matching := solanaEntry(t)
	matching.VoucherSigner = solanatx.PublicKeyOf(private).String()
	other := solanaEntry(t)
	other.Key = "other-solana"
	settings := config.Settlement{SolanaVoucherSignerKey: solanatx.EncodeBase58(private)}
	signers := SolanaVoucherSigners(settings, []config.SolanaDeployment{matching, other})
	if len(signers) != 1 || signers[matching.Key] == nil {
		t.Fatalf("signers = %v", signers)
	}
	if SolanaVoucherSigners(config.Settlement{}, []config.SolanaDeployment{matching}) != nil {
		t.Fatal("an empty key produced signers")
	}
	settings.SolanaVoucherSignerKey = "not-a-key"
	if len(SolanaVoucherSigners(settings, []config.SolanaDeployment{matching})) != 0 {
		t.Fatal("a malformed key produced signers")
	}
}
