// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {console2} from "forge-std/console2.sol";
import {GatewayFixture} from "./GatewayFixture.sol";
import {IGateway} from "../src/interfaces/IGateway.sol";
import {MerkleProofs} from "./MerkleProofs.sol";

/// @notice Deterministic per-call gas accounting for the Gateway hot paths.
///
/// Each test does all setup first, then measures EXACTLY ONE call with a
/// gasleft() delta (execution gas of the external call, excluding tx intrinsic
/// and calldata costs) and logs it. The committed .gas-snapshot is generated
/// from THIS file only (`forge snapshot --match-path test/GatewayGas.t.sol`)
/// so it stays deterministic — fuzz/invariant tests would make it churn on
/// every seed. CI diffs it informationally (never blocking).
///
/// The assertLt ceilings are ~2x observed values: loose enough to survive
/// compiler updates, tight enough to catch a pathological regression (an
/// accidental O(n) loop, a cold-storage explosion) before it ships to the
/// chain users pay gas on.
contract GatewayGasTest is GatewayFixture {
    uint256 internal constant SEED_EXCESS = 1_000e6;

    function _measure(string memory label, uint256 before) internal view returns (uint256 used) {
        used = before - gasleft();
        console2.log(string.concat("gas(", label, "):"), used);
    }

    // -------- createLeague --------

    function test_gas_createLeague_unseeded() external {
        IGateway.Voucher memory v = _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, address(0), 0);
        vm.prank(alice);
        uint256 g = gasleft();
        gateway.createLeague(v);
        uint256 used = _measure("createLeague_unseeded", g);
        assertLt(used, 400_000, "createLeague (unseeded) gas pathological");
    }

    function test_gas_createLeague_seeded() external {
        usdc.mint(address(gateway), SEED_EXCESS); // treasury excess to draw from
        IGateway.Voucher memory v = _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, 500e6, address(0), 0);
        vm.prank(alice);
        uint256 g = gasleft();
        gateway.createLeague(v);
        uint256 used = _measure("createLeague_seeded", g);
        assertLt(used, 500_000, "createLeague (seeded) gas pathological");
    }

    // -------- applyLeague --------

    function test_gas_applyLeague_paid() external {
        uint256 leagueId = _createLeague();
        usdc.mint(bob, ENTRY_FEE);
        vm.prank(bob);
        usdc.approve(address(gateway), ENTRY_FEE);
        IGateway.Voucher memory v = _makeVoucher(bob, leagueId, IGateway.applyLeague.selector, ENTRY_FEE, address(0), 0);
        vm.prank(bob);
        uint256 g = gasleft();
        gateway.applyLeague(leagueId, v);
        uint256 used = _measure("applyLeague_paid", g);
        assertLt(used, 500_000, "applyLeague (paid) gas pathological");
    }

    function test_gas_applyLeague_free() external {
        uint256 leagueId = _createLeague();
        IGateway.Voucher memory v = _makeVoucher(bob, leagueId, IGateway.applyLeague.selector, 0, address(0), 0);
        vm.prank(bob);
        uint256 g = gasleft();
        gateway.applyLeague(leagueId, v);
        uint256 used = _measure("applyLeague_free", g);
        assertLt(used, 400_000, "applyLeague (free) gas pathological");
    }

    function test_gas_applyLeague_paid_withReferral() external {
        uint256 leagueId = _createLeague();
        usdc.mint(bob, ENTRY_FEE);
        vm.prank(bob);
        usdc.approve(address(gateway), ENTRY_FEE);
        IGateway.Voucher memory v = _makeVoucher(bob, leagueId, IGateway.applyLeague.selector, ENTRY_FEE, carol, 5000);
        vm.prank(bob);
        uint256 g = gasleft();
        gateway.applyLeague(leagueId, v);
        uint256 used = _measure("applyLeague_paid_referral", g);
        assertLt(used, 600_000, "applyLeague (paid + referral) gas pathological");
    }

    // -------- Merkle leagues --------

    function test_gas_createLeagueV2_unseeded() external {
        IGateway.VoucherV2 memory voucher = _createVoucherV2(alice, 0);
        vm.prank(alice);
        uint256 g = gasleft();
        gateway.createLeagueV2(voucher);
        uint256 used = _measure("createLeagueV2_unseeded", g);
        assertLt(used, 300_000, "createLeagueV2 gas pathological");
    }

    function test_gas_applyLeagueV2_paid() external {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        usdc.mint(alice, ENTRY_FEE);
        vm.prank(alice);
        usdc.approve(address(gateway), ENTRY_FEE);
        IGateway.VoucherV2 memory voucher = _applyVoucherV2(alice, leagueId, ENTRY_FEE, address(0), 0);
        vm.prank(alice);
        uint256 g = gasleft();
        gateway.applyLeagueV2(leagueId, voucher);
        uint256 used = _measure("applyLeagueV2_paid", g);
        assertLt(used, 600_000, "applyLeagueV2 (paid) gas pathological");
    }

    function test_gas_applyLeagueV2_free() external {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(bob, leagueId, 0);
        IGateway.VoucherV2 memory voucher = _applyVoucherV2(alice, leagueId, 0, address(0), 0);
        vm.prank(alice);
        uint256 g = gasleft();
        gateway.applyLeagueV2(leagueId, voucher);
        uint256 used = _measure("applyLeagueV2_free", g);
        assertLt(used, 400_000, "applyLeagueV2 (free) gas pathological");
    }

    function test_gas_sponsorLeague_firstSponsorship() external {
        uint256 leagueId = _createMerkleLeague(0);
        usdc.mint(dan, 200e6);
        vm.prank(dan);
        usdc.approve(address(gateway), 200e6);
        vm.prank(dan);
        uint256 g = gasleft();
        gateway.sponsorLeague(leagueId, 200e6);
        uint256 used = _measure("sponsorLeague_first", g);
        assertLt(used, 400_000, "sponsorLeague (first) gas pathological");
    }

    function test_gas_sponsorLeague_repeatSponsorship() external {
        uint256 leagueId = _createMerkleLeague(0);
        _sponsor(dan, leagueId, 100e6);
        usdc.mint(dan, 100e6);
        vm.prank(dan);
        usdc.approve(address(gateway), 100e6);
        vm.prank(dan);
        uint256 g = gasleft();
        gateway.sponsorLeague(leagueId, 100e6);
        uint256 used = _measure("sponsorLeague_repeat", g);
        assertLt(used, 400_000, "sponsorLeague (repeat) gas pathological");
    }

    function test_gas_claimSettlement_prize() external {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _applyMerkle(bob, leagueId, ENTRY_FEE);
        _applyMerkle(carol, leagueId, ENTRY_FEE);
        _settle(leagueId, _two(alice, bob), _two(190e6, 95e6));
        bytes32[] memory proof = MerkleProofs.proof(_leaves(prizes[leagueId]), 0);
        uint256 g = gasleft();
        gateway.claimSettlement(leagueId, 0, alice, 190e6, proof);
        uint256 used = _measure("claimSettlement_prize", g);
        assertLt(used, 150_000, "claimSettlement gas pathological");
    }

    /// @dev Ten leaves across ten leagues: the "claim all" path.
    function test_gas_claimSettlements_tenLeagues() external {
        IGateway.SettlementClaim[] memory claims = new IGateway.SettlementClaim[](10);
        for (uint256 i = 0; i < 10; i++) {
            uint256 leagueId = _createMerkleLeague(0);
            _applyMerkle(alice, leagueId, ENTRY_FEE);
            _applyMerkle(bob, leagueId, ENTRY_FEE);
            _settle(leagueId, _two(alice, bob), _two(120e6, 70e6));
            claims[i] = _claimItem(leagueId, 0, prizes[leagueId]);
        }
        uint256 g = gasleft();
        gateway.claimSettlements(claims);
        uint256 used = _measure("claimSettlements_tenLeagues", g);
        assertLt(used, 1_000_000, "claimSettlements gas pathological");
    }

    function test_gas_publishSettlement() external {
        uint256 leagueId = _createMerkleLeague(0);
        _applyMerkle(alice, leagueId, ENTRY_FEE);
        _warpToEligibility(leagueId);
        vm.prank(signer);
        uint256 g = gasleft();
        gateway.publishSettlement(leagueId, false, bytes32(uint256(1)), 95e6, LIST_HASH);
        uint256 used = _measure("publishSettlement", g);
        assertLt(used, 150_000, "publishSettlement gas pathological");
    }

    function test_gas_cancelLeague_merkle() external {
        uint256 leagueId = _createMerkleLeague(0);
        for (uint256 i = 0; i < 10; i++) {
            _applyMerkle(makeAddr(string.concat("player", vm.toString(i))), leagueId, ENTRY_FEE);
        }
        vm.prank(maintainer);
        uint256 g = gasleft();
        gateway.cancelLeague(leagueId);
        uint256 used = _measure("cancelLeague_merkle_10players", g);
        assertLt(used, 300_000, "Merkle cancellation must not grow with players");
    }

    // -------- distribute --------

    function _distributeN(uint256 n, string memory label, uint256 ceiling) internal {
        uint256 leagueId = _createLeague();
        address[] memory winners = new address[](n);
        uint256[] memory pct = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            address p = makeAddr(string.concat("player", vm.toString(i)));
            _applyLeague(p, leagueId, ENTRY_FEE, address(0), 0);
            winners[i] = p;
            pct[i] = 10000 / n;
        }
        pct[0] += 10000 - (10000 / n) * n; // fix rounding so shares sum to 100%
        vm.prank(signer);
        uint256 g = gasleft();
        gateway.distribute(leagueId, winners, pct);
        uint256 used = _measure(label, g);
        assertLt(used, ceiling, "distribute gas pathological");
    }

    function test_gas_distribute_3winners() external {
        _distributeN(3, "distribute_3winners", 500_000);
    }

    function test_gas_distribute_10winners() external {
        _distributeN(10, "distribute_10winners", 1_000_000);
    }

    // -------- claim / claimReferral --------

    function test_gas_claim() external {
        uint256 leagueId = _createLeague();
        _applyLeague(bob, leagueId, ENTRY_FEE, address(0), 0);
        address[] memory winners = new address[](1);
        winners[0] = bob;
        uint256[] memory pct = new uint256[](1);
        pct[0] = 10000;
        vm.prank(signer);
        gateway.distribute(leagueId, winners, pct);
        vm.prank(bob);
        uint256 g = gasleft();
        gateway.claim();
        uint256 used = _measure("claim", g);
        assertLt(used, 200_000, "claim gas pathological");
    }

    // -------- buyPRO --------

    function test_gas_buyPRO() external {
        usdc.mint(bob, PRO_PRICE);
        vm.prank(bob);
        usdc.approve(address(gateway), PRO_PRICE);
        vm.prank(bob);
        uint256 g = gasleft();
        gateway.buyPRO(PRO_PRICE);
        uint256 used = _measure("buyPRO", g);
        assertLt(used, 200_000, "buyPRO gas pathological");
    }
}
