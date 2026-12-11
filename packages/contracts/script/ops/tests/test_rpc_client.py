import importlib.util
import io
import pathlib
import unittest
import urllib.error
from unittest import mock


SCRIPT = pathlib.Path(__file__).parents[1] / "rpc_client.py"
SPEC = importlib.util.spec_from_file_location("rpc_client_test_target", SCRIPT)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def response(payload: bytes) -> io.BytesIO:
    return io.BytesIO(payload)


class RpcClientTest(unittest.TestCase):
    url = "https://user:private-token@example.invalid/rpc-key"

    @mock.patch.object(MODULE.time, "sleep")
    @mock.patch.object(MODULE.urllib.request, "urlopen")
    def test_retries_http_429_then_returns_result(self, urlopen: mock.Mock, sleep: mock.Mock) -> None:
        urlopen.side_effect = [
            urllib.error.HTTPError(self.url, 429, "secret", {}, None),
            response(b'{"jsonrpc":"2.0","id":1,"result":"0x2105"}'),
        ]
        self.assertEqual(MODULE.call(self.url, "eth_chainId", []), "0x2105")
        self.assertEqual(urlopen.call_count, 2)
        request = urlopen.call_args_list[0].args[0]
        self.assertEqual(request.get_header("User-agent"), "leaguefun-base-baseline/1.0")
        self.assertEqual(request.get_header("Accept"), "application/json")
        sleep.assert_called_once()

    @mock.patch.object(MODULE.urllib.request, "urlopen")
    def test_fails_fast_on_http_auth_error_without_url(self, urlopen: mock.Mock) -> None:
        urlopen.side_effect = urllib.error.HTTPError(self.url, 401, "private-token", {}, None)
        with (
            mock.patch.object(
                MODULE.urllib.request,
                "getproxies",
                return_value={"https": "http://proxy-user:proxy-secret@proxy.invalid"},
            ),
            mock.patch.object(MODULE.urllib.request, "proxy_bypass", return_value=False),
            self.assertRaises(MODULE.RpcClientError) as caught,
        ):
            MODULE.call(self.url, "eth_chainId", [])
        self.assertIn("HTTP 401", str(caught.exception))
        self.assertIn("configured proxy", str(caught.exception))
        self.assertNotIn("private-token", str(caught.exception))
        self.assertNotIn("proxy-secret", str(caught.exception))
        self.assertEqual(urlopen.call_count, 1)

    @mock.patch.object(MODULE.time, "sleep")
    @mock.patch.object(MODULE.urllib.request, "urlopen")
    def test_retries_server_jsonrpc_code_without_message(
        self, urlopen: mock.Mock, sleep: mock.Mock
    ) -> None:
        urlopen.side_effect = [
            response(b'{"jsonrpc":"2.0","id":1,"error":{"code":-32016,"message":"private-token"}}'),
            response(b'{"jsonrpc":"2.0","id":1,"result":[]}'),
        ]
        self.assertEqual(MODULE.call(self.url, "eth_getLogs", []), [])
        sleep.assert_called_once()

    @mock.patch.object(MODULE.urllib.request, "urlopen")
    def test_fails_fast_on_invalid_params_without_message(self, urlopen: mock.Mock) -> None:
        urlopen.return_value = response(
            b'{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"private-token"}}'
        )
        with self.assertRaises(MODULE.RpcClientError) as caught:
            MODULE.call(self.url, "eth_call", [])
        self.assertIn("-32602", str(caught.exception))
        self.assertNotIn("private-token", str(caught.exception))

    @mock.patch.object(MODULE.urllib.request, "urlopen")
    def test_nontransient_transport_error_fails_fast_with_type_only(
        self, urlopen: mock.Mock
    ) -> None:
        urlopen.side_effect = urllib.error.URLError(RuntimeError("private-token"))
        with self.assertRaises(MODULE.RpcClientError) as caught:
            MODULE.call(self.url, "eth_chainId", [])
        self.assertIn("transport RuntimeError", str(caught.exception))
        self.assertNotIn("private-token", str(caught.exception))
        self.assertEqual(urlopen.call_count, 1)

    @mock.patch.object(MODULE.time, "sleep")
    @mock.patch.object(MODULE.urllib.request, "urlopen")
    def test_retries_timeout_then_returns_result(
        self, urlopen: mock.Mock, sleep: mock.Mock
    ) -> None:
        urlopen.side_effect = [
            TimeoutError("private-token"),
            response(b'{"jsonrpc":"2.0","id":1,"result":"0x2105"}'),
        ]
        self.assertEqual(MODULE.call(self.url, "eth_chainId", []), "0x2105")
        sleep.assert_called_once()

    @mock.patch.object(MODULE.urllib.request, "urlopen")
    def test_malformed_json_fails_without_retry(self, urlopen: mock.Mock) -> None:
        urlopen.return_value = response(b"not-json-private-token")
        with self.assertRaises(MODULE.RpcClientError) as caught:
            MODULE.call(self.url, "eth_chainId", [])
        self.assertIn("malformed JSON", str(caught.exception))
        self.assertNotIn("private-token", str(caught.exception))
        self.assertEqual(urlopen.call_count, 1)

    def test_invalid_url_is_sanitized_before_request_construction(self) -> None:
        secret = "invalid-private-token"
        with self.assertRaises(MODULE.RpcClientError) as caught:
            MODULE.call(f"https://[{secret}", "eth_chainId", [])
        self.assertEqual(str(caught.exception), "RPC URL is malformed")
        self.assertNotIn(secret, str(caught.exception))

    @mock.patch.object(MODULE.urllib.request, "urlopen")
    def test_requires_complete_jsonrpc_envelope(self, urlopen: mock.Mock) -> None:
        malformed = (
            b'{"jsonrpc":"2.0","id":1}',
            b'{"jsonrpc":"2.0","id":2,"result":"0x2105"}',
            b'{"id":1,"result":"0x2105"}',
            b'{"jsonrpc":"2.0","id":1,"result":null,"error":null}',
        )
        for payload in malformed:
            with self.subTest(payload=payload):
                urlopen.return_value = response(payload)
                with self.assertRaises(MODULE.RpcClientError) as caught:
                    MODULE.call(self.url, "eth_chainId", [])
                self.assertIn("malformed response", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
