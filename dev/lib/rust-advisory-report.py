#!/usr/bin/env python3
"""Report accepted Rust advisories that need a person to act.

    rust-advisory-report.py <cargo-audit.json> [ACCEPTED_ID ...]

The input is `cargo audit --json` run WITHOUT the accepted ignores, so every
finding is in it. The report prints two kinds of line:

- STALE: an accepted id that cargo audit no longer reports, as a
  vulnerability or as a warning.
- FIX TAKEABLE: an accepted finding with a patched release that is
  semver-compatible with the locked version, not yanked, and older than the
  update-deps quarantine plus its margin (4 days).

It prints a WARN when it cannot decide, and it always exits 0. The gate
itself is the plain `cargo audit` run after it, so a slow or missing
crates.io answer never decides a signoff.

LF_CRATES_API (default https://crates.io/api/v1) and LF_NOW (ISO 8601 with
an offset) exist for dev/rust-advisories-test.sh.
"""

import json
import os
import re
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

# The 3-day quarantine plus the 1-day margin of .claude/commands/update-deps.md.
MIN_AGE = timedelta(days=4)
API = os.environ.get("LF_CRATES_API", "https://crates.io/api/v1")
VERSION = re.compile(r"(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?")


def warn(msg):
    print(f"WARN {msg}")


def parse_version(text):
    """A sortable key. A pre-release sorts below its release; build metadata is ignored."""
    m = VERSION.fullmatch(text.strip())
    if not m:
        return None
    return (int(m.group(1)), int(m.group(2)), int(m.group(3)), 0 if m.group(4) else 1)


def caret_upper(v):
    """The first version that Cargo's ^v does not admit."""
    major, minor, patch = v[:3]
    if major:
        return (major + 1, 0, 0, 0)
    if minor:
        return (0, minor + 1, 0, 0)
    return (0, 0, patch + 1, 0)


def satisfies(v, req):
    """One RustSec range, such as '>=1.0.157' or '>=0.103.13, <0.104.0-alpha.1'.

    Returns None when the range has a form this parser does not know.
    """
    for part in req.split(","):
        m = re.fullmatch(r"\s*(>=|>|<|\^)?\s*(\S+)\s*", part)
        if not m:
            return None
        op, text = m.group(1) or "^", m.group(2)
        # semver writes `>=1.2` and `<0.8` without the zero parts. Padding is exact
        # for `>=` and `<` only: `>1.2` means `>=1.3.0`.
        if op in (">=", "<") and re.fullmatch(r"\d+(\.\d+)?", text):
            text += ".0" * (2 - text.count("."))
        b = parse_version(text)
        if b is None:
            return None
        ok = {">=": v >= b, ">": v > b, "<": v < b, "^": b <= v < caret_upper(b)}[op]
        if not ok:
            return False
    return True


def releases(crate):
    # With no per_page, crates.io returns every version on one page.
    req = urllib.request.Request(f"{API}/crates/{crate}/versions",
                                 headers={"User-Agent": "leaguefun-advisory-check"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.load(resp)
    # A partial list can hide the release that fixes the advisory.
    if (data.get("meta") or {}).get("next_page"):
        raise ValueError("crates.io returned one page of the version list, not all of it")
    return data["versions"]


def takeable(aid, item, rows, now):
    crate, locked_text = item["package"]["name"], item["package"]["version"]
    locked = parse_version(locked_text)
    patched = (item.get("versions") or {}).get("patched") or []
    if locked is None:
        warn(f"cannot parse the locked {crate} {locked_text}, so {aid} is not checked for a takeable fix.")
        return
    best = newest = None
    unparsed = False
    for rel in rows:
        v = parse_version(rel["num"])
        if v is None or v[3] == 0 or rel.get("yanked") or not (locked < v < caret_upper(locked)):
            continue
        hits = [satisfies(v, r) for r in patched]
        if True not in hits:
            # A range this parser does not know may still admit v.
            unparsed |= None in hits
            continue
        published = datetime.fromisoformat(rel["created_at"].replace("Z", "+00:00"))
        if newest is None or v > newest[0]:
            newest = (v, rel["num"], published)
        if now - published >= MIN_AGE and (best is None or v > best[0]):
            best = (v, rel["num"], published)
    if not best:
        if unparsed:
            warn(f"cannot parse the patched range {patched} of {aid}, so it is not fully checked for a takeable fix.")
        return
    msg = (f"FIX TAKEABLE for accepted Rust advisory {aid}: {crate} {best[1]} is patched, "
           f"semver-compatible with the locked {locked_text}, and {(now - best[2]).days} days old.")
    if newest[0] > best[0]:
        msg += f" A newer {newest[1]} is {(now - newest[2]).days} days old: check the update-deps margin for a hotfix line."
    warn(msg + " A manifest pin may need to move first; follow the entry's REMOVE WHEN.")


def main():
    accepted = sorted(set(sys.argv[2:]))
    try:
        with open(sys.argv[1]) as f:
            audit = json.load(f)
        findings = audit["vulnerabilities"]["list"]
    except Exception as e:
        warn(f"cannot read the cargo audit JSON, so accepted Rust advisories are not checked: {e}")
        return
    now = datetime.fromisoformat(os.environ["LF_NOW"]) if "LF_NOW" in os.environ else datetime.now(timezone.utc)

    # A warning (unmaintained, unsound, yanked) can carry an advisory and a patched range too.
    for group in (audit.get("warnings") or {}).values():
        findings += [w for w in group if w.get("advisory")]
    reported = {item["advisory"]["id"] for item in findings}
    for aid in accepted:
        if aid not in reported:
            warn(f"STALE accepted Rust advisory {aid}: cargo audit no longer reports it. "
                 "Remove it from accepted_rust_advisories() in dev/check-rust-advisories.sh.")

    cache = {}
    for item in findings:
        aid, crate = item["advisory"]["id"], item["package"]["name"]
        if aid not in accepted or not (item.get("versions") or {}).get("patched"):
            continue
        if crate not in cache:
            try:
                cache[crate] = releases(crate)
            except Exception as e:
                cache[crate] = e
        if isinstance(cache[crate], Exception):
            warn(f"cannot read crates.io for {crate}, so {aid} is not checked for a takeable fix: {cache[crate]}")
        else:
            takeable(aid, item, cache[crate], now)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # The gate after this must still run.
        warn(f"the Rust advisory report failed, so accepted advisories are not checked: {e!r}")
