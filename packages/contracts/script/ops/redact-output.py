#!/usr/bin/env python3
"""Remove a private RPC URL and its credential fragments from output."""

import os
import sys
import urllib.parse


def redact(output: str, secret: str) -> str:
    if not secret:
        raise ValueError("BASE_RPC_REDACT must not be empty")
    parsed = urllib.parse.urlsplit(secret)
    fragments = {secret}

    if parsed.username:
        fragments.add(parsed.username)
        fragments.add(urllib.parse.unquote(parsed.username))
    if parsed.password:
        fragments.add(parsed.password)
        fragments.add(urllib.parse.unquote(parsed.password))

    for _, value in urllib.parse.parse_qsl(parsed.query, keep_blank_values=False):
        if value:
            fragments.add(value)
            fragments.add(urllib.parse.quote(value, safe=""))

    for segment in parsed.path.split("/"):
        if len(segment) >= 8:
            fragments.add(segment)
            fragments.add(urllib.parse.unquote(segment))
    if parsed.hostname:
        first_label = parsed.hostname.split(".", maxsplit=1)[0]
        if len(first_label) >= 16:
            fragments.add(first_label)

    redacted = output
    for fragment in sorted(fragments, key=len, reverse=True):
        if fragment:
            redacted = redacted.replace(fragment, "[REDACTED_RPC_CREDENTIAL]")
    return redacted


if __name__ == "__main__":
    try:
        print(redact(sys.stdin.read(), os.environ.get("BASE_RPC_REDACT", "")), end="")
    except ValueError as error:
        print(f"[base-redact] FAIL: {error}", file=sys.stderr)
        raise SystemExit(1) from None
