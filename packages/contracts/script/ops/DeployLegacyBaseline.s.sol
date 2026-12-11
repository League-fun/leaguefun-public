// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {Gateway as LegacyGateway} from "../../test/fixtures/base-mainnet/contracts/LegacyGateway.sol";
import {MockERC20} from "../../test/mocks/MockERC20.sol";

/// @notice Deploy the immutable Base mainnet source fixture on local Anvil.
/// @dev This creates synthetic state. It does not restore mainnet state.
contract DeployLegacyBaseline is Script {
    uint256 internal constant USDC_SEED = 1_000_000e6;
    uint256 internal constant PRO_PRICE = 100e6;

    function run() external {
        require(block.chainid == 31337, "DeployLegacyBaseline is local-anvil-only");
        address[10] memory accounts = [
            0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266,
            0x70997970C51812dc3A010C7d01b50e0d17dc79C8,
            0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC,
            0x90F79bf6EB2c4f870365E785982E1f101E93b906,
            0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65,
            0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc,
            0x976EA74026E726554dB657fA54763abd0C3a0aa9,
            0x14dC79964da2C08b23698B3D3cc7Ca32193d9955,
            0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f,
            0xa0Ee7A142d267C1f36714E4a8F75612F20a79720
        ];
        address deployer = accounts[0];

        vm.startBroadcast();
        MockERC20 usdc = new MockERC20("USD Coin", "USDC", 6);
        for (uint256 i = 0; i < accounts.length; i++) {
            usdc.mint(accounts[i], USDC_SEED);
        }
        LegacyGateway implementation = new LegacyGateway();
        ERC1967Proxy proxy = new ERC1967Proxy(
            address(implementation),
            abi.encodeCall(LegacyGateway.initialize, (deployer, deployer, deployer, deployer, address(usdc), PRO_PRICE))
        );
        vm.stopBroadcast();

        vm.createDir("deployments", true);
        string memory objectKey = "local";
        vm.serializeAddress(objectKey, "gateway", address(proxy));
        vm.serializeAddress(objectKey, "usdc", address(usdc));
        string memory json = vm.serializeUint(objectKey, "chainId", block.chainid);
        vm.writeJson(json, "deployments/local.json");
    }
}
