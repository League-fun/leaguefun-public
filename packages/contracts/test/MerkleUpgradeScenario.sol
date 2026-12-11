// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IGateway} from "../src/interfaces/IGateway.sol";
import {GatewayFixture} from "./GatewayFixture.sol";

/// @notice Post-upgrade Merkle money paths, shared by the synthetic legacy baseline and
///         the funded mainnet-fork rehearsal so both run the same assertions.
abstract contract MerkleUpgradeScenario is GatewayFixture {
    struct Balances {
        uint256 claimable;
        uint256 referral;
        uint256 active;
        uint256 excess;
        uint256 gateway;
        uint256 first;
        uint256 second;
        uint256 sponsor;
    }

    function _balances(address first, address second, address sponsor) private view returns (Balances memory b) {
        b.claimable = gateway.totalClaimable();
        b.referral = gateway.referralPool();
        b.active = gateway.activePrizepool();
        b.excess = gateway.rescuable(address(usdc));
        b.gateway = usdc.balanceOf(address(gateway));
        b.first = usdc.balanceOf(first);
        b.second = usdc.balanceOf(second);
        b.sponsor = usdc.balanceOf(sponsor);
    }

    /// @dev Runs one prize league and one refund league end to end on the upgraded
    ///      proxy. Every Merkle payout leaves the contract, so the legacy obligations,
    ///      the token balance, and the excess end exactly where they started.
    function _exerciseMerkleLeagues(address first, address second, address sponsor) internal {
        Balances memory before = _balances(first, second, sponsor);

        uint256 prizeLeague = _createMerkleLeague(0);
        _applyMerkle(first, prizeLeague, ENTRY_FEE);
        _applyMerkle(second, prizeLeague, ENTRY_FEE);
        _sponsor(sponsor, prizeLeague, 10e6);
        _settle(prizeLeague, _two(first, second), _two(150e6, 50e6));

        uint256 refundLeague = _createMerkleLeague(0);
        _applyMerkle(first, refundLeague, ENTRY_FEE);
        _sponsor(sponsor, refundLeague, 20e6);
        _cancelMerkle(refundLeague);

        assertEq(gateway.merkleLiability(), 200e6 + 115e6, "prize and refund totals reserved");
        assertEq(gateway.rescuable(address(usdc)), before.excess, "Merkle escrow is not rescuable");

        _claimPrize(prizeLeague, 0);
        _claimPrize(prizeLeague, 1);
        _claimRefund(refundLeague, 0);
        _claimRefund(refundLeague, 1);

        Balances memory afterwards = _balances(first, second, sponsor);
        assertEq(afterwards.first - before.first, 150e6 + 95e6, "first payouts");
        assertEq(afterwards.second - before.second, 50e6, "second payout");
        assertEq(afterwards.sponsor - before.sponsor, 20e6, "sponsor refund");
        assertEq(gateway.merkleLiability(), 0, "Merkle liability paid");
        assertEq(afterwards.claimable, before.claimable, "legacy claimables untouched");
        assertEq(afterwards.referral, before.referral, "legacy referrals untouched");
        assertEq(afterwards.active, before.active, "legacy active pools untouched");
        assertEq(afterwards.excess, before.excess, "excess unchanged");
        assertEq(afterwards.gateway, before.gateway, "balance returns to its start");
        assertEq(uint256(gateway.getLeague(prizeLeague).status), uint256(IGateway.LeagueStatus.Completed));
        assertEq(uint256(gateway.getLeague(refundLeague).status), uint256(IGateway.LeagueStatus.Cancelled));
    }

    /// @dev Every Merkle instruction and sponsorship fails on a legacy league.
    function _assertLegacyLeagueRejectsMerklePaths(uint256 leagueId, address wallet) internal {
        _fund(wallet, 1e6);
        vm.prank(wallet);
        usdc.approve(address(gateway), 1e6);
        vm.expectRevert(IGateway.LeagueNotSponsorable.selector);
        vm.prank(wallet);
        gateway.sponsorLeague(leagueId, 1e6);

        vm.expectRevert(IGateway.WrongSettlementMode.selector);
        vm.prank(signer);
        gateway.publishSettlement(leagueId, false, bytes32(uint256(1)), 1, LIST_HASH);

        bytes32[] memory empty = new bytes32[](0);
        vm.expectRevert(IGateway.InvalidSettlementState.selector);
        gateway.claimSettlement(leagueId, 0, wallet, 1, empty);

        assertEq(uint256(gateway.merkleLeague(leagueId).mode), uint256(IGateway.SettlementMode.Legacy));
    }
}
