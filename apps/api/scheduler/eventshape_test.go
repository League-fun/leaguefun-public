package main

// Tests for the boot probe that reports which LeagueCreated event the deployed
// Gateway emits (eventshape.go, issue #156).

import (
	"context"
	"errors"
	"log/slog"
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

// requireGatewayEventIDs resolves the topic hashes before a test reads them.
//
// evtLeagueCreated and evtLeagueCreatedOld are zero until ensureGatewayEventIDs
// runs, and every fixture here embeds them in bytecode BEFORE calling the code
// under test. Without this the fixture holds a zero hash, the probe reports
// NEITHER, and the test fails when run alone while the full package passes on
// whatever earlier test happened to resolve them.
func requireGatewayEventIDs(t *testing.T) {
	t.Helper()
	if err := ensureGatewayEventIDs(); err != nil {
		t.Fatalf("resolve gateway event ids: %v", err)
	}
}

// fakeCodeReader serves canned ERC-1967 slot values and runtime bytecode.
type fakeCodeReader struct {
	storage map[common.Address]common.Hash
	code    map[common.Address][]byte
	err     error
}

func (f *fakeCodeReader) StorageAt(_ context.Context, addr common.Address, _ common.Hash, _ *big.Int) ([]byte, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.storage[addr].Bytes(), nil
}

func (f *fakeCodeReader) CodeAt(_ context.Context, addr common.Address, _ *big.Int) ([]byte, error) {
	if f.err != nil {
		return nil, f.err
	}
	return f.code[addr], nil
}

var (
	testProxyAddr = common.HexToAddress("0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7")
	testImplAddr  = common.HexToAddress("0x34BdBCD9Fd8d865c3AFBF81d1056f3314A2888a2")
)

// runtimeCodeEmitting builds bytecode that carries each topic as a PUSH32
// immediate, which is how solc embeds an event signature hash.
func runtimeCodeEmitting(topics ...common.Hash) []byte {
	code := []byte{0x60, 0x80, 0x60, 0x40}
	for _, t := range topics {
		code = append(code, 0x7f) // PUSH32
		code = append(code, t.Bytes()...)
	}
	return code
}

// proxyReader wires the ERC-1967 slot of testProxyAddr to testImplAddr and gives
// the implementation the supplied bytecode.
func proxyReader(t *testing.T, implCode []byte) *fakeCodeReader {
	t.Helper()
	return &fakeCodeReader{
		storage: map[common.Address]common.Hash{testProxyAddr: common.BytesToHash(testImplAddr.Bytes())},
		code:    map[common.Address][]byte{testImplAddr: implCode},
	}
}

func TestReadLeagueCreatedShape_ReportsALegacyImplementation(t *testing.T) {
	requireGatewayEventIDs(t)
	shape, err := readLeagueCreatedShape(context.Background(), proxyReader(t, runtimeCodeEmitting(evtLeagueCreatedOld)), testProxyAddr)
	if err != nil {
		t.Fatalf("readLeagueCreatedShape: %v", err)
	}
	if shape.implementation != testImplAddr {
		t.Errorf("implementation = %s; want %s (the ERC-1967 slot of the proxy)", shape.implementation, testImplAddr)
	}
	if !shape.legacy || shape.current {
		t.Errorf("shape = %+v; want legacy only", shape)
	}
}

func TestReadLeagueCreatedShape_ReportsACurrentImplementation(t *testing.T) {
	requireGatewayEventIDs(t)
	shape, err := readLeagueCreatedShape(context.Background(), proxyReader(t, runtimeCodeEmitting(evtLeagueCreated)), testProxyAddr)
	if err != nil {
		t.Fatalf("readLeagueCreatedShape: %v", err)
	}
	if shape.legacy || !shape.current {
		t.Errorf("shape = %+v; want current only", shape)
	}
}

// A local anvil deploy is not behind a proxy, so its ERC-1967 slot is empty and
// the Gateway address itself holds the code.
func TestReadLeagueCreatedShape_FallsBackToTheAddressItselfWhenNotAProxy(t *testing.T) {
	requireGatewayEventIDs(t)
	reader := &fakeCodeReader{code: map[common.Address][]byte{testProxyAddr: runtimeCodeEmitting(evtLeagueCreated)}}

	shape, err := readLeagueCreatedShape(context.Background(), reader, testProxyAddr)
	if err != nil {
		t.Fatalf("readLeagueCreatedShape: %v", err)
	}
	if shape.implementation != testProxyAddr {
		t.Errorf("implementation = %s; want the gateway address %s", shape.implementation, testProxyAddr)
	}
	if !shape.current {
		t.Errorf("shape = %+v; want the current event", shape)
	}
}

func TestLogLeagueCreatedShape_ArmsOnALegacyImplementation(t *testing.T) {
	requireGatewayEventIDs(t)
	logs := captureSchedulerLogs(t)
	logLeagueCreatedShape(context.Background(), proxyReader(t, runtimeCodeEmitting(evtLeagueCreatedOld)), testProxyAddr)

	if !loggedMessage(logs(), "legacy receipt decode ARMED") {
		t.Errorf("want the ARMED line; got %v", logs())
	}
}

func TestLogLeagueCreatedShape_ReportsTheLegacyPathRetireable(t *testing.T) {
	requireGatewayEventIDs(t)
	logs := captureSchedulerLogs(t)
	logLeagueCreatedShape(context.Background(), proxyReader(t, runtimeCodeEmitting(evtLeagueCreated)), testProxyAddr)

	if !loggedMessage(logs(), "RETIREABLE") {
		t.Errorf("want the RETIREABLE line; got %v", logs())
	}
}

// The probe is a diagnostic. An RPC failure must never stop the scheduler from
// booting, because every money ticker depends on it.
//
// It must not report to Sentry either. enableErrorForwarding sends every
// Error-level record, so a flaky StorageAt at boot would file an issue for a
// condition that resolves itself — the noise issue #156 is about.
func TestLogLeagueCreatedShape_SurvivesAnRPCFailure(t *testing.T) {
	logs := captureSchedulerLogs(t)
	logLeagueCreatedShape(context.Background(), &fakeCodeReader{err: errors.New("dial tcp: connection refused")}, testProxyAddr)

	if !loggedMessage(logs(), "could not read") {
		t.Errorf("want the probe to report the failure and continue; got %v", logs())
	}
	assertLevel(t, logs(), "could not read the LeagueCreated event shape", slog.LevelInfo)
}

// A Gateway whose code carries neither topic is a real misconfiguration: the
// indexer will see no league creations. That one stays at Error, so it reaches
// Sentry and an operator's level filter.
func TestLogLeagueCreatedShape_WarnsWhenNeitherTopicIsPresent(t *testing.T) {
	requireGatewayEventIDs(t)
	logs := captureSchedulerLogs(t)
	logLeagueCreatedShape(context.Background(), proxyReader(t, runtimeCodeEmitting()), testProxyAddr)

	assertLevel(t, logs(), "WARN: Gateway", slog.LevelError)
}
