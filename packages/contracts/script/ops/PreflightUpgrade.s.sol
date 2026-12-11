// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {console2} from "forge-std/console2.sol";
import {OpsBase} from "./OpsBase.sol";
import {Gateway} from "../../src/Gateway.sol";
import {IERC1822Proxiable} from "@openzeppelin/contracts/interfaces/draft-IERC1822.sol";

/// @notice READ-ONLY pre-upgrade sanity gate. Sends zero transactions; there is
///         no broadcast path in this script at all.
///
/// Ported from leaguefun-web3 scripts/preflight-mainnet.ts and adapted to the
/// two-step upgrade flow (docs/UPGRADES.md). Run BOTH halves via the wrapper,
/// which also enforces the append-only storage-layout rule against the
/// committed live baseline (a forge script cannot introspect its own layout):
///
///   ./script/ops/preflight.sh <rpc-url> [NEW_IMPL=0x...]
///
/// Or this half alone:
///
///   NEW_IMPL=0x... forge script script/ops/PreflightUpgrade.s.sol \
///     --rpc-url $BASE_RPC_URL
///
/// Checks: chain id, live impl vs the committed expectation, role sanity,
/// config invariants (paymentToken/proPrice/feeRecipient), solvency identity,
/// pending-proposal state, and — when NEW_IMPL is set — that the candidate
/// has code, is a UUPS impl (proxiableUUID == ERC-1967 slot), and differs
/// from the current impl. Also fingerprints the voucher shape and the
/// LeagueCreated topic so an event-signature change is called out (the
/// indexer needs a dual-topic window — docs/UPGRADES.md section 5a).
contract PreflightUpgrade is OpsBase {
    function run() external {
        console2.log("== PreflightUpgrade (read-only) ==");
        console2.log("chain id:", block.chainid);

        if (block.chainid == BASE_MAINNET || block.chainid == BASE_SEPOLIA) {
            _preflight(loadChainConfig());
        } else if (block.chainid == LOCAL_ANVIL) {
            // Local rehearsal: same checks against the anvil deployment.
            LiveConfig memory c;
            c.proxy = resolveGateway();
            c.implementation = vm.envOr("EXPECTED_IMPL", implementationOf(c.proxy));
            address dev = vm.envOr("DEV_ACCOUNT", 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266);
            c.admin = dev;
            c.maintainer = dev;
            c.signer = dev;
            c.feeRecipient = dev;
            c.paymentToken = Gateway(c.proxy).paymentToken();
            c.proPrice = Gateway(c.proxy).proPrice();
            c.voucherTypehash = Gateway(c.proxy).VOUCHER_TYPEHASH();
            _preflight(c);
        } else {
            revert("Preflight runs against Base mainnet, Base Sepolia, or local anvil");
        }

        finishChecks("preflight");
    }

    function _preflight(LiveConfig memory c) internal {
        Gateway gw = Gateway(c.proxy);

        console2.log("proxy:  ", c.proxy);
        address liveImpl = implementationOf(c.proxy);
        console2.log("impl:   ", liveImpl);
        check(liveImpl == c.implementation, "live implementation matches the committed expectation");

        // ---- roles ----
        bytes32 ADMIN = 0x00;
        bytes32 MAINT = gw.MAINTAINER_ROLE();
        bytes32 SIG = gw.SIGNER_ROLE();
        check(gw.hasRole(ADMIN, c.admin), "ADMIN holds DEFAULT_ADMIN_ROLE");
        check(gw.hasRole(MAINT, c.maintainer), "MAINTAINER holds MAINTAINER_ROLE");
        check(gw.hasRole(SIG, c.signer), "SIGNER holds SIGNER_ROLE");
        if (block.chainid == BASE_MAINNET) {
            // Role hygiene: exactly one intended holder each; admin relies on
            // the onlyRoleOrAdmin bypass instead of holding the other roles.
            check(!gw.hasRole(ADMIN, c.maintainer), "maintainer EOA does NOT hold DEFAULT_ADMIN_ROLE");
            check(!gw.hasRole(ADMIN, c.signer), "signer EOA does NOT hold DEFAULT_ADMIN_ROLE");
            check(!gw.hasRole(MAINT, c.admin), "admin Safe does NOT hold MAINTAINER_ROLE (uses bypass)");
            check(!gw.hasRole(SIG, c.admin), "admin Safe does NOT hold SIGNER_ROLE (uses bypass)");
            check(c.signer.code.length == 0, "SIGNER is an EOA (ECDSA recover, not EIP-1271)");
            check(c.admin.code.length > 0, "ADMIN is a contract (the Safe)");
        }

        // ---- config invariants ----
        check(gw.paymentToken() == c.paymentToken, "paymentToken unchanged");
        check(gw.proPrice() == c.proPrice, "proPrice unchanged");
        check(gw.feeRecipient() == c.feeRecipient, "feeRecipient unchanged");
        if (gw.paused()) {
            info(
                "NOTE: contract is PAUSED. The two-step upgrade does not need pause; on live code pause also freezes claim()."
            );
        } else {
            check(true, "not paused");
        }

        // ---- solvency identity (read-only invariant I1) ----
        (bool ok, bytes memory ret) = c.paymentToken.staticcall(abi.encodeWithSignature("balanceOf(address)", c.proxy));
        require(ok, "paymentToken.balanceOf failed");
        uint256 bal = abi.decode(ret, (uint256));
        uint256 liabilities = trackedLiabilities(gw);
        console2.log("  token balance:  ", bal);
        console2.log("  liabilities:    ", liabilities);
        check(bal >= liabilities, "solvent: balance >= every tracked liability");

        // ---- pending proposal ----
        Gateway.UpgradeProposal memory p = gw.pendingUpgrade();
        if (p.exists) {
            info("PENDING PROPOSAL EXISTS:");
            console2.log("    newImplementation:", p.newImplementation);
            console2.log("    proposer:         ", p.proposer);
            console2.log("    proposedAt:       ", p.proposedAt);
            info("A new proposeUpgrade silently overwrites it. Never approve a proposal you did not originate.");
        } else {
            check(true, "no pending upgrade proposal");
        }

        // ---- candidate implementation (optional) ----
        address newImpl = vm.envOr("NEW_IMPL", address(0));
        if (newImpl != address(0)) {
            console2.log("candidate impl:", newImpl);
            check(newImpl.code.length > 0, "NEW_IMPL has code");
            check(newImpl != liveImpl, "NEW_IMPL differs from the live implementation");
            check(matchesReviewedGateway(newImpl), "NEW_IMPL runtime matches the reviewed Gateway build");
            try IERC1822Proxiable(newImpl).proxiableUUID() returns (bytes32 slot) {
                check(slot == ERC1967_IMPL_SLOT, "NEW_IMPL proxiableUUID == ERC-1967 implementation slot");
            } catch {
                check(false, "NEW_IMPL exposes proxiableUUID() (UUPS impl; approveUpgrade would revert otherwise)");
            }
            _fingerprintDelta(liveImpl, newImpl);
        } else {
            info("NEW_IMPL not set: skipping candidate checks (set NEW_IMPL=0x... once the impl is deployed).");
        }

        // ---- voucher / event shape of the LIVE impl ----
        bytes32 th = gw.VOUCHER_TYPEHASH();
        if (th == VOUCHER_TYPEHASH_8FIELD) {
            info("live voucher shape: 8-field (pre-v-next, no initialPrizepool)");
        } else if (th == VOUCHER_TYPEHASH_9FIELD) {
            info("live voucher shape: 9-field (v-next, includes initialPrizepool)");
        } else {
            check(false, "live VOUCHER_TYPEHASH matches a known voucher shape");
        }
    }

    /// @dev Compare event/typehash fingerprints of old vs new impl bytecode and
    ///      shout about anything the backend must coordinate on.
    function _fingerprintDelta(address oldImpl, address newImpl) internal {
        bool old2 = codeContains(oldImpl, TOPIC_LEAGUE_CREATED_2);
        bool old3 = codeContains(oldImpl, TOPIC_LEAGUE_CREATED_3);
        bool new2 = codeContains(newImpl, TOPIC_LEAGUE_CREATED_2);
        bool new3 = codeContains(newImpl, TOPIC_LEAGUE_CREATED_3);
        if (old2 != new2 || old3 != new3) {
            info("EVENT SIGNATURE CHANGE: LeagueCreated topic0 differs between old and new impl.");
            info("The indexer MUST match BOTH topic hashes across the upgrade window (docs/UPGRADES.md 5a).");
        }
        bool oldSeed = codeContains(oldImpl, TOPIC_LEAGUE_SEEDED);
        bool newSeed = codeContains(newImpl, TOPIC_LEAGUE_SEEDED);
        if (!oldSeed && newSeed) {
            info("NEW FEATURE: treasury seeding (LeagueSeeded). Voucher gains initialPrizepool -> 9-field typehash.");
            info("The backend signer MUST switch voucher shape atomically with this upgrade or every voucher fails.");
        }
        bool oldSp = codeContains(oldImpl, TOPIC_LEAGUE_SPONSORED);
        bool newSp = codeContains(newImpl, TOPIC_LEAGUE_SPONSORED);
        if (!oldSp && newSp) {
            info("NEW FEATURE: sponsorLeague (LeagueSponsored). Indexer needs the new event.");
        }
    }
}
