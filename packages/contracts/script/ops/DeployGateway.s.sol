// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {Gateway} from "../../src/Gateway.sol";

/// @notice Deploys a fresh Gateway (implementation + ERC1967 proxy) on Base
///         Sepolia for a stack that must not share the live test proxy. The
///         proxy is initialized in its constructor, so no initializer is left
///         open between the two transactions.
///
/// Roles come from the environment: GATEWAY_ADMIN, GATEWAY_MAINTAINER,
/// GATEWAY_SIGNER, GATEWAY_FEE_RECIPIENT, GATEWAY_PAYMENT_TOKEN, and
/// GATEWAY_PRO_PRICE (atomic units). The broadcaster pays gas and holds no role
/// unless it is also named. It refuses to run without
/// CONFIRM=deploy-fresh-gateway-base-sepolia, as the other public-chain ops paths do.
contract DeployGateway is Script {
    uint256 internal constant BASE_SEPOLIA = 84532;
    string internal constant CONFIRM_PHRASE = "deploy-fresh-gateway-base-sepolia";

    function run() external returns (address proxy, address implementation) {
        require(block.chainid == BASE_SEPOLIA, "DeployGateway deploys to Base Sepolia only");
        require(
            keccak256(bytes(vm.envOr("CONFIRM", string("")))) == keccak256(bytes(CONFIRM_PHRASE)),
            "set CONFIRM=deploy-fresh-gateway-base-sepolia"
        );
        address admin = vm.envAddress("GATEWAY_ADMIN");
        address maintainer = vm.envAddress("GATEWAY_MAINTAINER");
        address signer = vm.envAddress("GATEWAY_SIGNER");
        address feeRecipient = vm.envAddress("GATEWAY_FEE_RECIPIENT");
        address paymentToken = vm.envAddress("GATEWAY_PAYMENT_TOKEN");
        uint256 proPrice = vm.envUint("GATEWAY_PRO_PRICE");
        require(paymentToken.code.length > 0, "payment token has no code");

        vm.startBroadcast();
        implementation = address(new Gateway());
        proxy = address(
            new ERC1967Proxy(
                implementation,
                abi.encodeCall(Gateway.initialize, (admin, maintainer, signer, feeRecipient, paymentToken, proPrice))
            )
        );
        vm.stopBroadcast();

        Gateway gateway = Gateway(proxy);
        require(gateway.hasRole(gateway.DEFAULT_ADMIN_ROLE(), admin), "admin role missing");
        require(gateway.hasRole(gateway.MAINTAINER_ROLE(), maintainer), "maintainer role missing");
        require(gateway.hasRole(gateway.SIGNER_ROLE(), signer), "signer role missing");
        require(gateway.feeRecipient() == feeRecipient, "fee recipient mismatch");
        require(address(gateway.paymentToken()) == paymentToken, "payment token mismatch");
        require(gateway.proPrice() == proPrice, "PRO price mismatch");

        console2.log("proxy", proxy);
        console2.log("implementation", implementation);
    }
}
