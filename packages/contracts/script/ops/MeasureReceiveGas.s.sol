// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";

import {MockFiatToken} from "../../test/mocks/MockFiatToken.sol";

interface IFiatToken {
    function DOMAIN_SEPARATOR() external view returns (bytes32);
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes memory signature
    ) external;
}

interface ICoinbaseSmartWalletFactory {
    function createAccount(bytes[] calldata owners, uint256 nonce) external payable returns (address);
    function getAddress(bytes[] calldata owners, uint256 nonce) external view returns (address);
}

interface ICoinbaseSmartWallet {
    function replaySafeHash(bytes32 hash) external view returns (bytes32);
}

/// @notice Measures `eth_estimateGas` for the League.fun wallet's
///         `receiveWithAuthorization` send, the number `RECEIVE_GAS` in
///         `packages/core/src/join/machine.ts` budgets. Run it with
///         `script/ops/measure-receive-gas.sh`, which starts the anvil fork.
/// @dev Gas is read from a node, not from forge's in-test accounting: the
///      wallet sets its gas limit from `eth_estimateGas`, and that includes
///      the intrinsic cost, the calldata, and cold account and slot access.
///      Each leg pays a fresh payee, so the payee slot goes from zero to
///      nonzero: the most expensive transfer.
contract MeasureReceiveGas is Script {
    address private constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address private constant CSW_FACTORY = 0x0BA5ED0c6AA8c49038F819E587E2633c4A9F428a;
    /// @dev Not anvil account 0: on Base that account carries an EIP-7702 delegation.
    address private constant DEPLOYER = address(uint160(uint256(keccak256("leaguefun.measure-receive-gas"))));
    bytes32 private constant RECEIVE_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    uint256 private constant P256_N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551;
    uint256 private constant VALUE = 25e6;

    uint256 private constant EOA_KEY = 0xA11CE;
    uint256 private constant CSW_OWNER_KEY = 0xB0B;
    uint256 private constant PASSKEY = 0xC0FFEE;

    struct SignatureWrapper {
        uint256 ownerIndex;
        bytes signatureData;
    }

    struct WebAuthnAuth {
        bytes authenticatorData;
        string clientDataJSON;
        uint256 challengeIndex;
        uint256 typeIndex;
        uint256 r;
        uint256 s;
    }

    string private forkUrl;
    uint256 private payeeCount;

    function run() external {
        forkUrl = vm.envOr("FORK_URL", string("http://127.0.0.1:8545"));
        vm.createSelectFork(forkUrl);
        // Fork only: this script never broadcasts, and its writes are anvil RPCs.
        require(block.chainid == 8453, "FORK_URL must be an anvil fork of Base");
        _checkP256Price();
        vm.rpc("anvil_impersonateAccount", string.concat('["', vm.toString(DEPLOYER), '"]'));
        vm.rpc("anvil_setBalance", string.concat('["', vm.toString(DEPLOYER), '","0xde0b6b3a7640000"]'));

        // First: forge caches a repeated `eth_getTransactionCount` within a run.
        address mock = _deployMock();
        address eoa = vm.addr(EOA_KEY);
        address cswEoa = _deployCsw(abi.encode(vm.addr(CSW_OWNER_KEY)));
        (uint256 x, uint256 y) = vm.publicKeyP256(PASSKEY);
        address cswPasskey = _deployCsw(abi.encode(x, y));

        address[2] memory tokens = [BASE_USDC, mock];
        for (uint256 i = 0; i < tokens.length; i++) {
            _deal(tokens[i], eoa);
            _deal(tokens[i], cswEoa);
            _deal(tokens[i], cswPasskey);
        }
        // Re-read the node, so the calls below see the wallets and balances.
        vm.createSelectFork(forkUrl);
        console.log("block", block.number);

        for (uint256 i = 0; i < tokens.length; i++) {
            console.log(tokens[i] == BASE_USDC ? "== Base USDC (FiatToken 2.2)" : "== MockFiatToken");
            _measure("EOA (ECDSA)", tokens[i], eoa, Signer.Eoa);
            _measure("Smart Wallet, EOA owner", tokens[i], cswEoa, Signer.CswEoa);
            _measure("Smart Wallet, passkey owner", tokens[i], cswPasskey, Signer.CswPasskey);
        }
    }

    /// @dev The passkey leg is only true if the fork prices the P-256
    ///      precompile (0x100) as Base does. Without it, the wallet falls back
    ///      to a Solidity verifier and the figure is about 200,000 too high.
    function _checkP256Price() private {
        bytes32 digest = keccak256("p256");
        (bytes32 r, bytes32 s) = vm.signP256(PASSKEY, digest);
        (uint256 x, uint256 y) = vm.publicKeyP256(PASSKEY);
        string memory call = string.concat(
            '[{"to":"0x0000000000000000000000000000000000000100","data":"',
            vm.toString(abi.encode(digest, r, s, x, y)),
            '"}]'
        );
        uint256 onFork = _quantity(vm.rpc("eth_estimateGas", call));
        uint256 onBase = _quantity(vm.rpc(vm.envString("SOURCE_URL"), "eth_estimateGas", call));
        // geth stops its estimate search up to 1.5% above the true cost.
        require(onFork <= onBase && onFork * 1000 >= onBase * 985, "fork prices P-256 unlike Base: change --hardfork");
    }

    enum Signer {
        Eoa,
        CswEoa,
        CswPasskey
    }

    function _measure(string memory label, address token, address from, Signer kind) private {
        address payee = address(uint160(uint256(keccak256(abi.encode("payee", payeeCount++)))));
        uint256 validBefore = block.timestamp + 1 days;
        bytes32 nonce = keccak256(abi.encode(label, token));
        bytes32 digest = keccak256(
            abi.encodePacked(
                "\x19\x01",
                IFiatToken(token).DOMAIN_SEPARATOR(),
                keccak256(abi.encode(RECEIVE_TYPEHASH, from, payee, VALUE, 0, validBefore, nonce))
            )
        );
        bytes memory signature = _sign(kind, from, digest);
        bytes memory data =
            abi.encodeCall(IFiatToken.receiveWithAuthorization, (from, payee, VALUE, 0, validBefore, nonce, signature));
        uint256 gas = _estimate(payee, token, data);
        console.log(
            string.concat(label, ": estimate ", vm.toString(gas), ", calldata bytes ", vm.toString(data.length))
        );
    }

    function _sign(Signer kind, address from, bytes32 digest) private view returns (bytes memory) {
        if (kind == Signer.Eoa) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(EOA_KEY, digest);
            return abi.encodePacked(r, s, v);
        }
        bytes32 safeHash = ICoinbaseSmartWallet(from).replaySafeHash(digest);
        if (kind == Signer.CswEoa) {
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(CSW_OWNER_KEY, safeHash);
            return abi.encode(SignatureWrapper(0, abi.encodePacked(r, s, v)));
        }
        return abi.encode(SignatureWrapper(0, abi.encode(_webAuthn(safeHash))));
    }

    /// @dev Chrome sometimes adds the `other_keys_can_be_added_here` member, so
    ///      it is the longest clientDataJSON a passkey returns in practice.
    function _webAuthn(bytes32 challenge) private pure returns (WebAuthnAuth memory) {
        bytes memory authenticatorData = abi.encodePacked(sha256("keys.coinbase.com"), uint8(0x1d), uint32(0));
        string memory clientDataJSON = string.concat(
            '{"type":"webauthn.get","challenge":"',
            Base64.encodeURL(abi.encode(challenge)),
            '","origin":"https://keys.coinbase.com","crossOrigin":false,',
            '"other_keys_can_be_added_here":"do not compare clientDataJSON against a template. ',
            'See https://goo.gl/yabPex"}'
        );
        bytes32 messageHash = sha256(abi.encodePacked(authenticatorData, sha256(bytes(clientDataJSON))));
        (bytes32 r, bytes32 s) = vm.signP256(PASSKEY, messageHash);
        uint256 low = uint256(s) > P256_N / 2 ? P256_N - uint256(s) : uint256(s);
        return WebAuthnAuth(authenticatorData, clientDataJSON, 23, 1, uint256(r), low);
    }

    function _deployCsw(bytes memory owner) private returns (address) {
        bytes[] memory owners = new bytes[](1);
        owners[0] = owner;
        _send(CSW_FACTORY, abi.encodeCall(ICoinbaseSmartWalletFactory.createAccount, (owners, 0)));
        return ICoinbaseSmartWalletFactory(CSW_FACTORY).getAddress(owners, 0);
    }

    function _deployMock() private returns (address) {
        bytes memory nonce =
            vm.rpc("eth_getTransactionCount", string.concat('["', vm.toString(DEPLOYER), '","latest"]'));
        address mock = vm.computeCreateAddress(DEPLOYER, _quantity(nonce));
        _send(address(0), type(MockFiatToken).creationCode);
        return mock;
    }

    function _send(address to, bytes memory data) private {
        string memory toField = to == address(0) ? "" : string.concat('"to":"', vm.toString(to), '",');
        vm.rpc(
            "eth_sendTransaction",
            string.concat(
                '[{"from":"',
                vm.toString(DEPLOYER),
                '",',
                toField,
                '"gas":"0x7a1200","data":"',
                vm.toString(data),
                '"}]'
            )
        );
        vm.createSelectFork(forkUrl);
    }

    function _deal(address token, address who) private {
        if (token != BASE_USDC) {
            _send(token, abi.encodeCall(MockFiatToken.mint, (who, 100e6)));
            return;
        }
        vm.rpc("anvil_dealERC20", string.concat('["', vm.toString(who), '","', vm.toString(token), '","0x5f5e100"]'));
    }

    function _estimate(address from, address to, bytes memory data) private returns (uint256) {
        bytes memory raw = vm.rpc(
            "eth_estimateGas",
            string.concat(
                '[{"from":"', vm.toString(from), '","to":"', vm.toString(to), '","data":"', vm.toString(data), '"}]'
            )
        );
        return _quantity(raw);
    }

    /// @dev `vm.rpc` returns a JSON quantity as its big-endian bytes.
    function _quantity(bytes memory raw) private pure returns (uint256) {
        return raw.length == 0 ? 0 : uint256(bytes32(raw)) >> (256 - 8 * raw.length);
    }
}
