// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {Gateway} from "../../src/Gateway.sol";

/// @notice Shared plumbing for the production ops scripts in script/ops/.
///
/// HARD SAFETY RULES (every script in this directory obeys them):
///   1. NO script here ever broadcasts to a public network. Broadcasting is
///      allowed ONLY when block.chainid == 31337 (local anvil).
///   2. Every state-changing path is gated behind an explicit CONFIRM env
///      var with a script-specific phrase. No CONFIRM -> dry-run that prints
///      exactly what it would do.
///   3. Every script asserts the chain id it is pointed at before doing
///      anything else.
///
/// On mainnet these scripts PRINT calldata. Humans send it: the MAINTAINER
/// EOA from its own wallet, the ADMIN Safe via the Safe UI.
abstract contract OpsBase is Script {
    uint256 internal constant BASE_MAINNET = 8453;
    uint256 internal constant BASE_SEPOLIA = 84532;
    uint256 internal constant LOCAL_ANVIL = 31337;

    /// @dev ERC-1967 implementation slot (eip1967.proxy.implementation).
    bytes32 internal constant ERC1967_IMPL_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    /// @dev keccak256 of the LIVE (pre-v-next) 8-field Voucher type string.
    bytes32 internal constant VOUCHER_TYPEHASH_8FIELD = keccak256(
        "Voucher(address caller,uint256 leagueId,bytes4 functionSelector,uint256 nonce,uint256 deadline,uint256 expectedValue,address referrer,uint256 referralBps)"
    );
    /// @dev keccak256 of the v-next 9-field Voucher type string (adds initialPrizepool).
    bytes32 internal constant VOUCHER_TYPEHASH_9FIELD = keccak256(
        "Voucher(address caller,uint256 leagueId,bytes4 functionSelector,uint256 nonce,uint256 deadline,uint256 expectedValue,uint256 initialPrizepool,address referrer,uint256 referralBps)"
    );

    // Event topics used to fingerprint an implementation's feature set.
    // topic0 hashes are embedded in bytecode as full 32-byte constants, so a
    // byte-scan for them is reliable (unlike 4-byte selectors under via-ir).
    bytes32 internal constant TOPIC_LEAGUE_CREATED_2 = keccak256("LeagueCreated(uint256,address)");
    bytes32 internal constant TOPIC_LEAGUE_CREATED_3 = keccak256("LeagueCreated(uint256,address,uint256)");
    bytes32 internal constant TOPIC_LEAGUE_SEEDED = keccak256("LeagueSeeded(uint256,uint256)");
    bytes32 internal constant TOPIC_LEAGUE_SPONSORED = keccak256("LeagueSponsored(uint256,address,uint256)");

    uint256 internal failures;

    struct LiveConfig {
        address proxy;
        address implementation;
        address admin;
        address maintainer;
        address signer;
        address feeRecipient;
        address paymentToken;
        uint256 proPrice;
        bytes32 voucherTypehash;
    }

    /// @notice Load the committed source of truth for the live mainnet deployment.
    function loadMainnetConfig() internal view returns (LiveConfig memory c) {
        return loadLiveConfig("deployments/base-mainnet.json", BASE_MAINNET);
    }

    /// @notice Load the committed Base Sepolia deployment record.
    function loadSepoliaConfig() internal view returns (LiveConfig memory c) {
        return loadLiveConfig("deployments/base-sepolia.json", BASE_SEPOLIA);
    }

    /// @notice Load the deployment record for the connected public Base chain.
    function loadChainConfig() internal view returns (LiveConfig memory c) {
        if (block.chainid == BASE_MAINNET) return loadMainnetConfig();
        if (block.chainid == BASE_SEPOLIA) return loadSepoliaConfig();
        revert("No committed deployment for this chain");
    }

    /// @notice Return the deployment manifest path for the connected Base chain.
    function deploymentManifest() internal view returns (string memory) {
        if (block.chainid == BASE_MAINNET) return "deployments/base-mainnet.json";
        if (block.chainid == BASE_SEPOLIA) return "deployments/base-sepolia.json";
        revert("No committed deployment for this chain");
    }

    /// @notice Parse one committed deployment record.
    function loadLiveConfig(string memory path, uint256 expectedChain) internal view returns (LiveConfig memory c) {
        string memory json = vm.readFile(path);
        require(vm.parseJsonUint(json, ".chainId") == expectedChain, "deployment manifest chain id mismatch");
        c.proxy = vm.parseJsonAddress(json, ".proxy");
        c.implementation = vm.parseJsonAddress(json, ".implementation");
        c.admin = vm.parseJsonAddress(json, ".roles.admin");
        c.maintainer = vm.parseJsonAddress(json, ".roles.maintainer");
        c.signer = vm.parseJsonAddress(json, ".roles.signer");
        c.feeRecipient = vm.parseJsonAddress(json, ".feeRecipient");
        c.paymentToken = vm.parseJsonAddress(json, ".paymentToken");
        c.proPrice = vm.parseJsonUint(json, ".proPrice");
        c.voucherTypehash = vm.parseJsonBytes32(json, ".voucherTypehash");
    }

    /// @notice Resolve the Gateway proxy to operate on: GATEWAY env wins,
    ///         otherwise the committed deployment file for the current chain.
    function resolveGateway() internal view returns (address gw) {
        gw = vm.envOr("GATEWAY", address(0));
        if (gw != address(0)) return gw;
        if (block.chainid == BASE_MAINNET) {
            return loadMainnetConfig().proxy;
        }
        if (block.chainid == BASE_SEPOLIA) {
            return loadSepoliaConfig().proxy;
        }
        if (block.chainid == LOCAL_ANVIL) {
            string memory json = vm.readFile("deployments/local.json");
            return vm.parseJsonAddress(json, ".gateway");
        }
        revert("Unknown chain: set GATEWAY=<proxy address> explicitly");
    }

    /// @notice Read the ERC-1967 implementation slot of a proxy.
    function implementationOf(address proxy) internal view returns (address) {
        return address(uint160(uint256(vm.load(proxy, ERC1967_IMPL_SLOT))));
    }

    /// @notice True iff `addr`'s runtime code contains `word` as a contiguous
    ///         32-byte constant. Reliable for event topic0 fingerprinting.
    function codeContains(address addr, bytes32 word) internal view returns (bool) {
        bytes memory code = addr.code;
        if (code.length < 32) return false;
        for (uint256 i = 0; i + 32 <= code.length; i++) {
            bytes32 w;
            assembly {
                w := mload(add(add(code, 0x20), i))
            }
            if (w == word) return true;
        }
        return false;
    }

    /// @notice True only when `candidate` is the Gateway compiled from this
    ///         checkout. A UUPS implementation embeds its own address as the
    ///         `__self` immutable, so those words are the only bytes allowed to
    ///         differ from a fresh reviewed build. The reviewed build is the
    ///         reference, so a compiler that embeds `__self` a different number
    ///         of times changes nothing; a build with none fails closed.
    function matchesReviewedGateway(address candidate) internal returns (bool) {
        Gateway reviewed = new Gateway();
        bytes memory expected = address(reviewed).code;
        bytes memory actual = candidate.code;
        if (actual.length != expected.length) return false;

        bytes32 reviewedSelf = bytes32(uint256(uint160(address(reviewed))));
        bytes32 candidateSelf = bytes32(uint256(uint160(candidate)));
        uint256 immutableReferences;
        for (uint256 i = 0; i < expected.length; i++) {
            if (i + 32 <= expected.length) {
                bytes32 expectedWord;
                bytes32 actualWord;
                assembly {
                    expectedWord := mload(add(add(expected, 0x20), i))
                    actualWord := mload(add(add(actual, 0x20), i))
                }
                if (expectedWord == reviewedSelf) {
                    if (actualWord != candidateSelf) return false;
                    immutableReferences++;
                    i += 31;
                    continue;
                }
            }
            if (expected[i] != actual[i]) return false;
        }
        return immutableReferences > 0;
    }

    // ---- check bookkeeping ----

    /// @dev Every liability the proxy tracks. The live implementation has no
    ///      `merkleLiability()`, so its failed read counts as zero.
    function trackedLiabilities(Gateway gw) internal view returns (uint256 total) {
        total = gw.totalClaimable() + gw.referralPool() + gw.activePrizepool();
        (bool ok, bytes memory ret) = address(gw).staticcall(abi.encodeCall(Gateway.merkleLiability, ()));
        if (ok && ret.length == 32) total += abi.decode(ret, (uint256));
    }

    function check(bool ok, string memory label) internal {
        if (ok) {
            console2.log(unicode"  ✓ ", label);
        } else {
            failures++;
            console2.log(unicode"  ✗ FAIL:", label);
        }
    }

    function info(string memory label) internal pure {
        console2.log(unicode"  · ", label);
    }

    function finishChecks(string memory context) internal view {
        console2.log("");
        if (failures == 0) {
            console2.log(unicode"ALL CHECKS PASSED —", context);
        } else {
            console2.log("CHECK FAILURES:", failures);
            revert(string.concat("FAILED: ", context));
        }
    }

    // ---- broadcast gating ----

    /// @notice Gate for any state-changing path. Returns true only when we are
    ///         on local anvil AND the operator typed the exact CONFIRM phrase.
    ///         Reverts if CONFIRM is set on a public network: these scripts
    ///         never transact outside chain id 31337, by design.
    function confirmedLocalBroadcast(string memory phrase) internal view returns (bool) {
        string memory confirm = vm.envOr("CONFIRM", string(""));
        bool confirmed = keccak256(bytes(confirm)) == keccak256(bytes(phrase));
        if (block.chainid != LOCAL_ANVIL) {
            require(
                bytes(confirm).length == 0,
                "REFUSING: ops scripts never broadcast outside local anvil (chain id 31337). On mainnet, send the printed calldata from the MAINTAINER wallet / ADMIN Safe."
            );
            return false;
        }
        if (!confirmed) {
            console2.log("");
            console2.log("DRY RUN. To execute on this LOCAL anvil, re-run with:");
            console2.log(string.concat("  CONFIRM=", phrase, "  and the --broadcast flag"));
            return false;
        }
        return true;
    }
}
