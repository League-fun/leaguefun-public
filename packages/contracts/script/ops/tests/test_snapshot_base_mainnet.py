import importlib.util
import io
import pathlib
import tempfile
import unittest
from contextlib import redirect_stderr
from unittest import mock


SCRIPT = pathlib.Path(__file__).parents[1] / "snapshot-base-mainnet.py"
SPEC = importlib.util.spec_from_file_location("snapshot_base_mainnet", SCRIPT)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def encoded_word(value: int) -> str:
    return value.to_bytes(32, "big").hex()


def topic_address(value: int) -> str:
    return "0x" + encoded_word(value)


def log(
    name: str,
    league: int = 0,
    address: int = 0,
    words: tuple[int, ...] = (),
    transaction: int = 1,
) -> dict:
    topics = [MODULE.TOPICS[name]]
    if name in {"created", "applied", "cancelled", "seeded"}:
        topics.append("0x" + encoded_word(league))
    if name in {"created", "applied"}:
        topics.append(topic_address(address))
    if name == "claimed":
        topics.append(topic_address(address))
    return {
        "topics": topics,
        "data": "0x" + "".join(encoded_word(value) for value in words),
        "transactionHash": "0x" + encoded_word(transaction),
    }


class SnapshotBaseMainnetTest(unittest.TestCase):
    def fixture(self, cancelled_total: int = 95) -> list[dict]:
        return [
            log("created", league=1, address=1, transaction=1),
            log("applied", league=1, address=2, words=(100, 95), transaction=2),
            log("cancelled", league=1, words=(cancelled_total,), transaction=3),
            log("claimed", address=2, words=(95,), transaction=4),
            log("seeded", league=2, words=(25,), transaction=5),
            log("created", league=2, address=3, transaction=5),
            log("applied", league=2, address=4, words=(0, 0), transaction=6),
        ]

    def test_reconciles_cancelled_seeded_free_and_already_claimed_state(self) -> None:
        result = MODULE.reconcile(self.fixture())
        self.assertEqual(result["total_claimable"], 0)
        self.assertEqual(result["active_prizepool"], 25)
        self.assertEqual(result["claimables"]["0x0000000000000000000000000000000000000002"], 0)
        self.assertEqual(result["leagues"][1]["status"], 2)
        self.assertEqual(result["leagues"][2]["status"], 0)
        self.assertEqual(result["leagues"][2]["pool"], 25)
        self.assertEqual(result["leagues"][2]["players"], ["0x0000000000000000000000000000000000000004"])
        self.assertEqual(result["nonces"]["0x0000000000000000000000000000000000000001"], 1)
        self.assertEqual(result["nonces"]["0x0000000000000000000000000000000000000002"], 1)

    def test_rejects_incomplete_cancellation_events(self) -> None:
        with self.assertRaises(MODULE.SnapshotError):
            MODULE.reconcile(self.fixture(cancelled_total=94))

    def test_rejects_seed_not_bound_to_created_transaction(self) -> None:
        logs = self.fixture()
        logs[4]["transactionHash"] = "0x" + encoded_word(99)
        with self.assertRaises(MODULE.SnapshotError):
            MODULE.reconcile(logs)

    def test_decodes_dynamic_get_league_tuple(self) -> None:
        player = 7
        raw = "0x" + "".join(
            (
                encoded_word(32),
                encoded_word(2),
                encoded_word(25),
                encoded_word(128),
                encoded_word(0),
                encoded_word(1),
                encoded_word(player),
            )
        )
        with mock.patch.object(MODULE, "call_raw", return_value=raw):
            league = MODULE.stored_league(2, "0x1")
        self.assertEqual(league["id"], 2)
        self.assertEqual(league["pool"], 25)
        self.assertEqual(league["status"], 0)
        self.assertEqual(
            league["players"], ["0x0000000000000000000000000000000000000007"]
        )

    def test_log_scan_reports_sanitized_bounded_progress(self) -> None:
        rpc_url = "https://secret-user:secret-pass@example.invalid/private?token=secret"
        stderr = io.StringIO()
        with (
            mock.patch.dict(
                MODULE.os.environ,
                {"BASE_MAINNET_RPC_URL": rpc_url, "BASE_RPC_LOG_RANGE": "1"},
            ),
            mock.patch.object(MODULE, "PROGRESS_EVERY_PAGES", 2),
            mock.patch.object(MODULE, "rpc", return_value=[]),
            redirect_stderr(stderr),
        ):
            logs = MODULE.all_logs(MODULE.SCAN_START_BLOCK + 2)

        self.assertEqual(logs, [])
        progress = stderr.getvalue()
        self.assertIn("pages=2", progress)
        self.assertIn(
            f"blocks={MODULE.SCAN_START_BLOCK}-{MODULE.SCAN_START_BLOCK + 1}",
            progress,
        )
        self.assertIn("pages=3", progress)
        self.assertIn("logs=0", progress)
        self.assertNotIn(rpc_url, progress)
        self.assertNotIn("secret-user", progress)
        self.assertNotIn("secret-pass", progress)
        self.assertNotIn("token", progress)

    def test_report_output_is_atomic_and_deterministic(self) -> None:
        report = {"z": "safe", "a": {"amount": "18446744073709551616"}}
        with tempfile.TemporaryDirectory() as directory:
            destination = pathlib.Path(directory) / "evidence" / "snapshot.json"
            destination.parent.mkdir()
            destination.write_text("incomplete", encoding="utf-8")

            stderr = io.StringIO()
            with redirect_stderr(stderr):
                MODULE.write_report(report, str(destination))

            self.assertEqual(
                destination.read_text(encoding="utf-8"),
                '{\n  "a": {\n    "amount": "18446744073709551616"\n  },\n  "z": "safe"\n}\n',
            )
            self.assertEqual(list(destination.parent.glob("*.tmp")), [])
            self.assertIn("wrote block-pinned evidence", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
