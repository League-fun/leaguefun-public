// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

// -----------------------------------------------------------------------------
// Storage-layout regression guard for the UUPS proxy (in-suite twin of the CI
// layout gates).
//
// The Gateway is upgraded IN PLACE behind an ERC-1967 proxy: the proxy keeps its
// storage across an upgrade and the new implementation reinterprets the exact
// same slots. Inserting a variable in the MIDDLE of the layout — rather than
// appending — silently shifts every following slot by one and corrupts live
// escrow. This is one of the most dangerous, easy-to-miss upgrade bugs.
//
// Two shell gates already guard this in CI:
//   * scripts/check-storage-layout.sh — diffs the layout against a git ref
//     (guards PR-vs-main drift, append-only prefix rule).
//   * script/ops/check-layout.sh — diffs against the committed live-mainnet
//     baseline deployments/base-mainnet.layout.json (guards source-vs-CHAIN
//     drift, same append-only prefix rule).
//
// This test COMPLEMENTS them rather than duplicating: the prefix gates only
// prove the baseline is an exact PREFIX, so an appended-but-wrong or a
// same-slot RETYPE of a scalar can slip past if the prefix still matches. This
// test instead pins the EXACT, full current layout — count, and per-entry
// (slot, offset, type, name) — so a retype of e.g. `_proPrice` uint256 → uint128
// (same slot, same offset, same name) is caught here even though it never shifts
// a following slot. It reads the same solc `storageLayout` the ops gate reads
// via `forge inspect`, but straight from the build artifact so it runs inside
// `forge test` with no shell-out.
// -----------------------------------------------------------------------------

/// @dev One row of solc's `storageLayout.storage[]`, decoded positionally. Struct
///      fields MUST be ordered by the JSON key name ALPHABETICALLY (astId,
///      contract, label, offset, slot, type) — that is the order `vm.parseJson`
///      decodes object keys in. Field identifiers here are free; only order binds.
struct RawSlot {
    uint256 astId;
    string contractName; // JSON key "contract"
    string label; // the state-variable name, e.g. "_proPrice"
    uint256 offset; // byte offset within the slot (packing)
    string slot; // slot number as a decimal string, e.g. "8"
    string typeRef; // solc internal type id, e.g. "t_uint256"
}

/// @dev One row of the committed live-mainnet baseline
///      deployments/base-mainnet.layout.json. Its `type` is already the RESOLVED
///      human label (e.g. "uint256"), so no types table lookup is needed. Keys
///      alphabetical: label, offset, slot, type.
struct BaselineSlot {
    string label;
    uint256 offset;
    string slot;
    string typeLabel;
}

contract StorageLayoutTest is Test {
    string internal constant ARTIFACT = "out/Gateway.sol/Gateway.json";
    string internal constant BASELINE_FILE = "deployments/base-mainnet.layout.json";
    uint256 internal constant ENTRY_COUNT = 17;

    // The full FROZEN layout of src/Gateway.sol:Gateway: the 14 live-mainnet
    // entries (slots 0..15) and the three Merkle settlement appends (16..18). Any
    // mid-layout insertion, reorder, removal, packing change, or retype breaks one.
    // Kept as parallel arrays (Solidity has no array-of-struct constants).
    function _expected()
        internal
        pure
        returns (string[ENTRY_COUNT] memory slots, string[ENTRY_COUNT] memory labels, string[ENTRY_COUNT] memory types)
    {
        slots = [
            "0",
            "1",
            "2",
            "3",
            "4",
            "5",
            "6",
            "7",
            "8",
            "11",
            "12",
            "13",
            "14",
            "15",
            "16",
            "17",
            "18"
        ];
        labels = [
            "_nextLeagueId",
            "_leagues",
            "_playerInLeague",
            "_claimables",
            "_nonces",
            "_feeRecipient",
            "_paymentToken",
            "_proPrice",
            "_pendingUpgrade",
            "_referralClaimable",
            "_referralPool",
            "_totalClaimable",
            "_activePrizepool",
            "_contribution",
            "_merkleLiability",
            "_merkleLeagues",
            "_settlementClaimed"
        ];
        // Resolved human type labels (astId-free, so stable against unrelated
        // source edits that shift solc astIds). Matches the `type` strings the
        // ops-gate baseline stores.
        types = [
            "uint256",
            "mapping(uint256 => struct IGateway.League)",
            "mapping(uint256 => mapping(address => bool))",
            "mapping(address => uint256)",
            "mapping(address => uint256)",
            "address",
            "contract IERC20",
            "uint256",
            "struct Gateway.UpgradeProposal",
            "mapping(address => uint256)",
            "uint256",
            "uint256",
            "uint256",
            "mapping(uint256 => mapping(address => uint256))",
            "uint256",
            "mapping(uint256 => struct IGateway.MerkleLeague)",
            "mapping(uint256 => mapping(uint256 => uint256))"
        ];
    }

    /// @dev Reads the current compiled layout from the build artifact.
    function _currentLayout() internal view returns (RawSlot[] memory) {
        string memory json = vm.readFile(ARTIFACT);
        return abi.decode(vm.parseJson(json, ".storageLayout.storage"), (RawSlot[]));
    }

    /// @dev Resolves a solc internal type id (e.g. "t_uint256") to its human
    ///      label via the artifact's `types` table. The ref carries `(`, `)` and
    ///      `,`, so it must be quoted as a bracket key in the JSON path.
    function _resolveType(string memory json, string memory typeRef) internal pure returns (string memory) {
        return vm.parseJsonString(json, string.concat(".storageLayout.types[\"", typeRef, "\"].label"));
    }

    /// @notice Pins the EXACT ordered layout: count, and every (slot, offset,
    ///         type, name). This is the assertion the append-only prefix gates
    ///         cannot make — it catches a same-slot retype or a repacking that
    ///         leaves the prefix intact.
    function test_storageLayout_exactFrozenLayout() public view {
        RawSlot[] memory cur = _currentLayout();
        (string[ENTRY_COUNT] memory eSlots, string[ENTRY_COUNT] memory eLabels, string[ENTRY_COUNT] memory eTypes) =
            _expected();

        // Exact count — a belt-and-suspenders guard against an append that the
        // per-entry loop would otherwise not reach.
        assertEq(cur.length, ENTRY_COUNT, "storage entry count changed");

        string memory json = vm.readFile(ARTIFACT);
        for (uint256 i = 0; i < cur.length; i++) {
            assertEq(cur[i].slot, eSlots[i], string.concat("slot mismatch at index ", vm.toString(i)));
            // Every Gateway state variable is slot-aligned: the packed fields live inside
            // structs, so a packed pair of top-level scalars would trip this.
            assertEq(cur[i].offset, 0, string.concat("offset mismatch at ", cur[i].label));
            assertEq(cur[i].label, eLabels[i], string.concat("name mismatch at index ", vm.toString(i)));
            assertEq(_resolveType(json, cur[i].typeRef), eTypes[i], string.concat("type mismatch at ", cur[i].label));
        }
    }

    /// @notice The committed live-mainnet baseline must be an exact prefix of the
    ///         current layout: same slots, offsets, types, names, order. This is
    ///         the in-suite echo of script/ops/check-layout.sh, asserted against
    ///         the SAME committed baseline the ops gate reads. Only appended
    ///         entries may follow the baseline.
    function test_storageLayout_preservesLiveMainnetBaseline() public view {
        string memory baselineJson = vm.readFile(BASELINE_FILE);
        BaselineSlot[] memory base = abi.decode(vm.parseJson(baselineJson, ".storage"), (BaselineSlot[]));

        RawSlot[] memory cur = _currentLayout();
        string memory artifactJson = vm.readFile(ARTIFACT);

        // The mainnet impl has 17 entries since the 2026-10-22 upgrade; the current source must extend it.
        assertEq(base.length, 17, "baseline entry count changed unexpectedly");
        assertGe(cur.length, base.length, "current layout is shorter than the live baseline");

        for (uint256 i = 0; i < base.length; i++) {
            assertEq(cur[i].slot, base[i].slot, "baseline slot moved");
            assertEq(cur[i].offset, base[i].offset, "baseline offset moved");
            assertEq(cur[i].label, base[i].label, "baseline variable renamed");
            assertEq(_resolveType(artifactJson, cur[i].typeRef), base[i].typeLabel, "baseline variable retyped");
        }
    }

    /// @notice After the live slot 15, each Merkle settlement variable takes the next slot.
    function test_storageLayout_appendsReviewedTailOnly() public view {
        RawSlot[] memory cur = _currentLayout();
        assertEq(cur.length, ENTRY_COUNT, "unexpected number of appended entries");
        assertEq(cur[13].slot, "15", "the pre-Merkle layout ends at slot 15");
        for (uint256 i = 14; i < cur.length; i++) {
            assertEq(cur[i].slot, vm.toString(i + 2), "appended tail slot mismatch");
        }
    }
}
