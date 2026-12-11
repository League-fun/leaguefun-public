# Licensing

Status: applied 2026-08-18.

## The license

All first-party code in this repository is under the **Business Source License
1.1** (BSL 1.1), the license written by MariaDB.

| Parameter | Value |
|---|---|
| Licensor | DeDraft |
| Change Date | **2029-08-18** (three years from 2026-08-18) |
| Change License | MIT |
| Additional Use Grant | None |

What that means in plain terms:

- Anyone may read, copy, modify, and redistribute the code.
- Anyone may use it for **non-production** purposes: development, testing,
  research, audits.
- **Production use is not granted.** The Additional Use Grant is "None", so
  running this software to serve real users requires a commercial license from
  the Licensor.
- On **2029-08-18** the code converts automatically to **MIT** and becomes fully
  open source. That conversion is irreversible and applies to every version
  published under this license.

The Change Date applies per version. A version published later still converts on
the date written in the LICENSE file shipped with it.

## Scope

The root `LICENSE` covers every first-party package:

| Package | Covered |
|---|---|
| `apps/web` | yes |
| `apps/admin` | yes |
| `apps/api` | yes |
| `packages/contracts` | yes — but read the caveat below |
| `packages/core`, `packages/ui`, `packages/tokens` | yes |
| `dev/`, `docs/` | yes |

## Third-party code keeps its own license

We cannot relicense code we did not write. Vendored dependencies stay under
their original terms, and their license files must ship with them:

| Vendored | Version | License |
|---|---|---|
| `packages/contracts/lib/openzeppelin-contracts` | 5.4.0 | MIT |
| `packages/contracts/lib/openzeppelin-contracts-upgradeable` | 5.4.0 | MIT |
| `packages/contracts/lib/forge-std` | 1.9.4 | MIT / Apache-2.0 |

MIT requires the copyright notice to travel with redistributed copies. For
OpenZeppelin that notice is the `SPDX-License-Identifier: MIT` header on every
source file — the published npm tarballs ship no standalone `LICENSE` file, by
design. Those headers are intact in the vendored copies and must never be
edited. `packages/contracts/THIRD-PARTY-NOTICES.md` records the full detail.

npm and Go dependencies are not vendored. They stay under their own licenses and
are not affected by this repository's license.

## Caveat: the smart contracts were already published under MIT

**Decided: the contracts ship under BSL 1.1 like everything else.** The section
below records what that does and does not change, because part of it cannot be
undone by editing this repository.

The Gateway contract is deployed on Base mainnet and its source is **verified
and public on Basescan** under an `SPDX-License-Identifier: MIT` header. MIT is
irrevocable. Everyone who already received that version holds MIT rights to it
permanently, no matter what this repository says now.

So, concretely:

- The **already-deployed** contract version stays MIT for everyone, forever.
- **Future** contract versions can ship under BSL 1.1, which is what this
  repository now does.
- The result is a split history: old versions MIT, new versions BSL. That is
  legal and unambiguous, but integrators reading Basescan will see MIT on the
  live contract and BSL in the repository.

Two further practical notes:

1. Deployed **bytecode is public regardless of license**. A license restricts
   copying the source and creating derivative works; it does not hide the
   contract or prevent anyone from interacting with it.
2. Permissive licensing on contracts is the norm in this space, because
   integrators and auditors expect to read and reuse the code of a contract that
   custodies their funds. Restricting it is a real, defensible choice — it is
   just a choice with a trust cost attached.

Practical consequence to remember when publishing a new version: re-verifying
an upgraded implementation on Basescan will show `BUSL-1.1` in the source
header, while the older verified implementation still shows `MIT`. Both are
correct. Do not "fix" the old one — it cannot be changed, and the split is the
accurate history.

## Adding a new package

Every new package inherits the root `LICENSE`. Set `"license": "BUSL-1.1"` in
its `package.json` (or the equivalent manifest field) so tooling reports it
correctly.
