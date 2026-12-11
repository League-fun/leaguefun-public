// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

import {Gateway} from "../src/Gateway.sol";
import {IGateway} from "../src/interfaces/IGateway.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MerkleProofs} from "./MerkleProofs.sol";

/// @notice Shared deploy fixture + EIP-712 voucher helpers for the Gateway test
///         suites. Mirrors the live deploy: ERC1967 proxy constructed with the
///         atomic 6-arg initialize (no reinitializers exist on this base).
/// @dev Merkle-league helpers keep the refund and prize lists the server builds
///      from chain events and scores, so tests can publish roots and build proofs.
abstract contract GatewayFixture is Test {
    uint256 internal constant ENTRY_FEE = 100e6; // 100 USDC
    uint256 internal constant PRO_PRICE = 100e6;
    bytes32 internal constant LIST_HASH = keccak256("public list file");

    struct Entry {
        address account;
        uint256 amount;
    }

    MockERC20 internal usdc;
    Gateway internal gateway;
    Gateway internal implementation;

    address internal admin; // DEFAULT_ADMIN_ROLE (the Safe on mainnet)
    address internal maintainer; // MAINTAINER_ROLE
    address internal feeRecipient;
    uint256 internal signerPk; // SIGNER_ROLE key (vouchers + distribute)
    address internal signer;
    uint256 internal strangerPk; // key WITHOUT SIGNER_ROLE
    address internal alice;
    address internal bob;
    address internal carol; // referrer
    address internal dan; // sponsor

    mapping(uint256 => Entry[]) internal refunds;
    mapping(uint256 => Entry[]) internal prizes;

    function setUp() public virtual {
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

        usdc = new MockERC20("USD Coin", "USDC", 6);

        implementation = new Gateway();
        ERC1967Proxy proxy = new ERC1967Proxy(
            address(implementation),
            abi.encodeCall(Gateway.initialize, (admin, maintainer, signer, feeRecipient, address(usdc), PRO_PRICE))
        );
        gateway = Gateway(address(proxy));
    }

    // -------- Solvency helpers --------

    function _liabilities() internal view returns (uint256) {
        return gateway.totalClaimable() + gateway.referralPool() + gateway.activePrizepool()
            + gateway.merkleLiability();
    }

    /// @dev I1: the contract always holds at least what it owes.
    function _assertSolvent() internal view {
        assertGe(usdc.balanceOf(address(gateway)), _liabilities(), "Gateway under-collateralized");
    }

    /// @dev I1b (exact form): balance decomposes EXACTLY into tracked liabilities plus
    ///      `expectedExcess`. Nothing leaks in or out untracked.
    function _assertExactIdentity(uint256 expectedExcess) internal view {
        assertEq(
            usdc.balanceOf(address(gateway)),
            _liabilities() + expectedExcess,
            "balance != liabilities + expected excess"
        );
        assertEq(gateway.rescuable(address(usdc)), expectedExcess, "rescuable != expected excess");
        assertEq(gateway.allocablePrizepool(), expectedExcess, "allocable != expected excess");
    }

    // -------- Voucher helpers --------

    /// @dev Signs a voucher with `pk`, matching the contract's 9-field
    ///      VOUCHER_TYPEHASH (caller, leagueId, functionSelector, nonce,
    ///      deadline, expectedValue, initialPrizepool, referrer, referralBps)
    ///      exactly.
    function _signVoucher(IGateway.Voucher memory voucher, uint256 pk) internal view returns (bytes memory) {
        return _signVoucherWithDomain(voucher, pk, gateway.DOMAIN_SEPARATOR());
    }

    function _signVoucherWithDomain(IGateway.Voucher memory voucher, uint256 pk, bytes32 domainSeparator)
        internal
        view
        returns (bytes memory)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                gateway.VOUCHER_TYPEHASH(),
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
        return _sign(pk, domainSeparator, structHash);
    }

    function _sign(uint256 pk, bytes32 domainSeparator, bytes32 structHash) internal pure returns (bytes memory) {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _makeVoucher(
        address caller,
        uint256 leagueId,
        bytes4 functionSelector,
        uint256 expectedValue,
        address referrer,
        uint256 referralBps
    ) internal view returns (IGateway.Voucher memory voucher) {
        return _makeVoucher(caller, leagueId, functionSelector, expectedValue, 0, referrer, referralBps);
    }

    function _makeVoucher(
        address caller,
        uint256 leagueId,
        bytes4 functionSelector,
        uint256 expectedValue,
        uint256 initialPrizepool,
        address referrer,
        uint256 referralBps
    ) internal view returns (IGateway.Voucher memory voucher) {
        voucher = IGateway.Voucher({
            caller: caller,
            leagueId: leagueId,
            functionSelector: functionSelector,
            nonce: gateway.getNonce(caller),
            deadline: block.timestamp + 1 hours,
            expectedValue: expectedValue,
            initialPrizepool: initialPrizepool,
            referrer: referrer,
            referralBps: referralBps,
            signature: ""
        });
        voucher.signature = _signVoucher(voucher, signerPk);
    }

    function _voucherV2StructHash(IGateway.VoucherV2 memory voucher) internal view returns (bytes32) {
        return keccak256(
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
    }

    function _signV2(IGateway.VoucherV2 memory voucher, uint256 pk) internal view returns (bytes memory) {
        return _sign(pk, gateway.DOMAIN_SEPARATOR(), _voucherV2StructHash(voucher));
    }

    function _createVoucherV2(address caller, uint256 seed) internal view returns (IGateway.VoucherV2 memory voucher) {
        voucher = IGateway.VoucherV2({
            caller: caller,
            leagueId: uint256(keccak256(abi.encode("pending league", caller, gateway.getNonce(caller)))) >> 128,
            functionSelector: IGateway.createLeagueV2.selector,
            nonce: gateway.getNonce(caller),
            deadline: block.timestamp + 1 hours,
            expectedValue: 0,
            initialPrizepool: seed,
            referrer: address(0),
            referralBps: 0,
            settlementEligibleAt: uint64(block.timestamp + 1 hours),
            signature: ""
        });
        voucher.signature = _signV2(voucher, signerPk);
    }

    function _applyVoucherV2(address caller, uint256 leagueId, uint256 amount, address referrer, uint256 referralBps)
        internal
        view
        returns (IGateway.VoucherV2 memory voucher)
    {
        voucher = IGateway.VoucherV2({
            caller: caller,
            leagueId: leagueId,
            functionSelector: IGateway.applyLeagueV2.selector,
            nonce: gateway.getNonce(caller),
            deadline: block.timestamp + 1 hours,
            expectedValue: amount,
            initialPrizepool: 0,
            referrer: referrer,
            referralBps: referralBps,
            settlementEligibleAt: 0,
            signature: ""
        });
        voucher.signature = _signV2(voucher, signerPk);
    }

    function _createLeague() internal returns (uint256 leagueId) {
        IGateway.Voucher memory voucher = _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, address(0), 0);
        vm.prank(alice);
        leagueId = gateway.createLeague(voucher);
    }

    /// @dev Treasury-seeded league: `seed` is drawn from the contract's excess
    ///      USDC balance via voucher.initialPrizepool.
    function _createSeededLeague(uint256 seed) internal returns (uint256 leagueId) {
        IGateway.Voucher memory voucher = _makeVoucher(alice, 0, IGateway.createLeague.selector, 0, seed, address(0), 0);
        vm.prank(alice);
        leagueId = gateway.createLeague(voucher);
    }

    /// @dev A fork suite overrides this to fund wallets with the real payment token.
    function _fund(address to, uint256 amount) internal virtual {
        usdc.mint(to, amount);
    }

    function _applyLeague(address player, uint256 leagueId, uint256 amount, address referrer, uint256 referralBps)
        internal
    {
        if (amount > 0) {
            _fund(player, amount);
            vm.prank(player);
            usdc.approve(address(gateway), amount);
        }
        IGateway.Voucher memory voucher =
            _makeVoucher(player, leagueId, IGateway.applyLeague.selector, amount, referrer, referralBps);
        vm.prank(player);
        gateway.applyLeague(leagueId, voucher);
    }

    // -------- Merkle-league helpers --------

    function _createMerkleLeague(uint256 seed) internal returns (uint256 leagueId) {
        IGateway.VoucherV2 memory voucher = _createVoucherV2(alice, seed);
        vm.prank(alice);
        leagueId = gateway.createLeagueV2(voucher);
    }

    function _applyMerkle(address player, uint256 leagueId, uint256 amount) internal {
        _applyMerkle(player, leagueId, amount, address(0), 0);
    }

    function _applyMerkle(address player, uint256 leagueId, uint256 amount, address referrer, uint256 referralBps)
        internal
    {
        if (amount > 0) {
            _fund(player, amount);
            vm.prank(player);
            usdc.approve(address(gateway), amount);
        }
        IGateway.VoucherV2 memory voucher = _applyVoucherV2(player, leagueId, amount, referrer, referralBps);
        vm.prank(player);
        gateway.applyLeagueV2(leagueId, voucher);
        uint256 refundable = amount - (amount * 500) / 10_000;
        if (refundable > 0) refunds[leagueId].push(Entry(player, refundable));
    }

    function _sponsor(address sponsor, uint256 leagueId, uint256 amount) internal {
        _fund(sponsor, amount);
        vm.prank(sponsor);
        usdc.approve(address(gateway), amount);
        vm.prank(sponsor);
        gateway.sponsorLeague(leagueId, amount);
        refunds[leagueId].push(Entry(sponsor, amount));
    }

    function _leaves(Entry[] storage entries) internal view returns (bytes32[] memory leaves) {
        leaves = new bytes32[](entries.length);
        for (uint256 i = 0; i < entries.length; i++) {
            leaves[i] = MerkleProofs.leaf(i, entries[i].account, entries[i].amount);
        }
    }

    function _total(Entry[] storage entries) internal view returns (uint256 total) {
        for (uint256 i = 0; i < entries.length; i++) {
            total += entries[i].amount;
        }
    }

    /// @dev Sponsorship closes at eligibility, so tests fund first and warp only to settle.
    function _warpToEligibility(uint256 leagueId) internal {
        uint64 eligibleAt = gateway.merkleLeague(leagueId).settlementEligibleAt;
        if (block.timestamp < eligibleAt) vm.warp(eligibleAt);
    }

    /// @dev Publishes the prize list the server would build.
    function _settle(uint256 leagueId, address[] memory winners, uint256[] memory amounts) internal {
        _warpToEligibility(leagueId);
        for (uint256 i = 0; i < winners.length; i++) {
            prizes[leagueId].push(Entry(winners[i], amounts[i]));
        }
        vm.prank(signer);
        gateway.publishSettlement(
            leagueId, false, MerkleProofs.root(_leaves(prizes[leagueId])), _total(prizes[leagueId]), LIST_HASH
        );
    }

    /// @dev Cancels, then publishes the refund list rebuilt from joins and sponsorships.
    function _cancelMerkle(uint256 leagueId) internal {
        vm.prank(maintainer);
        gateway.cancelLeague(leagueId);
        _publishRefunds(leagueId);
    }

    function _publishRefunds(uint256 leagueId) internal {
        vm.prank(signer);
        gateway.publishSettlement(
            leagueId, true, MerkleProofs.root(_leaves(refunds[leagueId])), _total(refunds[leagueId]), LIST_HASH
        );
    }

    function _claimPrize(uint256 leagueId, uint256 index) internal {
        _claim(leagueId, index, prizes[leagueId]);
    }

    function _claimRefund(uint256 leagueId, uint256 index) internal {
        _claim(leagueId, index, refunds[leagueId]);
    }

    function _claim(uint256 leagueId, uint256 index, Entry[] storage entries) internal {
        Entry memory entry = entries[index];
        gateway.claimSettlement(
            leagueId, index, entry.account, entry.amount, MerkleProofs.proof(_leaves(entries), index)
        );
    }

    function _claimItem(uint256 leagueId, uint256 index, Entry[] storage entries)
        internal
        view
        returns (IGateway.SettlementClaim memory)
    {
        Entry memory entry = entries[index];
        return IGateway.SettlementClaim(
            leagueId, index, entry.account, entry.amount, MerkleProofs.proof(_leaves(entries), index)
        );
    }

    function _one(address value) internal pure returns (address[] memory list) {
        list = new address[](1);
        list[0] = value;
    }

    function _one(uint256 value) internal pure returns (uint256[] memory list) {
        list = new uint256[](1);
        list[0] = value;
    }

    function _two(address first, address second) internal pure returns (address[] memory list) {
        list = new address[](2);
        list[0] = first;
        list[1] = second;
    }

    function _two(uint256 first, uint256 second) internal pure returns (uint256[] memory list) {
        list = new uint256[](2);
        list[0] = first;
        list[1] = second;
    }
}
