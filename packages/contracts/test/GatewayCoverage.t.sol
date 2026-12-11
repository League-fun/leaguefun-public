// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";

import {Gateway} from "../src/Gateway.sol";
import {IGateway} from "../src/interfaces/IGateway.sol";
import {GatewayV2} from "./mocks/GatewayV2Mock.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {FeeOnTransferERC20} from "./mocks/FeeOnTransferERC20.sol";
import {NonUUPSImpl} from "./mocks/NonUUPSImpl.sol";
import {WrongSlotUUPS} from "./mocks/WrongSlotUUPS.sol";
import {GatewayFixture} from "./GatewayFixture.sol";

/// @notice Branch/line coverage suite: every revert path, admin function, and
///         view not already exercised by the smoke tests in Gateway.t.sol.
contract GatewayCoverageTest is GatewayFixture {
    // -------- Initializer --------

    function test_initialize_zeroAddressReverts() public {
        Gateway impl = new Gateway();
        Gateway fresh = Gateway(address(new ERC1967Proxy(address(impl), "")));

        vm.expectRevert(IGateway.ZeroAddress.selector);
        fresh.initialize(address(0), maintainer, signer, feeRecipient, address(usdc), PRO_PRICE);
        vm.expectRevert(IGateway.ZeroAddress.selector);
        fresh.initialize(admin, address(0), signer, feeRecipient, address(usdc), PRO_PRICE);
        vm.expectRevert(IGateway.ZeroAddress.selector);
        fresh.initialize(admin, maintainer, address(0), feeRecipient, address(usdc), PRO_PRICE);
        vm.expectRevert(IGateway.ZeroAddress.selector);
        fresh.initialize(admin, maintainer, signer, address(0), address(usdc), PRO_PRICE);
        vm.expectRevert(IGateway.ZeroAddress.selector);
        fresh.initialize(admin, maintainer, signer, feeRecipient, address(0), PRO_PRICE);
    }

    function test_initialize_directCallOnFreshProxy() public {
        Gateway impl = new Gateway();
        Gateway fresh = Gateway(address(new ERC1967Proxy(address(impl), "")));

        vm.expectEmit(true, true, true, true);
        emit IGateway.ProPriceUpdated(0, 42e6);
        fresh.initialize(admin, maintainer, signer, feeRecipient, address(usdc), 42e6);

        assertTrue(fresh.hasRole(fresh.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(fresh.hasRole(fresh.MAINTAINER_ROLE(), maintainer));
        assertTrue(fresh.hasRole(fresh.SIGNER_ROLE(), signer));
        assertEq(fresh.feeRecipient(), feeRecipient);
        assertEq(fresh.paymentToken(), address(usdc));
        assertEq(fresh.proPrice(), 42e6);
        assertEq(fresh.nextLeagueId(), 1);
    }

    function test_initialize_replayReverts() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        gateway.initialize(admin, maintainer, signer, feeRecipient, address(usdc), PRO_PRICE);
    }

    function test_implementation_cannotBeInitialized() public {
        // Constructor runs _disableInitializers — only the proxy is usable.
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        implementation.initialize(admin, maintainer, signer, feeRecipient, address(usdc), PRO_PRICE);
    }

    // -------- Voucher edge cases --------

    function test_voucher_wrongCallerReverts() public {
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, address(0), 0);
        // bob presents alice's voucher.
        vm.expectRevert(IGateway.InvalidCaller.selector);
        vm.prank(bob);
        gateway.createLeague(voucher);
    }

    function test_voucher_wrongChainIdDomainReverts() public {
        // Voucher signed over a domain separator for a different chain id:
        // recovered address differs from the SIGNER, so InvalidSignature.
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, address(0), 0);
        bytes32 wrongDomain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("LeagueFun Gateway"),
                keccak256("1"),
                block.chainid + 1,
                address(gateway)
            )
        );
        voucher.signature = _signVoucherWithDomain(voucher, signerPk, wrongDomain);

        vm.expectRevert(IGateway.InvalidSignature.selector);
        vm.prank(alice);
        gateway.createLeague(voucher);
    }

    function test_voucher_nonceReuseAcrossFunctionsReverts() public {
        uint256 leagueId = _createLeague(); // consumes alice nonce 0

        // Hand-build an applyLeague voucher that reuses nonce 0.
        IGateway.Voucher memory voucher = IGateway.Voucher({
            caller: alice,
            leagueId: leagueId,
            functionSelector: IGateway.applyLeague.selector,
            nonce: 0,
            deadline: block.timestamp + 1 hours,
            expectedValue: 0,
            initialPrizepool: 0,
            referrer: address(0),
            referralBps: 0,
            signature: ""
        });
        voucher.signature = _signVoucher(voucher, signerPk);

        vm.expectRevert(IGateway.InvalidNonce.selector);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);
    }

    // -------- createLeague --------

    function test_createLeague_wrongSelectorReverts() public {
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, 0, IGateway.applyLeague.selector, 0, address(0), 0);
        vm.expectRevert(IGateway.WrongFunctionSelector.selector);
        vm.prank(alice);
        gateway.createLeague(voucher);
    }

    function test_createLeague_nonzeroExpectedValueReverts() public {
        // createLeague never takes payment from the caller.
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, 0, IGateway.createLeague.selector, 1, address(0), 0);
        vm.expectRevert(IGateway.InvalidValue.selector);
        vm.prank(alice);
        gateway.createLeague(voucher);
    }

    function test_createLeague_seedExceedsExcessReverts() public {
        usdc.mint(address(gateway), 100e6); // excess = 100e6
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, 100e6 + 1, address(0), 0);
        vm.expectRevert(IGateway.AllocablePoolInsufficient.selector);
        vm.prank(alice);
        gateway.createLeague(voucher);
    }

    // -------- applyLeague --------

    function test_applyLeague_nonexistentLeagueReverts() public {
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, 42, IGateway.applyLeague.selector, 0, address(0), 0);
        vm.expectRevert(IGateway.LeagueDoesNotExist.selector);
        vm.prank(alice);
        gateway.applyLeague(42, voucher);
    }

    function test_applyLeague_completedLeagueReverts() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);
        _distributeAllTo(leagueId, alice);

        IGateway.Voucher memory voucher =
            _makeVoucher(bob, leagueId, IGateway.applyLeague.selector, 0, address(0), 0);
        vm.expectRevert(IGateway.LeagueNotActive.selector);
        vm.prank(bob);
        gateway.applyLeague(leagueId, voucher);
    }

    function test_applyLeague_alreadyInLeagueReverts() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, 0, address(0), 0);

        IGateway.Voucher memory voucher =
            _makeVoucher(alice, leagueId, IGateway.applyLeague.selector, 0, address(0), 0);
        vm.expectRevert(IGateway.AlreadyInLeague.selector);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);
    }

    function test_applyLeague_wrongSelectorReverts() public {
        uint256 leagueId = _createLeague();
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, leagueId, IGateway.createLeague.selector, 0, address(0), 0);
        vm.expectRevert(IGateway.WrongFunctionSelector.selector);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);
    }

    function test_applyLeague_leagueIdMismatchReverts() public {
        uint256 leagueId = _createLeague();
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, leagueId + 1, IGateway.applyLeague.selector, 0, address(0), 0);
        vm.expectRevert(IGateway.LeagueIdMismatch.selector);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);
    }

    function test_applyLeague_initialPrizepoolNotAllowedReverts() public {
        uint256 leagueId = _createLeague();
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, leagueId, IGateway.applyLeague.selector, 0, 1, address(0), 0);
        vm.expectRevert(IGateway.InitialPrizepoolNotAllowed.selector);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);
    }

    function test_applyLeague_referralBpsTooHighReverts() public {
        uint256 leagueId = _createLeague();
        usdc.mint(alice, ENTRY_FEE);
        vm.prank(alice);
        usdc.approve(address(gateway), ENTRY_FEE);
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, leagueId, IGateway.applyLeague.selector, ENTRY_FEE, carol, 5001);

        vm.expectRevert(IGateway.ReferralBpsTooHigh.selector);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);
    }

    function test_applyLeague_referralBpsWithoutReferrerReverts() public {
        uint256 leagueId = _createLeague();
        IGateway.Voucher memory voucher =
            _makeVoucher(alice, leagueId, IGateway.applyLeague.selector, 0, address(0), 1);

        vm.expectRevert(IGateway.ReferralBpsWithoutReferrer.selector);
        vm.prank(alice);
        gateway.applyLeague(leagueId, voucher);
    }

    function test_applyLeague_referrerWithZeroBpsAccruesNothing() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, carol, 0);
        assertEq(gateway.referralClaimable(carol), 0);
        assertEq(gateway.referralPool(), 0);
        // Full owner fee forwarded when no referral share is carved out.
        assertEq(usdc.balanceOf(feeRecipient), 5e6);
        assertTrue(gateway.isPlayerInLeague(leagueId, alice));
    }

    /// @notice Fee-on-transfer token: the contract credits only what actually
    ///         arrived (balance-delta), so escrow can never exceed holdings.
    function test_applyLeague_feeOnTransferCreditsReceived() public {
        FeeOnTransferERC20 fot = new FeeOnTransferERC20("Fee Token", "FOT", 6, 100); // 1% burn
        Gateway impl = new Gateway();
        Gateway g = Gateway(
            address(
                new ERC1967Proxy(
                    address(impl),
                    abi.encodeCall(
                        Gateway.initialize,
                        (admin, maintainer, signer, feeRecipient, address(fot), PRO_PRICE)
                    )
                )
            )
        );

        // Create league on the FoT gateway.
        IGateway.Voucher memory createVoucher = IGateway.Voucher({
            caller: alice,
            leagueId: 1,
            functionSelector: IGateway.createLeague.selector,
            nonce: g.getNonce(alice),
            deadline: block.timestamp + 1 hours,
            expectedValue: 0,
            initialPrizepool: 0,
            referrer: address(0),
            referralBps: 0,
            signature: ""
        });
        createVoucher.signature = _signRawFor(g, createVoucher);
        vm.prank(alice);
        uint256 leagueId = g.createLeague(createVoucher);

        fot.mint(alice, ENTRY_FEE);
        vm.prank(alice);
        fot.approve(address(g), ENTRY_FEE);
        IGateway.Voucher memory voucher = IGateway.Voucher({
            caller: alice,
            leagueId: leagueId,
            functionSelector: IGateway.applyLeague.selector,
            nonce: g.getNonce(alice),
            deadline: block.timestamp + 1 hours,
            expectedValue: ENTRY_FEE,
            initialPrizepool: 0,
            referrer: address(0),
            referralBps: 0,
            signature: ""
        });
        voucher.signature = _signRawFor(g, voucher);
        vm.prank(alice);
        g.applyLeague(leagueId, voucher);

        // 100e6 sent, 1% burned in transit -> 99e6 received. ownerFee = 4.95e6,
        // prize = 94.05e6. Solvency: contract holds exactly the prize amount.
        assertEq(g.getLeague(leagueId).prizepool, 94_050_000);
        assertEq(g.activePrizepool(), 94_050_000);
        assertEq(fot.balanceOf(address(g)), 94_050_000);
    }

    // -------- distribute --------

    function _distributeAllTo(uint256 leagueId, address winner) internal {
        address[] memory players = new address[](1);
        players[0] = winner;
        uint256[] memory percentages = new uint256[](1);
        percentages[0] = 10000;
        vm.prank(signer);
        gateway.distribute(leagueId, players, percentages);
    }

    function test_distribute_nonexistentLeagueReverts() public {
        address[] memory players = new address[](0);
        uint256[] memory percentages = new uint256[](0);
        vm.expectRevert(IGateway.LeagueDoesNotExist.selector);
        vm.prank(signer);
        gateway.distribute(42, players, percentages);
    }

    function test_distribute_twiceReverts() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);
        _distributeAllTo(leagueId, alice);

        address[] memory players = new address[](1);
        players[0] = alice;
        uint256[] memory percentages = new uint256[](1);
        percentages[0] = 10000;
        vm.expectRevert(IGateway.LeagueNotActive.selector);
        vm.prank(signer);
        gateway.distribute(leagueId, players, percentages);
    }

    function test_distribute_lengthMismatchReverts() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);

        address[] memory players = new address[](1);
        players[0] = alice;
        uint256[] memory percentages = new uint256[](2);
        percentages[0] = 5000;
        percentages[1] = 5000;
        vm.expectRevert(IGateway.LengthMismatch.selector);
        vm.prank(signer);
        gateway.distribute(leagueId, players, percentages);
    }

    function test_distribute_nonParticipantReverts() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);

        address[] memory players = new address[](1);
        players[0] = bob; // never joined
        uint256[] memory percentages = new uint256[](1);
        percentages[0] = 10000;
        vm.expectRevert(IGateway.PlayerNotInLeague.selector);
        vm.prank(signer);
        gateway.distribute(leagueId, players, percentages);
    }

    function test_distribute_percentagesNot100Reverts() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);
        _applyLeague(bob, leagueId, ENTRY_FEE, address(0), 0);

        address[] memory players = new address[](2);
        players[0] = alice;
        players[1] = bob;
        uint256[] memory percentages = new uint256[](2);
        percentages[0] = 6000;
        percentages[1] = 3999; // sums to 9999
        vm.expectRevert(IGateway.PercentagesMustEqual100.selector);
        vm.prank(signer);
        gateway.distribute(leagueId, players, percentages);
    }

    function test_distribute_adminWithoutSignerRoleAllowed() public {
        // onlyRoleOrAdmin: DEFAULT_ADMIN passes even without SIGNER_ROLE.
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);

        address[] memory players = new address[](1);
        players[0] = alice;
        uint256[] memory percentages = new uint256[](1);
        percentages[0] = 10000;
        vm.prank(admin);
        gateway.distribute(leagueId, players, percentages);
        assertEq(gateway.getClaimable(alice), 95e6);
    }

    function test_distribute_roundingDustBecomesExcess() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);
        _applyLeague(bob, leagueId, 1, address(0), 0); // pool = 95,000,001

        address[] memory players = new address[](2);
        players[0] = alice;
        players[1] = bob;
        uint256[] memory percentages = new uint256[](2);
        percentages[0] = 5000;
        percentages[1] = 5000;
        vm.prank(signer);
        gateway.distribute(leagueId, players, percentages);

        // floor(95000001/2) each; 1 unit of truncation dust becomes rescuable
        // excess instead of being locked forever.
        assertEq(gateway.getClaimable(alice), 47_500_000);
        assertEq(gateway.getClaimable(bob), 47_500_000);
        assertEq(gateway.totalClaimable(), 95_000_000);
        assertEq(gateway.activePrizepool(), 0);
        assertEq(gateway.rescuable(address(usdc)), 1);
    }

    // -------- claim / referral / buyPRO --------

    function test_claim_nothingToClaimReverts() public {
        vm.expectRevert(IGateway.NothingToClaim.selector);
        vm.prank(alice);
        gateway.claim();
    }

    function test_claimReferral_nothingToClaimReverts() public {
        vm.expectRevert(IGateway.NothingToClaim.selector);
        vm.prank(carol);
        gateway.claimReferral();
    }

    function test_buyPRO_happyPath() public {
        usdc.mint(alice, PRO_PRICE);
        vm.prank(alice);
        usdc.approve(address(gateway), PRO_PRICE);

        vm.expectEmit(true, true, true, true);
        emit IGateway.ProBought(alice, PRO_PRICE);
        vm.prank(alice);
        gateway.buyPRO(PRO_PRICE);

        // Paid straight through to the feeRecipient — never held by the Gateway.
        assertEq(usdc.balanceOf(feeRecipient), PRO_PRICE);
        assertEq(usdc.balanceOf(address(gateway)), 0);
        assertEq(usdc.balanceOf(alice), 0);
    }

    function test_buyPRO_wrongAmountReverts() public {
        usdc.mint(alice, PRO_PRICE);
        vm.prank(alice);
        usdc.approve(address(gateway), PRO_PRICE);
        vm.expectRevert(IGateway.InvalidProAmount.selector);
        vm.prank(alice);
        gateway.buyPRO(PRO_PRICE - 1);
    }

    /// @notice Pause must contain EVERY value-moving entry point. `distribute` is the
    ///         easy one to miss: reachable with only the SIGNER key, so unguarded, a
    ///         compromised signer could keep settling leagues while the contract was
    ///         paused. All seven
    ///         guarded entry points are asserted here so a future one cannot be added
    ///         without this test being updated.
    function test_pause_blocksAllGuardedEntrypoints() public {
        // Build real, well-formed state BEFORE pausing, so each revert below is proven
        // to come from the pause guard and not from a missing precondition.
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, carol, 1000); // funds a referral too
        _applyLeague(bob, leagueId, ENTRY_FEE, address(0), 0);

        uint256 openLeague = _createLeague();

        IGateway.Voucher memory createVoucher =
            _makeVoucher(dan, 0, IGateway.createLeague.selector, 0, address(0), 0);
        IGateway.Voucher memory applyVoucher =
            _makeVoucher(dan, openLeague, IGateway.applyLeague.selector, 0, address(0), 0);

        usdc.mint(dan, PRO_PRICE + 50e6);
        vm.prank(dan);
        usdc.approve(address(gateway), PRO_PRICE + 50e6);

        address[] memory players = new address[](2);
        players[0] = alice;
        players[1] = bob;
        uint256[] memory percentages = new uint256[](2);
        percentages[0] = 6000;
        percentages[1] = 4000;

        vm.prank(maintainer);
        gateway.pause();

        // 1. createLeague
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(dan);
        gateway.createLeague(createVoucher);

        // 2. applyLeague
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(dan);
        gateway.applyLeague(openLeague, applyVoucher);

        // 3. sponsorLeague
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(dan);
        gateway.sponsorLeague(openLeague, 50e6);

                // 4. distribute — blocked even for the SIGNER, and even for ADMIN.
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(signer);
        gateway.distribute(leagueId, players, percentages);

        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(admin);
        gateway.distribute(leagueId, players, percentages);

        // 5. claim
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(alice);
        gateway.claim();

        // 6. claimReferral
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(carol);
        gateway.claimReferral();

        // 7. buyPRO
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(dan);
        gateway.buyPRO(PRO_PRICE);

        // Nothing moved while paused.
        assertEq(uint256(gateway.getLeague(leagueId).status), uint256(IGateway.LeagueStatus.Active));
        assertEq(gateway.getClaimable(alice), 0);

        // Unpausing restores exactly the blocked call.
        vm.prank(maintainer);
        gateway.unpause();
        vm.prank(signer);
        gateway.distribute(leagueId, players, percentages);
        assertEq(uint256(gateway.getLeague(leagueId).status), uint256(IGateway.LeagueStatus.Completed));
    }

    /// @notice DELIBERATE ASYMMETRY: cancelLeague stays callable while paused.
    /// @dev "Pause, then cancel the affected leagues" is the expected incident path;
    ///      gating it would force an unpause/cancel/repause dance that re-opens every
    ///      other entry point mid-incident. It is safe because cancelLeague moves NO
    ///      tokens out. The guarded withdrawals remain unavailable while paused.
    function test_pause_cancelLeagueStillAllowedByDesign() public {
        uint256 legacyLeague = _createLeague();
        _applyLeague(alice, legacyLeague, ENTRY_FEE, address(0), 0);
        uint256 merkleLeague = _createMerkleLeague(0);
        _applyMerkle(bob, merkleLeague, ENTRY_FEE);
        _sponsor(dan, merkleLeague, 50e6);

        vm.prank(maintainer);
        gateway.pause();

        // Cancellation succeeds under pause for both modes...
        vm.prank(maintainer);
        gateway.cancelLeague(legacyLeague);
        vm.prank(maintainer);
        gateway.cancelLeague(merkleLeague);
        assertEq(gateway.getClaimable(alice), 95e6, "legacy refund credited");

        // ...but the money cannot leave the contract while still paused.
        assertEq(usdc.balanceOf(address(gateway)), 240e6);
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(alice);
        gateway.claim();
        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        _claimRefund(merkleLeague, 0);

        // It becomes withdrawable only once the incident is resolved.
        vm.prank(maintainer);
        gateway.unpause();
        _publishRefunds(merkleLeague);
        vm.prank(alice);
        gateway.claim();
        _claimRefund(merkleLeague, 0);
        _claimRefund(merkleLeague, 1);
        assertEq(usdc.balanceOf(address(gateway)), 0);
    }

        // -------- League id correlation --------

    /// @notice `LeagueCreated` echoes the SIGNED voucher.leagueId as a correlation id,
    ///         binding the on-chain league to the off-chain row that authorized it.
    ///         The on-chain id itself still comes from `_nextLeagueId++`.
    function test_createLeague_emitsVoucherLeagueIdAsCorrelationId() public {
        // The backend signs its pending_leagues.id UUID here: 16 bytes read big-endian
        // as a uint256 (see apps/api/pkg/gateway/voucher.go).
        uint256 pendingUuid = uint256(bytes32(bytes16(0x9f2c4a1de85b47c3a0f6d9128e3b7a54)));

        IGateway.Voucher memory voucher =
            _makeVoucher(alice, pendingUuid, IGateway.createLeague.selector, 0, address(0), 0);

        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueCreated(1, alice, pendingUuid);
        vm.prank(alice);
        uint256 leagueId = gateway.createLeague(voucher);

                // Sequential assignment holds — the correlation id does not become the id.
        assertEq(leagueId, 1);
        assertEq(gateway.nextLeagueId(), 2);
        assertTrue(pendingUuid != leagueId);
    }

    /// @notice Non-breaking by construction: a voucher whose leagueId matches nothing
    ///         on-chain is still accepted, and two leagues carrying DIFFERENT
    ///         correlation ids still get consecutive sequential ids.
    function test_createLeague_correlationIdDoesNotConstrainAssignment() public {
        uint256 uuidA = type(uint128).max;
        uint256 uuidB = 0; // legacy/degenerate value must keep working too

        IGateway.Voucher memory a =
            _makeVoucher(alice, uuidA, IGateway.createLeague.selector, 0, address(0), 0);
        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueCreated(1, alice, uuidA);
        vm.prank(alice);
        assertEq(gateway.createLeague(a), 1);

        IGateway.Voucher memory b =
            _makeVoucher(bob, uuidB, IGateway.createLeague.selector, 0, address(0), 0);
        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueCreated(2, bob, uuidB);
        vm.prank(bob);
        assertEq(gateway.createLeague(b), 2);
    }

    /// @notice The correlation id rides alongside seeding: `LeagueSeeded` and
    ///         `LeagueCreated` both fire, and the echo is unaffected by the seed path.
    function test_createLeague_correlationIdOnSeededLeague() public {
        usdc.mint(address(gateway), 500e6);
        uint256 pendingUuid = 0xdeadbeefcafe;

        IGateway.Voucher memory voucher =
            _makeVoucher(alice, pendingUuid, IGateway.createLeague.selector, 0, 300e6, address(0), 0);

        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueSeeded(1, 300e6);
        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueCreated(1, alice, pendingUuid);
        vm.prank(alice);
        gateway.createLeague(voucher);

        assertEq(gateway.getLeague(1).prizepool, 300e6);
    }

    // -------- Views --------

    function test_views() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, 0, address(0), 0);
        _applyLeague(bob, leagueId, 0, address(0), 0);

        address[] memory players = gateway.getLeaguePlayers(leagueId);
        assertEq(players.length, 2);
        assertEq(players[0], alice);
        assertEq(players[1], bob);

        assertEq(gateway.feeRecipient(), feeRecipient);
        assertEq(gateway.paymentToken(), address(usdc));
        assertEq(gateway.proPrice(), PRO_PRICE);
        assertEq(gateway.totalClaimable(), 0);
        assertEq(gateway.activePrizepool(), 0);
        assertEq(gateway.allocablePrizepool(), 0);

        // Non-payment tokens are fully rescuable.
        MockERC20 stray = new MockERC20("Stray", "STR", 18);
        stray.mint(address(gateway), 123e18);
        assertEq(gateway.rescuable(address(stray)), 123e18);
    }

    // -------- Admin setters --------

    function test_setFeeRecipient() public {
        vm.expectEmit(true, true, true, true);
        emit IGateway.FeeRecipientUpdated(feeRecipient, dan);
        vm.prank(admin);
        gateway.setFeeRecipient(dan);
        assertEq(gateway.feeRecipient(), dan);

        vm.expectRevert(IGateway.ZeroAddress.selector);
        vm.prank(admin);
        gateway.setFeeRecipient(address(0));

        // Plain ADMIN-only: even MAINTAINER/SIGNER can't call it.
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, maintainer, bytes32(0)
            )
        );
        vm.prank(maintainer);
        gateway.setFeeRecipient(alice);
    }

    function test_setProPrice() public {
        vm.expectEmit(true, true, true, true);
        emit IGateway.ProPriceUpdated(PRO_PRICE, 42e6);
        vm.prank(maintainer);
        gateway.setProPrice(42e6);
        assertEq(gateway.proPrice(), 42e6);

        // ADMIN can too (onlyRoleOrAdmin bypass).
        vm.prank(admin);
        gateway.setProPrice(43e6);
        assertEq(gateway.proPrice(), 43e6);

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, alice, gateway.MAINTAINER_ROLE()
            )
        );
        vm.prank(alice);
        gateway.setProPrice(1);
    }

    function test_pause_nonMaintainerReverts() public {
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, alice, gateway.MAINTAINER_ROLE()
            )
        );
        vm.prank(alice);
        gateway.pause();
    }

    // -------- cancelLeague --------

    function test_cancelLeague_proportionalRefunds() public {
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, 100e6, address(0), 0); // contributes 95e6
        _applyLeague(bob, leagueId, 60e6, address(0), 0); // contributes 57e6

        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueCancelled(leagueId, 152e6);
        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);

        // A legacy league refunds through `_claimables`, as the live implementation does.
        assertEq(uint256(gateway.getLeague(leagueId).status), uint256(IGateway.LeagueStatus.Cancelled));
        assertEq(gateway.getClaimable(alice), 95e6);
        assertEq(gateway.getClaimable(bob), 57e6);
        assertEq(gateway.totalClaimable(), 152e6);
        assertEq(gateway.activePrizepool(), 0);
        assertEq(gateway.merkleLiability(), 0, "legacy cancellation creates no Merkle refund");

        vm.prank(alice);
        gateway.claim();
        vm.prank(bob);
        gateway.claim();
        assertEq(usdc.balanceOf(alice), 95e6);
        assertEq(usdc.balanceOf(bob), 57e6);
        assertEq(usdc.balanceOf(address(gateway)), 0);
    }

    function test_cancelLeague_emptyOrFreeLeagueNoRefunds() public {
        // Free league with players, zero contributions: nothing to refund.
        uint256 freeLeague = _createLeague();
        _applyLeague(alice, freeLeague, 0, address(0), 0);
        vm.expectEmit(true, true, true, true);
        emit IGateway.LeagueCancelled(freeLeague, 0);
        vm.prank(maintainer);
        gateway.cancelLeague(freeLeague);
        assertEq(gateway.getClaimable(alice), 0);

        // League with zero players: nothing to refund.
        uint256 emptyLeague = _createLeague();
        vm.prank(maintainer);
        gateway.cancelLeague(emptyLeague);
        assertEq(uint256(gateway.getLeague(emptyLeague).status), uint256(IGateway.LeagueStatus.Cancelled));
    }

    function test_cancelLeague_reverts() public {
        vm.expectRevert(IGateway.LeagueDoesNotExist.selector);
        vm.prank(maintainer);
        gateway.cancelLeague(42);

        uint256 leagueId = _createLeague();
        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);
        vm.expectRevert(IGateway.LeagueNotActive.selector);
        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);

        uint256 second = _createLeague();
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, alice, gateway.MAINTAINER_ROLE()
            )
        );
        vm.prank(alice);
        gateway.cancelLeague(second);
    }

    // -------- rescueTokens --------

    function test_rescueTokens_excessPaymentTokenOnly() public {
        // Live escrow: alice's entry escrows 95e6 prize.
        uint256 leagueId = _createLeague();
        _applyLeague(alice, leagueId, ENTRY_FEE, address(0), 0);

        // Donation creates excess on top of the escrow.
        usdc.mint(address(gateway), 100e6);
        assertEq(gateway.rescuable(address(usdc)), 100e6);

        vm.expectEmit(true, true, true, true);
        emit IGateway.TokensRescued(address(usdc), dan, 60e6);
        vm.prank(admin);
        gateway.rescueTokens(address(usdc), dan, 60e6);
        assertEq(usdc.balanceOf(dan), 60e6);
        assertEq(gateway.rescuable(address(usdc)), 40e6);

        // Escrow can never be touched.
        vm.expectRevert(IGateway.AmountExceedsRescuable.selector);
        vm.prank(admin);
        gateway.rescueTokens(address(usdc), dan, 40e6 + 1);
    }

    function test_rescueTokens_otherTokenFully() public {
        MockERC20 stray = new MockERC20("Stray", "STR", 18);
        stray.mint(address(gateway), 5e18);
        vm.prank(admin);
        gateway.rescueTokens(address(stray), dan, 5e18);
        assertEq(stray.balanceOf(dan), 5e18);
    }

    function test_rescueTokens_reverts() public {
        vm.expectRevert(IGateway.ZeroAddress.selector);
        vm.prank(admin);
        gateway.rescueTokens(address(usdc), address(0), 1);

        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, maintainer, bytes32(0)
            )
        );
        vm.prank(maintainer);
        gateway.rescueTokens(address(usdc), dan, 1);
    }

    // -------- Upgrade flow edges --------

    function test_proposeUpgrade_zeroAddressReverts() public {
        vm.expectRevert(IGateway.ZeroAddress.selector);
        vm.prank(maintainer);
        gateway.proposeUpgrade(address(0), "");
    }

    function test_proposeUpgrade_overwritesPrior() public {
        GatewayV2 first = new GatewayV2();
        GatewayV2 second = new GatewayV2();
        vm.startPrank(maintainer);
        gateway.proposeUpgrade(address(first), "");
        gateway.proposeUpgrade(address(second), hex"01");
        vm.stopPrank();

        Gateway.UpgradeProposal memory pending = gateway.pendingUpgrade();
        assertEq(pending.newImplementation, address(second));
        assertEq(pending.dataHash, keccak256(hex"01"));
        assertEq(pending.proposer, maintainer);
    }

    function test_cancelUpgrade() public {
        GatewayV2 v2Impl = new GatewayV2();
        vm.prank(maintainer);
        gateway.proposeUpgrade(address(v2Impl), "");

        vm.expectEmit(true, true, true, true);
        emit IGateway.UpgradeCancelled(address(v2Impl), admin);
        vm.prank(admin);
        gateway.cancelUpgrade();
        assertFalse(gateway.pendingUpgrade().exists);

        // Nothing pending anymore.
        vm.expectRevert(IGateway.NoPendingUpgrade.selector);
        vm.prank(admin);
        gateway.cancelUpgrade();
    }

    function test_approveUpgrade_noPendingReverts() public {
        vm.expectRevert(IGateway.NoPendingUpgrade.selector);
        vm.prank(admin);
        gateway.approveUpgrade(address(0xBEEF), "");
    }

    function test_approveUpgrade_nonAdminReverts() public {
        GatewayV2 v2Impl = new GatewayV2();
        vm.prank(maintainer);
        gateway.proposeUpgrade(address(v2Impl), "");

        // MAINTAINER cannot approve — only the ADMIN (Safe).
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector, maintainer, bytes32(0)
            )
        );
        vm.prank(maintainer);
        gateway.approveUpgrade(address(v2Impl), "");
    }

    function test_approveUpgrade_nonUUPSImplReverts() public {
        // No proxiableUUID() at all -> ERC1967InvalidImplementation.
        NonUUPSImpl bad = new NonUUPSImpl();
        vm.prank(maintainer);
        gateway.proposeUpgrade(address(bad), "");

        vm.expectRevert(
            abi.encodeWithSelector(ERC1967Utils.ERC1967InvalidImplementation.selector, address(bad))
        );
        vm.prank(admin);
        gateway.approveUpgrade(address(bad), "");
    }

    function test_approveUpgrade_wrongProxiableUUIDReverts() public {
        // proxiableUUID() answers with a non-standard slot -> UUPSUnsupportedProxiableUUID.
        WrongSlotUUPS bad = new WrongSlotUUPS();
        vm.prank(maintainer);
        gateway.proposeUpgrade(address(bad), "");

        vm.expectRevert(
            abi.encodeWithSelector(
                UUPSUpgradeable.UUPSUnsupportedProxiableUUID.selector, bad.proxiableUUID()
            )
        );
        vm.prank(admin);
        gateway.approveUpgrade(address(bad), "");
    }

    // -------- Helpers --------

    /// @dev Sign a voucher for an arbitrary gateway instance (used by the
    ///      fee-on-transfer fixture, which is not the shared `gateway`).
    function _signRawFor(Gateway g, IGateway.Voucher memory voucher) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                g.VOUCHER_TYPEHASH(),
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
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", g.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }
}
