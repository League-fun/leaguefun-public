// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {Gateway} from "../src/Gateway.sol";
import {MockFiatToken} from "../test/mocks/MockFiatToken.sol";

/// @notice Local-dev deploy: MockFiatToken USDC + Gateway (impl + ERC1967 proxy),
///         initialized with the same ATOMIC 6-arg initialize the live mainnet
///         proxy used (admin, maintainer, signer, feeRecipient, token, proPrice
///         — all set in the proxy constructor; no reinitializers exist).
///
/// Run against a fresh anvil with anvil account 0 as the broadcaster:
///   forge script script/DeployLocal.s.sol --rpc-url http://127.0.0.1:8545 \
///     --broadcast --private-key <anvil account 0 key>
///
/// Roles after deploy (all anvil account 0):
///   DEFAULT_ADMIN_ROLE, MAINTAINER_ROLE, SIGNER_ROLE (the backend dev signer
///   uses the anvil account 0 key). feeRecipient is also account 0.
///
/// Writes deployments/local.json: { gateway, usdc, chainId }.
contract DeployLocal is Script {
    uint256 internal constant USDC_SEED = 1_000_000e6; // 1,000,000 USDC (6 decimals)
    uint256 internal constant PRO_PRICE = 100e6; // 100 USDC, mirrors mainnet initialize

    function run() external {
        // The 10 well-known anvil dev accounts (mnemonic "test test ... junk").
        address[10] memory anvilAccounts = [
            0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266, // account 0
            0x70997970C51812dc3A010C7d01b50e0d17dc79C8, // account 1
            0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC, // account 2
            0x90F79bf6EB2c4f870365E785982E1f101E93b906, // account 3
            0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65, // account 4
            0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc, // account 5
            0x976EA74026E726554dB657fA54763abd0C3a0aa9, // account 6
            0x14dC79964da2C08b23698B3D3cc7Ca32193d9955, // account 7
            0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f, // account 8
            0xa0Ee7A142d267C1f36714E4a8F75612F20a79720  // account 9
        ];
        address deployer = anvilAccounts[0];

        vm.startBroadcast();

        // 1. Mock USDC, seeded to every dev account. MockFiatToken carries
        //    receiveWithAuthorization, which "pay from your wallet" needs.
        MockFiatToken usdc = new MockFiatToken();
        for (uint256 i = 0; i < anvilAccounts.length; i++) {
            usdc.mint(anvilAccounts[i], USDC_SEED);
        }

        // 2. Gateway implementation + ERC1967 proxy, fully initialized in the
        //    proxy constructor — mirrors the live mainnet deploy shape.
        Gateway implementation = new Gateway();
        ERC1967Proxy proxy = new ERC1967Proxy(
            address(implementation),
            abi.encodeCall(
                Gateway.initialize,
                (
                    deployer, // admin      (DEFAULT_ADMIN_ROLE)
                    deployer, // maintainer (MAINTAINER_ROLE)
                    deployer, // signer     (SIGNER_ROLE — backend dev signer key)
                    deployer, // feeRecipient
                    address(usdc),
                    PRO_PRICE
                )
            )
        );
        Gateway gateway = Gateway(address(proxy));

        vm.stopBroadcast();

        // 3. Address handoff for dev/up.sh and the local backend.
        vm.createDir("deployments", true);
        string memory obj = "local";
        vm.serializeAddress(obj, "gateway", address(gateway));
        vm.serializeAddress(obj, "usdc", address(usdc));
        string memory json = vm.serializeUint(obj, "chainId", block.chainid);
        vm.writeJson(json, "deployments/local.json");
    }
}
