#!/usr/bin/env python3
"""Render this commit's coverage as the markdown block that goes in the PR body.

    dev/coverage-report.py             # print the block
    dev/coverage-report.py --write-pr  # splice it into this branch's PR body
    dev/coverage-report.py --check     # self-test the parsing rules

THE RULE (owner, 2026-08-20): every pull request body carries current coverage
numbers. `dev/signoff.sh` is what puts them there, which is what makes the rule
hold without anybody remembering it: no PR merges without a signoff, and a
signoff writes this block.

Two design choices are load-bearing:

WHICH PACKAGES ARE LISTED IS DISCOVERED, NOT TYPED. Every workspace package is
found on disk and sorted into gated (it has a `test:cov` script) or not. A new
package therefore appears in the table the day it is created — as a gap if it
has no coverage gate — instead of being silently missing from a report that
looks complete. A hand-written list is how a report starts overclaiming.

AN ABSENT SUMMARY IS NEVER A ZERO AND NEVER A SILENT PASS. `coverage/` is
deleted before the gate runs (dev/ci-local.sh), so a summary that is present was
written by THIS run. One that is missing means the gate did not run — a
docs-only PR skips it by design — and the block says exactly that rather than
reporting stale figures from whenever coverage last happened to be run.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent

START = "<!-- coverage:start -->"
END = "<!-- coverage:end -->"

# The four axes, in the order vitest's own text reporter prints them.
AXES = ("statements", "branches", "functions", "lines")

# Why a workspace has no coverage gate. Absent from here means "nobody has said
# why", which the block reports as an unexplained gap rather than hiding.
UNGATED_REASONS = {
    "packages/tokens": "generated token definitions, no tests",
    "apps/docs": "static Markdown content and VitePress config, no application logic to test",
    "packages/solana": "compiled-program runtime tests; SBF execution coverage is not measured, and host-only coverage is not equivalent",
}

# Where a package's floors live when it is not a vitest package. Both scripts
# declare them as `MIN_<AXIS>="${MIN_<AXIS>:-N}"`, which is the shape parsed
# below — the floor is read from the file that ENFORCES it, so the table and
# the gate cannot disagree.
FLOOR_SCRIPTS = ("scripts/coverage.sh", "scripts/check-coverage.sh")


def workspace_packages() -> list[Path]:
    """Every directory with a package.json under apps/ and packages/."""
    found = [
        manifest.parent
        for group in ("apps", "packages")
        for manifest in sorted((REPO / group).glob("*/package.json"))
    ]
    if not found:
        sys.exit("coverage-report: no workspace packages found — is this the repo root?")
    return found


def has_coverage_gate(pkg: Path) -> bool:
    manifest = json.loads((pkg / "package.json").read_text())
    return "test:cov" in manifest.get("scripts", {})


def thresholds(pkg: Path) -> dict[str, float]:
    """The floors, read out of the package's own vitest config.

    Read as TEXT, the way `pkg/gateway/constants_conformance_test.go` reads
    Gateway.sol: the config is the one place vitest itself looks, so parsing it
    keeps the report and the gate on a single source. Importing it instead would
    mean loading a TypeScript vite config from Python.

    A package that gates coverage and whose floors cannot be read is a HARD
    FAILURE, not a blank row. A silent no-match here would publish a table with
    the comparison quietly missing from it — the failure mode this whole file
    exists to avoid.
    """
    for name in ("vitest.config.ts", "vite.config.ts"):
        config = pkg / name
        if not config.exists():
            continue
        text = config.read_text()
        if "thresholds" not in text:
            continue
        floors = {}
        for axis in AXES:
            match = re.search(rf"^\s*{axis}:\s*([0-9.]+),", text, re.MULTILINE)
            if match:
                floors[axis] = float(match.group(1))
        missing = [axis for axis in AXES if axis not in floors]
        if missing:
            sys.exit(
                f"coverage-report: {rel(pkg)}/{name} declares thresholds but no floor for "
                f"{', '.join(missing)}. Fix the config or this report is not comparing anything."
            )
        return floors

    # Not a vitest package. Go and Solidity enforce their own floors in shell,
    # and a PARTIAL set is legitimate there: Go measures statements and nothing
    # else, so demanding four floors would mean inventing three.
    for name in FLOOR_SCRIPTS:
        script = pkg / name
        if not script.exists():
            continue
        text = script.read_text()
        floors = {}
        for axis in AXES:
            # `functions` is spelled MIN_FUNCS in the contracts gate, which is
            # also what forge's own column is called.
            for spelling in (axis, "funcs" if axis == "functions" else axis):
                match = re.search(
                    rf'^MIN_{spelling.upper()}="\$\{{MIN_{spelling.upper()}:-([0-9.]+)\}}"',
                    text,
                    re.MULTILINE,
                )
                if match:
                    floors[axis] = float(match.group(1))
                    break
        if not floors:
            sys.exit(
                f"coverage-report: {rel(pkg)}/{name} declares no MIN_<AXIS> floor. "
                f"A gate with no floor passes at any number."
            )
        return floors

    sys.exit(
        f"coverage-report: {rel(pkg)} has a `test:cov` script but no floors — neither "
        f"vitest `thresholds` nor a MIN_<AXIS> line in {' or '.join(FLOOR_SCRIPTS)}. "
        f"A gate with no floor passes at any number."
    )


def summary(pkg: Path) -> dict[str, dict] | None:
    """This run's measured totals, or None when the gate did not run."""
    path = pkg / "coverage" / "coverage-summary.json"
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text())["total"]
    except (json.JSONDecodeError, KeyError) as err:
        sys.exit(f"coverage-report: {rel(path)} is unreadable ({err}). Re-run `pnpm test:cov`.")


def rel(path: Path) -> str:
    return str(path.relative_to(REPO))


def cell(measured: dict | None, floor: float | None, axis: str) -> str:
    # An axis the language does not measure at all — Go has only statements.
    # "n/a" rather than a dash, which here means "this run did not measure it",
    # and never 0, which would read as a catastrophic regression.
    if floor is None and (measured is None or axis not in measured):
        return "n/a"
    suffix = "" if floor is None else f" <sub>≥{floor:g}</sub>"
    if measured is None:
        return f"—{suffix}"
    if axis not in measured:
        return f"n/a{suffix}"
    pct = measured[axis]["pct"]
    # Below the floor is unreachable through a green signoff — `pnpm test:cov`
    # fails first. It is reachable by running this by hand, and a report that
    # showed a red number as though it were fine would be worse than no report.
    mark = "" if floor is None or pct >= floor else " :x:"
    return f"{pct:.2f}%{suffix}{mark}"


def render() -> str:
    gated: list[tuple[Path, dict[str, float], dict | None]] = []
    ungated: list[Path] = []
    for pkg in workspace_packages():
        if has_coverage_gate(pkg):
            gated.append((pkg, thresholds(pkg), summary(pkg)))
        else:
            ungated.append(pkg)

    sha = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"],
        cwd=REPO, capture_output=True, text=True, check=True,
    ).stdout.strip()

    measured = [pkg for pkg, _, total in gated if total is not None]

    lines = [START, "### Coverage", ""]
    if not measured:
        # States the FACT (no summaries) and the usual reason, without asserting
        # a cause it cannot observe: from here, "the gate was skipped because
        # nothing changed" and "the gate ran and wrote nothing" look identical.
        lines.append(
            f"**Not measured on `{sha}`** — this run produced no coverage summaries. "
            "`dev/ci-local.sh` skips the coverage gate when nothing under the TypeScript "
            "packages changed vs `main`, which is the usual reason. The floors below are "
            "what this branch still has to clear."
        )
    elif len(measured) < len(gated):
        # Not a normal state: `pnpm test:cov` runs every gated package. A subset
        # means somebody ran one package by hand, or turbo replayed a cache hit
        # without restoring `coverage/` (turbo.json declares it as an output so
        # that cannot happen quietly). Say so rather than letting the dashes
        # read as "this package has no tests".
        lines.append(
            f"**Partial — {len(measured)} of {len(gated)} packages measured on `{sha}`.** "
            "A dash means that package's coverage did not run in this pass, not that it is "
            "uncovered. Re-run `pnpm test:cov` from the repo root for the full set."
        )
    else:
        lines.append(f"Measured on `{sha}` by `dev/signoff.sh`.")
    lines += [
        "",
        "| Package | Statements | Branches | Functions | Lines |",
        "|---|---|---|---|---|",
    ]
    for pkg, floors, total in gated:
        cells = " | ".join(cell(total, floors.get(axis), axis) for axis in AXES)
        lines.append(f"| `{rel(pkg)}` | {cells} |")
    lines += [
        "",
        "<sub>≥N is the floor that package's own gate enforces — vitest `thresholds` for the "
        "TypeScript packages, `MIN_<AXIS>` in the coverage script for Go and Solidity. "
        "`pnpm test:cov` fails below it, so these numbers cannot be green here and red in the "
        "gate. Untested files are counted.</sub>",
        "",
                # No test count here on purpose: a typed one goes stale the first time
                # a test is added, and the point of the sentence is that go test
                # cannot SEE them, which is true at any count.
        "<sub>**n/a** is an axis the language does not measure: Go reports statement coverage "
        "and nothing else. `apps/api`'s figure also counts `go test` ONLY — the end-to-end "
        "suite drives a compiled binary over HTTP, which `go test -coverprofile` cannot see, so "
        "it understates what is actually exercised.</sub>",
        "",
        "**No coverage gate:**",
        "",
    ]
    for pkg in ungated:
        reason = UNGATED_REASONS.get(
            rel(pkg), "**unexplained** — add a reason to `dev/coverage-report.py`"
        )
        lines.append(f"- `{rel(pkg)}` — {reason}")
    lines += [
        "",
        f"<sub>Written by `dev/coverage-report.py`. Edit between the markers and the next "
        f"signoff overwrites it.</sub>",
        END,
    ]
    return "\n".join(lines)


def splice(body: str, block: str) -> str:
    """Replace the marked block, or append it to a body that has no markers.

    Idempotent on an unchanged commit: the block carries no timestamp, so
    re-running on the same numbers produces byte-identical text and the PR edit
    is a no-op rather than a notification.
    """
    if START in body and END in body:
        head, _, rest = body.partition(START)
        _, _, tail = rest.partition(END)
        return head + block + tail
    separator = "\n\n" if body.strip() else ""
    return body.rstrip() + separator + block + "\n"


def self_test() -> None:
    """The parsing rules, pinned. Run by dev/ci-local.sh.

    Small on purpose: what is worth pinning is the handful of decisions that
    could go wrong QUIETLY — a missing summary rendering as 0%, a splice that
    duplicates the block, a below-floor number rendering as though it passed.
    """
    total = {axis: {"pct": 91.87} for axis in AXES}
    assert cell(total, 89, "statements") == "91.87% <sub>≥89</sub>", cell(total, 89, "statements")
    assert cell(total, 95, "statements").endswith(":x:"), "below the floor must be marked"
    # An absent summary is a dash. Never a zero: "0%" reads as a catastrophic
    # regression, and "not measured" is the truth.
    assert cell(None, 90, "lines") == "— <sub>≥90</sub>"

    body = "Some prose.\n"
    once = splice(body, "BLOCK")
    assert once == "Some prose.\n\nBLOCK\n", repr(once)
    # Appending to a body that already carries markers must REPLACE, or every
    # signoff grows the body by one more table.
    marked = f"before\n{START}\nold\n{END}\nafter"
    assert splice(marked, f"{START}\nnew\n{END}") == f"before\n{START}\nnew\n{END}\nafter"
    assert splice(splice(marked, f"{START}\nnew\n{END}"), f"{START}\nnew\n{END}") == splice(
        marked, f"{START}\nnew\n{END}"
    ), "splice must be idempotent"
    assert splice("", "BLOCK") == "BLOCK\n"

    # Every gated package must have readable floors, and every ungated one a
    # stated reason. This is the check that catches a new package the day it
    # lands rather than the day somebody reads the table closely.
    for pkg in workspace_packages():
        if has_coverage_gate(pkg):
            thresholds(pkg)
        elif rel(pkg) not in UNGATED_REASONS:
            sys.exit(
                f"coverage-report: {rel(pkg)} has no coverage gate and no stated reason. "
                f"Add one to UNGATED_REASONS in dev/coverage-report.py, or give it a "
                f"`test:cov` script."
            )
    print("coverage-report: self-test ok")


def write_pr() -> None:
    """Put the block in this branch's pull request body.

    Never an error when there is no PR yet: `dev/signoff.sh` runs before the PR
    exists as often as after it, and failing there would make the signoff itself
    depend on the order somebody happened to do things in. The block is printed
    instead, ready for `gh pr create`.
    """
    block = render()
    view = subprocess.run(
        ["gh", "pr", "view", "--json", "number,body"],
        cwd=REPO, capture_output=True, text=True,
    )
    if view.returncode != 0:
        print(
            "coverage-report: no pull request for this branch yet — here is the block to "
            "open it with (or re-run this after `gh pr create`):\n",
            file=sys.stderr,
        )
        print(block)
        return

    pr = json.loads(view.stdout)
    updated = splice(pr["body"] or "", block)
    if updated == pr["body"]:
        print(f"coverage-report: PR #{pr['number']} already carries these numbers.")
        return

    edit = subprocess.run(
        ["gh", "pr", "edit", str(pr["number"]), "--body-file", "-"],
        cwd=REPO, input=updated, capture_output=True, text=True,
    )
    if edit.returncode != 0:
        # Not fatal to a signoff: the verification passed, and a body that could
        # not be edited is a reporting problem, not a green-ness problem.
        print(f"coverage-report: could not edit PR #{pr['number']}:\n{edit.stderr}", file=sys.stderr)
        return
    print(f"coverage-report: wrote coverage into PR #{pr['number']}.")


if __name__ == "__main__":
    if "--check" in sys.argv[1:]:
        self_test()
    elif "--write-pr" in sys.argv[1:]:
        write_pr()
    else:
        print(render())
