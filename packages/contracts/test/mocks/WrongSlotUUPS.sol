// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/interfaces/draft-IERC1822.sol";

/// @title WrongSlotUUPS
/// @notice Test-only implementation that answers proxiableUUID() with a NON-standard
///         slot. Complements NonUUPSImpl (which has no proxiableUUID at all): this
///         one exercises the DIFFERENT branch of approveUpgrade's ERC-1822 check —
///         `try` succeeds, returned slot doesn't match, revert
///         `UUPSUnsupportedProxiableUUID(slot)`.
contract WrongSlotUUPS is IERC1822Proxiable {
    function proxiableUUID() external pure override returns (bytes32) {
        return keccak256("not.the.erc1967.implementation.slot");
    }
}
