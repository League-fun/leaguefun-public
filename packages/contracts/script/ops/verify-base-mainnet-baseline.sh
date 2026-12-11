#!/usr/bin/env bash
# Verify the immutable legacy source fixture and synthetic migration offline.
set -euo pipefail
cd "$(dirname "$0")/../.."

fail() { printf '[base-baseline] FAIL: %s\n' "$*" >&2; exit 1; }

expected_gateway="d227eb092345d3604fea9c336d574814c3518956"
expected_interface="3b9d44a448fcc7a8d0e361678ba4819882ca89b9"
actual_gateway="$(git hash-object test/fixtures/base-mainnet/contracts/LegacyGateway.sol)"
actual_interface="$(git hash-object test/fixtures/base-mainnet/contracts/interfaces/IGateway.sol)"

[ "$actual_gateway" = "$expected_gateway" ] || fail "Gateway.sol provenance mismatch"
[ "$actual_interface" = "$expected_interface" ] || fail "IGateway.sol provenance mismatch"

printf '[base-baseline] source blobs match the legacy repository\n'
python3 -B -m unittest discover -s script/ops/tests -p 'test_*.py'
forge test --match-contract BaseMigrationBaselineTest -vv
