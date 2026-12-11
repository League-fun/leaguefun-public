// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Gateway as CandidateGateway} from "../src/Gateway.sol";
import {IGateway as CandidateIGateway} from "../src/interfaces/IGateway.sol";
import {Gateway as LegacyGateway} from "./fixtures/base-mainnet/contracts/LegacyGateway.sol";
import {IGateway as LegacyIGateway} from "./fixtures/base-mainnet/contracts/interfaces/IGateway.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MerkleUpgradeScenario} from "./MerkleUpgradeScenario.sol";

/// @notice Block-pinned Base rehearsal against real proxy state: the two-step upgrade,
///         every legacy withdrawal right, and funded Merkle leagues on real USDC.
/// @dev Use script/ops/rehearse-base-mainnet-fork.sh. That command fails if the fork is
///      unavailable. Under a plain `forge test` without BASE_MAINNET_RPC_URL this test is
///      reported as skipped; test/BaseMigrationBaseline.t.sol runs the same scenario on
///      the exact legacy source offline.
contract BaseMainnetForkBaselineTest is MerkleUpgradeScenario {
    uint256 internal constant PINNED_BLOCK = 50_949_315;
    address internal constant PROXY = 0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB;
    address internal constant LIVE_IMPLEMENTATION = 0x3830b30c3930fbFDFE6f211Fbb2ECc194a0021e6;
    address internal constant ADMIN = 0xd471f25cbCcA149d4Ece985bB0341040eA4df2aE;
    address internal constant MAINTAINER = 0x487701BC69D785B0f6A23909d1C3Bf1127F7E4d6;
    address internal constant SIGNER = 0xF87f11BD607Fac8144eb7A3f0696f8b114686820;
    address internal constant FEE_RECIPIENT = 0xdEFE181aCe7738005100aaF92d347aED557310a8;
    address internal constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address internal constant CLAIM_BENEFICIARY = 0x5ff9194320ca6c455F9C211305F31F4Ec058952F;
    address internal constant REFERRAL_BENEFICIARY = 0x0430575Fe0e27a150AC952Cf2304d3ebFb98B929;

    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    uint256 internal constant CONTRIBUTION_SLOT = 15;

    struct KnownState {
        uint256 claimable;
        uint256 claimNonce;
        uint256 referral;
        uint256 referralNonce;
        uint256 nextLeagueId;
        uint256 participantRecords;
    }

    function setUp() public override {}

    /// @dev Another block takes its expectations from that block's snapshot evidence,
    ///      which the snapshot rebuilds from events and reconciles with storage first.
    function _knownState(uint256 forkBlock) internal view returns (KnownState memory k) {
        if (forkBlock == PINNED_BLOCK) return KnownState(6_395_000, 1, 2_250_000, 26, 41, 266);
        string memory json = vm.readFile(vm.envString("BASE_SNAPSHOT_OUTPUT"));
        require(vm.parseJsonUint(json, ".block") == forkBlock, "snapshot evidence is for another block");
        k.claimable = vm.parseJsonUint(json, ".known_state.claimable");
        k.claimNonce = vm.parseJsonUint(json, ".known_state.claim_nonce");
        k.referral = vm.parseJsonUint(json, ".known_state.referral");
        k.referralNonce = vm.parseJsonUint(json, ".known_state.referral_nonce");
        k.nextLeagueId = vm.parseJsonUint(json, ".next_league_id");
        for (uint256 i = 0; i + 1 < k.nextLeagueId; i++) {
            k.participantRecords += vm.parseJsonUint(
                json, string.concat(".leagues[", vm.toString(i), "].participant_count")
            );
        }
    }

    function test_pinnedMainnetFixtureAndStateSurviveTwoStepUpgrade() public {
        string memory rpcUrl = vm.envOr("BASE_MAINNET_RPC_URL", string(""));
        bool required = vm.envOr("REQUIRE_BASE_MAINNET_FORK", false);
        if (bytes(rpcUrl).length == 0) {
            if (required) revert("BASE_MAINNET_RPC_URL is required");
            vm.skip(true);
        }

        uint256 forkBlock = vm.envOr("BASE_FORK_BLOCK", PINNED_BLOCK);
        vm.createSelectFork(rpcUrl, forkBlock);
        assertEq(block.chainid, 8453, "chain id");
        assertEq(block.number, forkBlock, "fork block");
        assertEq(_implementationOf(PROXY), LIVE_IMPLEMENTATION, "pinned implementation");

        LegacyGateway live = LegacyGateway(PROXY);
        bytes32 domainBefore = live.DOMAIN_SEPARATOR();
        uint256 nextLeagueBefore = live.nextLeagueId();
        uint256 proPriceBefore = live.proPrice();
        uint256 totalClaimableBefore = live.totalClaimable();
        uint256 referralPoolBefore = live.referralPool();
        uint256 activePrizepoolBefore = live.activePrizepool();
        uint256 tokenBalanceBefore = IERC20(USDC).balanceOf(PROXY);
        uint256 beneficiaryClaimBefore = live.getClaimable(CLAIM_BENEFICIARY);
        uint256 beneficiaryNonceBefore = live.getNonce(CLAIM_BENEFICIARY);
        uint256 referralClaimBefore = live.referralClaimable(REFERRAL_BENEFICIARY);
        uint256 referralNonceBefore = live.getNonce(REFERRAL_BENEFICIARY);
        bool pausedBefore = live.paused();
        LegacyGateway.UpgradeProposal memory pendingBefore = live.pendingUpgrade();
        (bytes32 leagueStateBefore, uint256 participantRecordsBefore) = _allLeagueStateHash(live, nextLeagueBefore);

        assertGt(totalClaimableBefore, 0, "funded claimables at pinned block");
        assertGt(referralPoolBefore, 0, "funded referrals at pinned block");
        assertGt(activePrizepoolBefore, 0, "funded active leagues at pinned block");
        assertGe(
            tokenBalanceBefore,
            totalClaimableBefore + referralPoolBefore + activePrizepoolBefore,
            "liabilities are solvent at pinned block"
        );
        uint256 excessBefore = tokenBalanceBefore - totalClaimableBefore - referralPoolBefore - activePrizepoolBefore;
        KnownState memory known = _knownState(forkBlock);
        assertEq(beneficiaryClaimBefore, known.claimable, "known prize claim");
        assertEq(beneficiaryNonceBefore, known.claimNonce, "known prize nonce");
        assertEq(referralClaimBefore, known.referral, "known referral claim");
        assertEq(referralNonceBefore, known.referralNonce, "known referral nonce");
        assertEq(nextLeagueBefore, known.nextLeagueId, "known next league id");
        assertEq(participantRecordsBefore, known.participantRecords, "all participant records traversed");
        assertEq(proPriceBefore, 100e6, "PRO price");
        assertFalse(pausedBefore, "not paused");
        assertFalse(pendingBefore.exists, "no pending upgrade");
        assertEq(live.paymentToken(), USDC, "USDC");
        assertEq(live.feeRecipient(), FEE_RECIPIENT, "fee recipient");
        assertTrue(live.hasRole(bytes32(0), ADMIN), "admin role");
        assertTrue(live.hasRole(live.MAINTAINER_ROLE(), MAINTAINER), "maintainer role");
        assertTrue(live.hasRole(live.SIGNER_ROLE(), SIGNER), "signer role");

        // The candidate needs no initializer: the upgrade carries empty calldata.
        CandidateGateway candidate = new CandidateGateway();
        vm.prank(MAINTAINER);
        live.proposeUpgrade(address(candidate), "");
        assertEq(_implementationOf(PROXY), LIVE_IMPLEMENTATION, "proposal does not upgrade");
        LegacyGateway.UpgradeProposal memory proposal = live.pendingUpgrade();
        assertTrue(proposal.exists, "pending proposal");
        assertEq(proposal.newImplementation, address(candidate), "pending implementation");
        assertEq(proposal.proposer, MAINTAINER, "pending proposer");
        assertEq(proposal.dataHash, keccak256(""), "pending data hash");
        vm.prank(ADMIN);
        live.approveUpgrade(address(candidate), "");

        CandidateGateway upgraded = CandidateGateway(PROXY);
        assertEq(_implementationOf(PROXY), address(candidate), "approved implementation");
        assertEq(upgraded.DOMAIN_SEPARATOR(), domainBefore, "domain separator");
        assertEq(upgraded.nextLeagueId(), nextLeagueBefore, "next league id");
        assertEq(upgraded.proPrice(), proPriceBefore, "PRO price");
        assertEq(upgraded.totalClaimable(), totalClaimableBefore, "total claimable");
        assertEq(upgraded.referralPool(), referralPoolBefore, "referral pool");
        assertEq(upgraded.activePrizepool(), activePrizepoolBefore, "active prize pool");
        assertEq(IERC20(USDC).balanceOf(PROXY), tokenBalanceBefore, "USDC balance");
        assertEq(upgraded.rescuable(USDC), excessBefore, "excess unchanged by the upgrade");
        assertEq(upgraded.getClaimable(CLAIM_BENEFICIARY), beneficiaryClaimBefore, "prize mapping");
        assertEq(upgraded.getNonce(CLAIM_BENEFICIARY), beneficiaryNonceBefore, "prize nonce");
        assertEq(upgraded.referralClaimable(REFERRAL_BENEFICIARY), referralClaimBefore, "referral mapping");
        assertEq(upgraded.getNonce(REFERRAL_BENEFICIARY), referralNonceBefore, "referral nonce");
        assertEq(upgraded.paused(), pausedBefore, "pause state");
        assertEq(upgraded.merkleLiability(), 0, "the upgrade creates no Merkle liability");
        CandidateGateway.UpgradeProposal memory pendingAfter = upgraded.pendingUpgrade();
        assertFalse(pendingAfter.exists, "pending upgrade cleared");
        (bytes32 leagueStateAfter, uint256 participantRecordsAfter) =
            _allLeagueStateHash(LegacyGateway(PROXY), nextLeagueBefore);
        assertEq(leagueStateAfter, leagueStateBefore, "all league, membership, contribution, and nonce state");
        assertEq(participantRecordsAfter, participantRecordsBefore, "participant record count");
        for (uint256 id = 1; id < nextLeagueBefore; id++) {
            assertEq(
                uint256(upgraded.merkleLeague(id).mode),
                uint256(CandidateIGateway.SettlementMode.Legacy),
                "every live league stays legacy"
            );
        }
        assertTrue(upgraded.hasRole(bytes32(0), ADMIN), "admin role after");
        assertTrue(upgraded.hasRole(upgraded.MAINTAINER_ROLE(), MAINTAINER), "maintainer role after");
        assertTrue(upgraded.hasRole(upgraded.SIGNER_ROLE(), SIGNER), "signer role after");

        CandidateIGateway.Voucher memory replay = CandidateIGateway.Voucher({
            caller: CLAIM_BENEFICIARY,
            leagueId: 0,
            functionSelector: CandidateIGateway.createLeague.selector,
            nonce: 0,
            deadline: block.timestamp + 1 hours,
            expectedValue: 0,
            initialPrizepool: 0,
            referrer: address(0),
            referralBps: 0,
            signature: ""
        });
        vm.expectRevert(CandidateIGateway.InvalidNonce.selector);
        vm.prank(CLAIM_BENEFICIARY);
        upgraded.createLeague(replay);

        uint256 claimWalletBefore = IERC20(USDC).balanceOf(CLAIM_BENEFICIARY);
        vm.prank(CLAIM_BENEFICIARY);
        upgraded.claim();
        assertEq(
            IERC20(USDC).balanceOf(CLAIM_BENEFICIARY) - claimWalletBefore, beneficiaryClaimBefore, "known prize payout"
        );

        uint256 referralWalletBefore = IERC20(USDC).balanceOf(REFERRAL_BENEFICIARY);
        vm.prank(REFERRAL_BENEFICIARY);
        upgraded.claimReferral();
        assertEq(
            IERC20(USDC).balanceOf(REFERRAL_BENEFICIARY) - referralWalletBefore,
            referralClaimBefore,
            "known referral payout"
        );
        assertEq(upgraded.totalClaimable(), totalClaimableBefore - beneficiaryClaimBefore, "claim liability paid");
        assertEq(upgraded.referralPool(), referralPoolBefore - referralClaimBefore, "referral liability paid");
        assertEq(upgraded.activePrizepool(), activePrizepoolBefore, "active pool remains funded");
        assertEq(
            IERC20(USDC).balanceOf(PROXY),
            upgraded.totalClaimable() + upgraded.referralPool() + upgraded.activePrizepool() + excessBefore,
            "solvency after known payouts"
        );

        _bindFixture(upgraded);
        uint256 activeLeague = _firstActiveLeagueWithPlayers(nextLeagueBefore);
        _assertLegacyLeagueRejectsMerklePaths(activeLeague, makeAddr("fork sponsor"));
        _cancelLiveLeagueExactly(activeLeague);
        _exerciseMerkleLeagues(makeAddr("fork player one"), makeAddr("fork player two"), makeAddr("fork sponsor"));
    }

    /// @dev Real USDC cannot be minted, so the rehearsal writes balances with `deal`.
    function _fund(address to, uint256 amount) internal override {
        deal(USDC, to, IERC20(USDC).balanceOf(to) + amount);
    }

    /// @dev Points the shared fixture at the upgraded proxy. SIGNER_ROLE goes to a local
    ///      test key by Safe impersonation, because the production signer key is not here.
    function _bindFixture(CandidateGateway upgraded) internal {
        gateway = upgraded;
        usdc = MockERC20(USDC);
        admin = ADMIN;
        maintainer = MAINTAINER;
        feeRecipient = FEE_RECIPIENT;
        (signer, signerPk) = makeAddrAndKey("fork rehearsal signer");
        alice = makeAddr("fork creator");
        bytes32 signerRole = upgraded.SIGNER_ROLE();
        vm.prank(ADMIN);
        upgraded.grantRole(signerRole, signer);
    }

    /// @dev Cancels a live legacy league and checks the credit equals the sum of its
    ///      recorded contributions, as the live loop computes it.
    function _cancelLiveLeagueExactly(uint256 leagueId) internal {
        LegacyIGateway.League memory league = LegacyGateway(PROXY).getLeague(leagueId);
        uint256 expected;
        uint256 totalBefore = gateway.totalClaimable();
        for (uint256 i = 0; i < league.players.length; i++) {
            expected += _contributionOf(leagueId, league.players[i]);
        }
        uint256 excessBefore = gateway.rescuable(USDC);
        vm.prank(MAINTAINER);
        gateway.cancelLeague(leagueId);
        assertEq(gateway.totalClaimable(), totalBefore + expected, "legacy cancel credits every contribution");
        assertEq(gateway.rescuable(USDC), excessBefore + league.prizepool - expected, "only the seed becomes excess");
        assertEq(gateway.merkleLiability(), 0, "legacy cancel creates no Merkle liability");
    }

    function _firstActiveLeagueWithPlayers(uint256 nextLeagueId) internal view returns (uint256) {
        for (uint256 id = 1; id < nextLeagueId; id++) {
            CandidateIGateway.League memory league = gateway.getLeague(id);
            if (league.status == CandidateIGateway.LeagueStatus.Active && league.players.length > 0) return id;
        }
        revert("no active live league with players at the pinned block");
    }

    function _implementationOf(address proxy) internal view returns (address) {
        return address(uint160(uint256(vm.load(proxy, IMPLEMENTATION_SLOT))));
    }

    function _allLeagueStateHash(LegacyGateway target, uint256 nextLeagueId)
        internal
        view
        returns (bytes32 digest, uint256 participantRecords)
    {
        digest = keccak256(abi.encode(nextLeagueId));
        for (uint256 leagueId = 1; leagueId < nextLeagueId; leagueId++) {
            LegacyIGateway.League memory league = target.getLeague(leagueId);
            require(league.id == leagueId, "non-contiguous pinned league");
            digest = keccak256(abi.encode(digest, leagueId, league));
            for (uint256 i = 0; i < league.players.length; i++) {
                address player = league.players[i];
                bool member = target.isPlayerInLeague(leagueId, player);
                require(member, "pinned player missing membership");
                digest = keccak256(
                    abi.encode(digest, player, member, _contributionOf(leagueId, player), target.getNonce(player))
                );
                participantRecords++;
            }
        }
    }

    function _contributionOf(uint256 leagueId, address player) internal view returns (uint256) {
        bytes32 leagueSlot = keccak256(abi.encode(leagueId, CONTRIBUTION_SLOT));
        bytes32 playerSlot = keccak256(abi.encode(player, leagueSlot));
        return uint256(vm.load(PROXY, playerSlot));
    }
}
