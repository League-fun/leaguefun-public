// Package settlementboot turns configuration into the deployments and loops the
// API and the scheduler run: deployment registration at boot, each Solana
// deployment and its voucher signer, and the isolated loop every chain worker
// runs in.
package settlementboot

import (
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
	"github.com/ethereum/go-ethereum/common"
)

type Registrar interface {
	RegisterChainDeployment(context.Context, chainidentity.Registration) error
}

// RegisterConfigured registers the Base deployment and every configured Solana
// deployment. It returns the Base deployment ID and the Solana deployments that
// registered. A Base failure is an error, so boot stops rather than attribute a
// league to a deployment the database records differently. A Solana failure, or
// a Solana entry the config dropped, disables that deployment only: it is
// reported as an incident and Base keeps booting.
func RegisterConfigured(
	ctx context.Context,
	registrar Registrar,
	chainID *big.Int,
	gatewayAddress string,
	settings config.Settlement,
) (chainidentity.DeploymentID, []config.SolanaDeployment, error) {
	if registrar == nil {
		return "", nil, fmt.Errorf("deployment registrar is nil")
	}
	if !common.IsHexAddress(gatewayAddress) {
		return "", nil, fmt.Errorf("gateway_contract_address %q is not an EVM address", gatewayAddress)
	}
	base, err := chainidentity.EVMRegistration(chainID, common.HexToAddress(gatewayAddress).Bytes())
	if err != nil {
		return "", nil, fmt.Errorf("Base deployment: %w", err)
	}
	if err := registrar.RegisterChainDeployment(ctx, base); err != nil {
		return "", nil, fmt.Errorf("register Base deployment %s: %w", base.Identity.ID, err)
	}
	for _, problem := range settings.SolanaProblems {
		ReportSolanaDisabled(problem.Key, errors.New(problem.Reason))
	}
	var active []config.SolanaDeployment
	for _, entry := range settings.Solana {
		registration, err := chainidentity.SolanaRegistration(entry.Key, entry.GenesisHash, entry.Program, entry.Config)
		if err == nil {
			err = registrar.RegisterChainDeployment(ctx, registration)
		}
		if err != nil {
			ReportSolanaDisabled(entry.Key, err)
			continue
		}
		active = append(active, entry)
	}
	return base.Identity.ID, active, nil
}

// ReportSolanaDisabled logs and reports one Solana deployment this process will
// not run.
func ReportSolanaDisabled(key string, cause error) {
	err := fmt.Errorf("Solana deployment %s is DISABLED: %w", key, cause)
	slog.Error(err.Error())
	errtrack.CaptureError(err)
}

// SolanaDeployment builds the program deployment of one config entry.
func SolanaDeployment(entry config.SolanaDeployment) (solanaprogram.Deployment, error) {
	registration, err := chainidentity.SolanaRegistration(entry.Key, entry.GenesisHash, entry.Program, entry.Config)
	if err != nil {
		return solanaprogram.Deployment{}, err
	}
	deployment := solanaprogram.Deployment{
		ID: registration.Identity.ID, Domain: [32]byte(registration.Identity.Domain),
		ProtocolFeeBPS: entry.ProtocolFeeBps, StartSlot: entry.StartSlot,
	}
	fields := []struct {
		label  string
		value  string
		target *solanaprogram.PublicKey
	}{
		{"program", entry.Program, &deployment.Program},
		{"config", entry.Config, &deployment.Config},
		{"payment_mint", entry.PaymentMint, &deployment.PaymentMint},
		{"token_program", entry.TokenProgram, &deployment.TokenProgram},
		{"treasury_vault", entry.TreasuryVault, &deployment.TreasuryVault},
		{"fee_destination", entry.FeeDestination, &deployment.FeeDestination},
		{"voucher_signer", entry.VoucherSigner, &deployment.VoucherSigner},
	}
	for _, field := range fields {
		if *field.target, err = solanatx.ParsePublicKey(field.value); err != nil {
			return solanaprogram.Deployment{}, fmt.Errorf("%s: %w", field.label, err)
		}
	}
	return deployment, deployment.Validate()
}

// failingAfter is the run of consecutive failures that reports an outage. An
// RPC endpoint resets connections routinely, and one retry answers that.
const failingAfter = 3

// reportFailing sends one event per outage. The fingerprint is the loop, so an
// error text that names a fresh TCP port does not open a new issue each time.
var reportFailing = func(ctx context.Context, loop string, failures int, err error) {
	errtrack.CaptureMessageWithFingerprint(ctx,
		fmt.Sprintf("settlement loop %s failed %d runs in a row: %v", loop, failures, err),
		[]string{"settlement-loop", loop}, map[string]string{"loop": loop})
}

// Loop timing for one chain worker. A failed run backs off exponentially up to
// MaxBackoff; a successful run returns to Interval.
type Loop struct {
	Name       string
	Interval   time.Duration
	MaxBackoff time.Duration
}

// Run calls work until ctx ends. A panic in work is reported and counted as a
// failure, so a defect in one chain's worker never stops another chain's loop.
// The loop checks ctx before each run: when the timer and ctx.Done are both
// ready, select picks either, so the select alone can start one more run.
func (l Loop) Run(ctx context.Context, work func(context.Context) error) {
	failures := 0
	for ctx.Err() == nil {
		var delay time.Duration
		err := l.runOnce(ctx, work)
		switch {
		case err == nil:
			failures, delay = 0, l.Interval
		case errors.Is(err, context.Canceled):
			return
		default:
			failures++
			delay = min(l.MaxBackoff, l.Interval<<min(failures, 16))
			slog.Warn("settlement loop run failed", "loop", l.Name, "consecutive_failures", failures,
				"retry_in", delay.String(), "err", err)
			if failures == failingAfter {
				reportFailing(ctx, l.Name, failures, err)
			}
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func (l Loop) runOnce(ctx context.Context, work func(context.Context) error) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			err = fmt.Errorf("panic: %v", recovered)
			errtrack.CaptureError(fmt.Errorf("settlement loop %s: %w", l.Name, err))
		}
	}()
	return work(ctx)
}

// ParseSolanaKey reads a Solana keypair secret and registers its canonical
// renderings for redaction, so a key given as a JSON array is also scrubbed when
// it prints as base58.
func ParseSolanaKey(label, value string) (ed25519.PrivateKey, error) {
	key, err := solanatx.ParsePrivateKey(value)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", label, err)
	}
	errtrack.RegisterSecrets(solanatx.EncodeBase58(key), solanatx.EncodeBase58(key.Seed()), hex.EncodeToString(key.Seed()))
	return key, nil
}

// SolanaVoucherSigners parses solana_voucher_signer_key and binds it to each
// active deployment whose current voucher signer it is. An empty key returns no
// signers. A deployment the key does not sign for is reported and left without a
// signer; Base and the other deployments are unaffected.
func SolanaVoucherSigners(settings config.Settlement, active []config.SolanaDeployment) map[string]*solanavoucher.Signer {
	if settings.SolanaVoucherSignerKey == "" || len(active) == 0 {
		return nil
	}
	key, err := ParseSolanaKey("solana_voucher_signer_key", settings.SolanaVoucherSignerKey)
	if err != nil {
		for _, entry := range active {
			ReportSolanaDisabled(entry.Key+" vouchers", err)
		}
		return nil
	}
	signers := make(map[string]*solanavoucher.Signer, len(active))
	for _, entry := range active {
		deployment, err := SolanaDeployment(entry)
		if err == nil {
			signers[entry.Key], err = solanavoucher.NewSigner(deployment, key)
		}
		if err != nil {
			delete(signers, entry.Key)
			ReportSolanaDisabled(entry.Key+" vouchers", err)
		}
	}
	return signers
}
