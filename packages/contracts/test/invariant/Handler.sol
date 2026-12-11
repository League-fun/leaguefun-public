// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.24;

import {StdUtils} from "forge-std/StdUtils.sol";
import {Vm} from "forge-std/Vm.sol";

import {Gateway} from "../../src/Gateway.sol";
import {IGateway} from "../../src/interfaces/IGateway.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MerkleProofs} from "../MerkleProofs.sol";

/// @title Gateway invariant handler
/// @notice Bounded, stateful actions the Foundry invariant engine calls at random.
///         Every action either performs a *valid* Gateway interaction or no-ops when
///         no eligible league/player exists, so the campaign spends its budget on real
///         state transitions instead of predictable reverts.
///
///         Legacy leagues run the live paths (apply, distribute, looping cancel into
///         `_claimables`, claim). Merkle leagues run publish-and-claim (apply, sponsor,
///         publish a prize or refund root, claim a leaf). Two attack actions try
///         forged, replayed, and cross-league claims, which must always revert.
///
///         Ghost accounting (nonces, league status/prizepool, claimables, referral
///         debt, forwarded fees, excess, the Merkle liability) is computed from the
///         SPEC's math and compared against chain state after every call.
///
/// @dev Per-action post-conditions set `violationCount`/`lastViolation` instead of
///      reverting: the campaign runs with fail_on_revert = false, so a require here
///      would be silently swallowed — the invariant_noPostConditionViolations check
///      is what surfaces them.
///
///      Inherits StdUtils only (for `bound`) — NOT `Test` — so the invariant engine's
///      auto-target discovery can't pick up dozens of inherited cheat helpers as fuzz
///      targets. `vm` is declared locally. The invariant test additionally pins the
///      fuzzable surface with targetSelector(), so only the actions below are called.
contract Handler is StdUtils {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    struct Entry {
        address account;
        uint256 amount;
        bool claimed;
    }

    Gateway public immutable gateway;
    MockERC20 public immutable token;

    // Privileged addresses (mirrors the deploy in the invariant test).
    address internal immutable admin; // DEFAULT_ADMIN_ROLE + MAINTAINER_ROLE
    address internal immutable signerAddr; // SIGNER_ROLE
    uint256 internal immutable signerPk;
    address internal immutable rescueDest;
    address internal immutable feeRecipient;

    // Player pool the fuzzer draws callers/referrers from.
    address[] public actors;

    // Every league id we've created, in order.
    uint256[] public leagueIds;

    // Sensible per-entry bounds (token has 6 decimals): 1 .. 1,000,000 units.
    uint256 internal constant MIN_ENTRY = 1e6;
    uint256 internal constant MAX_ENTRY = 1_000_000e6;
    // Mirrors of Gateway's fee constants. They stay `constant` rather than
    // becoming `gateway.OWNER_FEE_BPS()` calls because these sit in the fuzz hot
    // path — a handler action runs them on every sequence step, and a view call
    // per step buys nothing the constructor check below does not already give.
    // The pin is in the constructor: one read, once, and drift fails the whole
    // invariant run at setUp rather than silently changing what it asserts.
    uint256 internal constant OWNER_FEE_BPS = 500;
    uint256 internal constant TOTAL_BPS = 10000;
    bytes32 internal constant LIST_HASH = keccak256("invariant list");

    // ---- Ghost state (expected values, computed from the spec's math) ----
    mapping(address => uint256) public ghostNonce;
    mapping(uint256 => bool) public ghostMerkle;
    mapping(uint256 => IGateway.LeagueStatus) public ghostStatus;
    mapping(uint256 => uint256) public ghostPrizepool; // League.prizepool storage value
    mapping(uint256 => mapping(address => uint256)) public ghostContribution;
    mapping(address => uint256) public ghostClaimable;
    mapping(address => uint256) public ghostReferralClaimable;
    uint256 public ghostTotalClaimable;
    uint256 public ghostActivePrizepool;
    uint256 public ghostReferralPool;
    uint256 public ghostMerkleLiability;
    uint256 public ghostExcess; // donations + dust + released seeds - rescued - seeds
    uint256 public ghostFeesForwarded; // cumulative to feeRecipient (fees + PRO)

    // ---- Merkle-league model: what the server builds from events and scores ----
    mapping(uint256 => address[]) internal _members;
    mapping(uint256 => Entry[]) internal _refunds;
    // The published list: prizes for a completed league, refunds for a cancelled one.
    mapping(uint256 => Entry[]) internal _published;
    mapping(uint256 => uint256) public ghostSettlementRemaining;

    // Post-condition violations recorded for invariant_noPostConditionViolations.
    uint256 public violationCount;
    string public lastViolation;

    // Call accounting for the run summary (afterInvariant logs these).
    uint256 public createCalls;
    uint256 public seededCreateCalls;
    uint256 public applyCalls;
    uint256 public freeApplyCalls;
    uint256 public sponsorCalls;
    uint256 public distributeCalls;
    uint256 public publishCalls;
    uint256 public claimCalls;
    uint256 public claimReferralCalls;
    uint256 public claimSettlementCalls;
    uint256 public attackCalls;
    uint256 public cancelCalls;
    uint256 public rescueCalls;
    uint256 public donateCalls;
    uint256 public buyProCalls;
    uint256 public noopCalls;

    constructor(
        Gateway _gateway,
        MockERC20 _token,
        address _admin,
        address _signerAddr,
        uint256 _signerPk,
        address _rescueDest,
        address _feeRecipient
    ) {
        gateway = _gateway;
        token = _token;

        // The mirrors above are hand-copied from Gateway.sol; both are `public
        // constant` there, so the contract can be asked. Without this the
        // handler would keep computing expected fees from a stale number and
        // the invariants would agree with it — a green run proving the two
        // copies of a wrong value match each other.
        require(OWNER_FEE_BPS == _gateway.OWNER_FEE_BPS(), "Handler: OWNER_FEE_BPS drifted from Gateway");
        require(TOTAL_BPS == _gateway.TOTAL_BPS(), "Handler: TOTAL_BPS drifted from Gateway");
        admin = _admin;
        signerAddr = _signerAddr;
        signerPk = _signerPk;
        rescueDest = _rescueDest;
        feeRecipient = _feeRecipient;

        // A small fixed actor set keeps sequences dense enough to fill leagues,
        // form referral pairs, and accumulate claimables.
        for (uint256 i = 0; i < 6; i++) {
            actors.push(address(uint160(uint256(keccak256(abi.encode("actor", i))))));
        }
    }

    // --------------------------------------------------------------------- //
    //                              Actions                                  //
    // --------------------------------------------------------------------- //

    /// @notice Create a fresh Active league, legacy or Merkle, for a random actor.
    function createLeague(uint256 actorSeed, bool merkle) external {
        _create(_actor(actorSeed), 0, merkle);
        createCalls++;
    }

    /// @notice Treasury-seeded league: SIGNER routes part of the contract's excess
    ///         balance into a new league's prizepool via voucher.initialPrizepool.
    function createSeededLeague(uint256 actorSeed, uint256 seedAmount, bool merkle) external {
        if (ghostExcess == 0) {
            noopCalls++;
            return;
        }
        seedAmount = bound(seedAmount, 1, ghostExcess);
        uint256 leagueId = _create(_actor(actorSeed), seedAmount, merkle);
        ghostPrizepool[leagueId] = seedAmount;
        ghostActivePrizepool += seedAmount;
        ghostExcess -= seedAmount;
        seededCreateCalls++;
    }

    /// @notice Join an eligible Active league, sometimes with a referral kickback.
    function applyLeague(
        uint256 actorSeed,
        uint256 leagueSeed,
        uint256 amount,
        uint256 refSeed,
        uint256 referralBps,
        bool withReferral
    ) external {
        address caller = _actor(actorSeed);
        (bool found, uint256 leagueId) = _eligibleLeagueFor(caller, leagueSeed);
        if (!found) {
            noopCalls++;
            return;
        }

        amount = bound(amount, MIN_ENTRY, MAX_ENTRY);
        (address referrer, uint256 bps) = _referral(caller, refSeed, referralBps, withReferral);

        // Fund + approve exactly the entry amount.
        token.mint(caller, amount);
        vm.prank(caller);
        token.approve(address(gateway), amount);

        uint256 feeBalBefore = token.balanceOf(feeRecipient);
        _join(caller, leagueId, amount, referrer, bps);

        // Expected math (spec): plain ERC20, so received == amount.
        uint256 ownerFee = (amount * OWNER_FEE_BPS) / TOTAL_BPS;
        uint256 prize = amount - ownerFee;
        uint256 owed = (referrer != address(0) && bps > 0) ? (ownerFee * bps) / TOTAL_BPS : 0;

        // I2: the residual owner fee is forwarded on entry, exactly once.
        _check(
            token.balanceOf(feeRecipient) == feeBalBefore + (ownerFee - owed),
            "I2: fee forwarded != ownerFee - referralOwed"
        );
        // I7: the referral carve-out can never exceed half the owner fee.
        _check(owed <= ownerFee / 2, "I7: referral accrual > MAX_REFERRAL_BPS share");

        ghostPrizepool[leagueId] += prize;
        ghostActivePrizepool += prize;
        _recordEntry(leagueId, caller, prize);
        if (owed > 0) {
            ghostReferralClaimable[referrer] += owed;
            ghostReferralPool += owed;
        }
        ghostFeesForwarded += (ownerFee - owed);
        applyCalls++;
    }

    /// @notice SIGNER-authorized FREE apply (expectedValue == 0): no token movement,
    ///         nonce still consumed, player still registered.
    function applyFree(uint256 actorSeed, uint256 leagueSeed) external {
        address caller = _actor(actorSeed);
        (bool found, uint256 leagueId) = _eligibleLeagueFor(caller, leagueSeed);
        if (!found) {
            noopCalls++;
            return;
        }

        uint256 gwBalBefore = token.balanceOf(address(gateway));
        _join(caller, leagueId, 0, address(0), 0);

        // I2: a free apply moves no tokens at all.
        _check(token.balanceOf(address(gateway)) == gwBalBefore, "I2: free apply moved tokens");
        _recordEntry(leagueId, caller, 0);
        freeApplyCalls++;
    }

    /// @notice Sponsorship of an active Merkle league before eligibility.
    function sponsorLeague(uint256 actorSeed, uint256 leagueSeed, uint256 amount) external {
        (bool found, uint256 leagueId) = _find(leagueSeed, _ACTIVE_MERKLE);
        if (!found || block.timestamp >= gateway.merkleLeague(leagueId).settlementEligibleAt) {
            noopCalls++;
            return;
        }
        address caller = _actor(actorSeed);
        amount = bound(amount, 1, MAX_ENTRY);

        token.mint(caller, amount);
        vm.prank(caller);
        token.approve(address(gateway), amount);

        uint256 gwBalBefore = token.balanceOf(address(gateway));
        vm.prank(caller);
        gateway.sponsorLeague(leagueId, amount);

        // I2: sponsorship moves 100% of the amount into the contract, no fee.
        _check(token.balanceOf(address(gateway)) == gwBalBefore + amount, "I2: sponsor amount not fully escrowed");

        ghostPrizepool[leagueId] += amount;
        ghostActivePrizepool += amount;
        _refunds[leagueId].push(Entry(caller, amount, false));
        sponsorCalls++;
    }

    /// @notice Settle an Active legacy league that has players, as the SIGNER_ROLE key,
    ///         with a percentage split that sums to exactly 10000 bps.
    function distribute(uint256 leagueSeed) external {
        (bool found, uint256 leagueId) = _find(leagueSeed, _LEGACY_WITH_PLAYERS);
        if (!found) {
            noopCalls++;
            return;
        }

        address[] memory players = gateway.getLeaguePlayers(leagueId);
        uint256 n = players.length;
        uint256[] memory pct = new uint256[](n);
        uint256 base = 10000 / n;
        uint256 acc;
        for (uint256 i = 0; i < n; i++) {
            pct[i] = base;
            acc += base;
        }
        // Push the remainder onto the last player so the split is exact.
        pct[n - 1] += (10000 - acc);

        vm.prank(signerAddr);
        gateway.distribute(leagueId, players, pct);

        // Expected credits (spec floor math) from the ghost pool.
        uint256 pool = ghostPrizepool[leagueId];
        uint256 credited;
        for (uint256 i = 0; i < n; i++) {
            uint256 amt = (pool * pct[i]) / TOTAL_BPS;
            ghostClaimable[players[i]] += amt;
            credited += amt;
        }
        // I3: never credits more than the pool; truncation dust < one unit per player.
        _check(credited <= pool, "I3: distribute credited more than prizepool");
        _check(pool - credited < n, "I3: distribute dust >= players.length");

        ghostTotalClaimable += credited;
        ghostActivePrizepool -= pool;
        ghostExcess += (pool - credited); // dust is rescuable excess, not locked
        ghostStatus[leagueId] = IGateway.LeagueStatus.Completed; // I6: Active -> Completed
        distributeCalls++;
    }

    /// @notice Publish a prize list that pays the whole pool to up to eight members.
    function settleMerkle(uint256 leagueSeed, uint256 winnerSeed) external {
        (bool found, uint256 leagueId) = _find(leagueSeed, _ACTIVE_MERKLE_WITH_MEMBERS);
        if (!found) {
            noopCalls++;
            return;
        }
        uint64 eligibleAt = gateway.merkleLeague(leagueId).settlementEligibleAt;
        if (block.timestamp < eligibleAt) vm.warp(eligibleAt);
        uint256 memberCount = _members[leagueId].length;
        uint256 winners = bound(winnerSeed, 1, memberCount < 8 ? memberCount : 8);
        uint256 pool = ghostPrizepool[leagueId];
        for (uint256 i = 0; i < winners; i++) {
            uint256 amount = i + 1 == winners ? pool - (pool / winners) * (winners - 1) : pool / winners;
            _published[leagueId].push(Entry(_members[leagueId][i], amount, false));
        }
        _publish(leagueId, false, pool);
        ghostStatus[leagueId] = IGateway.LeagueStatus.Completed;
    }

    /// @notice Withdraw a random actor's credited prize balance, if any.
    function claim(uint256 actorSeed) external {
        address caller = _actor(actorSeed);
        uint256 expected = gateway.getClaimable(caller);
        if (expected == 0) {
            noopCalls++;
            return;
        }
        uint256 balBefore = token.balanceOf(caller);
        vm.prank(caller);
        gateway.claim();

        // I4: claim pays exactly the prior claimable and zeroes it.
        _check(token.balanceOf(caller) == balBefore + expected, "I4: claim paid != claimable");
        _check(gateway.getClaimable(caller) == 0, "I4: claimable not zeroed");

        ghostClaimable[caller] = 0;
        ghostTotalClaimable -= expected;
        claimCalls++;
    }

    /// @notice Withdraw a random actor's accrued referral rewards, if any.
    function claimReferral(uint256 actorSeed) external {
        address caller = _actor(actorSeed);
        uint256 expected = gateway.referralClaimable(caller);
        if (expected == 0) {
            noopCalls++;
            return;
        }
        uint256 balBefore = token.balanceOf(caller);
        vm.prank(caller);
        gateway.claimReferral();

        // I7: pays exactly the accrued debt, never more.
        _check(token.balanceOf(caller) == balBefore + expected, "I7: referral paid != accrued");
        _check(gateway.referralClaimable(caller) == 0, "I7: referral claimable not zeroed");

        ghostReferralClaimable[caller] = 0;
        ghostReferralPool -= expected;
        claimReferralCalls++;
    }

    /// @notice Pay one unclaimed leaf of a published prize or refund list, submitted by
    ///         an arbitrary relayer.
    function claimSettlement(uint256 leagueSeed, uint256 leafSeed) external {
        (bool found, uint256 leagueId, uint256 index) = _unclaimedLeaf(leagueSeed, leafSeed);
        if (!found) {
            noopCalls++;
            return;
        }
        Entry storage entry = _published[leagueId][index];
        uint256 balanceBefore = token.balanceOf(entry.account);
        gateway.claimSettlement(leagueId, index, entry.account, entry.amount, _proof(leagueId, index));
        _check(token.balanceOf(entry.account) == balanceBefore + entry.amount, "payout != leaf amount");
        entry.claimed = true;
        ghostSettlementRemaining[leagueId] -= entry.amount;
        ghostMerkleLiability -= entry.amount;
        claimSettlementCalls++;
    }

    /// @notice Tries an inflated, replayed, or cross-league claim. Each must revert.
    function attackSettlement(uint256 leagueSeed, uint256 leafSeed, uint256 mode, uint256 extra) external {
        (bool found, uint256 leagueId, uint256 index) = _anyLeaf(leagueSeed, leafSeed);
        if (!found) {
            noopCalls++;
            return;
        }
        Entry memory entry = _published[leagueId][index];
        uint256 target = leagueId;
        uint256 amount = entry.amount;
        mode = bound(mode, 0, 2);
        if (mode == 0) {
            amount += bound(extra, 1, MAX_ENTRY);
        } else if (mode == 1) {
            (bool other, uint256 otherId) = _find(extra, _PUBLISHED_OTHER_THAN + leagueId);
            if (!other) {
                noopCalls++;
                return;
            }
            target = otherId;
        } else if (!entry.claimed) {
            noopCalls++;
            return;
        }
        try gateway.claimSettlement(target, index, entry.account, amount, _proof(leagueId, index)) {
            _check(false, "forged, replayed, or cross-league claim succeeded");
        } catch {}
        attackCalls++;
    }

    /// @notice Cancel an Active league. Legacy leagues credit `_claimables` in a loop;
    ///         a Merkle league is cancelled and its refund list published, as the
    ///         server does.
    function cancelLeague(uint256 leagueSeed) external {
        (bool found, uint256 leagueId) = _find(leagueSeed, _ACTIVE);
        if (!found) {
            noopCalls++;
            return;
        }
        uint256 pool = ghostPrizepool[leagueId];
        ghostStatus[leagueId] = IGateway.LeagueStatus.Cancelled; // I6: Active -> Cancelled
        cancelCalls++;
        if (ghostMerkle[leagueId]) {
            vm.prank(admin);
            gateway.cancelLeague(leagueId);
            Entry[] storage refunds = _refunds[leagueId];
            uint256 refundable;
            for (uint256 i = 0; i < refunds.length; i++) {
                _published[leagueId].push(refunds[i]);
                refundable += refunds[i].amount;
            }
            _check(refundable <= pool, "refund list exceeds prizepool");
            _publish(leagueId, true, refundable);
            return;
        }
        address[] memory players = gateway.getLeaguePlayers(leagueId);
        vm.prank(admin);
        gateway.cancelLeague(leagueId);
        uint256 refunded;
        for (uint256 i = 0; i < players.length; i++) {
            uint256 contribution = ghostContribution[leagueId][players[i]];
            ghostClaimable[players[i]] += contribution;
            refunded += contribution;
        }
        _check(refunded <= pool, "cancel refunded more than prizepool");
        ghostTotalClaimable += refunded;
        ghostActivePrizepool -= pool;
        ghostExcess += (pool - refunded);
    }

    /// @notice Rescue only the EXCESS payment-token balance (never escrow). Bounded to
    ///         the contract-reported rescuable amount so it can never revert or dip into
    ///         liabilities — the solvency invariant proves the accounting stays tight.
    function rescueTokens(uint256 amount) external {
        uint256 max = gateway.rescuable(address(token));
        if (max == 0) {
            noopCalls++;
            return;
        }
        amount = bound(amount, 1, max);
        vm.prank(admin);
        gateway.rescueTokens(address(token), rescueDest, amount);
        ghostExcess -= amount;
        rescueCalls++;
    }

    /// @notice Donate USDC straight to the contract — feeds the excess bucket that
    ///         seeded leagues and rescueTokens draw from.
    function donate(uint256 amount) external {
        amount = bound(amount, 1, MAX_ENTRY);
        token.mint(address(gateway), amount);
        ghostExcess += amount;
        donateCalls++;
    }

    /// @notice PRO purchase: pass-through payment to feeRecipient, never escrowed.
    function buyPRO(uint256 actorSeed) external {
        address caller = _actor(actorSeed);
        uint256 price = gateway.proPrice();
        token.mint(caller, price);
        vm.prank(caller);
        token.approve(address(gateway), price);

        uint256 gwBalBefore = token.balanceOf(address(gateway));
        vm.prank(caller);
        gateway.buyPRO(price);

        // I2: buyPRO never leaves tokens in the Gateway.
        _check(token.balanceOf(address(gateway)) == gwBalBefore, "I2: buyPRO escrowed tokens");

        ghostFeesForwarded += price;
        buyProCalls++;
    }

    // --------------------------------------------------------------------- //
    //                              Views                                    //
    // --------------------------------------------------------------------- //

    function leagueCount() external view returns (uint256) {
        return leagueIds.length;
    }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    /// @notice Sum of prizepool across all still-Active leagues we created. The invariant
    ///         test compares this to gateway.activePrizepool().
    function sumActivePrizepools() external view returns (uint256 total) {
        uint256 len = leagueIds.length;
        for (uint256 i = 0; i < len; i++) {
            IGateway.League memory lg = gateway.getLeague(leagueIds[i]);
            if (lg.status == IGateway.LeagueStatus.Active) {
                total += lg.prizepool;
            }
        }
    }

    /// @notice Sum of referral claimable across every actor. The invariant test compares
    ///         this to gateway.referralPool() — under atomic funding the pool must always
    ///         equal the total unclaimed referral debt.
    function sumReferralClaimable() external view returns (uint256 total) {
        uint256 len = actors.length;
        for (uint256 i = 0; i < len; i++) {
            total += gateway.referralClaimable(actors[i]);
        }
    }

    // --------------------------------------------------------------------- //
    //                             Internals                                 //
    // --------------------------------------------------------------------- //

    uint256 internal constant _ACTIVE = 0;
    uint256 internal constant _ACTIVE_MERKLE = 1;
    uint256 internal constant _ACTIVE_MERKLE_WITH_MEMBERS = 2;
    uint256 internal constant _LEGACY_WITH_PLAYERS = 3;
    // A filter above this base excludes the league id added to it.
    uint256 internal constant _PUBLISHED_OTHER_THAN = 1 << 128;

    function _check(bool ok, string memory message) internal {
        if (!ok) {
            violationCount++;
            lastViolation = message;
        }
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[bound(seed, 0, actors.length - 1)];
    }

    function _create(address caller, uint256 seed, bool merkle) internal returns (uint256 leagueId) {
        leagueId = gateway.nextLeagueId();
        if (merkle) {
            IGateway.VoucherV2 memory voucher =
                _signV2(caller, 0, Gateway.createLeagueV2.selector, 0, seed, address(0), 0);
            vm.prank(caller);
            gateway.createLeagueV2(voucher);
        } else {
            IGateway.Voucher memory voucher = _sign(caller, 0, Gateway.createLeague.selector, 0, seed, address(0), 0);
            vm.prank(caller);
            gateway.createLeague(voucher);
        }
        leagueIds.push(leagueId);
        ghostMerkle[leagueId] = merkle;
        ghostStatus[leagueId] = IGateway.LeagueStatus.Active;
        ghostNonce[caller]++;
    }

    function _join(address caller, uint256 leagueId, uint256 amount, address referrer, uint256 bps) internal {
        if (ghostMerkle[leagueId]) {
            IGateway.VoucherV2 memory voucher =
                _signV2(caller, leagueId, Gateway.applyLeagueV2.selector, amount, 0, referrer, bps);
            vm.prank(caller);
            gateway.applyLeagueV2(leagueId, voucher);
        } else {
            IGateway.Voucher memory voucher =
                _sign(caller, leagueId, Gateway.applyLeague.selector, amount, 0, referrer, bps);
            vm.prank(caller);
            gateway.applyLeague(leagueId, voucher);
        }
        ghostNonce[caller]++;
    }

    function _recordEntry(uint256 leagueId, address caller, uint256 prize) internal {
        if (!ghostMerkle[leagueId]) {
            ghostContribution[leagueId][caller] = prize;
            return;
        }
        _members[leagueId].push(caller);
        if (prize > 0) _refunds[leagueId].push(Entry(caller, prize, false));
    }

    function _leaves(uint256 leagueId) internal view returns (bytes32[] memory leaves) {
        Entry[] storage list = _published[leagueId];
        leaves = new bytes32[](list.length);
        for (uint256 i = 0; i < list.length; i++) {
            leaves[i] = MerkleProofs.leaf(i, list[i].account, list[i].amount);
        }
    }

    function _proof(uint256 leagueId, uint256 index) internal view returns (bytes32[] memory) {
        return MerkleProofs.proof(_leaves(leagueId), index);
    }

    /// @dev Publishes `_published[leagueId]` and moves the pool out of the active bucket.
    function _publish(uint256 leagueId, bool refund, uint256 total) internal {
        uint256 pool = ghostPrizepool[leagueId];
        bytes32 root = _published[leagueId].length == 0 ? bytes32(0) : MerkleProofs.root(_leaves(leagueId));
        vm.prank(signerAddr);
        gateway.publishSettlement(leagueId, refund, root, total, LIST_HASH);
        ghostActivePrizepool -= pool;
        ghostMerkleLiability += total;
        ghostSettlementRemaining[leagueId] = total;
        ghostExcess += pool - total;
        publishCalls++;
    }

    function _referral(address caller, uint256 refSeed, uint256 referralBps, bool withReferral)
        internal
        view
        returns (address referrer, uint256 bps)
    {
        if (withReferral) {
            address candidate = _actor(refSeed);
            if (candidate != caller) {
                referrer = candidate;
                // MAX_REFERRAL_BPS == 5000; 0 is allowed (accrues nothing).
                bps = bound(referralBps, 0, gateway.MAX_REFERRAL_BPS());
            }
        }
    }

    /// @dev Find an Active league `caller` can still join. Scans from a seeded offset so
    ///      different sequences explore different leagues.
    function _eligibleLeagueFor(address caller, uint256 seed) internal view returns (bool, uint256) {
        uint256 len = leagueIds.length;
        if (len == 0) return (false, 0);
        uint256 start = bound(seed, 0, len - 1);
        for (uint256 i = 0; i < len; i++) {
            uint256 id = leagueIds[(start + i) % len];
            if (ghostStatus[id] == IGateway.LeagueStatus.Active && !gateway.isPlayerInLeague(id, caller)) {
                return (true, id);
            }
        }
        return (false, 0);
    }

    function _find(uint256 seed, uint256 filter) internal view returns (bool, uint256) {
        uint256 len = leagueIds.length;
        if (len == 0) return (false, 0);
        uint256 start = bound(seed, 0, len - 1);
        for (uint256 i = 0; i < len; i++) {
            uint256 id = leagueIds[(start + i) % len];
            if (_matches(id, filter)) return (true, id);
        }
        return (false, 0);
    }

    function _matches(uint256 id, uint256 filter) internal view returns (bool) {
        bool active = ghostStatus[id] == IGateway.LeagueStatus.Active;
        bool merkle = ghostMerkle[id];
        if (filter == _ACTIVE) return active;
        if (filter == _ACTIVE_MERKLE) return merkle && active;
        if (filter == _ACTIVE_MERKLE_WITH_MEMBERS) return merkle && active && _members[id].length > 0;
        if (filter == _LEGACY_WITH_PLAYERS) return !merkle && active && gateway.getLeaguePlayers(id).length > 0;
        return merkle && !active && _published[id].length > 0 && id != filter - _PUBLISHED_OTHER_THAN;
    }

    function _unclaimedLeaf(uint256 leagueSeed, uint256 leafSeed) internal view returns (bool, uint256, uint256) {
        uint256 len = leagueIds.length;
        if (len == 0) return (false, 0, 0);
        uint256 start = bound(leagueSeed, 0, len - 1);
        for (uint256 i = 0; i < len; i++) {
            uint256 id = leagueIds[(start + i) % len];
            Entry[] storage list = _published[id];
            if (list.length == 0) continue;
            uint256 first = bound(leafSeed, 0, list.length - 1);
            for (uint256 j = 0; j < list.length; j++) {
                uint256 k = (first + j) % list.length;
                if (!list[k].claimed && list[k].amount > 0) return (true, id, k);
            }
        }
        return (false, 0, 0);
    }

    function _anyLeaf(uint256 leagueSeed, uint256 leafSeed) internal view returns (bool, uint256, uint256) {
        uint256 len = leagueIds.length;
        if (len == 0) return (false, 0, 0);
        uint256 start = bound(leagueSeed, 0, len - 1);
        for (uint256 i = 0; i < len; i++) {
            uint256 id = leagueIds[(start + i) % len];
            uint256 count = _published[id].length;
            if (count > 0) return (true, id, bound(leafSeed, 0, count - 1));
        }
        return (false, 0, 0);
    }

    /// @dev Build and sign an EIP-712 Voucher with the SIGNER_ROLE key. Mirrors
    ///      Gateway._verifyVoucher's digest construction exactly (9 fields,
    ///      including initialPrizepool).
    function _sign(
        address caller,
        uint256 leagueId,
        bytes4 selector,
        uint256 expectedValue,
        uint256 initialPrizepool,
        address referrer,
        uint256 referralBps
    ) internal view returns (IGateway.Voucher memory voucher) {
        voucher = IGateway.Voucher({
            caller: caller,
            leagueId: leagueId,
            functionSelector: selector,
            nonce: gateway.getNonce(caller),
            deadline: block.timestamp + 3650 days,
            expectedValue: expectedValue,
            initialPrizepool: initialPrizepool,
            referrer: referrer,
            referralBps: referralBps,
            signature: ""
        });
        bytes32 structHash = keccak256(
            abi.encode(
                gateway.VOUCHER_TYPEHASH(),
                caller,
                leagueId,
                selector,
                voucher.nonce,
                voucher.deadline,
                expectedValue,
                initialPrizepool,
                referrer,
                referralBps
            )
        );
        voucher.signature = _signature(structHash);
    }

    function _signV2(
        address caller,
        uint256 leagueId,
        bytes4 selector,
        uint256 expectedValue,
        uint256 initialPrizepool,
        address referrer,
        uint256 referralBps
    ) internal view returns (IGateway.VoucherV2 memory voucher) {
        bool create = selector == Gateway.createLeagueV2.selector;
        voucher = IGateway.VoucherV2({
            caller: caller,
            leagueId: leagueId,
            functionSelector: selector,
            nonce: gateway.getNonce(caller),
            deadline: block.timestamp + 3650 days,
            expectedValue: expectedValue,
            initialPrizepool: initialPrizepool,
            referrer: referrer,
            referralBps: referralBps,
            settlementEligibleAt: create ? uint64(block.timestamp + 1 hours) : 0,
            signature: ""
        });
        bytes32 structHash = keccak256(
            abi.encode(
                gateway.VOUCHER_V2_TYPEHASH(),
                voucher.caller,
                voucher.leagueId,
                voucher.functionSelector,
                voucher.nonce,
                voucher.deadline,
                voucher.expectedValue,
                voucher.initialPrizepool,
                voucher.referrer,
                voucher.referralBps,
                voucher.settlementEligibleAt
            )
        );
        voucher.signature = _signature(structHash);
    }

    function _signature(bytes32 structHash) internal view returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", gateway.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }
}
