// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {console2} from "forge-std/console2.sol";
import {OpsBase} from "./OpsBase.sol";
import {Gateway} from "../../src/Gateway.sol";

/// @notice READ-ONLY: compare this repo's Gateway source against a LIVE Base
///         deployment and the committed expectations. Sends nothing;
///         no broadcast path exists in this script.
///
/// Ported from leaguefun-web3 scripts/validate-against-mainnet.ts and
/// finalize-mainnet.ts, adapted to forge. Run the full check via the wrapper,
/// which also enforces the append-only layout rule against the committed
/// baseline selected for the connected chain:
///
///   ./script/ops/validate-live.sh <rpc-url>
///
/// HARD checks (revert on failure): impl slot, roles, config, solvency, and
/// that the live voucher shape is one we know.
/// REPORTED (not failures): the delta between this source tree and the live
/// impl — EXPECTED until the next upgrade ships. Live carries the 9-field
/// voucher and treasury seeding. The delta includes Merkle settlement in
/// slots 16-18, the three-parameter LeagueCreated, and the pause gate.
contract ValidateLive is OpsBase {
    function run() external {
        require(
            block.chainid == BASE_MAINNET || block.chainid == BASE_SEPOLIA,
            "ValidateLive runs against Base mainnet or Base Sepolia"
        );
        LiveConfig memory c = loadChainConfig();
        Gateway gw = Gateway(c.proxy);

        console2.log("== ValidateLive (read-only) ==");
        console2.log("manifest:", deploymentManifest());
        console2.log("proxy:", c.proxy);

        // ---- the committed file matches the chain ----
        address liveImpl = implementationOf(c.proxy);
        console2.log("live impl:", liveImpl);
        check(liveImpl == c.implementation, "impl slot matches the committed manifest");
        check(gw.hasRole(0x00, c.admin), "ADMIN holds DEFAULT_ADMIN_ROLE");
        check(gw.hasRole(keccak256("MAINTAINER_ROLE"), c.maintainer), "MAINTAINER holds MAINTAINER_ROLE");
        check(gw.hasRole(keccak256("SIGNER_ROLE"), c.signer), "SIGNER holds SIGNER_ROLE");
        check(gw.paymentToken() == c.paymentToken, "paymentToken == committed USDC");
        check(gw.proPrice() == c.proPrice, "proPrice == committed value");
        check(gw.feeRecipient() == c.feeRecipient, "feeRecipient == committed value");
        bytes32 liveTh = gw.VOUCHER_TYPEHASH();
        check(liveTh == c.voucherTypehash, "live VOUCHER_TYPEHASH == committed value");
        check(
            liveTh == VOUCHER_TYPEHASH_8FIELD || liveTh == VOUCHER_TYPEHASH_9FIELD,
            "live VOUCHER_TYPEHASH is a known voucher shape"
        );

        // ---- solvency identity ----
        (bool ok, bytes memory ret) = c.paymentToken.staticcall(abi.encodeWithSignature("balanceOf(address)", c.proxy));
        require(ok, "balanceOf failed");
        uint256 bal = abi.decode(ret, (uint256));
        uint256 liabilities = trackedLiabilities(gw);
        console2.log("  balance:    ", bal);
        console2.log("  liabilities:", liabilities);
        check(bal >= liabilities, "solvent: balance covers tracked liabilities");

        // ---- repo source vs live impl: the v-next delta report ----
        console2.log("");
        console2.log("-- repo source vs live implementation --");
        // Instantiate the LOCAL source in the fork's in-memory EVM (no
        // broadcast, nothing deployed anywhere) to read its constants.
        Gateway localSrc = new Gateway();
        bytes32 localTh = localSrc.VOUCHER_TYPEHASH();

        if (localTh == liveTh) {
            // Live is the 9-field voucher, so this is the expected branch.
            info("voucher shape: repo source MATCHES live.");
        } else {
            info("voucher shape DIFFERS between live and this repo's source. Whichever shape is");
            info("live is what the backend must sign TODAY; an upgrade that changes the shape");
            info("requires the signer to switch atomically with it (as the Shape-B upgrade did");
            info("for 8->9 fields on 2026-08-26/27), or every voucher fails.");
        }

        bool live2 = codeContains(liveImpl, TOPIC_LEAGUE_CREATED_2);
        bool live3 = codeContains(liveImpl, TOPIC_LEAGUE_CREATED_3);
        if (live2 && !live3) {
            info("LeagueCreated: live emits the 2-param event; repo source emits 3-param.");
            info("Indexer needs BOTH topic0 hashes across the upgrade window (docs/UPGRADES.md 5a).");
        } else if (live3) {
            info("LeagueCreated: live already emits the 3-param event.");
        } else {
            check(false, "live impl contains a known LeagueCreated topic0");
        }

        if (!codeContains(liveImpl, TOPIC_LEAGUE_SEEDED)) {
            info("treasury seeding (LeagueSeeded / voucher.initialPrizepool): NOT live. Repo source has it.");
        } else {
            info("treasury seeding: live.");
        }
        if (!codeContains(liveImpl, TOPIC_LEAGUE_SPONSORED)) {
            info("sponsorLeague (LeagueSponsored): NOT live. Repo source appends slots 16-18.");
        } else {
            info("sponsorLeague: live.");
        }

        console2.log("");
        info("Storage layout append-only rule is checked by script/ops/check-layout.sh");
        info("against the connected chain's layout baseline (run via validate-live.sh).");

        finishChecks("validate-live");
    }
}
