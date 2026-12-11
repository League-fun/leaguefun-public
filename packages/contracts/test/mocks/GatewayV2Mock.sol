// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import "../../src/Gateway.sol";

/// @title GatewayV2 - Upgraded version with version tracking
/// @notice This is a mock V2 to test UUPS upgrade functionality
/// @custom:oz-upgrades-unsafe-allow constructor
contract GatewayV2 is Gateway {
    // New state variable for V2
    uint256 public constant VERSION = 2;

    // New event for V2
    event Upgraded(uint256 newVersion);

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    /// @notice Mock reinitializer for upgrade-mechanism tests.
    /// @dev Named initializeV2Mock (NOT initializeV2) to avoid shadowing the real
    ///      Gateway.initializeV2(uint256). This mock only emits an event to prove a
    ///      reinitializer ran during an upgrade.
    function initializeV2Mock() external reinitializer(2) {
        emit Upgraded(VERSION);
    }

    /// @notice Returns the contract version
    function version() external pure returns (uint256) {
        return VERSION;
    }
}
