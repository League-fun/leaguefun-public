// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/ReentrancyGuardUpgradeable.sol";

import {Gateway} from "../src/Gateway.sol";
import {IGateway} from "../src/interfaces/IGateway.sol";
import {MerkleProofs} from "./MerkleProofs.sol";
import {GatewayFixture} from "./GatewayFixture.sol";
import {ReentrantERC20} from "./mocks/ReentrantERC20.sol";

// -----------------------------------------------------------------------------
// Reentrancy proof-of-concept.
//
// `applyLeague`, `claim`, `claimReferral`, `sponsorLeague` and `claimSettlement`
// are all `nonReentrant`. This suite proves the guards actually hold by making the
// PAYMENT TOKEN itself malicious: `ReentrantERC20` re-enters the Gateway from
// inside its ERC-20 `_update` hook — the exact threat a hook / callback token
// (ERC-777-style `tokensReceived`, or a token with a malicious `_update`) poses.
// Every case armed against a guarded function asserts OpenZeppelin's
// `ReentrancyGuardUpgradeable.ReentrancyGuardReentrantCall` and then checks the
// re-entry left NO trace / caused no double-withdraw. A disarmed control proves
// the mock is a normal working ERC-20, so the reverts are the guard, not a
// broken token. The `createLeague` cases are the exception: that function is
// deliberately unguarded, so they assert what the re-entry does instead.
//
// HOW THE MALICIOUS TOKEN IS INSTALLED — and how reachable it is.
// The Gateway has NO `setPaymentToken`: the escrow token is immutable after
// `initialize` (see the "_paymentToken is intentionally immutable" block in
// Gateway.sol). So this fixture
// injects `ReentrantERC20` as the payment token in `initialize` itself. Be
// honest about what that models: with no setter, a malicious payment token is
// reachable only at DEPLOY time or through a compromised UPGRADE — both of which
// require the ADMIN Safe, a trusted role. This suite therefore proves GUARD
// DEPTH (the nonReentrant locks are real and cover every money-moving path),
// not an externally exploitable path against the live USDC deployment.
//
// There is no `topUpReferralPool` case: referral funding is atomic at
// apply-time, so there is no such entry point to attack. The OTHER nonReentrant
// token-pulling entry point that protects applyLeague's balance-delta read is
// `sponsorLeague`, which this suite arms (case 5).
// -----------------------------------------------------------------------------
contract ReentrancyTest is GatewayFixture {
    ReentrantERC20 internal evil;

    uint256 internal constant ENTRY = 100e6; // 100 USDC-equivalent (6 decimals)

    /// @dev Full deploy mirroring the live shape, but with the malicious token as
    ///      the payment token from `initialize`. Does NOT call super.setUp(): the
    ///      base fixture hardwires MockERC20, and the point here is a Gateway born
    ///      pointing at the hostile token. Inherited voucher helpers
    ///      (`_makeVoucher`, `_createLeague`) work against any proxy/token, so
    ///      they are reused; token movement uses the `evil`-specific helpers below.
    function setUp() public override {
        vm.warp(1_700_000_000);

        admin = makeAddr("admin");
        maintainer = makeAddr("maintainer");
        feeRecipient = makeAddr("feeRecipient");
        (signer, signerPk) = makeAddrAndKey("signer");
        (, strangerPk) = makeAddrAndKey("stranger");
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        carol = makeAddr("carol"); // referrer
        dan = makeAddr("dan"); // sponsor

        evil = new ReentrantERC20("Evil USD", "EVIL", 6);

        implementation = new Gateway();
        ERC1967Proxy proxy = new ERC1967Proxy(
            address(implementation),
            abi.encodeCall(Gateway.initialize, (admin, maintainer, signer, feeRecipient, address(evil), PRO_PRICE))
        );
        gateway = Gateway(address(proxy));
    }

    // -------- evil-token helpers --------

    /// @dev Fund + approve + apply for `player`, using the malicious token. Leaves
    ///      the token in whatever armed/disarmed state the caller set.
    function _applyEvil(address player, uint256 leagueId, uint256 amount, address referrer, uint256 referralBps)
        internal
    {
        if (amount > 0) {
            evil.mint(player, amount);
            vm.prank(player);
            evil.approve(address(gateway), amount);
        }
        IGateway.Voucher memory voucher =
            _makeVoucher(player, leagueId, IGateway.applyLeague.selector, amount, referrer, referralBps);
        vm.prank(player);
        gateway.applyLeague(leagueId, voucher);
    }

    // -------- Control --------

    /// @notice A DISARMED hook token behaves like a normal ERC-20: apply, distribute,
    ///         and claim all succeed. Proves the reverts in the armed cases below come
    ///         from the re-entrancy guard, not from a broken token.
    function test_control_disarmedTokenIsNormalERC20() public {
        uint256 leagueId = _createLeague();

        _applyEvil(alice, leagueId, ENTRY, address(0), 0);
        _applyEvil(bob, leagueId, ENTRY, address(0), 0);

        address[] memory winners = new address[](2);
        winners[0] = alice;
        winners[1] = bob;
        uint256[] memory pct = new uint256[](2);
        pct[0] = 5000;
        pct[1] = 5000;
        vm.prank(signer);
        gateway.distribute(leagueId, winners, pct);

        vm.prank(alice);
        gateway.claim();
        vm.prank(bob);
        gateway.claim();

        // Each got 95% of ENTRY back as prize (5% owner fee taken at apply).
        assertGt(evil.balanceOf(alice), 0, "disarmed token failed to pay out");
        assertEq(evil.balanceOf(alice), 95e6);
        assertEq(evil.balanceOf(bob), 95e6);
    }

    // -------- Armed case 2: re-enter applyLeague during the deposit pull --------

    /// @notice Re-entering `applyLeague` with the SAME calldata during its
    ///         `safeTransferFrom` pull trips the guard: the outer call already holds
    ///         the nonReentrant lock. The aborted apply leaves no trace.
    function test_blocks_reenterApplyLeagueDuringPull() public {
        uint256 leagueId = _createLeague();
        address attacker = bob; // fresh nonce (alice is the league creator)

        evil.mint(attacker, ENTRY);
        vm.prank(attacker);
        evil.approve(address(gateway), ENTRY);
        IGateway.Voucher memory voucher =
            _makeVoucher(attacker, leagueId, IGateway.applyLeague.selector, ENTRY, address(0), 0);

        // Arm: re-enter applyLeague mid-pull with identical calldata.
        evil.arm(address(gateway), abi.encodeCall(Gateway.applyLeague, (leagueId, voucher)));

        vm.prank(attacker);
        vm.expectRevert(ReentrancyGuardUpgradeable.ReentrancyGuardReentrantCall.selector);
        gateway.applyLeague(leagueId, voucher);

        // No trace: attacker not joined, prizepool untouched, nonce not consumed.
        assertFalse(gateway.isPlayerInLeague(leagueId, attacker));
        assertEq(gateway.getLeague(leagueId).prizepool, 0);
        assertEq(gateway.getNonce(attacker), 0);
    }

    // -------- Armed case 3: cross-function claim() during applyLeague's pull --------

    /// @notice The ReentrancyGuard is a SINGLE lock shared across the contract, so a
    ///         cross-function re-entry — calling `claim()` mid-`applyLeague` pull — is
    ///         blocked just the same.
    function test_blocks_crossFunctionClaimDuringApplyLeague() public {
        uint256 leagueId = _createLeague();
        address attacker = bob; // fresh nonce (alice is the league creator)

        evil.mint(attacker, ENTRY);
        vm.prank(attacker);
        evil.approve(address(gateway), ENTRY);
        IGateway.Voucher memory voucher =
            _makeVoucher(attacker, leagueId, IGateway.applyLeague.selector, ENTRY, address(0), 0);

        // Arm: re-enter a DIFFERENT guarded function (claim) during the pull.
        evil.arm(address(gateway), abi.encodeCall(Gateway.claim, ()));

        vm.prank(attacker);
        vm.expectRevert(ReentrancyGuardUpgradeable.ReentrancyGuardReentrantCall.selector);
        gateway.applyLeague(leagueId, voucher);

        assertFalse(gateway.isPlayerInLeague(leagueId, attacker));
    }

    // -------- Armed case 4: re-enter claim() during payout (double-withdraw) --------

    /// @notice The classic double-withdraw: when `claim()` transfers the payout, the
    ///         token re-enters `claim()`. The outer claim holds the lock, so the
    ///         re-entrant call is rejected and NOTHING is paid — the claimable is
    ///         intact and the attacker received zero.
    function test_blocks_reenterClaimDuringPayout() public {
        uint256 leagueId = _createLeague();

        // Two disarmed applies fund the pool; distribute so alice has a real claimable.
        _applyEvil(alice, leagueId, ENTRY, address(0), 0);
        _applyEvil(bob, leagueId, ENTRY, address(0), 0);
        address[] memory winners = new address[](2);
        winners[0] = alice;
        winners[1] = bob;
        uint256[] memory pct = new uint256[](2);
        pct[0] = 5000;
        pct[1] = 5000;
        vm.prank(signer);
        gateway.distribute(leagueId, winners, pct);

        uint256 owed = gateway.getClaimable(alice);
        assertGt(owed, 0);

        // Arm: when the payout transfers gateway -> alice, re-enter claim().
        evil.arm(address(gateway), abi.encodeCall(Gateway.claim, ()));

        vm.prank(alice);
        vm.expectRevert(ReentrancyGuardUpgradeable.ReentrancyGuardReentrantCall.selector);
        gateway.claim();

        // No double-withdraw: the whole tx reverted — claimable intact, nothing received.
        assertEq(gateway.getClaimable(alice), owed, "claimable must be untouched");
        assertEq(evil.balanceOf(alice), 0, "attacker must have received nothing");
    }

    // -------- Armed case 5: re-enter sponsorLeague during its pull --------

    /// @notice `sponsorLeague` is the OTHER `nonReentrant` function that pulls tokens
    ///         in, so a callback
    ///         token must not be able to re-enter it (which would also let a concurrent
    ///         top-up corrupt `applyLeague`'s balance-delta read). Re-entering it
    ///         mid-pull is blocked, and nothing is committed.
    function test_blocks_reenterSponsorLeagueDuringPull() public {
        uint256 leagueId = _createMerkleLeague(0);

        evil.mint(dan, ENTRY);
        vm.prank(dan);
        evil.approve(address(gateway), ENTRY);

        // Arm: re-enter sponsorLeague during its own pull.
        evil.arm(address(gateway), abi.encodeCall(Gateway.sponsorLeague, (leagueId, ENTRY)));

        vm.prank(dan);
        vm.expectRevert(ReentrancyGuardUpgradeable.ReentrancyGuardReentrantCall.selector);
        gateway.sponsorLeague(leagueId, ENTRY);

        // Nothing committed: prizepool and the active bucket stayed empty.
        assertEq(gateway.getLeague(leagueId).prizepool, 0);
        assertEq(gateway.activePrizepool(), 0);
    }

    // -------- Armed case 5b: re-enter claimSettlement during a refund payout --------

    /// @notice The refund payout is guarded too: a callback that replays the same
    ///         claim mid-transfer is blocked, and the leaf stays unclaimed.
    function test_blocks_reenterClaimRefundDuringPayout() public {
        uint256 leagueId = _createMerkleLeague(0);
        evil.mint(dan, ENTRY);
        vm.prank(dan);
        evil.approve(address(gateway), ENTRY);
        vm.prank(dan);
        gateway.sponsorLeague(leagueId, ENTRY);
        refunds[leagueId].push(Entry(dan, ENTRY));
        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);
        vm.prank(signer);
        gateway.publishSettlement(leagueId, true, MerkleProofs.root(_leaves(refunds[leagueId])), ENTRY, LIST_HASH);

        bytes32[] memory proof = MerkleProofs.proof(_leaves(refunds[leagueId]), 0);
        bytes memory claimData = abi.encodeCall(Gateway.claimSettlement, (leagueId, 0, dan, ENTRY, proof));
        evil.arm(address(gateway), claimData);

        vm.expectRevert(ReentrancyGuardUpgradeable.ReentrancyGuardReentrantCall.selector);
        gateway.claimSettlement(leagueId, 0, dan, ENTRY, proof);

        assertFalse(gateway.isSettlementClaimed(leagueId, 0), "refund leaf must stay unclaimed");
        assertEq(evil.balanceOf(dan), 0, "sponsor must have received nothing");
    }

    // -------- Armed case 6: re-enter claimReferral during the referral payout --------

    /// @notice `claimReferral` moves tokens too and is `nonReentrant`. Accrue a real
    ///         referral debt for carol, then re-enter `claimReferral()` during her
    ///         payout — blocked, with no double-withdraw of the referral pool.
    function test_blocks_reenterClaimReferralDuringPayout() public {
        uint256 leagueId = _createLeague();

        // alice applies with carol as referrer at 50% of the owner fee (disarmed),
        // accruing carol a real referral claimable funded from the owner fee.
        _applyEvil(alice, leagueId, ENTRY, carol, 5000);
        uint256 owed = gateway.referralClaimable(carol);
        assertGt(owed, 0);
        assertEq(gateway.referralPool(), owed);

        // Arm: when claimReferral pays carol, the token re-enters claimReferral().
        evil.arm(address(gateway), abi.encodeCall(Gateway.claimReferral, ()));

        vm.prank(carol);
        vm.expectRevert(ReentrancyGuardUpgradeable.ReentrancyGuardReentrantCall.selector);
        gateway.claimReferral();

        // No double-withdraw: debt and pool intact, carol received nothing.
        assertEq(gateway.referralClaimable(carol), owed, "referral debt must be untouched");
        assertEq(gateway.referralPool(), owed, "referral pool must be untouched");
        assertEq(evil.balanceOf(carol), 0, "referrer must have received nothing");
    }

    // -------- createLeague: documented exception, both halves pinned --------

    /// @notice `createLeague` is not `nonReentrant`. An unseeded create re-entered during
    ///         a sponsorship pull opens an empty league and books nothing, so that half
    ///         of the exception is harmless on-chain.
    function test_createLeague_unseededReentryBooksNothing() public {
        uint256 leagueId = _createMerkleLeague(0);
        evil.mint(dan, ENTRY);
        vm.prank(dan);
        evil.approve(address(gateway), ENTRY);

        // The voucher names the token, because the token is the re-entering caller.
        IGateway.Voucher memory create =
            _makeVoucher(address(evil), 0, IGateway.createLeague.selector, 0, address(0), 0);
        evil.arm(address(gateway), abi.encodeCall(Gateway.createLeague, (create)));
        uint256 reentered = gateway.nextLeagueId();

        vm.prank(dan);
        gateway.sponsorLeague(leagueId, ENTRY);

        assertEq(gateway.nextLeagueId(), reentered + 1, "the re-entrant create ran");
        assertEq(gateway.getLeague(reentered).prizepool, 0);
        assertEq(gateway.activePrizepool(), ENTRY, "only the sponsorship is booked");
        assertEq(gateway.allocablePrizepool(), 0);
    }

    /// @notice The other half: a SEEDED create re-entered during the same pull reads the
    ///         in-flight amount as excess and books a seed the contract cannot cover.
    ///         Only the off-chain rule that seeded vouchers go to the scheduler wallet
    ///         keeps this out of reach (docs/THREAT_MODEL.md section 1).
    function test_createLeague_seededReentryOverbooks() public {
        uint256 leagueId = _createMerkleLeague(0);
        evil.mint(dan, ENTRY);
        vm.prank(dan);
        evil.approve(address(gateway), ENTRY);

        IGateway.Voucher memory create =
            _makeVoucher(address(evil), 0, IGateway.createLeague.selector, 0, ENTRY, address(0), 0);
        evil.arm(address(gateway), abi.encodeCall(Gateway.createLeague, (create)));

        vm.prank(dan);
        gateway.sponsorLeague(leagueId, ENTRY);

        assertEq(evil.balanceOf(address(gateway)), ENTRY);
        assertEq(gateway.activePrizepool(), 2 * ENTRY, "the seed and the sponsorship share one deposit");
    }

    // -------- distribute: documented absence of a token-reentrancy surface --------

    /// @notice `distribute` cannot be armed, for a structural reason worth pinning:
    ///         it moves NO tokens: it only credits `_claimables` (the payout is deferred to the
    ///         guarded `claim()`, case 4). So the malicious token's `_update` hook is
    ///         never invoked during `distribute`, and there is no re-entry to block —
    ///         which is why `distribute` is safely NOT `nonReentrant`. This test arms
    ///         the token with `claim()` calldata across a `distribute` and asserts the
    ///         hook never fired: distribute completes and credits the exact expected
    ///         amount (a stray re-entrant claim would have zeroed or disturbed it).
    function test_distribute_hasNoTokenReentrancySurface() public {
        uint256 leagueId = _createLeague();
        _applyEvil(alice, leagueId, ENTRY, address(0), 0); // disarmed; pool = 95e6

        // Arm with claim() — inert, because distribute makes no token call.
        evil.arm(address(gateway), abi.encodeCall(Gateway.claim, ()));

        address[] memory winners = new address[](1);
        winners[0] = alice;
        uint256[] memory pct = new uint256[](1);
        pct[0] = 10000;
        vm.prank(signer);
        gateway.distribute(leagueId, winners, pct); // must NOT revert

        // Credited exactly the whole pool; the armed hook never fired mid-distribute.
        assertEq(gateway.getClaimable(alice), 95e6);
        assertEq(evil.balanceOf(alice), 0, "no payout happens in distribute");
    }
}
