// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {console2} from "forge-std/console2.sol";
import {OpsBase} from "./OpsBase.sol";
import {Gateway} from "../../src/Gateway.sol";
import {IERC1822Proxiable} from "@openzeppelin/contracts/interfaces/draft-IERC1822.sol";

/// @notice Step 1 of the two-step upgrade: MAINTAINER's `proposeUpgrade`.
///
/// NEVER broadcasts to a public network. Default is a dry-run that prints the
/// exact MAINTAINER transaction and the ADMIN Safe follow-up payload.
/// Broadcasting is possible ONLY on local anvil (chain id 31337) with
/// CONFIRM=PROPOSE_UPGRADE_LOCAL and --broadcast.
///
/// Mainnet flow (ported from leaguefun-web3 scripts/propose-upgrade.ts):
///   1. Run ./script/ops/preflight.sh first (layout + on-chain checks).
///   2. Deploy the new impl yourself:  forge create src/Gateway.sol:Gateway \
///        --rpc-url $BASE_RPC_URL --ledger   (or --private-key; never in git)
///   3. NEW_IMPL=0x... forge script script/ops/ProposeUpgrade.s.sol --rpc-url $BASE_RPC_URL
///   4. Send the printed proposeUpgrade tx from the MAINTAINER wallet.
///   5. Hand the printed approveUpgrade payload to the ADMIN Safe (Safe UI).
///
/// Env:
///   NEW_IMPL  (required) address of the already-deployed new implementation
///   DATA      (optional) hex reinitializer calldata, default empty. If ever
///             used, the reinitializer MUST be onlyRole(DEFAULT_ADMIN_ROLE) —
///             an unprotected one can be called by anyone, MAINTAINER_ROLE included.
///   GATEWAY   (optional) proxy override; defaults from deployments/ by chain
///   CONFIRM   (local anvil only) PROPOSE_UPGRADE_LOCAL
contract ProposeUpgrade is OpsBase {
    function run() external {
        address gatewayAddr = resolveGateway();
        address newImpl = vm.envAddress("NEW_IMPL");
        bytes memory data = vm.envOr("DATA", bytes(""));
        Gateway gw = Gateway(gatewayAddr);

        console2.log("== ProposeUpgrade ==");
        console2.log("chain id:", block.chainid);
        console2.log("proxy:   ", gatewayAddr);
        console2.log("new impl:", newImpl);
        console2.log("data:    ", vm.toString(data));

        // ---- safety checks (same gate approveUpgrade applies on-chain) ----
        check(newImpl.code.length > 0, "NEW_IMPL has code");
        check(newImpl != implementationOf(gatewayAddr), "NEW_IMPL differs from live impl");
        check(matchesReviewedGateway(newImpl), "NEW_IMPL runtime matches the reviewed Gateway build");
        try IERC1822Proxiable(newImpl).proxiableUUID() returns (bytes32 slot) {
            check(slot == ERC1967_IMPL_SLOT, "NEW_IMPL proxiableUUID is the ERC-1967 slot");
        } catch {
            check(false, "NEW_IMPL exposes proxiableUUID()");
        }
        if (data.length > 0) {
            info("DATA is non-empty: a reinitializer will run atomically with the swap.");
            info("It MUST be gated onlyRole(DEFAULT_ADMIN_ROLE). Verify before proposing.");
        }
        Gateway.UpgradeProposal memory p = gw.pendingUpgrade();
        if (p.exists) {
            info("WARNING: a pending proposal exists and will be OVERWRITTEN:");
            console2.log("    pending impl:", p.newImplementation);
        }
        finishChecks("propose-upgrade preconditions");

        // ---- the two payloads ----
        bytes memory proposeCalldata = abi.encodeCall(Gateway.proposeUpgrade, (newImpl, data));
        bytes memory approveCalldata = abi.encodeCall(Gateway.approveUpgrade, (newImpl, data));

        console2.log("");
        console2.log("========== MAINTAINER transaction (step 1) ==========");
        console2.log("to:      ", gatewayAddr);
        console2.log("value:    0");
        console2.log("function: proposeUpgrade(address,bytes)");
        console2.log("calldata:", vm.toString(proposeCalldata));
        console2.log("cast recipe (MAINTAINER wallet):");
        console2.log(
            string.concat(
                "  cast send ",
                vm.toString(gatewayAddr),
                " '",
                vm.toString(proposeCalldata),
                "' --rpc-url $BASE_RPC_URL --ledger"
            )
        );

        console2.log("");
        console2.log("========== ADMIN Safe payload (step 2, after step 1 lands) ==========");
        console2.log("to:      ", gatewayAddr);
        console2.log("value:    0");
        console2.log("function: approveUpgrade(address,bytes)");
        console2.log("  expectedImpl:", newImpl);
        console2.log("  data:        ", vm.toString(data));
        console2.log("raw calldata (Safe UI -> Contract Interaction, or 'Custom data'):");
        console2.log(vm.toString(approveCalldata));
        console2.log("====================================================");

        // ---- local-anvil-only broadcast ----
        if (!confirmedLocalBroadcast("PROPOSE_UPGRADE_LOCAL")) return;

        vm.startBroadcast();
        gw.proposeUpgrade(newImpl, data);
        vm.stopBroadcast();

        Gateway.UpgradeProposal memory np = gw.pendingUpgrade();
        require(np.exists && np.newImplementation == newImpl, "proposal not recorded");
        console2.log("");
        console2.log("LOCAL: proposeUpgrade sent and recorded on anvil.");
    }
}
