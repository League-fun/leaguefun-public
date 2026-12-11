// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {MockFiatToken} from "./mocks/MockFiatToken.sol";

/// @dev A smart account that accepts a signature from its owner key (ERC-1271).
contract OwnerSigned1271Wallet is IERC1271 {
    address private immutable _owner;

    constructor(address owner_) {
        _owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4) {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == _owner) return IERC1271.isValidSignature.selector;
        return 0xffffffff;
    }
}

contract MockFiatTokenTest is Test {
    bytes32 private constant ERC6492_MAGIC = 0x6492649264926492649264926492649264926492649264926492649264926492;
    uint256 private constant VALUE = 25e6;
    uint256 private constant FUNDS = 100e6;

    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);
    event Transfer(address indexed from, address indexed to, uint256 value);

    MockFiatToken private usdc;
    uint256 private signerKey = 0xA11CE;
    address private signer;
    address private payee = makeAddr("payee");
    uint256 private validBefore;

    function setUp() public {
        vm.warp(1_000_000);
        validBefore = block.timestamp + 300;
        usdc = new MockFiatToken();
        signer = vm.addr(signerKey);
        usdc.mint(signer, FUNDS);
    }

    function _signAs(
        uint256 key,
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 before,
        bytes32 nonce
    ) private view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(usdc.RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), from, to, value, validAfter, before, nonce)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Signs with `signerKey` for `from`, which is `signer` or a wallet it owns.
    function _sign(address from, bytes32 nonce) private view returns (bytes memory) {
        return _signAs(signerKey, from, payee, VALUE, 0, validBefore, nonce);
    }

    function _receive(address from, bytes32 nonce, bytes memory signature) private {
        vm.prank(payee);
        usdc.receiveWithAuthorization(from, payee, VALUE, 0, validBefore, nonce, signature);
    }

    function _assertPaid(address from, bytes32 nonce, uint256 fromBefore) private view {
        assertEq(usdc.balanceOf(from), fromBefore - VALUE);
        assertEq(usdc.balanceOf(payee), VALUE);
        assertTrue(usdc.authorizationState(from, nonce));
    }

    function test_Metadata() public view {
        assertEq(usdc.name(), "USD Coin");
        assertEq(usdc.symbol(), "USDC");
        assertEq(usdc.decimals(), 6);
    }

    function test_ReceiveWithAuthorization_EOASignatureMovesFunds() public {
        bytes32 nonce = keccak256("eoa");
        bytes memory sig = _sign(signer, nonce);

        vm.expectEmit(address(usdc));
        emit AuthorizationUsed(signer, nonce);
        vm.expectEmit(address(usdc));
        emit Transfer(signer, payee, VALUE);
        _receive(signer, nonce, sig);

        _assertPaid(signer, nonce, FUNDS);
    }

    function test_ReceiveWithAuthorization_ERC1271SignatureMovesFunds() public {
        address wallet = address(new OwnerSigned1271Wallet(signer));
        usdc.mint(wallet, FUNDS);
        bytes32 nonce = keccak256("1271");

        _receive(wallet, nonce, _sign(wallet, nonce));

        _assertPaid(wallet, nonce, FUNDS);
    }

    function test_ReceiveWithAuthorization_NonceIsPerAuthorizer() public {
        uint256 otherKey = 0xB0B;
        address other = vm.addr(otherKey);
        usdc.mint(other, FUNDS);
        bytes32 nonce = keccak256("shared");

        _receive(signer, nonce, _sign(signer, nonce));
        _receive(other, nonce, _signAs(otherKey, other, payee, VALUE, 0, validBefore, nonce));

        assertTrue(usdc.authorizationState(other, nonce));
        assertEq(usdc.balanceOf(payee), 2 * VALUE);
    }

    function test_ReceiveWithAuthorization_RefusesChangedValue() public {
        bytes32 nonce = keccak256("value");
        bytes memory sig = _sign(signer, nonce);

        vm.prank(payee);
        vm.expectRevert("FiatTokenV2: invalid signature");
        usdc.receiveWithAuthorization(signer, payee, VALUE + 1, 0, validBefore, nonce, sig);
    }

    function test_ReceiveWithAuthorization_RefusesChangedPayee() public {
        bytes32 nonce = keccak256("to");
        bytes memory sig = _sign(signer, nonce);
        address otherPayee = makeAddr("other-payee");

        vm.prank(otherPayee);
        vm.expectRevert("FiatTokenV2: invalid signature");
        usdc.receiveWithAuthorization(signer, otherPayee, VALUE, 0, validBefore, nonce, sig);
    }

    function test_ReceiveWithAuthorization_RefusesChangedValidBefore() public {
        bytes32 nonce = keccak256("valid-before");
        bytes memory sig = _sign(signer, nonce);

        vm.prank(payee);
        vm.expectRevert("FiatTokenV2: invalid signature");
        usdc.receiveWithAuthorization(signer, payee, VALUE, 0, validBefore + 1, nonce, sig);
    }

    function _wrap6492(bytes memory inner) private pure returns (bytes memory) {
        return abi.encodePacked(abi.encode(address(0xFAC7), abi.encodeWithSignature("deploy()"), inner), ERC6492_MAGIC);
    }

    /// @dev ECDSA needs 65 bytes, so the length refuses it, as on Base USDC.
    function test_ReceiveWithAuthorization_RefusesERC6492WrappedEOASignature() public {
        bytes32 nonce = keccak256("6492-eoa");

        bytes memory sig = _wrap6492(_sign(signer, nonce));
        vm.expectRevert("FiatTokenV2: invalid signature");
        _receive(signer, nonce, sig);
    }

    /// @dev The inner signature is valid, so only the missing unwrap refuses it.
    function test_ReceiveWithAuthorization_RefusesERC6492WrappedERC1271Signature() public {
        address wallet = address(new OwnerSigned1271Wallet(signer));
        usdc.mint(wallet, VALUE);
        bytes32 nonce = keccak256("6492-1271");

        bytes memory sig = _wrap6492(_sign(wallet, nonce));
        vm.expectRevert("FiatTokenV2: invalid signature");
        _receive(wallet, nonce, sig);
    }

    function test_ReceiveWithAuthorization_RefusesWrongSigner() public {
        address other = makeAddr("other");
        usdc.mint(other, VALUE);
        bytes32 nonce = keccak256("wrong");

        bytes memory sig = _sign(other, nonce);
        vm.expectRevert("FiatTokenV2: invalid signature");
        _receive(other, nonce, sig);
    }

    function test_ReceiveWithAuthorization_RefusesCallerOtherThanPayee() public {
        bytes32 nonce = keccak256("third-party");
        bytes memory sig = _sign(signer, nonce);

        vm.prank(makeAddr("front-runner"));
        vm.expectRevert("FiatTokenV2: caller must be the payee");
        usdc.receiveWithAuthorization(signer, payee, VALUE, 0, validBefore, nonce, sig);
    }

    function test_ReceiveWithAuthorization_RefusesReusedNonce() public {
        bytes32 nonce = keccak256("reuse");
        bytes memory sig = _sign(signer, nonce);
        _receive(signer, nonce, sig);

        vm.expectRevert("FiatTokenV2: authorization is used or canceled");
        _receive(signer, nonce, sig);
    }

    function test_ReceiveWithAuthorization_RefusesExpired() public {
        bytes32 nonce = keccak256("expired");
        uint256 expiry = block.timestamp;
        bytes memory sig = _signAs(signerKey, signer, payee, VALUE, 0, expiry, nonce);

        vm.prank(payee);
        vm.expectRevert("FiatTokenV2: authorization is expired");
        usdc.receiveWithAuthorization(signer, payee, VALUE, 0, expiry, nonce, sig);
    }

    function test_ReceiveWithAuthorization_RefusesNotYetValid() public {
        bytes32 nonce = keccak256("early");
        uint256 validAfter = block.timestamp;
        bytes memory sig = _signAs(signerKey, signer, payee, VALUE, validAfter, validBefore, nonce);

        vm.prank(payee);
        vm.expectRevert("FiatTokenV2: authorization is not yet valid");
        usdc.receiveWithAuthorization(signer, payee, VALUE, validAfter, validBefore, nonce, sig);
    }
}

interface IUsdcDomain {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function RECEIVE_WITH_AUTHORIZATION_TYPEHASH() external view returns (bytes32);
}

/// @notice Pins Base mainnet USDC's EIP-712 values, so a typed-data builder
///         written against the local mock also signs for Base.
contract BaseUsdcDomainTest is Test {
    address private constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    uint256 private constant BASE_CHAIN_ID = 8453;
    // eth_call DOMAIN_SEPARATOR() and RECEIVE_WITH_AUTHORIZATION_TYPEHASH() on BASE_USDC via mainnet.base.org, 2026-10-12.
    bytes32 private constant BASE_DOMAIN_SEPARATOR = 0x02fa7265e7c5d81118673727957699e4d68f74cd74b7db77da710fe8a2c7834f;
    bytes32 private constant BASE_RECEIVE_TYPEHASH = 0xd099cc98ef71107a616c4f0f941f04c322d8e254fe26b3c6668db87aae413de8;

    function test_DomainValuesMatchBaseUsdc() public pure {
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("USD Coin"),
                keccak256("2"),
                BASE_CHAIN_ID,
                BASE_USDC
            )
        );
        assertEq(domain, BASE_DOMAIN_SEPARATOR);
        assertEq(
            keccak256(
                "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
            ),
            BASE_RECEIVE_TYPEHASH
        );
    }

    function test_MockAtBaseAddressHasBaseDomain() public {
        vm.chainId(BASE_CHAIN_ID);
        MockFiatToken mock = new MockFiatToken();
        vm.etch(BASE_USDC, address(mock).code);

        assertEq(MockFiatToken(BASE_USDC).DOMAIN_SEPARATOR(), BASE_DOMAIN_SEPARATOR);
        assertEq(MockFiatToken(BASE_USDC).RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), BASE_RECEIVE_TYPEHASH);
    }

    /// @dev Skipped unless BASE_RPC_URL is set: the gate runs offline.
    function test_Fork_BaseUsdcStillHasPinnedDomain() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string(""));
        vm.skip(bytes(rpc).length == 0);
        vm.createSelectFork(rpc);

        assertEq(IUsdcDomain(BASE_USDC).DOMAIN_SEPARATOR(), BASE_DOMAIN_SEPARATOR);
        assertEq(IUsdcDomain(BASE_USDC).RECEIVE_WITH_AUTHORIZATION_TYPEHASH(), BASE_RECEIVE_TYPEHASH);
    }
}
