// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {console} from "forge-std/console.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {Gateway} from "../../src/Gateway.sol";
import {IGateway} from "../../src/interfaces/IGateway.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {Handler} from "./Handler.sol";

/// @title Gateway solvency & referral invariants (Foundry)
/// @notice A stateful invariant campaign plus a couple of stateless fuzz tests. The
///         Gateway is a UUPS proxy escrowing a payment token; the core safety property is that
///         it can never owe more of that token than it holds. The Handler drives
///         randomized league lifecycles and the invariants below must hold after every
///         single call.
contract GatewayInvariant is Test {
    Gateway internal gateway;
    MockERC20 internal token;
    Handler internal handler;

    address internal admin;
    address internal feeRecipient;
    address internal signerAddr;
    uint256 internal signerPk;
    address internal rescueDest;

    // Mirrors of Gateway's fee constants, pinned against the deployed contract
    // in setUp.
    uint256 internal constant OWNER_FEE_BPS = 500;
    uint256 internal constant TOTAL_BPS = 10000;

    function setUp() public {
        admin = makeAddr("admin");
        feeRecipient = makeAddr("feeRecipient");
        rescueDest = makeAddr("rescueDest");
        (signerAddr, signerPk) = makeAddrAndKey("signer");

        token = new MockERC20("USD Coin", "USDC", 6);

        // Deploy impl + ERC1967 proxy with the atomic 6-arg initialize (there are
        // no reinitializers — aggregates default to 0, which is correct on an
        // empty proxy).
        Gateway impl = new Gateway();
        bytes memory initData =
            abi.encodeCall(Gateway.initialize, (admin, admin, signerAddr, feeRecipient, address(token), 1e6));
        ERC1967Proxy proxy = new ERC1967Proxy(address(impl), initData);
        gateway = Gateway(address(proxy));

        // Pin the mirrored constants to the contract before anything uses them.
        // Both are `public constant` in Gateway.sol, so this is a direct read of
        // the source of truth rather than a second opinion about it: the fee
        // maths below (referral owed, owner fee) is computed from these, so a
        // drifted mirror makes every such assertion agree with the wrong number.
        assertEq(OWNER_FEE_BPS, gateway.OWNER_FEE_BPS(), "OWNER_FEE_BPS mirror drifted from Gateway");
        assertEq(TOTAL_BPS, gateway.TOTAL_BPS(), "TOTAL_BPS mirror drifted from Gateway");

        handler = new Handler(gateway, token, admin, signerAddr, signerPk, rescueDest, feeRecipient);

        // Pin the fuzzable surface to the handler's bounded actions only, so inherited
        // helpers can never be invoked as targets.
        bytes4[] memory selectors = new bytes4[](17);
        selectors[0] = Handler.createLeague.selector;
        selectors[1] = Handler.createSeededLeague.selector;
        selectors[2] = Handler.applyLeague.selector;
        selectors[3] = Handler.applyFree.selector;
        selectors[4] = Handler.sponsorLeague.selector;
        selectors[5] = Handler.distribute.selector;
        selectors[6] = Handler.claim.selector;
        selectors[7] = Handler.claimReferral.selector;
        selectors[8] = Handler.cancelLeague.selector;
        selectors[9] = Handler.rescueTokens.selector;
        selectors[10] = Handler.donate.selector;
        selectors[11] = Handler.buyPRO.selector;
        selectors[12] = Handler.settleMerkle.selector;
        selectors[13] = Handler.claimSettlement.selector;
        selectors[14] = Handler.attackSettlement.selector;
        // Listed twice so sequences create and fill enough leagues to settle and cancel.
        selectors[15] = Handler.applyLeague.selector;
        selectors[16] = Handler.createLeague.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    // --------------------------------------------------------------------- //
    //                            Invariants                                 //
    // --------------------------------------------------------------------- //

    function _liabilities() internal view returns (uint256) {
        return gateway.totalClaimable() + gateway.referralPool() + gateway.activePrizepool()
            + gateway.merkleLiability();
    }

    /// @notice The contract balance covers every escrow and withdrawal liability,
    ///         including the published Merkle totals not yet claimed.
    function invariant_solvency() public view {
        assertGe(token.balanceOf(address(gateway)), _liabilities(), "Gateway under-collateralized");
    }

    /// @notice The referral pool always covers the sum of unclaimed referral debts —
    ///         atomic funding at apply-time makes this a permanent invariant. Under our
    ///         design `_referralPool` doubles as the outstanding-debt counter.
    function invariant_referralPoolCoversClaimable() public view {
        assertGe(
            gateway.referralPool(),
            handler.sumReferralClaimable(),
            "referralPool < sum(_referralClaimable) - atomic funding broken"
        );
    }

    /// @notice The activePrizepool aggregate stays exactly in sync with the summed prizepool
    ///         of every league still in Active status (distribute, publish, and cancel move
    ///         a league out of the bucket and decrement the aggregate by the same amount).
    function invariant_activePrizepoolMatchesActiveLeagues() public view {
        assertEq(
            gateway.activePrizepool(), handler.sumActivePrizepools(), "activePrizepool desynced from Active leagues"
        );
    }

    /// @notice I1 (exact form): the contract's balance decomposes EXACTLY into tracked
    ///         liabilities plus the ghost-tracked excess (donations + truncation dust +
    ///         cancelled treasury seeds - rescues - seeds). Every wei is accounted for,
    ///         so `rescueTokens` can only ever move that excess.
    function invariant_balanceIdentityExact() public view {
        assertEq(
            token.balanceOf(address(gateway)),
            _liabilities() + handler.ghostExcess(),
            "balance != liabilities + tracked excess"
        );
        // The contract's own excess views agree with the ghost.
        assertEq(gateway.allocablePrizepool(), handler.ghostExcess(), "allocable != ghost excess");
        assertEq(gateway.rescuable(address(token)), handler.ghostExcess(), "rescuable != ghost excess");
    }

    /// @notice I3/I4/I8: aggregate counters match the ghost accounting.
    function invariant_aggregatesMatchGhosts() public view {
        assertEq(gateway.totalClaimable(), handler.ghostTotalClaimable(), "totalClaimable != ghost");
        assertEq(gateway.activePrizepool(), handler.ghostActivePrizepool(), "activePrizepool != ghost");
        assertEq(gateway.referralPool(), handler.ghostReferralPool(), "referralPool != ghost");
        assertEq(gateway.merkleLiability(), handler.ghostMerkleLiability(), "Merkle liability != ghost");
    }

    /// @notice Each Merkle league pays at most its own published total, and the global
    ///         liability is exactly the sum of what each league still owes, so a claim
    ///         never draws on another league.
    function invariant_perLeagueLiabilities() public view {
        uint256 owed;
        uint256 n = handler.leagueCount();
        for (uint256 i = 0; i < n; i++) {
            uint256 id = handler.leagueIds(i);
            IGateway.MerkleLeague memory league = gateway.merkleLeague(id);
            assertLe(league.paid, league.total, "league paid > published total");
            assertEq(league.total - league.paid, handler.ghostSettlementRemaining(id), "league remaining != ghost");
            owed += league.total - league.paid;
        }
        assertEq(gateway.merkleLiability(), owed, "global liability != sum of leagues");
    }

    /// @notice Modes never change, and a Merkle league never keeps a player list.
    function invariant_modesAreStable() public view {
        uint256 n = handler.leagueCount();
        for (uint256 i = 0; i < n; i++) {
            uint256 id = handler.leagueIds(i);
            IGateway.MerkleLeague memory league = gateway.merkleLeague(id);
            if (!handler.ghostMerkle(id)) {
                assertEq(uint256(league.mode), uint256(IGateway.SettlementMode.Legacy), "legacy league changed mode");
                continue;
            }
            assertEq(uint256(league.mode), uint256(IGateway.SettlementMode.Merkle), "Merkle mode lost");
            assertEq(gateway.getLeaguePlayers(id).length, 0, "Merkle league appended players[]");
        }
    }

    /// @notice I6 + I8: every league's status and prizepool storage match the ghost
    ///         transition machine (Active -> Completed | Cancelled, never back; prizepool
    ///         changes only through apply, sponsorLeague, or a seeded create).
    function invariant_leagueStateMatchesGhosts() public view {
        uint256 n = handler.leagueCount();
        for (uint256 i = 0; i < n; i++) {
            uint256 id = handler.leagueIds(i);
            IGateway.League memory lg = gateway.getLeague(id);
            assertEq(uint256(lg.status), uint256(handler.ghostStatus(id)), "league status != ghost");
            assertEq(lg.prizepool, handler.ghostPrizepool(id), "league prizepool != ghost");
        }
    }

    /// @notice I3/I4/I7: per-actor claimables and referral claimables match the ghosts.
    function invariant_claimablesMatchGhosts() public view {
        uint256 n = handler.actorCount();
        for (uint256 i = 0; i < n; i++) {
            address actor = handler.actors(i);
            assertEq(gateway.getClaimable(actor), handler.ghostClaimable(actor), "claimable != ghost");
            assertEq(
                gateway.referralClaimable(actor), handler.ghostReferralClaimable(actor), "referralClaimable != ghost"
            );
        }
    }

    /// @notice I5: per-address voucher nonces advance by exactly one per accepted voucher
    ///         of either version and never repeat or decrease.
    function invariant_nonceIntegrity() public view {
        uint256 n = handler.actorCount();
        for (uint256 i = 0; i < n; i++) {
            address actor = handler.actors(i);
            assertEq(gateway.getNonce(actor), handler.ghostNonce(actor), "nonce != accepted voucher count");
        }
    }

    /// @notice I7 (atomic funding, exact form): the referral pool EQUALS the summed
    ///         unclaimed referral debt — funded at accrual, drained at claim.
    function invariant_referralPoolEqualsOutstanding() public view {
        assertEq(gateway.referralPool(), handler.sumReferralClaimable(), "referralPool != sum(referralClaimable)");
    }

    /// @notice I2 (aggregate): everything the feeRecipient ever received equals the sum
    ///         of residual owner fees (fee - referral carve-out) plus PRO payments.
    function invariant_feeConservation() public view {
        assertEq(
            token.balanceOf(feeRecipient), handler.ghostFeesForwarded(), "feeRecipient balance != forwarded fees + PRO"
        );
    }

    /// @notice Surfaces the handler's per-action post-condition checks (fail_on_revert
    ///         is false, so they record violations instead of reverting).
    function invariant_noPostConditionViolations() public view {
        assertEq(handler.violationCount(), 0, handler.lastViolation());
    }

    /// @notice Logs the action mix of the FINAL sequence (handler state resets in setUp each
    ///         run, so these counters reflect one sequence, not the whole campaign). Forge's
    ///         own per-selector Metrics table is the authoritative cross-run aggregate; this
    ///         additionally surfaces internal no-ops, which the Metrics table can't see.
    function afterInvariant() external view {
        console.log("--- handler call distribution ---");
        console.log("createLeague       ", handler.createCalls());
        console.log("createSeeded       ", handler.seededCreateCalls());
        console.log("applyLeague        ", handler.applyCalls());
        console.log("applyFree          ", handler.freeApplyCalls());
        console.log("sponsorLeague      ", handler.sponsorCalls());
        console.log("distribute         ", handler.distributeCalls());
        console.log("publishSettlement  ", handler.publishCalls());
        console.log("claim              ", handler.claimCalls());
        console.log("claimReferral      ", handler.claimReferralCalls());
        console.log("claimSettlement    ", handler.claimSettlementCalls());
        console.log("attacks (reverted) ", handler.attackCalls());
        console.log("cancelLeague       ", handler.cancelCalls());
        console.log("rescueTokens       ", handler.rescueCalls());
        console.log("donate             ", handler.donateCalls());
        console.log("buyPRO             ", handler.buyProCalls());
        console.log("no-op (ineligible) ", handler.noopCalls());
        console.log("leagues created    ", handler.leagueCount());
    }

    // --------------------------------------------------------------------- //
    //                       Stateless fuzz tests                            //
    // --------------------------------------------------------------------- //

    /// @notice The handler actions the campaign relies on do real work: a scripted
    ///         sequence reaches every Merkle path, and every attack reverts.
    function test_handlerReachesEveryMerklePath() public {
        handler.createLeague(0, true);
        handler.createLeague(1, true);
        handler.createLeague(2, false);
        handler.applyLeague(0, 0, 100e6, 0, 0, false);
        handler.applyLeague(1, 0, 50e6, 0, 0, false);
        handler.applyFree(2, 0);
        handler.sponsorLeague(3, 0, 7e6);
        handler.applyLeague(0, 1, 30e6, 3, 1000, true);
        handler.sponsorLeague(4, 1, 5e6);
        handler.applyLeague(5, 2, 20e6, 0, 0, false);
        handler.settleMerkle(0, 2);
        handler.claimSettlement(0, 0);
        handler.attackSettlement(0, 0, 0, 1);
        handler.attackSettlement(0, 0, 2, 0);
        handler.cancelLeague(1);
        handler.claimSettlement(1, 0);
        handler.attackSettlement(1, 0, 0, 1);
        handler.attackSettlement(1, 0, 1, 0);
        handler.cancelLeague(2);
        handler.claim(5);

        assertEq(handler.publishCalls(), 2, "a prize list and a refund list were published");
        assertEq(handler.claimSettlementCalls(), 2, "a prize and a refund were claimed");
        assertEq(handler.attackCalls(), 4, "every attack reached the Gateway");
        assertEq(handler.cancelCalls(), 2, "both modes cancelled");
        assertEq(handler.violationCount(), 0, handler.lastViolation());
        invariant_balanceIdentityExact();
        invariant_perLeagueLiabilities();
        invariant_modesAreStable();
    }

    /// @notice For any single bounded entry, the contract stays solvent and the whole
    ///         prize contribution lands in activePrizepool (plain ERC20 => received == amount).
    function testFuzz_applyLeagueKeepsSolvency(uint256 amount) public {
        amount = bound(amount, 1e6, 1_000_000e6);
        address player = address(0xA11CE);

        uint256 leagueId = _create(player);
        _apply(player, leagueId, amount, address(0), 0);

        _assertSolvent();

        uint256 ownerFee = (amount * OWNER_FEE_BPS) / TOTAL_BPS;
        assertEq(gateway.activePrizepool(), amount - ownerFee, "prize contribution mismatch");
        assertEq(gateway.referralPool(), 0, "no referral expected");
    }

    /// @notice A referred entry correctly credits per-referrer claimable and the referral
    ///         pool by the carved share of the ownerFee (atomic funding). The solvency
    ///         invariant still holds.
    function testFuzz_referralAccruesCorrectDebt(uint256 amount, uint256 bps) public {
        amount = bound(amount, 1e6, 1_000_000e6);
        bps = bound(bps, 1, gateway.MAX_REFERRAL_BPS());
        address player = address(0xA11CE);
        address referrer = address(0xB0B);

        uint256 leagueId = _create(player);
        uint256 poolBefore = gateway.referralPool();
        _apply(player, leagueId, amount, referrer, bps);

        _assertSolvent();

        uint256 ownerFee = (amount * OWNER_FEE_BPS) / TOTAL_BPS;
        uint256 expectedOwed = (ownerFee * bps) / TOTAL_BPS;
        assertEq(gateway.referralPool(), poolBefore + expectedOwed, "referral pool not incremented atomically");
        assertEq(gateway.referralClaimable(referrer), expectedOwed, "per-referrer claimable mismatch");
    }

    // --------------------------------------------------------------------- //
    //                              Helpers                                  //
    // --------------------------------------------------------------------- //

    function _assertSolvent() internal view {
        assertGe(token.balanceOf(address(gateway)), _liabilities());
    }

    function _create(address player) internal returns (uint256 leagueId) {
        leagueId = gateway.nextLeagueId();
        IGateway.Voucher memory v = _signVoucher(player, leagueId, Gateway.createLeague.selector, 0, address(0), 0);
        vm.prank(player);
        gateway.createLeague(v);
    }

    function _apply(address player, uint256 leagueId, uint256 amount, address referrer, uint256 bps) internal {
        token.mint(player, amount);
        vm.prank(player);
        token.approve(address(gateway), amount);
        IGateway.Voucher memory v = _signVoucher(player, leagueId, Gateway.applyLeague.selector, amount, referrer, bps);
        vm.prank(player);
        gateway.applyLeague(leagueId, v);
    }

    function _signVoucher(
        address caller,
        uint256 leagueId,
        bytes4 selector,
        uint256 expectedValue,
        address referrer,
        uint256 referralBps
    ) internal view returns (IGateway.Voucher memory voucher) {
        uint256 nonce = gateway.getNonce(caller);
        uint256 deadline = block.timestamp + 3650 days;
        bytes32 structHash = keccak256(
            abi.encode(
                gateway.VOUCHER_TYPEHASH(),
                caller,
                leagueId,
                selector,
                nonce,
                deadline,
                expectedValue,
                uint256(0), // initialPrizepool — 9-field typehash
                referrer,
                referralBps
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", gateway.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        voucher = IGateway.Voucher({
            caller: caller,
            leagueId: leagueId,
            functionSelector: selector,
            nonce: nonce,
            deadline: deadline,
            expectedValue: expectedValue,
            initialPrizepool: 0,
            referrer: referrer,
            referralBps: referralBps,
            signature: abi.encodePacked(r, s, v)
        });
    }
}
