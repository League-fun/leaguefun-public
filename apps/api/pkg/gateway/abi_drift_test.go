package gateway

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/crypto"
)

// gateway.abi is hand-maintained: nothing in the build regenerates it from the
// Solidity source, and abigen happily produces bindings for whatever it says.
// So when the contract changed LeagueCreated from 2 params to 3, the checked-in
// ABI kept declaring the old shape, the indexer kept computing the old topic[0],
// and every league creation stopped being seen — silently, because a topic that
// matches nothing looks exactly like a chain with no activity.
//
// These two tests close that hole from both ends:
//
//   - TestGatewayABIMatchesContractArtifact compares the whole file against the
//     compiled contract. Authoritative, but needs a Foundry build present, so it
//     skips when the artifact is absent (a fresh clone, or CI, where out/ is
//     gitignored).
//   - TestLeagueCreatedTopicIsPinned needs nothing but the checked-in file, so it
//     runs everywhere including CI. It pins the exact bytes the indexer depends
//     on, so an ABI edit that changes them has to be deliberate.

// gatewayArtifactPath is the Foundry artifact for packages/contracts'
// Gateway.sol, relative to this package (apps/api/pkg/gateway).
const gatewayArtifactPath = "../../../../packages/contracts/out/Gateway.sol/Gateway.json"

// legacyGatewayArtifactPath is built from the immutable Base mainnet source
// fixture.
const legacyGatewayArtifactPath = "../../../../packages/contracts/out/LegacyGateway.sol/Gateway.json"

// updateEnv, when set, makes TestGatewayABIMatchesContractArtifact rewrite
// gateway.abi from the artifact instead of failing — the golden-file idiom.
const updateEnv = "UPDATE_GATEWAY_ABI"

// abiTypeRank orders the ABI array the way gateway.abi is written: constructor,
// then errors, events and functions, alphabetically by name within each group.
var abiTypeRank = map[string]int{
	"constructor": 0,
	"receive":     1,
	"fallback":    2,
	"error":       3,
	"event":       4,
	"function":    5,
}

// canonicalABI renders an ABI array in gateway.abi's exact on-disk form: sorted
// by (type group, name), compact, with every object's keys sorted and no
// trailing newline. encoding/json already emits map keys sorted, so the only
// deliberate choices here are the element order and disabling HTML escaping
// (which would otherwise mangle nothing in practice, but would make the output
// depend on Go's escaping rules rather than the JSON itself).
func canonicalABI(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber() // never round-trip a number through float64
	var entries []map[string]any
	if err := dec.Decode(&entries); err != nil {
		return nil, err
	}
	sort.SliceStable(entries, func(i, j int) bool {
		ti, _ := entries[i]["type"].(string)
		tj, _ := entries[j]["type"].(string)
		ri, okI := abiTypeRank[ti]
		if !okI {
			ri = 9
		}
		rj, okJ := abiTypeRank[tj]
		if !okJ {
			rj = 9
		}
		if ri != rj {
			return ri < rj
		}
		ni, _ := entries[i]["name"].(string)
		nj, _ := entries[j]["name"].(string)
		return ni < nj
	})
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(entries); err != nil {
		return nil, err
	}
	return bytes.TrimRight(buf.Bytes(), "\n"), nil
}

// canonicalBindingABI normalizes the whitespace that abigen removes from
// internalType metadata. Wire types, names, indexes, outputs, and mutability
// remain part of the comparison.
func canonicalBindingABI(raw []byte) ([]byte, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var entries []map[string]any
	if err := dec.Decode(&entries); err != nil {
		return nil, err
	}
	for _, entry := range entries {
		normalizeInternalTypeWhitespace(entry)
	}
	normalized, err := json.Marshal(entries)
	if err != nil {
		return nil, err
	}
	return canonicalABI(normalized)
}

func normalizeInternalTypeWhitespace(value any) {
	switch typed := value.(type) {
	case map[string]any:
		for key, child := range typed {
			if key == "internalType" {
				if name, ok := child.(string); ok {
					typed[key] = strings.Join(strings.Fields(name), "")
				}
				continue
			}
			normalizeInternalTypeWhitespace(child)
		}
	case []any:
		for _, child := range typed {
			normalizeInternalTypeWhitespace(child)
		}
	}
}

// TestGatewayABIMatchesContractArtifact fails when the checked-in gateway.abi
// has drifted from the compiled Gateway contract — drift that leaves the
// indexer blind to LeagueCreated.
//
// Skips when the Foundry artifact is absent, which keeps `go test ./...`
// hermetic on a fresh clone. To make it run (and to fix a failure):
//
//	cd packages/contracts && forge build
//	cd apps/api && UPDATE_GATEWAY_ABI=1 go test ./pkg/gateway -run ABIMatches
//	go generate ./pkg/gateway    # regenerate the abigen bindings
func TestGatewayABIMatchesContractArtifact(t *testing.T) {
	artifact, err := os.ReadFile(gatewayArtifactPath)
	if err != nil {
		if os.IsNotExist(err) {
			t.Skipf("Foundry artifact not built (%s) — run `forge build` in packages/contracts to enable this check", gatewayArtifactPath)
		}
		t.Fatalf("read Gateway artifact: %v", err)
	}

	var parsed struct {
		ABI json.RawMessage `json:"abi"`
	}
	if err := json.Unmarshal(artifact, &parsed); err != nil {
		t.Fatalf("parse Gateway artifact: %v", err)
	}
	if len(parsed.ABI) == 0 {
		t.Fatalf("Gateway artifact has no `abi` key — is %s a Foundry artifact?", gatewayArtifactPath)
	}

	want, err := canonicalABI(parsed.ABI)
	if err != nil {
		t.Fatalf("canonicalize artifact ABI: %v", err)
	}

	const abiFile = "gateway.abi"
	if os.Getenv(updateEnv) != "" {
		if err := os.WriteFile(abiFile, want, 0o644); err != nil {
			t.Fatalf("write %s: %v", abiFile, err)
		}
		t.Logf("%s rewritten from %s — now run `go generate ./pkg/gateway`", abiFile, filepath.Clean(gatewayArtifactPath))
		return
	}

	got, err := os.ReadFile(abiFile)
	if err != nil {
		t.Fatalf("read %s: %v", abiFile, err)
	}
	if bytes.Equal(got, want) {
		return
	}

	// Report the drift entry-by-entry rather than diffing 20KB of one-line JSON.
	t.Errorf("%s has drifted from the compiled Gateway contract.\nFix: cd packages/contracts && forge build; cd apps/api && %s=1 go test ./pkg/gateway -run ABIMatches && go generate ./pkg/gateway", abiFile, updateEnv)
	for _, line := range abiEntryDiff(got, want) {
		t.Errorf("  %s", line)
	}
}

// TestGatewayABIMatchesGeneratedBindings keeps the ignored abigen output in
// step with the reviewed file during local and continuous integration checks.
func TestGatewayABIMatchesGeneratedBindings(t *testing.T) {
	onDisk, err := os.ReadFile("gateway.abi")
	if err != nil {
		t.Fatalf("read gateway.abi: %v", err)
	}
	want, err := canonicalBindingABI(onDisk)
	if err != nil {
		t.Fatalf("canonicalize gateway.abi: %v", err)
	}
	got, err := canonicalBindingABI([]byte(GatewayMetaData.ABI))
	if err != nil {
		t.Fatalf("canonicalize generated Gateway ABI: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Error("generated Gateway binding has drifted from gateway.abi; run `go generate ./pkg/gateway`")
		for _, line := range abiEntryDiff(got, want) {
			t.Errorf("  %s", line)
		}
	}
}

func TestBindingABISemanticsIgnoreOnlyInternalTypeWhitespace(t *testing.T) {
	raw, err := os.ReadFile("gateway.abi")
	if err != nil {
		t.Fatalf("read gateway.abi: %v", err)
	}
	want, err := canonicalBindingABI(raw)
	if err != nil {
		t.Fatalf("canonicalize gateway.abi: %v", err)
	}

	spaceNeedle := []byte(`"internalType":"struct IGateway.`)
	spaceReplacement := []byte(`"internalType":"structIGateway.`)
	withoutSpace := bytes.Replace(raw, spaceNeedle, spaceReplacement, 1)
	if bytes.Equal(raw, withoutSpace) {
		t.Fatal("test fixture has no spaced struct internalType")
	}
	got, err := canonicalBindingABI(withoutSpace)
	if err != nil {
		t.Fatalf("canonicalize abigen-formatted ABI: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("internalType whitespace changed binding semantics")
	}

	typeNeedle := []byte(`"internalType":"uint64","name":"settlementEligibleAt","type":"uint64"`)
	typeReplacement := []byte(`"internalType":"bytes32","name":"settlementEligibleAt","type":"bytes32"`)
	mutated := bytes.Replace(raw, typeNeedle, typeReplacement, 1)
	if bytes.Equal(raw, mutated) {
		t.Fatal("test fixture has no settlementEligibleAt uint64 wire type")
	}
	got, err = canonicalBindingABI(mutated)
	if err != nil {
		t.Fatalf("canonicalize type-mutated ABI: %v", err)
	}
	if bytes.Equal(got, want) {
		t.Fatal("wire-type mutation passed binding semantic comparison")
	}
}

// abiEntryDiff lists the entries present in only one of two canonical ABIs,
// keyed by their full JSON so a changed signature shows as one removal plus one
// addition.
func abiEntryDiff(got, want []byte) []string {
	index := func(raw []byte) map[string]string {
		var entries []json.RawMessage
		out := map[string]string{}
		if err := json.Unmarshal(raw, &entries); err != nil {
			return out
		}
		for _, e := range entries {
			var meta struct {
				Type string `json:"type"`
				Name string `json:"name"`
			}
			_ = json.Unmarshal(e, &meta)
			out[string(e)] = meta.Type + " " + meta.Name
		}
		return out
	}
	gotIdx, wantIdx := index(got), index(want)
	var lines []string
	for body, label := range gotIdx {
		if _, ok := wantIdx[body]; !ok {
			lines = append(lines, "checked-in only: "+label+" "+body)
		}
	}
	for body, label := range wantIdx {
		if _, ok := gotIdx[body]; !ok {
			lines = append(lines, "contract only:   "+label+" "+body)
		}
	}
	sort.Strings(lines)
	return lines
}

// TestGatewayABIPreservesLiveFunctionsAndEvents checks the current ABI against
// the immutable live-mainnet fixture. LeagueCreated is the one intentional
// event-shape change. The scheduler keeps its deployed shape as a legacy topic.
func TestGatewayABIPreservesLiveFunctionsAndEvents(t *testing.T) {
	legacyArtifact, err := os.ReadFile(legacyGatewayArtifactPath)
	if err != nil {
		if os.IsNotExist(err) {
			t.Skipf("legacy Gateway artifact not built (%s)", legacyGatewayArtifactPath)
		}
		t.Fatalf("read legacy Gateway artifact: %v", err)
	}

	var legacy struct {
		ABI json.RawMessage `json:"abi"`
	}
	if err := json.Unmarshal(legacyArtifact, &legacy); err != nil {
		t.Fatalf("parse legacy Gateway artifact: %v", err)
	}
	legacyABI, err := canonicalABI(legacy.ABI)
	if err != nil {
		t.Fatalf("canonicalize legacy Gateway ABI: %v", err)
	}
	parsedLegacy, err := abi.JSON(bytes.NewReader(legacyABI))
	if err != nil {
		t.Fatalf("parse legacy Gateway ABI: %v", err)
	}
	legacyLeagueCreated, ok := parsedLegacy.Events["LeagueCreated"]
	if !ok || legacyLeagueCreated.Sig != "LeagueCreated(uint256,address)" {
		t.Fatalf("legacy Gateway LeagueCreated signature = %q", legacyLeagueCreated.Sig)
	}

	currentABI, err := os.ReadFile("gateway.abi")
	if err != nil {
		t.Fatalf("read gateway.abi: %v", err)
	}
	currentEntries := abiEntrySet(t, currentABI)
	legacyEntries := abiEntrySet(t, legacyABI)

	var compared int
	for body, entry := range legacyEntries {
		if entry.Type != "function" && entry.Type != "event" {
			continue
		}
		if entry.Type == "event" && entry.Name == "LeagueCreated" {
			continue
		}
		compared++
		if _, ok := currentEntries[body]; !ok {
			t.Errorf("live %s %s changed or disappeared: %s", entry.Type, entry.Name, body)
		}
	}
	if compared == 0 {
		t.Fatal("legacy Gateway artifact has no functions or retained events")
	}
	t.Logf("preserved %d live Gateway function and event entries", compared)
}

type abiEntry struct {
	Type string `json:"type"`
	Name string `json:"name"`
}

func abiEntrySet(t *testing.T, raw []byte) map[string]abiEntry {
	t.Helper()
	canonical, err := canonicalABI(raw)
	if err != nil {
		t.Fatalf("canonicalize ABI: %v", err)
	}
	var entries []json.RawMessage
	if err := json.Unmarshal(canonical, &entries); err != nil {
		t.Fatalf("parse canonical ABI: %v", err)
	}
	out := make(map[string]abiEntry, len(entries))
	for _, rawEntry := range entries {
		var entry abiEntry
		if err := json.Unmarshal(rawEntry, &entry); err != nil {
			t.Fatalf("parse ABI entry: %v", err)
		}
		out[string(rawEntry)] = entry
	}
	return out
}

// TestLeagueCreatedTopicIsPinned pins the two facts the event indexer is built
// on: the exact topic[0] it filters for, and the fact that the correlation id
// rides in the log data rather than a topic.
//
// Unlike the artifact comparison this needs no Foundry build, so it is the guard
// that actually runs in CI. If the contract intentionally changes the event
// again, this test failing is the reminder that scheduler/gatewaylogs.go needs
// the old hash added to its legacy set before the new ABI ships.
func TestLeagueCreatedTopicIsPinned(t *testing.T) {
	const (
		wantSignature = "LeagueCreated(uint256,address,uint256)"
		wantTopic     = "0xa47760064c5c31df6adc20d9361df7278629d6ae70f13428f9da321ba1dc6775"
		// The pre-upgrade 2-param form. scheduler/gatewaylogs.go still filters
		// for this so the indexer sees leagues created before the upgrade.
		legacySignature = "LeagueCreated(uint256,address)"
		legacyTopic     = "0xfeb3060f8935ac42d8f57cd94db95b2468eef459637fb83d691edb948fe834e6"
	)

	if got := crypto.Keccak256Hash([]byte(wantSignature)).Hex(); got != wantTopic {
		t.Fatalf("pinned topic is wrong for %s: got %s, want %s", wantSignature, got, wantTopic)
	}
	if got := crypto.Keccak256Hash([]byte(legacySignature)).Hex(); got != legacyTopic {
		t.Fatalf("pinned legacy topic is wrong for %s: got %s, want %s", legacySignature, got, legacyTopic)
	}

	// Check BOTH the generated bindings (what the indexer actually filters on)
	// and the checked-in gateway.abi they are generated from — an edit to the
	// file that has not been through `go generate` yet must fail here too.
	generated, err := GatewayMetaData.GetAbi()
	if err != nil {
		t.Fatalf("parse generated Gateway ABI: %v", err)
	}
	onDisk, err := os.ReadFile("gateway.abi")
	if err != nil {
		t.Fatalf("read gateway.abi: %v", err)
	}
	fromFile, err := abi.JSON(bytes.NewReader(onDisk))
	if err != nil {
		t.Fatalf("parse gateway.abi: %v", err)
	}

	for _, src := range []struct {
		what string
		abi  abi.ABI
	}{{"generated bindings (pkg/gateway/gateway.go)", *generated}, {"checked-in gateway.abi", fromFile}} {
		ev, ok := src.abi.Events["LeagueCreated"]
		if !ok {
			t.Fatalf("%s has no LeagueCreated event", src.what)
		}
		if ev.ID.Hex() != wantTopic {
			t.Fatalf("%s declares LeagueCreated as %q (topic %s), want %q (topic %s) — the indexer would filter on a hash the contract never emits",
				src.what, ev.Sig, ev.ID.Hex(), wantSignature, wantTopic)
		}
	}

	ev := generated.Events["LeagueCreated"]

	// voucherLeagueId must stay NON-indexed. Indexing it would move it out of
	// the log data into a topic, which changes neither topic[0] nor the abigen
	// struct — so nothing above would catch it — but it WOULD break decoding.
	var found bool
	for _, in := range ev.Inputs {
		if in.Name != "voucherLeagueId" {
			continue
		}
		found = true
		if in.Indexed {
			t.Errorf("voucherLeagueId must be non-indexed (it rides in the log data)")
		}
		if in.Type.String() != "uint256" {
			t.Errorf("voucherLeagueId type = %s, want uint256 (it holds a UUID read big-endian)", in.Type.String())
		}
	}
	if !found {
		names := make([]string, 0, len(ev.Inputs))
		for _, in := range ev.Inputs {
			names = append(names, in.Name)
		}
		t.Errorf("LeagueCreated has no voucherLeagueId input; inputs are %s", strings.Join(names, ", "))
	}
}
