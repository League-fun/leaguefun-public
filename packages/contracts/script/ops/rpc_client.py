#!/usr/bin/env python3
"""Bounded JSON-RPC calls with credential-safe diagnostics."""

import json
import socket
import time
import urllib.error
import urllib.parse
import urllib.request


class RpcClientError(Exception):
    """A sanitized JSON-RPC transport or response error."""


def _is_transient_jsonrpc(code: object) -> bool:
    return isinstance(code, int) and (code == -32603 or -32099 <= code <= -32000)


def _route_label(url: str, headers: object) -> str:
    try:
        parsed = urllib.parse.urlsplit(url)
        proxies = urllib.request.getproxies()
        configured = proxies.get(parsed.scheme)
        if configured and parsed.hostname and not urllib.request.proxy_bypass(parsed.hostname):
            return " through configured proxy"
    except (OSError, ValueError):
        pass
    header_get = getattr(headers, "get", None)
    if callable(header_get):
        if header_get("Proxy-Authenticate") is not None:
            return " from authenticating proxy"
        if header_get("Via") is not None:
            return " via intermediary"
    return " from endpoint path"


def call(
    url: str,
    method: str,
    params: list[object],
    *,
    timeout: int = 45,
    attempts: int = 6,
) -> object:
    if not url:
        raise RpcClientError("RPC URL is required")
    if attempts < 1:
        raise ValueError("attempts must be positive")
    try:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError
        _ = parsed.port
    except (TypeError, ValueError):
        raise RpcClientError("RPC URL is malformed") from None
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    try:
        request = urllib.request.Request(
            url,
            data=body,
            headers={
                "Accept": "application/json",
                "Content-Type": "application/json",
                "User-Agent": "leaguefun-base-baseline/1.0",
            },
        )
    except (TypeError, ValueError):
        raise RpcClientError("RPC URL is malformed") from None
    last_transient = "unknown transient error"

    for attempt in range(attempts):
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                result = json.load(response)
        except urllib.error.HTTPError as error:
            route = _route_label(url, error.headers)
            last_transient = f"HTTP {error.code}{route}"
            if error.code not in (408, 429) and not 500 <= error.code <= 599:
                raise RpcClientError(f"RPC HTTP {error.code}{route} for {method}") from None
        except urllib.error.URLError as error:
            reason = error.reason
            if isinstance(reason, (TimeoutError, socket.timeout)):
                last_transient = "timeout"
            elif isinstance(reason, (ConnectionError, socket.gaierror)):
                last_transient = f"transport {type(reason).__name__}"
            else:
                raise RpcClientError(
                    f"RPC transport {type(reason).__name__} for {method}"
                ) from None
        except (TimeoutError, socket.timeout):
            last_transient = "timeout"
        except (json.JSONDecodeError, UnicodeDecodeError):
            raise RpcClientError(f"RPC returned malformed JSON for {method}") from None
        except (TypeError, ValueError):
            raise RpcClientError(f"RPC request is malformed for {method}") from None
        except OSError as error:
            if isinstance(error, (ConnectionError, socket.gaierror)):
                last_transient = f"transport {type(error).__name__}"
            else:
                raise RpcClientError(
                    f"RPC transport {type(error).__name__} for {method}"
                ) from None
        else:
            if (
                not isinstance(result, dict)
                or result.get("jsonrpc") != "2.0"
                or type(result.get("id")) is not int
                or result["id"] != 1
                or (("result" in result) == ("error" in result))
            ):
                raise RpcClientError(f"RPC returned malformed response for {method}")
            if "error" not in result:
                return result["result"]
            error = result["error"]
            code = error.get("code") if isinstance(error, dict) else None
            label = str(code) if isinstance(code, int) else "unknown"
            if not _is_transient_jsonrpc(code):
                raise RpcClientError(f"RPC JSON-RPC error {label} for {method}")
            last_transient = f"JSON-RPC error {label}"

        if attempt + 1 < attempts:
            time.sleep(min(2**attempt, 8))

    raise RpcClientError(
        f"RPC {last_transient} after {attempts} attempts for {method}"
    )
