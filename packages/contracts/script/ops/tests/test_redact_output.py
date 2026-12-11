import importlib.util
import pathlib
import unittest


SCRIPT = pathlib.Path(__file__).parents[1] / "redact-output.py"
SPEC = importlib.util.spec_from_file_location("redact_output", SCRIPT)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class RedactOutputTest(unittest.TestCase):
    def test_removes_every_exact_private_url(self) -> None:
        secret = "https://user:password@example.invalid/base?key=a*b[c]"
        output = f"provider failed: {secret}\nretry {secret}\n"
        redacted = MODULE.redact(output, secret)
        self.assertNotIn(secret, redacted)
        self.assertNotIn("password", redacted)
        self.assertNotIn("a*b[c]", redacted)

    def test_removes_credentials_printed_without_the_full_url(self) -> None:
        secret = (
            "https://endpoint-token-789.example.invalid/v2/path-token-123"
            "?key=query-token-456"
        )
        output = "host endpoint-token-789; path-token-123; query-token-456"
        redacted = MODULE.redact(output, secret)
        for fragment in ("endpoint-token-789", "path-token-123", "query-token-456"):
            self.assertNotIn(fragment, redacted)

    def test_removes_userinfo_credentials_printed_without_the_url(self) -> None:
        secret = "https://user:p%40ssword@example.invalid/base"
        redacted = MODULE.redact("user=user password=p@ssword", secret)
        self.assertNotIn("user", redacted)
        self.assertNotIn("p@ssword", redacted)

    def test_rejects_empty_secret(self) -> None:
        with self.assertRaises(ValueError):
            MODULE.redact("diagnostic", "")


if __name__ == "__main__":
    unittest.main()
