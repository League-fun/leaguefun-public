package main

// Boot probe: which LeagueCreated event does THIS box's Gateway emit?
//
// The backend decodes both the current 3-param event and the pre-upgrade
// 2-param one. Which one it actually meets is a property of the deployed
// implementation, and the answer differs per environment and changes on an
// upgrade nobody has to tell the scheduler about.
//
// Issue #156 is what this exists to prevent repeating: the receipt path decoded
// one shape, every deployment emitted the other, and the only symptom was an
// ERROR that recovered a second later. One line at boot names the shape the box
// will get, so the answer is in the log before an event arrives rather than
// inferred from a failure afterwards.
//
// The offline half of the same question is
// legacytopic_retirement_test.go, which fails the build when NO deployment
// emits the legacy event any more. This probe reports the box; that test
// retires the code.

import (
	"bytes"
	"context"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/common"
)

// erc1967ImplementationSlot is the storage slot a UUPS/ERC-1967 proxy keeps its
// implementation address in: keccak256("eip1967.proxy.implementation") - 1.
var erc1967ImplementationSlot = common.HexToHash("0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc")

// codeReader is the two read-only RPC methods the probe needs. *ethclient.Client
// satisfies it; the tests supply canned bytecode.
type codeReader interface {
	StorageAt(ctx context.Context, account common.Address, key common.Hash, blockNumber *big.Int) ([]byte, error)
	CodeAt(ctx context.Context, account common.Address, blockNumber *big.Int) ([]byte, error)
}

// leagueCreatedShape is which LeagueCreated topics the deployed implementation
// can emit, read from its runtime bytecode.
type leagueCreatedShape struct {
	// implementation is where the code was read from: the address in the
	// proxy's ERC-1967 slot, or the Gateway address itself when that slot is
	// empty (a local anvil deploy is not behind a proxy).
	implementation common.Address
	current        bool // emits LeagueCreated(uint256,address,uint256)
	legacy         bool // emits LeagueCreated(uint256,address)
}

// readLeagueCreatedShape reports which LeagueCreated events the Gateway at addr
// emits.
//
// solc embeds an event signature hash as a PUSH32 immediate, so the topic bytes
// appear verbatim in the runtime code and a byte scan answers the question with
// two read-only calls. PRESENCE is the strong signal: absence would also follow
// from a build that computed the hash instead of embedding it, which solc does
// not do for events. packages/contracts/script/ops/check-event-shape.sh runs the
// same scan against the deployment records.
func readLeagueCreatedShape(ctx context.Context, chain codeReader, addr common.Address) (leagueCreatedShape, error) {
	if err := ensureGatewayEventIDs(); err != nil {
		return leagueCreatedShape{}, err
	}

	slot, err := chain.StorageAt(ctx, addr, erc1967ImplementationSlot, nil)
	if err != nil {
		return leagueCreatedShape{}, fmt.Errorf("read implementation slot of %s: %w", addr.Hex(), err)
	}
	impl := common.BytesToAddress(slot)
	if impl == (common.Address{}) {
		impl = addr
	}

	code, err := chain.CodeAt(ctx, impl, nil)
	if err != nil {
		return leagueCreatedShape{}, fmt.Errorf("read code of %s: %w", impl.Hex(), err)
	}

	return leagueCreatedShape{
		implementation: impl,
		current:        bytes.Contains(code, evtLeagueCreated.Bytes()),
		legacy:         bytes.Contains(code, evtLeagueCreatedOld.Bytes()),
	}, nil
}

// logLeagueCreatedShape reports the shape once at boot. It never fails the
// process: this is a diagnostic, and every money ticker depends on the
// scheduler starting.
func logLeagueCreatedShape(ctx context.Context, chain codeReader, addr common.Address) {
	shape, err := readLeagueCreatedShape(ctx, chain, addr)
	if err != nil {
		// Info, not Error: enableErrorForwarding reports every Error-level
		// record to Sentry, and a flaky read at boot resolves itself. Filing an
		// issue for it would recreate the noise issue #156 removed. The message
		// carries no WARN prefix for the same reason — logtime.go ties that
		// prefix to logErrorf so an operator can filter on level.
		logf("could not read the LeagueCreated event shape of Gateway %s: %v — both decodes stay active\n", addr.Hex(), err)
		return
	}

	// Both known shapes report at Info. The local stack deploys this repo's own
	// source and therefore always emits the current event, so a warning on that
	// branch would fire at every local boot and mean nothing — the same
	// always-resolves-itself noise issue #156 is about. The retirement DECISION
	// belongs to legacytopic_retirement_test.go, which fails a build; this line
	// only reports which decode the box armed.
	switch {
	case shape.legacy:
		logf("Gateway %s (impl %s) emits the 2-param LeagueCreated — legacy receipt decode ARMED\n",
			addr.Hex(), shape.implementation.Hex())
	case shape.current:
		logf("Gateway %s (impl %s) emits the 3-param LeagueCreated only — the legacy decode is RETIREABLE on this chain. For a long-lived deployment, update eventShapes in its record under packages/contracts/deployments; legacytopic_retirement_test.go then names what to delete once every deployment has moved.\n",
			addr.Hex(), shape.implementation.Hex())
	default:
		logErrorf("WARN: Gateway %s (impl %s) carries NEITHER LeagueCreated topic in its runtime code — check the configured contract address; the indexer will see no league creations\n",
			addr.Hex(), shape.implementation.Hex())
	}
}
