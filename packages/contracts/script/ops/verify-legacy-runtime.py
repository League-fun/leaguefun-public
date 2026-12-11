#!/usr/bin/env python3
"""Compare the compiled legacy fixture with block-pinned Base runtime code."""

import glob
import json
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))
from rpc_client import RpcClientError, call as rpc_call

SOURCE = "test/fixtures/base-mainnet/contracts/LegacyGateway.sol"
CONTRACT = "Gateway"
IMPLEMENTATION = "0x3830b30c3930fbFDFE6f211Fbb2ECc194a0021e6"


class BaselineError(Exception):
    """A fail-closed baseline validation error."""


def fail(message: str) -> None:
    raise BaselineError(message)


def rpc(method: str, params: list[object]) -> object:
    url = os.environ.get("BASE_MAINNET_RPC_URL", "")
    try:
        return rpc_call(url, method, params, timeout=30)
    except RpcClientError as error:
        fail(str(error))


def compiled_runtime() -> tuple[bytearray, list[dict[str, int]]]:
    matches: list[tuple[bytearray, list[dict[str, int]]]] = []
    foundry_out = os.environ.get("FOUNDRY_OUT", "out")
    for path in glob.glob(os.path.join(foundry_out, "build-info", "*.json")):
        with open(path, encoding="utf-8") as build_file:
            build = json.load(build_file)
        contract = build.get("output", {}).get("contracts", {}).get(SOURCE, {}).get(CONTRACT)
        if not contract:
            continue
        deployed = contract["evm"]["deployedBytecode"]
        references = [
            reference
            for source_references in deployed.get("immutableReferences", {}).values()
            for reference in source_references
        ]
        matches.append((bytearray.fromhex(deployed["object"]), references))
    if not matches:
        fail("fixture compiler output is missing; run forge build --build-info")
    first = matches[0]
    if any(item != first for item in matches[1:]):
        fail("conflicting fixture compiler outputs exist")
    return first


def metadata_start(runtime: bytearray) -> int:
    if len(runtime) < 2:
        fail("runtime is empty")
    metadata_length = int.from_bytes(runtime[-2:], "big")
    start = len(runtime) - metadata_length - 2
    if metadata_length != 51 or start <= 0:
        fail("runtime does not have the expected 51-byte CBOR metadata")
    metadata = runtime[start:-2]
    if metadata[:10] != bytes.fromhex("a2646970667358221220"):
        fail("runtime metadata does not have the canonical IPFS multihash prefix")
    if metadata[42:] != bytes.fromhex("64736f6c6343000818"):
        fail("runtime metadata does not identify solc 0.8.24")
    return start


def validate_block(block: object, expected_hash: str) -> None:
    if not isinstance(block, dict) or block.get("hash", "").lower() != expected_hash.lower():
        fail("pinned block hash does not match")


def validate_runtime(
    compiled: bytearray,
    references: list[dict[str, int]],
    live: bytearray,
    implementation: str,
) -> None:
    if len(references) != 2:
        fail(f"compiler reported {len(references)} immutable references, expected 2")
    references.sort(key=lambda reference: reference["start"])
    if any(reference["length"] != 32 for reference in references):
        fail("UUPS __self immutable references must be 32 bytes")
    if len(compiled) != len(live):
        fail("compiled and live runtime lengths differ")
    compiled_metadata = metadata_start(compiled)
    live_metadata = metadata_start(live)
    if compiled_metadata != live_metadata:
        fail("compiled and live CBOR metadata bounds differ")

    expected_self = int(implementation, 16)
    previous_end = 0
    for reference in references:
        start = reference["start"]
        end = start + reference["length"]
        if start < previous_end:
            fail("compiler immutable references overlap")
        if start < 0 or end > compiled_metadata:
            fail("immutable reference is outside executable runtime code")
        if compiled[start:end] != bytes(reference["length"]):
            fail("compiled immutable placeholder is not zero-filled")
        if int.from_bytes(live[start:end], "big") != expected_self:
            fail("live UUPS __self immutable has the wrong value")
        compiled[start:end] = bytes(reference["length"])
        live[start:end] = bytes(reference["length"])
        previous_end = end

    if compiled[:compiled_metadata] != live[:live_metadata]:
        fail("compiled fixture runtime differs from live runtime")


def main() -> None:
    block_number = int(os.environ["BASE_FORK_BLOCK"])
    expected_hash = os.environ["BASE_FORK_BLOCK_HASH"].lower()
    block_tag = hex(block_number)
    block = rpc("eth_getBlockByNumber", [block_tag, False])
    validate_block(block, expected_hash)

    live_hex = rpc("eth_getCode", [IMPLEMENTATION, block_tag])
    if not isinstance(live_hex, str) or live_hex == "0x":
        fail("implementation has no code at the pinned block")
    live = bytearray.fromhex(live_hex[2:])
    compiled, references = compiled_runtime()
    validate_runtime(compiled, references, live, IMPLEMENTATION)
    print(
        "[base-runtime] exact executable-bytecode match after 2 compiler-declared "
        "immutables; both runtimes have canonical solc 0.8.24 CBOR metadata"
    )


if __name__ == "__main__":
    try:
        main()
    except BaselineError as error:
        print(f"[base-runtime] FAIL: {error}", file=sys.stderr)
        raise SystemExit(1) from None
