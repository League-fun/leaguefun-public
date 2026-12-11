// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

import {IGateway} from "../src/interfaces/IGateway.sol";
import {GatewayFixture} from "./GatewayFixture.sol";
import {MerkleProofs} from "./MerkleProofs.sol";

/// @notice Merkle leagues: create, join, sponsor, publish one root, and claim with a
///         proof, for prizes and for refunds (DECISIONS 2026-09-23 #17).
contract MerkleLeagueTest is GatewayFixture {
    function test_CreateStoresModeAndEligibility() public {
        uint256 leagueId = _createMerkleLeague(0);
        IGateway.MerkleLeague memory merkle = gateway.merkleLeague(leagueId);
        assertEq(uint8(merkle.mode), uint8(IGateway.SettlementMode.Merkle));
        assertEq(merkle.settlementEligibleAt, block.timestamp + 1 hours);
        assertEq(merkle.root, bytes32(0));
    }

    function test_CreateRejectsPastEligibility() public {
        IGateway.VoucherV2 memory voucher = _createVoucherV2(alice, 0);
        voucher.settlementEligibleAt = uint64(block.timestamp - 1);
        voucher.signature = _signV2(voucher, signerPk);
        vm.prank(alice);
        vm.expectRevert(IGateway.SettlementNotEligible.selector);
        gateway.createLeagueV2(voucher);
    }

    function test_CreateRejectsAMalformedVoucher() public {
        IGateway.VoucherV2 memory wrongSelector = _createVoucherV2(alice, 0);
        wrongSelector.functionSelector = IGateway.applyLeagueV2.selector;
        vm.prank(alice);
        vm.expectRevert(IGateway.WrongFunctionSelector.selector);
        gateway.createLeagueV2(wrongSelector);

        IGateway.VoucherV2 memory paid = _createVoucherV2(alice, 0);
        paid.expectedValue = 1;
        vm.prank(alice);
        vm.expectRevert(IGateway.InvalidValue.selector);
        gateway.createLeagueV2(paid);
    }

    function test_JoinRejectsAMalformedVoucher() public {
        uint256 leagueId = _createMerkleLeague(0);

        IGateway.VoucherV2 memory wrongSelector = _applyVoucherV2(bob, leagueId, 0, address(0), 0);
        wrongSelector.functionSelector = IGateway.createLeagueV2.selector;
        vm.prank(bob);
        vm.expectRevert(IGateway.WrongFunctionSelector.selector);
        gateway.applyLeagueV2(leagueId, wrongSelector);

        IGateway.VoucherV2 memory otherLeague = _applyVoucherV2(bob, leagueId + 1, 0, address(0), 0);
        vm.prank(bob);
        vm.expectRevert(IGateway.LeagueIdMismatch.selector);
        gateway.applyLeagueV2(leagueId, otherLeague);

        IGateway.VoucherV2 memory seeded = _applyVoucherV2(bob, leagueId, 0, address(0), 0);
        seeded.initialPrizepool = 1;
        vm.prank(bob);
        vm.expectRevert(IGateway.InitialPrizepoolNotAllowed.selector);
        gateway.applyLeagueV2(leagueId, seeded);
    }

    function test_JoinSplitsTheFeeAndRejectsASecondJoin() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        assertEq(gateway.getLeague(leagueId).prizepool, 95e6);
        assertEq(usdc.balanceOf(feeRecipient), 5e6);
        assertEq(gateway.getLeaguePlayers(leagueId).length, 0, "no player loop on Merkle leagues");

        IGateway.VoucherV2 memory voucher = _applyVoucherV2(bob, leagueId, 0, address(0), 0);
        vm.prank(bob);
        vm.expectRevert(IGateway.AlreadyInLeague.selector);
        gateway.applyLeagueV2(leagueId, voucher);
    }

    function test_ModesDoNotMix() public {
        uint256 merkleLeague = _createMerkleLeague(0);
        uint256 legacyLeague = _createLeague();

        IGateway.Voucher memory legacyVoucher =
            _makeVoucher(bob, merkleLeague, IGateway.applyLeague.selector, 0, address(0), 0);
        vm.prank(bob);
        vm.expectRevert(IGateway.WrongSettlementMode.selector);
        gateway.applyLeague(merkleLeague, legacyVoucher);

        vm.prank(signer);
        vm.expectRevert(IGateway.WrongSettlementMode.selector);
        gateway.publishSettlement(legacyLeague, false, bytes32(uint256(1)), 0, LIST_HASH);

        vm.prank(signer);
        vm.expectRevert(IGateway.WrongSettlementMode.selector);
        gateway.distribute(merkleLeague, _one(bob), _one(uint256(10_000)));

        vm.prank(dan);
        vm.expectRevert(IGateway.LeagueNotSponsorable.selector);
        gateway.sponsorLeague(legacyLeague, 1e6);
    }

    function test_SponsorshipClosesAtEligibility() public {
        uint256 leagueId = _createMerkleLeague(0);
        _sponsor(dan, leagueId, 10e6);
        assertEq(gateway.getLeague(leagueId).prizepool, 10e6);

        vm.prank(dan);
        vm.expectRevert(IGateway.InvalidSponsorAmount.selector);
        gateway.sponsorLeague(leagueId, 0);

        _warpToEligibility(leagueId);
        vm.prank(dan);
        vm.expectRevert(IGateway.LeagueNotSponsorable.selector);
        gateway.sponsorLeague(leagueId, 1e6);
    }

    /// @dev The cutoff reads the stored eligibility: apply vouchers carry 0 in that field.
    function test_JoinClosesAtEligibility() public {
        uint256 leagueId = _createMerkleLeague(0);
        uint64 eligibleAt = gateway.merkleLeague(leagueId).settlementEligibleAt;

        vm.warp(eligibleAt - 1);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        assertTrue(gateway.isPlayerInLeague(leagueId, bob));

        vm.warp(eligibleAt);
        _fund(carol, ENTRY_FEE);
        vm.prank(carol);
        usdc.approve(address(gateway), ENTRY_FEE);
        IGateway.VoucherV2 memory voucher = _applyVoucherV2(carol, leagueId, ENTRY_FEE, address(0), 0);
        assertEq(voucher.settlementEligibleAt, 0);
        vm.prank(carol);
        vm.expectRevert(IGateway.LeagueNotJoinable.selector);
        gateway.applyLeagueV2(leagueId, voucher);
    }

    function test_PrizePathPaysEachLeafOnceAndReleasesTheRemainder() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        _sponsor(dan, leagueId, 10e6);
        // Pool 200e6; 1 unit of dust goes back to excess.
        _settle(leagueId, _two(alice, bob), _two(150e6, 50e6 - 1));

        assertEq(uint8(gateway.getLeague(leagueId).status), uint8(IGateway.LeagueStatus.Completed));
        assertEq(gateway.merkleLiability(), 200e6 - 1);
        _assertExactIdentity(1);

        _claimPrize(leagueId, 0);
        _claimPrize(leagueId, 1);
        assertEq(usdc.balanceOf(alice), 150e6);
        assertEq(usdc.balanceOf(bob), 50e6 - 1);
        assertTrue(gateway.isSettlementClaimed(leagueId, 0));
        assertEq(gateway.merkleLiability(), 0);
        _assertExactIdentity(1);

        vm.expectRevert(IGateway.AlreadyClaimed.selector);
        _claimPrize(leagueId, 0);
    }

    function test_SeededPrizePathReleasesTheUnpaidRemainderToExcess() public {
        usdc.mint(address(gateway), 30e6);
        uint256 leagueId = _createMerkleLeague(30e6);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        assertEq(gateway.allocablePrizepool(), 0, "the seed is in the pool");
        _warpToEligibility(leagueId);
        // Pool 220e6; the list pays 200e6 and 20e6 of the seed stays unpaid.
        prizes[leagueId].push(Entry(alice, 150e6));
        prizes[leagueId].push(Entry(bob, 50e6));
        bytes32 root = MerkleProofs.root(_leaves(prizes[leagueId]));

        vm.expectEmit(true, false, false, true, address(gateway));
        emit IGateway.SettlementPublished(leagueId, false, root, 200e6, 20e6, LIST_HASH);
        vm.prank(signer);
        gateway.publishSettlement(leagueId, false, root, 200e6, LIST_HASH);
        _assertExactIdentity(20e6);

        _claimPrize(leagueId, 0);
        _claimPrize(leagueId, 1);
        assertEq(gateway.merkleLiability(), 0);
        _assertExactIdentity(20e6);
    }

    function test_PublishRules() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        bytes32 root = MerkleProofs.leaf(0, alice, 95e6);

        vm.prank(signer);
        vm.expectRevert(IGateway.SettlementNotEligible.selector);
        gateway.publishSettlement(leagueId, false, root, 95e6, LIST_HASH);

        _warpToEligibility(leagueId);
        vm.prank(alice);
        vm.expectPartialRevert(IAccessControl.AccessControlUnauthorizedAccount.selector);
        gateway.publishSettlement(leagueId, false, root, 95e6, LIST_HASH);

        vm.startPrank(signer);
        vm.expectRevert(IGateway.InvalidAllocation.selector);
        gateway.publishSettlement(leagueId, false, root, 95e6 + 1, LIST_HASH);
        vm.expectRevert(IGateway.InvalidSettlementState.selector);
        gateway.publishSettlement(leagueId, false, bytes32(0), 95e6, LIST_HASH);

        vm.expectEmit(true, false, false, true, address(gateway));
        emit IGateway.SettlementPublished(leagueId, false, root, 95e6, 0, LIST_HASH);
        gateway.publishSettlement(leagueId, false, root, 95e6, LIST_HASH);
        vm.expectRevert(IGateway.InvalidSettlementState.selector);
        gateway.publishSettlement(leagueId, false, root, 95e6, LIST_HASH);
        vm.stopPrank();
    }

    /// @dev A prize list built while the league was active, then sent after a cancel,
    ///      must not become the refund list.
    function test_PublishRefusesTheOtherKind() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        _sponsor(dan, leagueId, 10e6);
        _warpToEligibility(leagueId);
        bytes32 prizeRoot = MerkleProofs.leaf(0, alice, 200e6);

        vm.prank(signer);
        vm.expectRevert(IGateway.WrongSettlementKind.selector);
        gateway.publishSettlement(leagueId, true, prizeRoot, 200e6, LIST_HASH);

        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);
        vm.prank(signer);
        vm.expectRevert(IGateway.WrongSettlementKind.selector);
        gateway.publishSettlement(leagueId, false, prizeRoot, 200e6, LIST_HASH);

        _publishRefunds(leagueId);
        _claimRefund(leagueId, 0);
        _claimRefund(leagueId, 1);
        _claimRefund(leagueId, 2);
        assertEq(usdc.balanceOf(alice), 95e6);
        assertEq(usdc.balanceOf(bob), 95e6);
        assertEq(usdc.balanceOf(dan), 10e6);
        _assertSolvent();
    }

    function test_ClaimRejectsBadInputs() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        _settle(leagueId, _two(alice, bob), _two(100e6, 90e6));
        bytes32[] memory proof = MerkleProofs.proof(_leaves(prizes[leagueId]), 0);

        vm.expectRevert(IGateway.InvalidProof.selector);
        gateway.claimSettlement(leagueId, 0, bob, 100e6, proof);
        vm.expectRevert(IGateway.InvalidProof.selector);
        gateway.claimSettlement(leagueId, 0, alice, 101e6, proof);
        vm.expectRevert(IGateway.NothingToClaim.selector);
        gateway.claimSettlement(leagueId, 0, alice, 0, proof);

        uint256 unpublished = _createMerkleLeague(0);
        vm.expectRevert(IGateway.InvalidSettlementState.selector);
        gateway.claimSettlement(unpublished, 0, alice, 100e6, proof);
    }

    /// @dev A list whose leaves sum above the published total pays up to the total.
    function test_ClaimsNeverExceedThePublishedTotal() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        _warpToEligibility(leagueId);
        prizes[leagueId].push(Entry(alice, 150e6));
        prizes[leagueId].push(Entry(bob, 150e6));
        vm.prank(signer);
        gateway.publishSettlement(leagueId, false, MerkleProofs.root(_leaves(prizes[leagueId])), 190e6, LIST_HASH);

        _claimPrize(leagueId, 0);
        vm.expectRevert(IGateway.InvalidAllocation.selector);
        _claimPrize(leagueId, 1);
        _assertSolvent();
    }

    function test_RefundPathReturnsJoinsAndSponsorshipsAndReleasesTheSeed() public {
        usdc.mint(address(gateway), 30e6);
        uint256 leagueId = _createMerkleLeague(30e6);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _sponsor(dan, leagueId, 20e6);
        uint256 excessBefore = gateway.rescuable(address(usdc));

        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);
        assertEq(gateway.rescuable(address(usdc)), excessBefore, "cancel alone releases nothing");

        vm.prank(signer);
        gateway.publishSettlement(
            leagueId, true, MerkleProofs.root(_leaves(refunds[leagueId])), _total(refunds[leagueId]), LIST_HASH
        );
        assertEq(gateway.rescuable(address(usdc)), excessBefore + 30e6, "the seed returns to excess");

        _claimRefund(leagueId, 0);
        _claimRefund(leagueId, 1);
        assertEq(usdc.balanceOf(alice), 95e6);
        assertEq(usdc.balanceOf(dan), 20e6);
        _assertExactIdentity(excessBefore + 30e6);
    }

    function test_BatchClaimPaysPrizesAndRefundsAcrossLeagues() public {
        uint256 prizeLeague = _createMerkleLeague(0);
        _applyMerkle(alice, prizeLeague, ENTRY_FEE);
        _applyMerkle(bob, prizeLeague, ENTRY_FEE);
        _settle(prizeLeague, _two(alice, bob), _two(120e6, 70e6));
        uint256 refundLeague = _createMerkleLeague(0);
        _applyMerkle(alice, refundLeague, ENTRY_FEE);
        _cancelMerkle(refundLeague);

        IGateway.SettlementClaim[] memory claims = new IGateway.SettlementClaim[](3);
        claims[0] = _claimItem(prizeLeague, 0, prizes[prizeLeague]);
        claims[1] = _claimItem(prizeLeague, 1, prizes[prizeLeague]);
        claims[2] = _claimItem(refundLeague, 0, refunds[refundLeague]);
        gateway.claimSettlements(claims);

        assertEq(usdc.balanceOf(alice), 120e6 + refunds[refundLeague][0].amount);
        assertEq(usdc.balanceOf(bob), 70e6);
        assertEq(gateway.merkleLiability(), 0);
        assertTrue(gateway.isSettlementClaimed(refundLeague, 0));
        _assertExactIdentity(0);
    }

    function test_BatchClaimIsAllOrNothing() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        _settle(leagueId, _two(alice, bob), _two(120e6, 70e6));
        _claimPrize(leagueId, 1);

        IGateway.SettlementClaim[] memory claims = new IGateway.SettlementClaim[](2);
        claims[0] = _claimItem(leagueId, 0, prizes[leagueId]);
        claims[1] = _claimItem(leagueId, 1, prizes[leagueId]);
        vm.expectRevert(IGateway.AlreadyClaimed.selector);
        gateway.claimSettlements(claims);
        assertFalse(gateway.isSettlementClaimed(leagueId, 0));

        uint256 aliceBefore = usdc.balanceOf(alice);
        IGateway.SettlementClaim[] memory twice = new IGateway.SettlementClaim[](2);
        twice[0] = claims[0];
        twice[1] = claims[0];
        vm.expectRevert(IGateway.AlreadyClaimed.selector);
        gateway.claimSettlements(twice);
        assertEq(usdc.balanceOf(alice), aliceBefore, "a repeated leaf pays nothing");
        assertFalse(gateway.isSettlementClaimed(leagueId, 0));

        vm.expectRevert(IGateway.NothingToClaim.selector);
        gateway.claimSettlements(new IGateway.SettlementClaim[](0));

        IGateway.SettlementClaim[] memory one = new IGateway.SettlementClaim[](1);
        one[0] = claims[0];
        vm.prank(maintainer);
        gateway.pause();
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        gateway.claimSettlements(one);
        vm.prank(maintainer);
        gateway.unpause();
        gateway.claimSettlements(one);
        assertEq(usdc.balanceOf(alice), 120e6);
    }

    function test_PauseStopsClaimsAndPublishButNotCancel() public {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        vm.prank(maintainer);
        gateway.pause();

        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);

        vm.prank(signer);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        gateway.publishSettlement(leagueId, true, bytes32(uint256(1)), 0, LIST_HASH);

        vm.prank(maintainer);
        gateway.unpause();
        vm.prank(signer);
        gateway.publishSettlement(
            leagueId, true, MerkleProofs.root(_leaves(refunds[leagueId])), _total(refunds[leagueId]), LIST_HASH
        );
        vm.prank(maintainer);
        gateway.pause();
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        _claimRefund(leagueId, 0);
    }

    function test_LegacyCancellationStillCreditsClaimables() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);
        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);
        assertEq(gateway.getClaimable(alice), 95e6);
        _assertExactIdentity(0);
    }
}
