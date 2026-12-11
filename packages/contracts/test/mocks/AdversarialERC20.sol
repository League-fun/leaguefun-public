// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {MockERC20} from "./MockERC20.sol";

/// @notice Test-only token with configurable payout rejection and transferFrom callback.
contract AdversarialERC20 is MockERC20 {
    bool internal rejectTransfers;
    address internal callbackTarget;
    bytes internal callbackData;

    constructor() MockERC20("Adversarial USD", "aUSD", 6) {}

    function setRejectTransfers(bool value) external {
        rejectTransfers = value;
    }

    function armCallback(address target, bytes calldata data) external {
        callbackTarget = target;
        callbackData = data;
    }

    function clearCallback() external {
        callbackTarget = address(0);
        delete callbackData;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        require(!rejectTransfers && amount != 0, "transfer rejected");
        return super.transfer(to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        if (callbackTarget != address(0)) {
            address target = callbackTarget;
            bytes memory data = callbackData;
            callbackTarget = address(0);
            (bool ok,) = target.call(data);
            require(ok, "callback failed");
        }
        return super.transferFrom(from, to, amount);
    }
}
