import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from unittest import mock


SCRIPT = pathlib.Path(__file__).parents[1] / "verify-legacy-runtime.py"
SPEC = importlib.util.spec_from_file_location("verify_legacy_runtime", SCRIPT)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def runtime(body: bytes, metadata_length: int = 51) -> bytearray:
    canonical = (
        bytes.fromhex("a2646970667358221220")
        + bytes(32)
        + bytes.fromhex("64736f6c6343000818")
    )
    metadata = canonical[:metadata_length].ljust(metadata_length, b"\x00")
    return bytearray(body + metadata + metadata_length.to_bytes(2, "big"))


class VerifyLegacyRuntimeTest(unittest.TestCase):
    implementation = "0x1111111111111111111111111111111111111111"
    references = [{"start": 8, "length": 32}, {"start": 48, "length": 32}]

    def fixture(self) -> tuple[bytearray, bytearray]:
        compiled = runtime(bytes(range(8)) + bytes(32) + bytes(range(8, 16)) + bytes(32))
        live = bytearray(compiled)
        value = int(self.implementation, 16).to_bytes(32, "big")
        for reference in self.references:
            start = reference["start"]
            live[start : start + 32] = value
        return compiled, live

    def test_accepts_compiler_declared_immutable_substitutions(self) -> None:
        compiled, live = self.fixture()
        MODULE.validate_runtime(compiled, list(self.references), live, self.implementation)

    def test_rejects_malformed_immutable_references(self) -> None:
        compiled, live = self.fixture()
        with self.assertRaises(MODULE.BaselineError):
            MODULE.validate_runtime(compiled, [self.references[0]], live, self.implementation)

    def test_rejects_overlapping_immutable_references(self) -> None:
        compiled, live = self.fixture()
        malformed = [{"start": 8, "length": 32}, {"start": 16, "length": 32}]
        with self.assertRaises(MODULE.BaselineError):
            MODULE.validate_runtime(compiled, malformed, live, self.implementation)

    def test_rejects_wrong_runtime_byte(self) -> None:
        compiled, live = self.fixture()
        live[2] ^= 1
        with self.assertRaises(MODULE.BaselineError):
            MODULE.validate_runtime(compiled, list(self.references), live, self.implementation)

    def test_rejects_metadata_mismatch(self) -> None:
        compiled, live = self.fixture()
        live[-2:] = (50).to_bytes(2, "big")
        with self.assertRaises(MODULE.BaselineError):
            MODULE.validate_runtime(compiled, list(self.references), live, self.implementation)

    def test_rejects_wrong_metadata_compiler(self) -> None:
        compiled, live = self.fixture()
        live[-3] = 0x19
        with self.assertRaises(MODULE.BaselineError):
            MODULE.validate_runtime(compiled, list(self.references), live, self.implementation)

    def test_rejects_wrong_block_hash(self) -> None:
        with self.assertRaises(MODULE.BaselineError):
            MODULE.validate_block({"hash": "0x01"}, "0x02")

    def test_compiler_output_respects_isolated_foundry_out(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            foundry_out = pathlib.Path(directory) / "isolated-out"
            build_info = foundry_out / "build-info"
            build_info.mkdir(parents=True)
            payload = {
                "output": {
                    "contracts": {
                        MODULE.SOURCE: {
                            MODULE.CONTRACT: {
                                "evm": {
                                    "deployedBytecode": {
                                        "object": "00",
                                        "immutableReferences": {
                                            "self": [{"start": 0, "length": 1}]
                                        },
                                    }
                                }
                            }
                        }
                    }
                }
            }
            (build_info / "fixture.json").write_text(
                json.dumps(payload), encoding="utf-8"
            )
            with mock.patch.dict(os.environ, {"FOUNDRY_OUT": str(foundry_out)}):
                compiled, references = MODULE.compiled_runtime()

        self.assertEqual(compiled, bytearray(b"\x00"))
        self.assertEqual(references, [{"start": 0, "length": 1}])


if __name__ == "__main__":
    unittest.main()
