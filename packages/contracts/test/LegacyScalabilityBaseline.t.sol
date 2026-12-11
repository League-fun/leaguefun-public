// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {Gateway as LegacyGateway} from "./fixtures/base-mainnet/contracts/LegacyGateway.sol";
import {IGateway as LegacyIGateway} from "./fixtures/base-mainnet/contracts/interfaces/IGateway.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

/// @notice Diagnostic evidence for the deployed implementation's participant-sized loops.
/// @dev Every participant enters through the real signed voucher and token-transfer path.
///      Reported terminal gas excludes league creation and participant setup.
contract LegacyScalabilityBaselineTest is Test {
    uint256 internal constant ENTRY = 1e6;

    LegacyGateway internal legacy;
    MockERC20 internal usdc;
    address internal admin;
    address internal maintainer;
    address internal signer;
    uint256 internal signerPk;
    address internal feeRecipient;
    address internal creator;

    function setUp() public {
        vm.warp(1_700_000_000);
        admin = makeAddr("admin");
        maintainer = makeAddr("maintainer");
        (signer, signerPk) = makeAddrAndKey("signer");
        feeRecipient = makeAddr("feeRecipient");
        creator = makeAddr("creator");

        usdc = new MockERC20("USD Coin", "USDC", 6);
        LegacyGateway implementation = new LegacyGateway();
        ERC1967Proxy proxy = new ERC1967Proxy(
            address(implementation),
            abi.encodeCall(LegacyGateway.initialize, (admin, maintainer, signer, feeRecipient, address(usdc), 100e6))
        );
        legacy = LegacyGateway(address(proxy));
    }

    function test_distributeGasGrowsWithRealParticipantCount() public {
        uint256 gas1 = _measureDistribute(1, 1_000);
        uint256 gas32 = _measureDistribute(32, 2_000);
        uint256 gas128 = _measureDistribute(128, 3_000);

        emit log_named_uint("legacy distribute gas, 1 participant", gas1);
        emit log_named_uint("legacy distribute gas, 32 participants", gas32);
        emit log_named_uint("legacy distribute gas, 128 participants", gas128);
        assertLt(gas1, gas32, "distribute must grow from 1 to 32 participants");
        assertLt(gas32, gas128, "distribute must grow from 32 to 128 participants");
    }

    function test_cancelGasGrowsWithRealParticipantCount() public {
        uint256 gas1 = _measureCancel(1, 4_000);
        uint256 gas32 = _measureCancel(32, 5_000);
        uint256 gas128 = _measureCancel(128, 6_000);

        emit log_named_uint("legacy cancel gas, 1 participant", gas1);
        emit log_named_uint("legacy cancel gas, 32 participants", gas32);
        emit log_named_uint("legacy cancel gas, 128 participants", gas128);
        assertLt(gas1, gas32, "cancel must grow from 1 to 32 participants");
        assertLt(gas32, gas128, "cancel must grow from 32 to 128 participants");
    }

    function _measureDistribute(uint256 participantCount, uint256 addressOffset) internal returns (uint256 gasUsed) {
        (uint256 leagueId, address[] memory players) = _createFundedLeague(participantCount, addressOffset);
        uint256[] memory percentages = new uint256[](participantCount);
        uint256 each = 10_000 / participantCount;
        uint256 remainder = 10_000 - each * participantCount;
        for (uint256 i = 0; i < participantCount; i++) {
            percentages[i] = each;
        }
        percentages[0] += remainder;

        vm.prank(signer);
        uint256 gasBefore = gasleft();
        legacy.distribute(leagueId, players, percentages);
        gasUsed = gasBefore - gasleft();
    }

    function _measureCancel(uint256 participantCount, uint256 addressOffset) internal returns (uint256 gasUsed) {
        (uint256 leagueId,) = _createFundedLeague(participantCount, addressOffset);

        vm.prank(maintainer);
        uint256 gasBefore = gasleft();
        legacy.cancelLeague(leagueId);
        gasUsed = gasBefore - gasleft();
    }

    function _createFundedLeague(uint256 participantCount, uint256 addressOffset)
        internal
        returns (uint256 leagueId, address[] memory players)
    {
        LegacyIGateway.Voucher memory createVoucher = _voucher(creator, 0, LegacyIGateway.createLeague.selector, 0);
        vm.prank(creator);
        leagueId = legacy.createLeague(createVoucher);

        players = new address[](participantCount);
        for (uint256 i = 0; i < participantCount; i++) {
            // Safe: this diagnostic uses offsets at most 6,000 and counts at most 128.
            // forge-lint: disable-next-line(unsafe-typecast)
            address player = address(uint160(addressOffset + i));
            players[i] = player;
            usdc.mint(player, ENTRY);
            vm.prank(player);
            usdc.approve(address(legacy), ENTRY);
            LegacyIGateway.Voucher memory applyVoucher =
                _voucher(player, leagueId, LegacyIGateway.applyLeague.selector, ENTRY);
            vm.prank(player);
            legacy.applyLeague(leagueId, applyVoucher);
        }
        assertEq(legacy.getLeaguePlayers(leagueId).length, participantCount, "real joins");
    }

    function _voucher(address caller, uint256 leagueId, bytes4 selector, uint256 expectedValue)
        internal
        view
        returns (LegacyIGateway.Voucher memory voucher)
    {
        voucher = LegacyIGateway.Voucher({
            caller: caller,
            leagueId: leagueId,
            functionSelector: selector,
            nonce: legacy.getNonce(caller),
            deadline: block.timestamp + 1 hours,
            expectedValue: expectedValue,
            initialPrizepool: 0,
            referrer: address(0),
            referralBps: 0,
            signature: ""
        });
        bytes32 structHash = keccak256(
            abi.encode(
                legacy.VOUCHER_TYPEHASH(),
                voucher.caller,
                voucher.leagueId,
                voucher.functionSelector,
                voucher.nonce,
                voucher.deadline,
                voucher.expectedValue,
                voucher.initialPrizepool,
                voucher.referrer,
                voucher.referralBps
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", legacy.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        voucher.signature = abi.encodePacked(r, s, v);
    }
}
