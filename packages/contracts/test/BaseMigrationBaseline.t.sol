// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

import {Gateway as CandidateGateway} from "../src/Gateway.sol";
import {IGateway as CandidateIGateway} from "../src/interfaces/IGateway.sol";
import {Gateway as LegacyGateway} from "./fixtures/base-mainnet/contracts/LegacyGateway.sol";
import {IGateway as LegacyIGateway} from "./fixtures/base-mainnet/contracts/interfaces/IGateway.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MerkleUpgradeScenario} from "./MerkleUpgradeScenario.sol";

/// @notice Synthetic state-preservation baseline for the deployed Base implementation:
///         the exact legacy source runs first, then the candidate replaces it through
///         the two-step flow.
/// @dev This test builds state from the vendored source. It is not a mainnet snapshot;
///      test/BaseMainnetForkBaseline.t.sol runs the same checks on real state.
contract BaseMigrationBaselineTest is MerkleUpgradeScenario {
    uint256 internal constant PAID_ENTRY = 100e6;
    uint256 internal constant FREE_LEAGUE_SEED = 25e6;
    uint256 internal constant REFERRAL_BPS = 2_000;

    LegacyGateway internal legacy;

    address internal referrer;
    address internal sponsor;
    address internal dave;
    address internal erin;

    uint256 internal completedLeagueId;
    uint256 internal paidLeagueId;
    uint256 internal freeLeagueId;
    uint256 internal claimedLeagueId;
    uint256 internal cancelledLeagueId;

    function setUp() public override {
        vm.warp(1_700_000_000);
        admin = makeAddr("admin");
        maintainer = makeAddr("maintainer");
        feeRecipient = makeAddr("feeRecipient");
        (signer, signerPk) = makeAddrAndKey("signer");
        (, strangerPk) = makeAddrAndKey("stranger");
        alice = makeAddr("alice");
        bob = makeAddr("bob");
        carol = makeAddr("carol");
        dan = makeAddr("dan");
        referrer = makeAddr("referrer");
        sponsor = makeAddr("sponsor");
        dave = makeAddr("dave");
        erin = makeAddr("erin");

        usdc = new MockERC20("USD Coin", "USDC", 6);
        LegacyGateway legacyImplementation = new LegacyGateway();
        ERC1967Proxy proxy = new ERC1967Proxy(
            address(legacyImplementation),
            abi.encodeCall(
                LegacyGateway.initialize, (admin, maintainer, signer, feeRecipient, address(usdc), PRO_PRICE)
            )
        );
        legacy = LegacyGateway(address(proxy));

        _seedLegacyState();
    }

    function test_syntheticLegacyStateSurvivesTwoStepUpgrade() public {
        bytes32 adminRole = bytes32(0);
        bytes32 maintainerRole = legacy.MAINTAINER_ROLE();
        bytes32 signerRole = legacy.SIGNER_ROLE();
        bytes32 domainBefore = legacy.DOMAIN_SEPARATOR();
        uint256 aliceNonceBefore = legacy.getNonce(alice);
        uint256 bobNonceBefore = legacy.getNonce(bob);
        uint256 carolNonceBefore = legacy.getNonce(carol);
        uint256 claimableBefore = legacy.getClaimable(alice);
        uint256 referralBefore = legacy.referralClaimable(referrer);
        uint256 referralPoolBefore = legacy.referralPool();
        uint256 totalClaimableBefore = legacy.totalClaimable();
        uint256 activePrizepoolBefore = legacy.activePrizepool();
        uint256 tokenBalanceBefore = usdc.balanceOf(address(legacy));
        LegacyIGateway.League memory paidBefore = legacy.getLeague(paidLeagueId);
        LegacyIGateway.League memory freeBefore = legacy.getLeague(freeLeagueId);

        CandidateGateway candidate = new CandidateGateway();
        vm.prank(maintainer);
        legacy.proposeUpgrade(address(candidate), "");
        LegacyGateway.UpgradeProposal memory proposal = legacy.pendingUpgrade();
        assertTrue(proposal.exists, "pending proposal");
        assertEq(proposal.newImplementation, address(candidate), "pending implementation");
        assertEq(proposal.proposer, maintainer, "pending proposer");
        assertEq(proposal.dataHash, keccak256(""), "pending data hash");
        vm.prank(admin);
        legacy.approveUpgrade(address(candidate), "");

        CandidateGateway upgraded = CandidateGateway(address(legacy));
        assertEq(_implementationOf(address(upgraded)), address(candidate), "implementation");
        assertEq(upgraded.DOMAIN_SEPARATOR(), domainBefore, "domain separator");
        assertEq(upgraded.proPrice(), PRO_PRICE, "PRO price");
        assertEq(upgraded.feeRecipient(), feeRecipient, "fee recipient");
        assertEq(upgraded.paymentToken(), address(usdc), "payment token");
        assertEq(upgraded.getNonce(alice), aliceNonceBefore, "alice nonce");
        assertEq(upgraded.getNonce(bob), bobNonceBefore, "bob nonce");
        assertEq(upgraded.getNonce(carol), carolNonceBefore, "carol nonce");
        assertEq(upgraded.getClaimable(alice), claimableBefore, "claimable");
        assertEq(upgraded.referralClaimable(referrer), referralBefore, "referral claimable");
        assertEq(upgraded.referralPool(), referralPoolBefore, "referral pool");
        assertEq(upgraded.totalClaimable(), totalClaimableBefore, "total claimable");
        assertEq(upgraded.activePrizepool(), activePrizepoolBefore, "active prize pool");
        assertEq(usdc.balanceOf(address(upgraded)), tokenBalanceBefore, "token balance");
        CandidateGateway.UpgradeProposal memory clearedProposal = upgraded.pendingUpgrade();
        assertFalse(clearedProposal.exists, "pending proposal cleared");
        assertEq(clearedProposal.newImplementation, address(0), "pending implementation cleared");
        assertEq(clearedProposal.dataHash, bytes32(0), "pending data hash cleared");
        assertEq(clearedProposal.proposer, address(0), "pending proposer cleared");
        assertEq(upgraded.merkleLiability(), 0, "the upgrade creates no Merkle liability");
        assertEq(
            usdc.balanceOf(address(upgraded)),
            upgraded.totalClaimable() + upgraded.referralPool() + upgraded.activePrizepool(),
            "exact solvency after upgrade"
        );

        CandidateIGateway.League memory paidAfter = upgraded.getLeague(paidLeagueId);
        CandidateIGateway.League memory freeAfter = upgraded.getLeague(freeLeagueId);
        assertEq(abi.encode(paidAfter), abi.encode(paidBefore), "paid league");
        assertEq(abi.encode(freeAfter), abi.encode(freeBefore), "free league");
        assertTrue(upgraded.isPlayerInLeague(paidLeagueId, bob), "paid membership");
        assertTrue(upgraded.isPlayerInLeague(freeLeagueId, carol), "free membership");
        for (uint256 id = 1; id < upgraded.nextLeagueId(); id++) {
            assertEq(
                uint256(upgraded.merkleLeague(id).mode),
                uint256(CandidateIGateway.SettlementMode.Legacy),
                "every existing league stays legacy"
            );
        }

        assertTrue(upgraded.hasRole(adminRole, admin), "admin role");
        assertTrue(upgraded.hasRole(maintainerRole, maintainer), "maintainer role");
        assertTrue(upgraded.hasRole(signerRole, signer), "signer role");
        assertFalse(upgraded.hasRole(maintainerRole, admin), "admin is not maintainer");
        assertFalse(upgraded.hasRole(signerRole, admin), "admin is not signer");

        LegacyIGateway.Voucher memory replay =
            _voucherAtNonce(alice, 0, LegacyIGateway.createLeague.selector, 0, 0, address(0), 0, 0);
        vm.expectRevert(CandidateIGateway.InvalidNonce.selector);
        vm.prank(alice);
        LegacyGateway(address(upgraded)).createLeague(replay);

        CandidateGateway otherCandidate = new CandidateGateway();
        vm.expectRevert(CandidateIGateway.UpgradeNotApproved.selector);
        vm.prank(admin);
        upgraded.upgradeToAndCall(address(otherCandidate), "");

        vm.expectRevert(CandidateIGateway.NothingToClaim.selector);
        vm.prank(dave);
        upgraded.claim();
        vm.expectRevert(CandidateIGateway.NothingToClaim.selector);
        vm.prank(erin);
        upgraded.claim();
        vm.expectRevert(CandidateIGateway.LeagueNotActive.selector);
        vm.prank(maintainer);
        upgraded.cancelLeague(claimedLeagueId);
        vm.expectRevert(CandidateIGateway.LeagueNotActive.selector);
        vm.prank(maintainer);
        upgraded.cancelLeague(cancelledLeagueId);

        uint256 aliceBalanceBefore = usdc.balanceOf(alice);
        vm.prank(alice);
        upgraded.claim();
        assertEq(usdc.balanceOf(alice) - aliceBalanceBefore, claimableBefore, "old prize paid");

        uint256 referralBalanceBefore = usdc.balanceOf(referrer);
        vm.prank(referrer);
        upgraded.claimReferral();
        assertEq(usdc.balanceOf(referrer) - referralBalanceBefore, referralBefore, "old referral paid");
        assertEq(
            usdc.balanceOf(address(upgraded)),
            upgraded.totalClaimable() + upgraded.referralPool() + upgraded.activePrizepool(),
            "exact solvency after old claims"
        );
    }

    function test_candidateAndLegacyArtifactsRequireExplicitSourcePaths() public view {
        bytes memory candidateArtifact = vm.getCode("src/Gateway.sol:Gateway");
        bytes memory legacyArtifact = vm.getCode("test/fixtures/base-mainnet/contracts/LegacyGateway.sol:Gateway");
        assertEq(keccak256(candidateArtifact), keccak256(type(CandidateGateway).creationCode));
        assertEq(keccak256(legacyArtifact), keccak256(type(LegacyGateway).creationCode));
        assertNotEq(keccak256(candidateArtifact), keccak256(legacyArtifact));
    }

    function test_pauseAndCancellationBehaviorSurviveUpgrade() public {
        vm.prank(maintainer);
        legacy.pause();
        assertTrue(legacy.paused(), "legacy paused");

        CandidateGateway upgraded = _upgrade();
        assertTrue(upgraded.paused(), "pause survived");

        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(alice);
        upgraded.claim();

        vm.prank(maintainer);
        upgraded.cancelLeague(paidLeagueId);
        assertEq(upgraded.getClaimable(bob), 95e6, "cancel credits net contribution");
        assertEq(upgraded.merkleLiability(), 0, "legacy cancellation does not create Merkle refunds");

        vm.expectRevert(PausableUpgradeable.EnforcedPause.selector);
        vm.prank(bob);
        upgraded.claim();

        vm.prank(maintainer);
        upgraded.unpause();
        uint256 bobBefore = usdc.balanceOf(bob);
        vm.prank(bob);
        upgraded.claim();
        assertEq(usdc.balanceOf(bob) - bobBefore, 95e6, "claim after unpause");
    }

    function test_legacyLeaguesRejectSponsorshipAndEveryMerkleInstruction() public {
        gateway = _upgrade();
        _assertLegacyLeagueRejectsMerklePaths(paidLeagueId, sponsor);
        _assertLegacyLeagueRejectsMerklePaths(freeLeagueId, sponsor);
        _assertLegacyLeagueRejectsMerklePaths(completedLeagueId, sponsor);
        _assertLegacyLeagueRejectsMerklePaths(cancelledLeagueId, sponsor);
    }

    /// @notice Vouchers signed before the upgrade still execute, and they still create
    ///         and join legacy leagues that settle through the live paths.
    function test_outstandingLegacyVouchersAndLegacyRightsAfterUpgrade() public {
        LegacyIGateway.Voucher memory pendingCreate =
            _voucher(dave, 777, LegacyIGateway.createLeague.selector, 0, 0, address(0), 0);
        CandidateGateway upgraded = _upgrade();

        vm.prank(dave);
        uint256 newLegacyLeague = LegacyGateway(address(upgraded)).createLeague(pendingCreate);
        assertEq(uint256(upgraded.merkleLeague(newLegacyLeague).mode), uint256(CandidateIGateway.SettlementMode.Legacy));

        _applyPaid(erin, newLegacyLeague, address(0), 0);
        _applyPaid(dan, paidLeagueId, referrer, REFERRAL_BPS);
        assertEq(upgraded.getLeaguePlayers(paidLeagueId).length, 2, "legacy join appends players[]");
        assertEq(upgraded.referralClaimable(referrer), 2e6, "referral accrues as before");

        vm.prank(signer);
        upgraded.distribute(paidLeagueId, _two(bob, dan), _two(5_000, 5_000));
        assertEq(upgraded.getClaimable(bob), 95e6);
        assertEq(upgraded.getClaimable(dan), 95e6);

        vm.prank(maintainer);
        upgraded.cancelLeague(newLegacyLeague);
        assertEq(upgraded.getClaimable(erin), 95e6, "legacy cancel credits the contribution");

        vm.prank(maintainer);
        upgraded.cancelLeague(freeLeagueId);
        assertEq(upgraded.getClaimable(carol), 0, "free entry refunds nothing");
        assertEq(upgraded.rescuable(address(usdc)), FREE_LEAGUE_SEED, "treasury seed returns to excess");

        for (uint256 i = 0; i < 3; i++) {
            address wallet = [bob, dan, erin][i];
            uint256 before = usdc.balanceOf(wallet);
            vm.prank(wallet);
            upgraded.claim();
            assertEq(usdc.balanceOf(wallet) - before, 95e6, "legacy claim pays");
        }
    }

    /// @notice The candidate's legacy cancellation leaves the same state and events as the
    ///         exact live implementation on identical state.
    function test_legacyCancelMatchesLiveImplementationExactly() public {
        uint256 snapshot = vm.snapshotState();
        vm.recordLogs();
        vm.prank(maintainer);
        legacy.cancelLeague(paidLeagueId);
        bytes32 liveLogs = keccak256(abi.encode(vm.getRecordedLogs()));
        bytes32 liveState = _legacyStateHash(paidLeagueId, bob);

        vm.revertToState(snapshot);
        CandidateGateway upgraded = _upgrade();
        vm.recordLogs();
        vm.prank(maintainer);
        upgraded.cancelLeague(paidLeagueId);
        assertEq(keccak256(abi.encode(vm.getRecordedLogs())), liveLogs, "cancellation events");
        assertEq(_legacyStateHash(paidLeagueId, bob), liveState, "cancellation state");
    }

    function test_merkleLeaguesAfterUpgradeLeaveLegacyObligationsIntact() public {
        gateway = _upgrade();
        _exerciseMerkleLeagues(makeAddr("merkle one"), makeAddr("merkle two"), sponsor);
    }

    function _seedLegacyState() internal {
        completedLeagueId = _createLegacyLeague(alice, 0);
        _applyPaid(alice, completedLeagueId, address(0), 0);
        address[] memory winners = new address[](1);
        winners[0] = alice;
        uint256[] memory percentages = new uint256[](1);
        percentages[0] = 10_000;
        vm.prank(signer);
        legacy.distribute(completedLeagueId, winners, percentages);

        paidLeagueId = _createLegacyLeague(bob, 0);
        _applyPaid(bob, paidLeagueId, referrer, REFERRAL_BPS);

        usdc.mint(address(legacy), FREE_LEAGUE_SEED);
        freeLeagueId = _createLegacyLeague(carol, FREE_LEAGUE_SEED);
        LegacyIGateway.Voucher memory freeVoucher =
            _voucher(carol, freeLeagueId, LegacyIGateway.applyLeague.selector, 0, 0, address(0), 0);
        vm.prank(carol);
        legacy.applyLeague(freeLeagueId, freeVoucher);

        claimedLeagueId = _createLegacyLeague(dave, 0);
        _applyPaid(dave, claimedLeagueId, address(0), 0);
        address[] memory claimedWinner = new address[](1);
        claimedWinner[0] = dave;
        uint256[] memory claimedPercentage = new uint256[](1);
        claimedPercentage[0] = 10_000;
        vm.prank(signer);
        legacy.distribute(claimedLeagueId, claimedWinner, claimedPercentage);
        vm.prank(dave);
        legacy.claim();

        cancelledLeagueId = _createLegacyLeague(erin, 0);
        _applyPaid(erin, cancelledLeagueId, address(0), 0);
        vm.prank(maintainer);
        legacy.cancelLeague(cancelledLeagueId);
        vm.prank(erin);
        legacy.claim();

        assertEq(legacy.getClaimable(alice), 95e6, "seeded claimable");
        assertEq(legacy.referralClaimable(referrer), 1e6, "seeded referral");
        assertEq(legacy.referralPool(), 1e6, "seeded referral pool");
        assertEq(legacy.activePrizepool(), 120e6, "seeded active pool");
        assertEq(usdc.balanceOf(address(legacy)), 216e6, "seeded balance");
        assertEq(legacy.getClaimable(dave), 0, "already claimed league");
        assertEq(legacy.getClaimable(erin), 0, "already claimed cancellation");
        assertEq(
            uint256(legacy.getLeague(cancelledLeagueId).status),
            uint256(LegacyIGateway.LeagueStatus.Cancelled),
            "cancelled legacy league"
        );
    }

    function _createLegacyLeague(address owner, uint256 seed) internal returns (uint256 leagueId) {
        LegacyIGateway.Voucher memory voucher =
            _voucher(owner, 0, LegacyIGateway.createLeague.selector, 0, seed, address(0), 0);
        vm.prank(owner);
        leagueId = legacy.createLeague(voucher);
    }

    function _applyPaid(address player, uint256 leagueId, address referral, uint256 referralBps) internal {
        usdc.mint(player, PAID_ENTRY);
        vm.prank(player);
        usdc.approve(address(legacy), PAID_ENTRY);
        LegacyIGateway.Voucher memory voucher =
            _voucher(player, leagueId, LegacyIGateway.applyLeague.selector, PAID_ENTRY, 0, referral, referralBps);
        vm.prank(player);
        legacy.applyLeague(leagueId, voucher);
    }

    function _voucher(
        address caller,
        uint256 leagueId,
        bytes4 selector,
        uint256 expectedValue,
        uint256 initialPrizepool,
        address referral,
        uint256 referralBps
    ) internal view returns (LegacyIGateway.Voucher memory voucher) {
        return _voucherAtNonce(
            caller, leagueId, selector, expectedValue, initialPrizepool, referral, referralBps, legacy.getNonce(caller)
        );
    }

    function _voucherAtNonce(
        address caller,
        uint256 leagueId,
        bytes4 selector,
        uint256 expectedValue,
        uint256 initialPrizepool,
        address referral,
        uint256 referralBps,
        uint256 nonce
    ) internal view returns (LegacyIGateway.Voucher memory voucher) {
        voucher = LegacyIGateway.Voucher({
            caller: caller,
            leagueId: leagueId,
            functionSelector: selector,
            nonce: nonce,
            deadline: block.timestamp + 1 hours,
            expectedValue: expectedValue,
            initialPrizepool: initialPrizepool,
            referrer: referral,
            referralBps: referralBps,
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

    /// @dev Reads the legacy fields through the live ABI, plus the raw contribution slot.
    function _legacyStateHash(uint256 leagueId, address player) internal view returns (bytes32) {
        bytes32 contributionSlot = keccak256(abi.encode(player, keccak256(abi.encode(leagueId, uint256(15)))));
        return keccak256(
            abi.encode(
                legacy.getLeague(leagueId),
                legacy.getClaimable(player),
                legacy.totalClaimable(),
                legacy.activePrizepool(),
                legacy.allocablePrizepool(),
                vm.load(address(legacy), contributionSlot)
            )
        );
    }

    function _upgrade() internal returns (CandidateGateway upgraded) {
        CandidateGateway candidate = new CandidateGateway();
        vm.prank(maintainer);
        legacy.proposeUpgrade(address(candidate), "");
        vm.prank(admin);
        legacy.approveUpgrade(address(candidate), "");
        upgraded = CandidateGateway(address(legacy));
    }

    function _implementationOf(address proxy) internal view returns (address) {
        bytes32 slot = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
        return address(uint160(uint256(vm.load(proxy, slot))));
    }
}
