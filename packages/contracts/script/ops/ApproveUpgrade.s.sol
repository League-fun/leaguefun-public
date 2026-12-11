// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {console2} from "forge-std/console2.sol";
import {OpsBase} from "./OpsBase.sol";
import {Gateway} from "../../src/Gateway.sol";

/// @notice Step 2 of the two-step upgrade: ADMIN's `approveUpgrade`.
///
/// On mainnet ADMIN is the Gnosis Safe, so this script can never send that
/// transaction — it verifies the pending proposal on-chain matches what you
/// EXPECT, then prints the exact Safe payload. Broadcasting exists ONLY for
/// the local anvil rehearsal (chain id 31337, CONFIRM=APPROVE_UPGRADE_LOCAL,
/// --broadcast, broadcaster must hold DEFAULT_ADMIN_ROLE locally).
///
/// Env:
///   EXPECTED_IMPL (required) impl address you expect the pending proposal to hold
///   DATA          (optional) hex reinitializer calldata, must match the proposal
///   GATEWAY       (optional) proxy override
///   CONFIRM       (local anvil only) APPROVE_UPGRADE_LOCAL
contract ApproveUpgrade is OpsBase {
    function run() external {
        address gatewayAddr = resolveGateway();
        address expectedImpl = vm.envAddress("EXPECTED_IMPL");
        bytes memory data = vm.envOr("DATA", bytes(""));
        Gateway gw = Gateway(gatewayAddr);

        console2.log("== ApproveUpgrade ==");
        console2.log("chain id:     ", block.chainid);
        console2.log("proxy:        ", gatewayAddr);
        console2.log("expected impl:", expectedImpl);
        console2.log("data:         ", vm.toString(data));

        // ---- verify the on-chain proposal matches EXACTLY what we expect ----
        Gateway.UpgradeProposal memory p = gw.pendingUpgrade();
        check(p.exists, "a pending proposal exists");
        check(matchesReviewedGateway(expectedImpl), "EXPECTED_IMPL runtime matches the reviewed Gateway build");
        if (p.exists) {
            console2.log("  proposed impl:", p.newImplementation);
            console2.log("  proposer:     ", p.proposer);
            console2.log("  proposedAt:   ", p.proposedAt);
            check(p.newImplementation == expectedImpl, "pending impl == EXPECTED_IMPL");
            check(p.dataHash == keccak256(data), "pending dataHash == keccak256(DATA)");
            info("Never approve a proposal you did not originate (rogue-MAINTAINER containment).");
        }
        finishChecks("approve-upgrade preconditions");

        bytes memory approveCalldata = abi.encodeCall(Gateway.approveUpgrade, (expectedImpl, data));

        console2.log("");
        console2.log("========== ADMIN Safe transaction ==========");
        console2.log("to:      ", gatewayAddr);
        console2.log("value:    0");
        console2.log("function: approveUpgrade(address,bytes)");
        console2.log("  expectedImpl:", expectedImpl);
        console2.log("  data:        ", vm.toString(data));
        console2.log("raw calldata:");
        console2.log(vm.toString(approveCalldata));
        console2.log("Safe UI: New Transaction -> Contract Interaction -> address = the PROXY");
        console2.log("(never the implementation) -> pick approveUpgrade -> paste args -> propose,");
        console2.log("collect signatures, execute. To veto instead: cancelUpgrade() from the Safe.");
        console2.log("============================================");

        // ---- local-anvil-only broadcast ----
        if (!confirmedLocalBroadcast("APPROVE_UPGRADE_LOCAL")) return;

        vm.startBroadcast();
        gw.approveUpgrade(expectedImpl, data);
        vm.stopBroadcast();

        address nowImpl = implementationOf(gatewayAddr);
        require(nowImpl == expectedImpl, "impl slot does not point at EXPECTED_IMPL after approval");
        console2.log("");
        console2.log("LOCAL: upgrade executed on anvil. impl slot now:", nowImpl);
    }
}
