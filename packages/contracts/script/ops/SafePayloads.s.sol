// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {console2} from "forge-std/console2.sol";
import {OpsBase} from "./OpsBase.sol";
import {Gateway} from "../../src/Gateway.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";

/// @notice Calldata printer for routine ADMIN/MAINTAINER operations. This
///         script has NO broadcast path at all — it only prints the exact
///         transaction for the ADMIN Safe (Safe UI) or the MAINTAINER wallet.
///
/// Usage (no RPC needed; add --rpc-url to resolve GATEWAY from chain id):
///   ACTION=pause              forge script script/ops/SafePayloads.s.sol
///   ACTION=unpause            forge script script/ops/SafePayloads.s.sol
///   ACTION=grant-maintainer   TARGET=0x... forge script script/ops/SafePayloads.s.sol
///   ACTION=revoke-maintainer  TARGET=0x... forge script script/ops/SafePayloads.s.sol
///   ACTION=grant-signer       TARGET=0x... forge script script/ops/SafePayloads.s.sol
///   ACTION=revoke-signer      TARGET=0x... forge script script/ops/SafePayloads.s.sol
///   ACTION=grant-admin        TARGET=0x... forge script script/ops/SafePayloads.s.sol
///   ACTION=revoke-admin       TARGET=0x... forge script script/ops/SafePayloads.s.sol
///   ACTION=set-fee-recipient  TARGET=0x... forge script script/ops/SafePayloads.s.sol
///   ACTION=set-pro-price      AMOUNT=<6-decimals> forge script script/ops/SafePayloads.s.sol
///   ACTION=cancel-upgrade     forge script script/ops/SafePayloads.s.sol
///
/// Rotation sequences and who-signs-what: docs/OPS.md.
contract SafePayloads is OpsBase {
    function run() external {
        // Resolve the proxy without requiring an RPC: GATEWAY env wins, then
        // the committed mainnet address.
        address gatewayAddr = vm.envOr("GATEWAY", address(0));
        if (gatewayAddr == address(0)) {
            gatewayAddr = loadMainnetConfig().proxy;
        }
        string memory action = vm.envString("ACTION");
        bytes32 a = keccak256(bytes(action));

        bytes32 MAINTAINER_ROLE = keccak256("MAINTAINER_ROLE");
        bytes32 SIGNER_ROLE = keccak256("SIGNER_ROLE");
        bytes32 ADMIN_ROLE = 0x00;

        bytes memory data;
        string memory signer; // who sends this on mainnet

        if (a == keccak256("pause")) {
            data = abi.encodeCall(Gateway.pause, ());
            signer = "MAINTAINER wallet (fast path) or ADMIN Safe";
            info("pause() also freezes claim() on the LIVE code. Incident tool, not routine.");
        } else if (a == keccak256("unpause")) {
            data = abi.encodeCall(Gateway.unpause, ());
            signer = "MAINTAINER wallet or ADMIN Safe";
        } else if (a == keccak256("grant-maintainer")) {
            data = abi.encodeCall(IAccessControl.grantRole, (MAINTAINER_ROLE, vm.envAddress("TARGET")));
            signer = "ADMIN Safe";
        } else if (a == keccak256("revoke-maintainer")) {
            data = abi.encodeCall(IAccessControl.revokeRole, (MAINTAINER_ROLE, vm.envAddress("TARGET")));
            signer = "ADMIN Safe";
        } else if (a == keccak256("grant-signer")) {
            data = abi.encodeCall(IAccessControl.grantRole, (SIGNER_ROLE, vm.envAddress("TARGET")));
            signer = "ADMIN Safe";
            info("Zero-downtime signer rotation: grant new, roll the backend key, THEN revoke old.");
        } else if (a == keccak256("revoke-signer")) {
            data = abi.encodeCall(IAccessControl.revokeRole, (SIGNER_ROLE, vm.envAddress("TARGET")));
            signer = "ADMIN Safe";
        } else if (a == keccak256("grant-admin")) {
            data = abi.encodeCall(IAccessControl.grantRole, (ADMIN_ROLE, vm.envAddress("TARGET")));
            signer = "ADMIN Safe";
            info("Adding a co-admin. Verify the new Safe can execute BEFORE relying on it.");
        } else if (a == keccak256("revoke-admin")) {
            data = abi.encodeCall(IAccessControl.revokeRole, (ADMIN_ROLE, vm.envAddress("TARGET")));
            signer = "ADMIN Safe";
            info("DANGER: never revoke the last DEFAULT_ADMIN_ROLE holder. There is no recovery.");
        } else if (a == keccak256("set-fee-recipient")) {
            data = abi.encodeCall(Gateway.setFeeRecipient, (vm.envAddress("TARGET")));
            signer = "ADMIN Safe";
        } else if (a == keccak256("set-pro-price")) {
            data = abi.encodeCall(Gateway.setProPrice, (vm.envUint("AMOUNT")));
            signer = "MAINTAINER wallet or ADMIN Safe";
        } else if (a == keccak256("cancel-upgrade")) {
            data = abi.encodeCall(Gateway.cancelUpgrade, ());
            signer = "ADMIN Safe (MAINTAINER cannot cancel)";
        } else {
            revert(string.concat("Unknown ACTION: ", action));
        }

        console2.log("== SafePayloads:", action, "==");
        console2.log("send from: ", signer);
        console2.log("to (PROXY):", gatewayAddr);
        console2.log("value:      0");
        console2.log("calldata:  ", vm.toString(data));
        console2.log("");
        console2.log("Safe UI: New Transaction -> Contract Interaction -> paste the PROXY address");
        console2.log("-> the ABI loads from Basescan -> pick the function -> fill args -> propose.");
        console2.log("Or paste the raw calldata under 'Custom data'. Value stays 0.");
        console2.log("");
        console2.log("MAINTAINER cast recipe (only for MAINTAINER-sendable actions):");
        console2.log(
            string.concat(
                "  cast send ", vm.toString(gatewayAddr), " '", vm.toString(data), "' --rpc-url $BASE_RPC_URL --ledger"
            )
        );
    }
}
