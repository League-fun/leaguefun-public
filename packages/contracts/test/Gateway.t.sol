// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

import {IGateway} from "../src/interfaces/IGateway.sol";
import {GatewayV2} from "./mocks/GatewayV2Mock.sol";
import {GatewayFixture} from "./GatewayFixture.sol";

/// @notice Smoke tests for the production Gateway. Deploy fixture and voucher
///         helpers live in GatewayFixture.sol.
contract GatewayTest is GatewayFixture {
    // -------- League lifecycle --------

    function test_createLeague_viaVoucher() public {
        uint256 leagueId = _createLeague();
        assertEq(leagueId, 1);
        IGateway.League memory league = gateway.getLeague(leagueId);
        assertEq(league.id, 1);
        assertEq(league.prizepool, 0);
        assertEq(uint256(league.status), uint256(IGateway.LeagueStatus.Active));
        assertEq(gateway.nextLeagueId(), 2);
    }

    function test_createLeague_treasurySeeded() public {
        // Fund the treasury bucket by sending USDC directly to the contract.
        usdc.mint(address(gateway), 500e6);
        assertEq(gateway.allocablePrizepool(), 500e6);

        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueSeeded(1, 300e6);
        uint256 leagueId = _createSeededLeague(300e6);

        assertEq(gateway.getLeague(leagueId).prizepool, 300e6);
        assertEq(gateway.activePrizepool(), 300e6);
        assertEq(gateway.allocablePrizepool(), 200e6); // remaining excess
    }

    function test_applyLeague_pullsFeeAndSplits() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);

        // 5% owner fee straight to feeRecipient, 95% held as prize pool.
        assertEq(usdc.balanceOf(feeRecipient), 5e6);
        assertEq(usdc.balanceOf(address(gateway)), 95e6);
        assertEq(usdc.balanceOf(alice), 0);
        assertEq(gateway.getLeague(leagueId).prizepool, 95e6);
        assertEq(gateway.activePrizepool(), 95e6);
        assertTrue(gateway.isPlayerInLeague(leagueId, alice));
    }

    /// @notice Free-league support check: applyLeague with a zero entry fee is
    ///         FIRST-CLASS on this base — the contract explicitly skips the
    ///         ERC20 transfer for expectedValue == 0 (free apply), registers the
    ///         player, and consumes the nonce. No token movement at all.
    function test_applyLeague_zeroEntryFee_freeLeagueProbe() public {
        uint256 leagueId = _createLeague();
        IGateway.Voucher memory voucher = _makeVoucher(alice, leagueId, IGateway.applyLeague.selector, 0, address(0), 0);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);

        assertTrue(gateway.isPlayerInLeague(leagueId, alice));
        assertEq(gateway.getLeague(leagueId).prizepool, 0);
        assertEq(usdc.balanceOf(feeRecipient), 0);
        assertEq(usdc.balanceOf(address(gateway)), 0);
    }

    function test_distributeAndClaim_happyPath() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);
        _applyLeague(bob, leagueId, ENTRY_FEE, address(0), 0);
        assertEq(gateway.getLeague(leagueId).prizepool, 190e6);

        address[] memory players = new address[](2);
        players[0] = alice;
        players[1] = bob;
        uint256[] memory percentages = new uint256[](2);
        percentages[0] = 6000; // 60%
        percentages[1] = 4000; // 40%

        vm.prank(signer);
        gateway.distribute(leagueId, players, percentages);

        assertEq(uint256(gateway.getLeague(leagueId).status), uint256(IGateway.LeagueStatus.Completed));
        assertEq(gateway.getClaimable(alice), 114e6);
        assertEq(gateway.getClaimable(bob), 76e6);
        assertEq(gateway.totalClaimable(), 190e6);
        assertEq(gateway.activePrizepool(), 0);

        vm.prank(alice);
        gateway.claim();
        vm.prank(bob);
        gateway.claim();

        assertEq(usdc.balanceOf(alice), 114e6);
        assertEq(usdc.balanceOf(bob), 76e6);
        assertEq(usdc.balanceOf(address(gateway)), 0);
        assertEq(gateway.getClaimable(alice), 0);
        assertEq(gateway.totalClaimable(), 0);
    }

    function test_distribute_nonSignerReverts() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);

        address[] memory players = new address[](1);
        players[0] = alice;
        uint256[] memory percentages = new uint256[](1);
        percentages[0] = 10000;

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, alice, gateway.SIGNER_ROLE()
            )
        );
        vm.prank(alice);
        gateway.distribute(leagueId, players, percentages);
    }

    // -------- Voucher security --------

    function test_voucher_replayReverts() public {
        // Replay a createLeague voucher — the pure nonce path. (Replaying an
        // applyLeague voucher would trip AlreadyInLeague first, since the
        // membership check runs before signature verification.)
        IGateway.Voucher memory voucher = _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, address(0), 0);
        vm.prank(alice);
        gateway.createLeague(voucher);

        // Same voucher again: nonce already consumed.
        vm.expectRevert(IGateway.InvalidNonce.selector);
        vm.prank(alice);
        gateway.createLeague(voucher);
    }

    function test_voucher_wrongSignerReverts() public {
        IGateway.Voucher memory voucher = _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, address(0), 0);
        voucher.signature = _signVoucher(voucher, strangerPk); // key without SIGNER_ROLE

        vm.expectRevert(IGateway.InvalidSignature.selector);
        vm.prank(alice);
        gateway.createLeague(voucher);
    }

    function test_voucher_expiredReverts() public {
        IGateway.Voucher memory voucher = _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, address(0), 0);
        vm.warp(voucher.deadline + 1);

        vm.expectRevert(IGateway.VoucherExpired.selector);
        vm.prank(alice);
        gateway.createLeague(voucher);
    }

    // -------- Pause --------

    function test_pause_blocksApplyLeague() public {
        uint256 leagueId = _createLeague();
        usdc.mint(alice, ENTRY_FEE);
        vm.prank(alice);
        usdc.approve(address(gateway), ENTRY_FEE);
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, leagueId, IGateway.applyLeague.selector, ENTRY_FEE, address(0), 0);

        vm.prank(maintainer);
        gateway.pause();

        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);

        // Unpause restores service.
        vm.prank(maintainer);
        gateway.unpause();
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);
        assertTrue(gateway.isPlayerInLeague(leagueId, alice));
    }

    // -------- Two-step upgrade --------

    /// @dev This base has NO reinitializers (atomic initialize == version 1), so
    ///      the upgrade can carry a real reinitializer(2) call in its data — the
    ///      exact shape a mainnet upgrade through the Safe would use.
    function test_upgrade_twoStepProposeApprove() public {
        GatewayV2 v2Impl = new GatewayV2();
        bytes memory data = abi.encodeCall(GatewayV2.initializeV2Mock, ());

        // Non-maintainer cannot propose.
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, alice, gateway.MAINTAINER_ROLE()
            )
        );
        vm.prank(alice);
        gateway.proposeUpgrade(address(v2Impl), data);

        // MAINTAINER proposes, ADMIN approves.
        vm.prank(maintainer);
        gateway.proposeUpgrade(address(v2Impl), data);
        assertEq(gateway.pendingUpgrade().newImplementation, address(v2Impl));

        vm.prank(admin);
        gateway.approveUpgrade(address(v2Impl), data);

        assertEq(GatewayV2(address(gateway)).version(), 2);
        assertFalse(gateway.pendingUpgrade().exists);
        // Pre-upgrade state survives.
        assertEq(gateway.proPrice(), PRO_PRICE);
    }

    function test_upgrade_approveMismatchReverts() public {
        GatewayV2 v2Impl = new GatewayV2();
        vm.prank(maintainer);
        gateway.proposeUpgrade(address(v2Impl), "");

        // Wrong implementation address.
        vm.expectRevert(IGateway.ProposalMismatch.selector);
        vm.prank(admin);
        gateway.approveUpgrade(address(0xBEEF), "");

        // Wrong calldata for the proposal.
        vm.expectRevert(IGateway.ProposalMismatch.selector);
        vm.prank(admin);
        gateway.approveUpgrade(address(v2Impl), hex"deadbeef");
    }

    function test_upgrade_directUpgradeToAndCallReverts() public {
        GatewayV2 v2Impl = new GatewayV2();
        // Even ADMIN cannot bypass the propose/approve flow.
        vm.expectRevert(IGateway.UpgradeNotApproved.selector);
        vm.prank(admin);
        gateway.upgradeToAndCall(address(v2Impl), "");
    }

    // -------- Sponsorship (Merkle leagues only) --------

    function test_sponsorLeague_legacyLeagueRejectsSponsorship() public {
        uint256 leagueId = _createLeague();
        usdc.mint(dan, 50e6);
        vm.prank(dan);
        usdc.approve(address(gateway), 50e6);
        vm.expectRevert(IGateway.LeagueNotSponsorable.selector);
        vm.prank(dan);
        gateway.sponsorLeague(leagueId, 50e6);
    }

    function test_sponsorLeague_increasesPoolAndPrizeClaimsPayFromIt() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        assertEq(gateway.getLeague(leagueId).prizepool, 190e6);

        // Sponsorship goes into the pool in full — no owner fee taken.
        _sponsor(dan, leagueId, 50e6);
        assertEq(gateway.getLeague(leagueId).prizepool, 240e6);
        assertEq(gateway.activePrizepool(), 240e6);
        assertEq(usdc.balanceOf(address(gateway)), 240e6);
        assertEq(usdc.balanceOf(feeRecipient), 10e6); // entry fees only
        assertFalse(gateway.isPlayerInLeague(leagueId, dan), "sponsorship never creates membership");

        _settle(leagueId, _two(alice, bob), _two(144e6, 96e6));
        _claimPrize(leagueId, 0);
        _claimPrize(leagueId, 1);
        assertEq(usdc.balanceOf(alice), 144e6);
        assertEq(usdc.balanceOf(bob), 96e6);
        assertEq(usdc.balanceOf(address(gateway)), 0);
        _assertExactIdentity(0);
    }

    /// @notice Free league + sponsorship: players pay nothing, winners are paid
    ///         entirely from the sponsored pool.
    function test_sponsorLeague_freeLeaguePaidFromSponsorshipOnly() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, 0);
        _applyMerkle(bob, leagueId, 0);
        assertEq(gateway.getLeague(leagueId).prizepool, 0);
        assertEq(refunds[leagueId].length, 0, "free entries have nothing to refund");

        _sponsor(dan, leagueId, 100e6);
        _settle(leagueId, _two(alice, bob), _two(70e6, 30e6));
        _claimPrize(leagueId, 0);
        _claimPrize(leagueId, 1);
        assertEq(usdc.balanceOf(alice), 70e6);
        assertEq(usdc.balanceOf(bob), 30e6);
        assertEq(usdc.balanceOf(feeRecipient), 0);
        assertEq(usdc.balanceOf(address(gateway)), 0);
    }

    function test_sponsorLeague_cancelRefundsPlayersAndSponsor() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE); // contributes 95e6
        _sponsor(dan, leagueId, 50e6);

        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueCancelled(leagueId, 0);
        _cancelMerkle(leagueId);

        assertEq(gateway.getClaimable(alice), 0, "no legacy claimable");
        assertEq(gateway.getClaimable(dan), 0, "no legacy claimable");
        assertEq(gateway.totalClaimable(), 0);
        assertEq(gateway.activePrizepool(), 0);
        assertEq(gateway.rescuable(address(usdc)), 0);

        _claimRefund(leagueId, 0);
        _claimRefund(leagueId, 1);
        assertEq(usdc.balanceOf(alice), 95e6);
        assertEq(usdc.balanceOf(dan), 50e6);
        assertEq(usdc.balanceOf(address(gateway)), 0);
        _assertExactIdentity(0);
    }

    /// @notice Each sponsorship payment is its own refund leaf.
    function test_sponsorLeague_repeatSponsorshipCreatesOneLeafPerPayment() public {
        uint256 leagueId = _createMerkleLeague(0);
        _sponsor(dan, leagueId, 50e6);
        _sponsor(carol, leagueId, 30e6);
        _sponsor(dan, leagueId, 20e6);
        assertEq(refunds[leagueId].length, 3);

        _cancelMerkle(leagueId);
        _claimRefund(leagueId, 0);
        assertEq(usdc.balanceOf(dan), 50e6);
        _claimRefund(leagueId, 2);
        assertEq(usdc.balanceOf(dan), 70e6);
        _claimRefund(leagueId, 1);
        assertEq(usdc.balanceOf(carol), 30e6);
    }

    /// @notice A wallet that plays and sponsors holds two separate refund leaves.
    function test_sponsorLeague_cancelRefundsSponsorWhoIsAlsoPlayer() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(dan, leagueId, ENTRY_FEE);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        _sponsor(dan, leagueId, 40e6);

        _cancelMerkle(leagueId);
        assertEq(gateway.merkleLiability(), 230e6); // 95 + 95 + 40

        _claimRefund(leagueId, 0);
        _claimRefund(leagueId, 2);
        assertEq(usdc.balanceOf(dan), 135e6);
        _claimRefund(leagueId, 1);
        assertEq(usdc.balanceOf(bob), 95e6);
        _assertExactIdentity(0);
    }

    /// @notice Cancellation and each refund leaf are one-shot operations.
    function test_sponsorLeague_cancelTwiceDoesNotDoubleRefund() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _sponsor(dan, leagueId, 50e6);

        _cancelMerkle(leagueId);

        vm.expectRevert(IGateway.LeagueNotActive.selector);
        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);

        _claimRefund(leagueId, 1);
        vm.expectRevert(IGateway.AlreadyClaimed.selector);
        _claimRefund(leagueId, 1);
        _assertSolvent();
    }

    /// @notice Only the treasury seed falls back to excess when the refund list is
    ///         published; sponsor money stays owed until each refund leaf is claimed.
    function test_sponsorLeague_cancelSolvencyIdentityHolds() public {
        usdc.mint(address(gateway), 200e6);
        uint256 leagueId = _createMerkleLeague(120e6);
        _applyMerkle(alice, leagueId, ENTRY_FEE); // +95e6
        _applyMerkle(bob, leagueId, 60e6); // +57e6
        _sponsor(dan, leagueId, 50e6);
        _sponsor(carol, leagueId, 25e6);

        uint256 pool = gateway.getLeague(leagueId).prizepool;
        assertEq(pool, 120e6 + 95e6 + 57e6 + 50e6 + 25e6); // 347e6
        _assertExactIdentity(80e6);

        _cancelMerkle(leagueId);
        assertEq(gateway.activePrizepool(), 0);
        assertEq(gateway.merkleLiability(), 227e6, "refundable total");
        _assertExactIdentity(200e6);

        for (uint256 i = 0; i < 4; i++) {
            _claimRefund(leagueId, i);
        }
        assertEq(usdc.balanceOf(address(gateway)), 200e6);
        _assertExactIdentity(200e6);
    }

    function test_sponsorLeague_cannotResponsorCancelledLeagueToRefundAgain() public {
        uint256 leagueId = _createMerkleLeague(0);
        _sponsor(dan, leagueId, 50e6);
        _cancelMerkle(leagueId);

        usdc.mint(dan, 10e6);
        vm.prank(dan);
        usdc.approve(address(gateway), 10e6);
        vm.expectRevert(IGateway.LeagueNotSponsorable.selector);
        vm.prank(dan);
        gateway.sponsorLeague(leagueId, 10e6);

        _claimRefund(leagueId, 0);
        assertEq(usdc.balanceOf(dan), 60e6);
    }

    function test_sponsorLeague_closesAtEligibility() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _warpToEligibility(leagueId);

        usdc.mint(dan, 50e6);
        vm.prank(dan);
        usdc.approve(address(gateway), 50e6);
        vm.expectRevert(IGateway.LeagueNotSponsorable.selector);
        vm.prank(dan);
        gateway.sponsorLeague(leagueId, 50e6);
    }

    function test_sponsorLeague_completedLeagueReverts() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _settle(leagueId, _one(alice), _one(95e6));

        usdc.mint(dan, 50e6);
        vm.prank(dan);
        usdc.approve(address(gateway), 50e6);
        vm.expectRevert(IGateway.LeagueNotSponsorable.selector);
        vm.prank(dan);
        gateway.sponsorLeague(leagueId, 50e6);
    }

    function test_sponsorLeague_nonexistentLeagueReverts() public {
        vm.expectRevert(IGateway.LeagueDoesNotExist.selector);
        vm.prank(dan);
        gateway.sponsorLeague(42, 50e6);
    }

    function test_sponsorLeague_zeroAmountReverts() public {
        uint256 leagueId = _createMerkleLeague(0);
        vm.expectRevert(IGateway.InvalidSponsorAmount.selector);
        vm.prank(dan);
        gateway.sponsorLeague(leagueId, 0);
    }

    function test_sponsorLeague_pausedReverts() public {
        uint256 leagueId = _createMerkleLeague(0);
        usdc.mint(dan, 50e6);
        vm.prank(dan);
        usdc.approve(address(gateway), 50e6);

        vm.prank(maintainer);
        gateway.pause();

        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(dan);
        gateway.sponsorLeague(leagueId, 50e6);
    }

    function test_sponsorLeague_emitsEvent() public {
        uint256 leagueId = _createMerkleLeague(0);
        usdc.mint(dan, 50e6);
        vm.prank(dan);
        usdc.approve(address(gateway), 50e6);

        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueSponsored(leagueId, dan, 50e6);
        vm.prank(dan);
        gateway.sponsorLeague(leagueId, 50e6);
    }

    // -------- Referrals (atomic funding) --------

    function test_referral_atomicAccrualOnApply() public {
        uint256 leagueId = _createLeague();

        // 100 USDC entry, 5 USDC owner fee, 10% of the fee carved out for carol
        // = 0.5 USDC. Atomic funding: the referral share STAYS in the contract
        // as pool liquidity; feeRecipient receives only the residual fee.
        usdc.mint(alice, ENTRY_FEE);
        vm.prank(alice);
        usdc.approve(address(gateway), ENTRY_FEE);
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, leagueId, IGateway.applyLeague.selector, ENTRY_FEE, carol, 1000);

        vm.expectEmit(true, true, true, true);
        emit IGateway.ReferralAccrued(leagueId, carol, alice, 500_000);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);

        assertEq(gateway.referralClaimable(carol), 500_000);
        assertEq(gateway.referralPool(), 500_000);
        assertEq(usdc.balanceOf(feeRecipient), 4_500_000); // 5e6 - 0.5e6
        assertEq(usdc.balanceOf(address(gateway)), 95_500_000); // prize + referral share

        // Structurally backed: claimable immediately, no top-up needed.
        vm.prank(carol);
        gateway.claimReferral();
        assertEq(usdc.balanceOf(carol), 500_000);
        assertEq(gateway.referralClaimable(carol), 0);
        assertEq(gateway.referralPool(), 0);
    }

    function test_referral_selfReferralReverts() public {
        uint256 leagueId = _createLeague();
        usdc.mint(alice, ENTRY_FEE);
        vm.prank(alice);
        usdc.approve(address(gateway), ENTRY_FEE);
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, leagueId, IGateway.applyLeague.selector, ENTRY_FEE, alice, 1000);

        vm.expectRevert(IGateway.SelfReferral.selector);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);
    }
}
