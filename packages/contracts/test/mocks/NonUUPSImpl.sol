// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

/// @title NonUUPSImpl
/// @notice Test-only implementation that is NOT UUPS-compatible: it exposes no
///         `proxiableUUID()` and no upgrade entry point. Pointing a UUPS proxy at it
///         permanently bricks upgradeability. Used to prove that `approveUpgrade`
///         must reject non-UUPS implementations.
contract NonUUPSImpl {
    uint256 public x;

    function setX(uint256 _x) external {
        x = _x;
    }
}
