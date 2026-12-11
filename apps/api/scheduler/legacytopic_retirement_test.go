package main

// The retirement guard for the legacy 2-param LeagueCreated event.
//
// The legacy decode carried a "DELETE ME once the chain sync cursor is
// permanently past the last block that can contain a legacy-topic
// LeagueCreated" note. That condition can never arrive while a deployed proxy
// still EMITS the event, so the note described a moment that does not exist and
// nothing ever failed to mark the code as dead (issue #156).
//
// This test states the real condition and enforces it: the legacy path lives
// exactly as long as one deployed Gateway still emits the legacy topic. The
// deployment records name the event signature each live implementation emits.
// When the last one moves to the 3-param event, this test fails and names what
// to delete.
//
// The records are a claim about a chain, so they can go stale. The claim is
// re-verified on-chain by packages/contracts/script/ops/check-event-shape.sh,
// which the scheduler also reports per box at boot (eventshape.go).

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"gopkg.in/yaml.v3"
)

// deploymentsDir holds one record per long-lived Gateway deployment, relative to
// this package (apps/api/scheduler).
const deploymentsDir = "../../../packages/contracts/deployments"

// deploymentRecord is the part of a deployment record this guard reads.
type deploymentRecord struct {
	Proxy string `json:"proxy"`
	// ChainID is a JSON number here and a string in the shipped YAML config, so
	// it is read as json.Number and compared as text.
	ChainID     json.Number       `json:"chainId"`
	EventShapes map[string]string `json:"eventShapes"`
}

// readDeploymentRecords reads every committed deployment record. It skips
// local.json, which DeployLocal.s.sol rewrites at every local boot from this
// repo's own source (so it always emits the current shape and is never
// committed), and the *.layout.json storage baselines, which describe storage
// rather than a deployment.
func readDeploymentRecords(t *testing.T) map[string]deploymentRecord {
	t.Helper()
	entries, err := os.ReadDir(deploymentsDir)
	if err != nil {
		t.Fatalf("read %s: %v", deploymentsDir, err)
	}
	out := make(map[string]deploymentRecord)
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".json") {
			continue
		}
		if name == "local.json" || strings.HasSuffix(name, ".layout.json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(deploymentsDir, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		var rec deploymentRecord
		if err := json.Unmarshal(raw, &rec); err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		out[name] = rec
	}
	if len(out) == 0 {
		t.Fatalf("no deployment records under %s — the retirement guard has nothing to read", deploymentsDir)
	}
	return out
}

// TestLegacyLeagueCreatedStillRequired fails when no deployed Gateway emits the
// legacy LeagueCreated any more. That failure is the instruction to delete the
// legacy path, and it is the only thing that makes the deletion happen.
func TestLegacyLeagueCreatedStillRequired(t *testing.T) {
	if err := ensureGatewayEventIDs(); err != nil {
		t.Fatalf("resolve gateway event ids: %v", err)
	}

	var legacy []string
	for name, rec := range readDeploymentRecords(t) {
		sig := rec.EventShapes["LeagueCreated"]
		if sig == "" {
			t.Fatalf("%s declares no eventShapes.LeagueCreated — record the event signature the live implementation emits, verified with script/ops/check-event-shape.sh", name)
		}
		switch topic := crypto.Keccak256Hash([]byte(sig)); topic {
		case evtLeagueCreated:
			// This deployment emits the current 3-param event.
		case evtLeagueCreatedOld:
			legacy = append(legacy, name)
		default:
			t.Fatalf("%s declares LeagueCreated as %q (topic %s), which is neither event the indexer decodes (%s current, %s legacy) — the indexer would skip every league this deployment creates",
				name, sig, topic.Hex(), evtLeagueCreated.Hex(), evtLeagueCreatedOld.Hex())
		}
	}

	if len(legacy) == 0 {
		t.Fatalf(`no deployment emits the legacy 2-param LeagueCreated any more, so the legacy path is dead code. DELETE, in this order:
  - scheduler/gatewaylogs.go:      legacyLeagueCreatedABI, parseLegacyLeagueCreated,
                                   evtLeagueCreatedOld, its entry in gatewayEventTopics,
                                   its case in parseGatewayLogs and in
                                   leagueCreatedFromReceipt
  - scheduler/sync.go:             the legacy-topic subscription channel and its case
  - scheduler/leaguecreated.go:    PATH 2, recoverPendingFromTxWithClient,
                                   recoverPendingByCreator
  - scheduler/eventshape.go:       the whole boot probe, and its config
  - apps/api/CLAUDE.md:            invariant 5
  - this test`)
	}
}

// TestDeploymentRecordsNameTheirProxy keeps the record set usable by the
// on-chain re-verification script, which resolves the implementation from the
// proxy address. A record with a shape but no proxy cannot be checked.
func TestDeploymentRecordsNameTheirProxy(t *testing.T) {
	for name, rec := range readDeploymentRecords(t) {
		if !common.IsHexAddress(rec.Proxy) {
			t.Errorf("%s has proxy %q, want a hex address — script/ops/check-event-shape.sh reads it to verify eventShapes on chain", name, rec.Proxy)
		}
	}
}

// deployConfigsGlob matches the shipped per-environment scheduler config,
// relative to this package.
const deployConfigsGlob = "../../../deploy/*/config.yaml"

// deployConfig is the part of a shipped environment config this guard reads.
type deployConfig struct {
	Contract struct {
		GatewayContractAddress string `yaml:"gateway_contract_address"`
		GatewayChainID         string `yaml:"gateway_chain_id"`
	} `yaml:"contract"`
}

// TestEveryDeployedGatewayHasARecord binds a shipped environment to the record
// that describes its Gateway.
//
// The retirement guard above reasons from the records. An environment whose
// configured Gateway has no record is invisible to it, and one whose record
// describes a different contract is worse than invisible: the guard would then
// answer for a contract nobody runs. Both are silent without this test.
func TestEveryDeployedGatewayHasARecord(t *testing.T) {
	configs, err := filepath.Glob(deployConfigsGlob)
	if err != nil {
		t.Fatalf("glob %s: %v", deployConfigsGlob, err)
	}
	if len(configs) == 0 {
		t.Fatalf("no environment configs matched %s — this guard has nothing to bind", deployConfigsGlob)
	}

	records := readDeploymentRecords(t)
	for _, path := range configs {
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		var cfg deployConfig
		if err := yaml.Unmarshal(raw, &cfg); err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		configured := cfg.Contract.GatewayContractAddress
		if configured == "" {
			t.Errorf("%s sets no contract.gateway_contract_address", path)
			continue
		}

		var matched bool
		for name, rec := range records {
			if !strings.EqualFold(rec.Proxy, configured) {
				continue
			}
			matched = true
			if want := cfg.Contract.GatewayChainID; want != "" && rec.ChainID.String() != want {
				t.Errorf("%s runs chain %s against %s, which records chain %s", path, want, name, rec.ChainID.String())
			}
		}
		if !matched {
			t.Errorf("%s points at Gateway %s, which no record under %s describes — add one (proxy, implementation, eventShapes) so the retirement guard can see this environment",
				path, configured, deploymentsDir)
		}
	}
}
