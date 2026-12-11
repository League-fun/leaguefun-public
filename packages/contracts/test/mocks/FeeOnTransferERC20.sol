// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title FeeOnTransferERC20
/// @notice Test-only ERC20 that burns a configurable fee on every transfer, so the
///         recipient receives less than `value`. Models USDT's dormant fee switch and
///         deflationary tokens for accounting-safety tests.
contract FeeOnTransferERC20 is ERC20 {
    uint8 private _decimals;
    uint256 public feeBps; // fee taken from every non-mint/non-burn transfer

    constructor(
        string memory name_,
        string memory symbol_,
        uint8 decimals_,
        uint256 feeBps_
    ) ERC20(name_, symbol_) {
        _decimals = decimals_;
        feeBps = feeBps_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function setFeeBps(uint256 newFeeBps) external {
        feeBps = newFeeBps;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        // Pass mints/burns through untouched.
        if (from == address(0) || to == address(0) || feeBps == 0) {
            super._update(from, to, value);
            return;
        }
        uint256 fee = (value * feeBps) / 10000;
        if (fee > 0) {
            super._update(from, address(0xdead), fee);
        }
        super._update(from, to, value - fee);
    }
}
