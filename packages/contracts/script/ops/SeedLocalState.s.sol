// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {console2} from "forge-std/console2.sol";
import {OpsBase} from "./OpsBase.sol";
import {Gateway as LegacyGateway} from "../../test/fixtures/base-mainnet/contracts/LegacyGateway.sol";
import {IGateway as LegacyIGateway} from "../../test/fixtures/base-mainnet/contracts/interfaces/IGateway.sol";
import {MockERC20} from "../../test/mocks/MockERC20.sol";

/// @notice LOCAL ANVIL ONLY: seed realistic Gateway state ahead of the upgrade
///         rehearsal (script/ops/rehearse-upgrade.sh). Creates:
///           - league A: player1 paid 100 USDC, then distributed 100% to
///             player1 -> a 95 USDC claimable and a Completed league;
///           - league B: player2 paid 50 USDC with a referral, still Active;
///           - league C: treasury-seeded with 25 USDC and joined for free.
///         This is synthetic state from the immutable legacy source fixture.
///
/// Refuses to run on any chain but 31337 and without CONFIRM=SEED_LOCAL_STATE.
/// Env: SIGNER_PK, PLAYER1_PK, PLAYER2_PK (the well-known anvil dev keys,
/// passed by the rehearsal wrapper; never real keys).
contract SeedLocalState is OpsBase {
    uint256 internal constant FEE_A = 100e6; // 100 USDC
    uint256 internal constant FEE_B = 50e6; // 50 USDC
    uint256 internal constant FREE_SEED = 25e6;
    uint256 internal constant REFERRAL_BPS = 2_000;

    function run() external {
        require(block.chainid == LOCAL_ANVIL, "SeedLocalState is local-anvil-only (chain id 31337)");
        string memory json = vm.readFile("deployments/local.json");
        LegacyGateway gateway = LegacyGateway(vm.parseJsonAddress(json, ".gateway"));
        MockERC20 usdc = MockERC20(vm.parseJsonAddress(json, ".usdc"));

        uint256 signerPk = vm.envUint("SIGNER_PK");
        uint256 player1Pk = vm.envUint("PLAYER1_PK");
        uint256 player2Pk = vm.envUint("PLAYER2_PK");
        address player1 = vm.addr(player1Pk);
        address player2 = vm.addr(player2Pk);

        console2.log("== SeedLocalState (anvil) ==");
        console2.log("gateway:", address(gateway));
        console2.log("player1:", player1);
        console2.log("player2:", player2);

        if (!confirmedLocalBroadcast("SEED_LOCAL_STATE")) {
            info("would: create league A, apply player1 (100 USDC), distribute 100% to player1");
            info("would: create league B, apply player2 (50 USDC + referral), leave Active");
            info("would: seed league C with 25 USDC and apply player1 for free");
            return;
        }

        // ---- league A: create, apply, distribute ----
        vm.startBroadcast(player1Pk);
        usdc.approve(address(gateway), FEE_A);
        uint256 leagueA = gateway.createLeague(
            _voucher(gateway, signerPk, player1, 0, LegacyIGateway.createLeague.selector, 0, 0, address(0), 0)
        );
        gateway.applyLeague(
            leagueA,
            _voucher(gateway, signerPk, player1, leagueA, LegacyIGateway.applyLeague.selector, FEE_A, 0, address(0), 0)
        );
        vm.stopBroadcast();

        address[] memory winners = new address[](1);
        winners[0] = player1;
        uint256[] memory pct = new uint256[](1);
        pct[0] = 10000;
        vm.startBroadcast(signerPk);
        gateway.distribute(leagueA, winners, pct);
        vm.stopBroadcast();

        // ---- league B: create, apply, stays Active ----
        vm.startBroadcast(player2Pk);
        usdc.approve(address(gateway), FEE_B);
        uint256 leagueB = gateway.createLeague(
            _voucher(gateway, signerPk, player2, 0, LegacyIGateway.createLeague.selector, 0, 0, address(0), 0)
        );
        gateway.applyLeague(
            leagueB,
            _voucher(
                gateway,
                signerPk,
                player2,
                leagueB,
                LegacyIGateway.applyLeague.selector,
                FEE_B,
                0,
                player1,
                REFERRAL_BPS
            )
        );
        vm.stopBroadcast();

        // ---- league C: treasury-funded, free participant, stays Active ----
        vm.startBroadcast(signerPk);
        require(usdc.transfer(address(gateway), FREE_SEED), "seed: treasury transfer failed");
        vm.stopBroadcast();
        vm.startBroadcast(player1Pk);
        uint256 leagueC = gateway.createLeague(
            _voucher(gateway, signerPk, player1, 0, LegacyIGateway.createLeague.selector, 0, FREE_SEED, address(0), 0)
        );
        gateway.applyLeague(
            leagueC,
            _voucher(gateway, signerPk, player1, leagueC, LegacyIGateway.applyLeague.selector, 0, 0, address(0), 0)
        );
        vm.stopBroadcast();

        // ---- assert the exact state the rehearsal will verify post-upgrade ----
        uint256 expectClaim = FEE_A - (FEE_A * 500) / 10000; // 95 USDC
        uint256 expectPoolB = FEE_B - (FEE_B * 500) / 10000; // 47.5 USDC
        require(gateway.getClaimable(player1) == expectClaim, "seed: claimable mismatch");
        uint256 expectReferral = ((FEE_B * 500) / 10000 * REFERRAL_BPS) / 10000;
        require(gateway.getNonce(player1) == 4, "seed: player1 nonce mismatch");
        require(gateway.getNonce(player2) == 2, "seed: player2 nonce mismatch");
        require(gateway.getLeague(leagueB).prizepool == expectPoolB, "seed: league B pool mismatch");
        require(gateway.getLeague(leagueB).status == LegacyIGateway.LeagueStatus.Active, "seed: league B not Active");
        require(
            gateway.getLeague(leagueA).status == LegacyIGateway.LeagueStatus.Completed, "seed: league A not Completed"
        );
        require(gateway.getLeague(leagueC).prizepool == FREE_SEED, "seed: league C pool mismatch");
        require(gateway.getLeague(leagueC).status == LegacyIGateway.LeagueStatus.Active, "seed: league C not Active");
        require(gateway.isPlayerInLeague(leagueC, player1), "seed: free player missing");
        require(gateway.referralClaimable(player1) == expectReferral, "seed: referral mismatch");

        console2.log("");
        console2.log("seeded. leagueA (Completed):", leagueA);
        console2.log("        leagueB (Active):   ", leagueB);
        console2.log("        leagueC (Free):     ", leagueC);
        console2.log("        claimable(player1): ", expectClaim);
        console2.log("        referral(player1):  ", expectReferral);
        console2.log("        prizepool(leagueB): ", expectPoolB);
    }

    /// @dev Sign a 9-field voucher exactly like the backend signer would.
    function _voucher(
        LegacyGateway gateway,
        uint256 signerPk,
        address caller,
        uint256 leagueId,
        bytes4 selector,
        uint256 expectedValue,
        uint256 initialPrizepool,
        address referrer,
        uint256 referralBps
    ) internal view returns (LegacyIGateway.Voucher memory v) {
        v = LegacyIGateway.Voucher({
            caller: caller,
            leagueId: leagueId,
            functionSelector: selector,
            nonce: gateway.getNonce(caller),
            deadline: block.timestamp + 1 hours,
            expectedValue: expectedValue,
            initialPrizepool: initialPrizepool,
            referrer: referrer,
            referralBps: referralBps,
            signature: ""
        });
        bytes32 structHash = keccak256(
            abi.encode(
                gateway.VOUCHER_TYPEHASH(),
                v.caller,
                v.leagueId,
                v.functionSelector,
                v.nonce,
                v.deadline,
                v.expectedValue,
                v.initialPrizepool,
                v.referrer,
                v.referralBps
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", gateway.DOMAIN_SEPARATOR(), structHash));
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        v.signature = abi.encodePacked(r, s, vv);
    }
}
