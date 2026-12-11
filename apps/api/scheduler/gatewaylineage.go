package main

import (
	"strings"

	"github.com/ethereum/go-ethereum/common"
)

// Gateway proxy lineage.
//
// The Gateway is a UUPS proxy, so an upgrade keeps its address. Swapping in a
// new proxy does not: the new proxy starts with empty storage, so every
// `_claimables[player]` accumulator reads zero while league_rewards keeps its
// still-correct unclaimed debt rows. Comparing those rows against the new
// accumulator is guaranteed to mismatch, so the reconcile has to know which
// proxy owns a row.
//
// Retired addresses are deployment history, not code, so each server declares
// them in config/config.yaml (contract.previous_gateway_addresses) and main()
// installs them here at boot. Empty is the default: every predicate below
// returns false or no-ops on an empty lineage.
//
// These are package vars, following ApplySchedulerTuning in constants.go, rather
// than a parameter threaded through syncBlockchainEvents and runReconciliation.
// main() installs config before any tick fires, and `go test` never calls
// main(), so a unit test gets the empty-lineage default unless it opts in.
var (
	// retiredGatewayAddresses is the retired proxy lineage in declaration order,
	// consumed by the batched eth_getLogs address filter.
	retiredGatewayAddresses []common.Address
	// retiredGatewayHexSet is the same set keyed by lowercase hex, for comparing
	// against league_rewards.gateway_address, which is stored lowercase.
	retiredGatewayHexSet map[string]struct{}
)

// ApplyGatewayLineage installs the retired-proxy lineage from
// contract.previous_gateway_addresses, already trimmed, lowercased and
// validated by pkg/config.normalizePreviousGatewayAddresses. main() calls it
// before routines() ticks and before the sync goroutine launches, because every
// consumer reads these vars at tick time.
//
// Passing nil or empty resets to the no-lineage default.
func ApplyGatewayLineage(previous []string) {
	if len(previous) == 0 {
		retiredGatewayAddresses = nil
		retiredGatewayHexSet = nil
		return
	}
	addrs := make([]common.Address, 0, len(previous))
	set := make(map[string]struct{}, len(previous))
	for _, raw := range previous {
		hex := strings.ToLower(strings.TrimSpace(raw))
		if hex == "" {
			continue
		}
		addrs = append(addrs, common.HexToAddress(hex))
		set[hex] = struct{}{}
	}
	if len(addrs) == 0 {
		retiredGatewayAddresses = nil
		retiredGatewayHexSet = nil
		return
	}
	retiredGatewayAddresses = addrs
	retiredGatewayHexSet = set
}

// haveRetiredGateways reports whether the operator declared any retired proxy.
// It is also the switch that makes a NULL league_rewards.gateway_address a
// stranded pre-swap row. cmd/migrate/post_migrate.sql stamps every NULL row on
// the configured Base deployment, so a NULL that remains belongs to an older
// one. With no lineage declared, a NULL stays comparable against chain.
func haveRetiredGateways() bool { return len(retiredGatewayAddresses) > 0 }

// isRetiredGateway reports whether a log's emitting address is a declared
// retired proxy. Always false when no lineage is configured.
func isRetiredGateway(addr common.Address) bool {
	if len(retiredGatewayHexSet) == 0 {
		return false
	}
	_, ok := retiredGatewayHexSet[strings.ToLower(addr.Hex())]
	return ok
}

// isRetiredGatewayHex is isRetiredGateway for a stored hex string such as
// league_rewards.gateway_address. Case-insensitive, so a row written by a
// non-normalizing path still classifies correctly.
func isRetiredGatewayHex(hex string) bool {
	if len(retiredGatewayHexSet) == 0 {
		return false
	}
	_, ok := retiredGatewayHexSet[strings.ToLower(strings.TrimSpace(hex))]
	return ok
}

// retiredGatewayLabel renders the lineage for a log line ("none" when empty).
func retiredGatewayLabel() string {
	if len(retiredGatewayAddresses) == 0 {
		return "none"
	}
	parts := make([]string, 0, len(retiredGatewayAddresses))
	for _, a := range retiredGatewayAddresses {
		parts = append(parts, a.Hex())
	}
	return strings.Join(parts, ",")
}
