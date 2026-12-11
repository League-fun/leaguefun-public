// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title ReentrantERC20
/// @notice Test-only MALICIOUS ERC20 used to prove the Gateway's reentrancy guards hold.
///
/// It behaves like a normal 6-decimals token (mint + decimals, same as `MockERC20`) but,
/// when "armed", it re-enters a configured target contract from inside its ERC20 `_update`
/// hook — i.e. in the middle of a `transfer` / `transferFrom` while the Gateway is executing
/// a `nonReentrant` function. This models the real threat of a hook / callback token
/// (ERC-777-style `tokensReceived`, or a token with a malicious `_update`) being set as the
/// payment token.
///
/// The re-entrant call is expected to revert with OpenZeppelin's
/// `ReentrancyGuardReentrantCall()` because the Gateway's guard is already engaged. This mock
/// BUBBLES UP that exact revert so the outer, guarded transaction aborts with the guard's
/// custom error — giving the PoC test a precise error to assert on.
contract ReentrantERC20 is ERC20 {
    uint8 private _decimals;

    // ----- Attack configuration -----
    address private _target; // contract to re-enter (the Gateway proxy)
    bytes private _attackData; // calldata to replay (e.g. claim() or applyLeague(...))
    bool private _armed; // master on/off switch for the callback
    bool private _reentering; // one-shot guard: attack once per outer tx, never recurse

    constructor(
        string memory name_,
        string memory symbol_,
        uint8 decimals_
    ) ERC20(name_, symbol_) {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @notice Arm the malicious callback. On the next *real* (non mint/burn) token movement,
    ///         `_update` will re-enter `target` with `data` exactly once.
    /// @param target The contract to re-enter (the Gateway).
    /// @param data   The calldata to replay against `target` (the re-entrant call).
    function arm(address target, bytes calldata data) external {
        _target = target;
        _attackData = data;
        _armed = true;
    }

    /// @notice Disarm the callback (used between setup transfers and the actual attack).
    function disarm() external {
        _armed = false;
    }

    /// @dev The malicious hook. On a real transfer, while armed, re-enter the target once and
    ///      propagate whatever it reverts with. During a Gateway `nonReentrant` call the
    ///      re-entrant call reverts with `ReentrancyGuardReentrantCall()`; bubbling that up
    ///      makes SafeERC20 (and therefore the outer Gateway call) fail with the same error.
    function _update(address from, address to, uint256 value) internal override {
        // Perform the real balance movement first (models a post-transfer hook).
        super._update(from, to, value);

        // Only fire on genuine transfers (skip mint/burn) and never re-enter our own hook,
        // so setup mints/approvals are untouched and there is no infinite recursion.
        if (_armed && !_reentering && from != address(0) && to != address(0)) {
            _reentering = true;
            (bool ok, bytes memory ret) = _target.call(_attackData);
            _reentering = false;
            if (!ok) {
                // Bubble up the exact revert reason (the guard's ReentrancyGuardReentrantCall)
                // so the outer transaction fails with that custom error rather than a generic one.
                assembly {
                    revert(add(ret, 0x20), mload(ret))
                }
            }
        }
    }
}
