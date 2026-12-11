// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {IGateway} from "../src/interfaces/IGateway.sol";
import {GatewayFixture} from "./GatewayFixture.sol";

/// @notice Literal VoucherV2 digests shared with apps/api/pkg/gateway/voucher_v2_test.go.
/// @dev Both suites hash the same messages under a fixed domain, so a field, order, or
///      type change on either side breaks one of them.
contract VoucherV2VectorsTest is GatewayFixture {
    uint256 internal constant CHAIN_ID = 31337;
    address internal constant VERIFYING_CONTRACT = 0x5FbDB2315678afecb367f032d93F642f64180aa3;
    address internal constant CALLER = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    address internal constant REFERRER = 0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC;

    bytes32 internal constant APPLY_DIGEST = 0x23699e2501a8efe8c6d7a11b7db06e8acf9b02d409543602e2f5dd075d93c21a;
    bytes32 internal constant CREATE_DIGEST = 0x955112ba315454f5ee5944c9b659bb9b3982d80b39f6ed651bf21e5f94ffa330;

    function test_voucherV2TypeHashIsTheReviewedString() public view {
        assertEq(
            gateway.VOUCHER_V2_TYPEHASH(),
            keccak256(
                "VoucherV2(address caller,uint256 leagueId,bytes4 functionSelector,uint256 nonce,uint256 deadline,uint256 expectedValue,uint256 initialPrizepool,address referrer,uint256 referralBps,uint64 settlementEligibleAt)"
            )
        );
        assertNotEq(gateway.VOUCHER_V2_TYPEHASH(), gateway.VOUCHER_TYPEHASH());
    }

    function test_literalVoucherV2Digests() public view {
        IGateway.VoucherV2 memory applyVoucher = IGateway.VoucherV2({
            caller: CALLER,
            leagueId: 42,
            functionSelector: IGateway.applyLeagueV2.selector,
            nonce: 3,
            deadline: 1_700_003_600,
            expectedValue: 100e6,
            initialPrizepool: 0,
            referrer: REFERRER,
            referralBps: 1000,
            settlementEligibleAt: 0,
            signature: ""
        });
        IGateway.VoucherV2 memory createVoucher = IGateway.VoucherV2({
            caller: CALLER,
            leagueId: 0xabcdef,
            functionSelector: IGateway.createLeagueV2.selector,
            nonce: 4,
            deadline: 1_700_003_600,
            expectedValue: 0,
            initialPrizepool: 25e6,
            referrer: address(0),
            referralBps: 0,
            settlementEligibleAt: 1_700_086_400,
            signature: ""
        });
        bytes32 applyDigest = _digest(applyVoucher);
        bytes32 createDigest = _digest(createVoucher);
        assertEq(applyDigest, APPLY_DIGEST, "apply digest vector");
        assertEq(createDigest, CREATE_DIGEST, "create digest vector");
    }

    function _digest(IGateway.VoucherV2 memory voucher) internal view returns (bytes32) {
        bytes32 domainSeparator = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("LeagueFun Gateway"),
                keccak256("1"),
                CHAIN_ID,
                VERIFYING_CONTRACT
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator, _voucherV2StructHash(voucher)));
    }
}
