// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {Gateway as CandidateGateway} from "../src/Gateway.sol";
import {IGateway as CandidateIGateway} from "../src/interfaces/IGateway.sol";
import {Gateway as LegacyGateway} from "./fixtures/base-mainnet/contracts/LegacyGateway.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MerkleUpgradeScenario} from "./MerkleUpgradeScenario.sol";

/// @notice Block-pinned Base Sepolia rehearsal against the test deployment.
contract BaseSepoliaForkBaselineTest is MerkleUpgradeScenario {
    uint256 internal constant PINNED_BLOCK = 47_462_351;
    address internal constant PROXY = 0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7;
    address internal constant LIVE_IMPLEMENTATION = 0x34BdBCD9Fd8d865c3AFBF81d1056f3314A2888a2;
    address internal constant ADMIN = 0x051bC2040467841917Af3D587195Ad5F6dCC5161;
    address internal constant MAINTAINER = 0x051bC2040467841917Af3D587195Ad5F6dCC5161;
    address internal constant SIGNER = 0x57EE9d4a6ED17B2817C686917089948363F00138;
    address internal constant FEE_RECIPIENT = 0x57EE9d4a6ED17B2817C686917089948363F00138;
    address internal constant USDC = 0x036CbD53842c5426634e7929541eC2318f3dCF7e;
    address internal constant CLAIM_BENEFICIARY = 0x0a3dE2487e1C4cD7472C54832B7Ad02C5C7Ab6C4;
    address internal constant REFERRAL_BENEFICIARY = 0x5c2f2Cc00da19C69D6877df89954C1F554565147;

    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    uint256 internal constant FIRST_APPEND_SLOT = 16;
    uint256 internal constant SECOND_APPEND_SLOT = 17;
    uint256 internal constant THIRD_APPEND_SLOT = 18;
    uint256 internal constant SEEDED_LEGACY_LEAGUE = 36;

    function setUp() public override {}

    function test_pinnedSepoliaStateSurvivesTwoStepUpgrade() public {
        string memory rpcUrl = vm.envOr("BASE_SEPOLIA_RPC_URL", string(""));
        bool required = vm.envOr("REQUIRE_BASE_SEPOLIA_FORK", false);
        if (bytes(rpcUrl).length == 0) {
            if (required) revert("BASE_SEPOLIA_RPC_URL is required");
            vm.skip(true);
        }

        vm.createSelectFork(rpcUrl, PINNED_BLOCK);
        assertEq(block.chainid, 84532, "chain id");
        assertEq(block.number, PINNED_BLOCK, "fork block");
        assertEq(_implementationOf(PROXY), LIVE_IMPLEMENTATION, "pinned implementation");
        assertEq(uint256(vm.load(PROXY, bytes32(FIRST_APPEND_SLOT))), 0, "slot 16 is empty");
        assertEq(uint256(vm.load(PROXY, bytes32(SECOND_APPEND_SLOT))), 0, "slot 17 is empty");
        assertEq(uint256(vm.load(PROXY, bytes32(THIRD_APPEND_SLOT))), 0, "slot 18 is empty");

        LegacyGateway live = LegacyGateway(PROXY);
        uint256 nextLeagueBefore = live.nextLeagueId();
        uint256 totalClaimableBefore = live.totalClaimable();
        uint256 referralPoolBefore = live.referralPool();
        uint256 activePrizepoolBefore = live.activePrizepool();
        uint256 balanceBefore = IERC20(USDC).balanceOf(PROXY);
        uint256 liabilitiesBefore = totalClaimableBefore + referralPoolBefore + activePrizepoolBefore;
        uint256 excessBefore = balanceBefore - liabilitiesBefore;

        assertEq(nextLeagueBefore, 216, "known next league id");
        assertEq(totalClaimableBefore, 9_500_000, "known prize liability");
        assertEq(referralPoolBefore, 125_000, "known referral liability");
        assertEq(activePrizepoolBefore, 350_000_000, "known active liability");
        assertEq(balanceBefore, 379_625_000, "known USDC balance");
        assertEq(excessBefore, 20_000_000, "known excess");
        assertEq(live.getClaimable(CLAIM_BENEFICIARY), 4_750_000, "known prize claim");
        assertEq(live.referralClaimable(REFERRAL_BENEFICIARY), 125_000, "known referral claim");
        assertEq(live.paymentToken(), USDC, "USDC");
        assertEq(live.feeRecipient(), FEE_RECIPIENT, "fee recipient");
        assertTrue(live.hasRole(bytes32(0), ADMIN), "admin role");
        assertTrue(live.hasRole(live.MAINTAINER_ROLE(), MAINTAINER), "maintainer role");
        assertTrue(live.hasRole(live.SIGNER_ROLE(), SIGNER), "signer role");

        CandidateGateway candidate = new CandidateGateway();
        vm.prank(MAINTAINER);
        live.proposeUpgrade(address(candidate), "");
        vm.prank(ADMIN);
        live.approveUpgrade(address(candidate), "");

        CandidateGateway upgraded = CandidateGateway(PROXY);
        assertEq(_implementationOf(PROXY), address(candidate), "approved implementation");
        assertEq(upgraded.nextLeagueId(), nextLeagueBefore, "next league id");
        assertEq(upgraded.totalClaimable(), totalClaimableBefore, "total claimable");
        assertEq(upgraded.referralPool(), referralPoolBefore, "referral pool");
        assertEq(upgraded.activePrizepool(), activePrizepoolBefore, "active prize pool");
        assertEq(IERC20(USDC).balanceOf(PROXY), balanceBefore, "USDC balance");
        assertEq(upgraded.rescuable(USDC), excessBefore, "excess");
        assertEq(upgraded.merkleLiability(), 0, "no Merkle liability");
        assertEq(
            upgraded.totalClaimable() + upgraded.referralPool() + upgraded.activePrizepool(),
            liabilitiesBefore,
            "tracked liabilities"
        );
        for (uint256 id = 1; id < nextLeagueBefore; id++) {
            assertEq(
                uint256(upgraded.merkleLeague(id).mode),
                uint256(CandidateIGateway.SettlementMode.Legacy),
                "every live league stays legacy"
            );
        }

        uint256 claimBalanceBefore = IERC20(USDC).balanceOf(CLAIM_BENEFICIARY);
        vm.prank(CLAIM_BENEFICIARY);
        upgraded.claim();
        assertEq(IERC20(USDC).balanceOf(CLAIM_BENEFICIARY) - claimBalanceBefore, 4_750_000, "legacy prize claim");

        uint256 referralBalanceBefore = IERC20(USDC).balanceOf(REFERRAL_BENEFICIARY);
        vm.prank(REFERRAL_BENEFICIARY);
        upgraded.claimReferral();
        assertEq(IERC20(USDC).balanceOf(REFERRAL_BENEFICIARY) - referralBalanceBefore, 125_000, "legacy referral claim");

        CandidateIGateway.League memory seeded = upgraded.getLeague(SEEDED_LEGACY_LEAGUE);
        assertEq(uint256(seeded.status), uint256(CandidateIGateway.LeagueStatus.Active), "legacy league is active");
        assertEq(seeded.prizepool, 50_000_000, "known seeded pool");
        vm.prank(MAINTAINER);
        upgraded.cancelLeague(SEEDED_LEGACY_LEAGUE);
        assertEq(
            uint256(upgraded.getLeague(SEEDED_LEGACY_LEAGUE).status),
            uint256(CandidateIGateway.LeagueStatus.Cancelled),
            "legacy league cancelled"
        );

        _bindFixture(upgraded);
        _exerciseMerkleLeagues(makeAddr("fork player one"), makeAddr("fork player two"), makeAddr("fork sponsor"));
    }

    /// @dev Real USDC cannot be minted, so the rehearsal writes balances with deal.
    function _fund(address to, uint256 amount) internal override {
        deal(USDC, to, IERC20(USDC).balanceOf(to) + amount);
    }

    /// @dev The local signer permits the shared Merkle scenario on the fork.
    function _bindFixture(CandidateGateway upgraded) internal {
        gateway = upgraded;
        usdc = MockERC20(USDC);
        admin = ADMIN;
        maintainer = MAINTAINER;
        feeRecipient = FEE_RECIPIENT;
        (signer, signerPk) = makeAddrAndKey("Sepolia fork signer");
        alice = makeAddr("Sepolia fork creator");
        bytes32 signerRole = upgraded.SIGNER_ROLE();
        vm.prank(ADMIN);
        upgraded.grantRole(signerRole, signer);
    }

    function _implementationOf(address proxy) internal view returns (address) {
        return address(uint160(uint256(vm.load(proxy, IMPLEMENTATION_SLOT))));
    }
}
