# Third-party notices

The contracts in `src/`, `script/`, and `test/` are first-party code under the
Business Source License 1.1 (see the repository root `LICENSE`).

Everything under `lib/` is third-party code, vendored verbatim. It keeps its own
license. This repository's license does not apply to it, and we do not
relicense it.

## OpenZeppelin Contracts 5.4.0

- `lib/openzeppelin-contracts` — package `@openzeppelin/contracts` 5.4.0
- `lib/openzeppelin-contracts-upgradeable` — package
  `@openzeppelin/contracts-upgradeable` 5.4.0
- License: **MIT**
- Source: https://github.com/OpenZeppelin/openzeppelin-contracts

Both were vendored from the published npm tarballs. Those tarballs ship no
standalone `LICENSE` file: OpenZeppelin declares the license through the
`"license": "MIT"` field in `package.json` and through an
`SPDX-License-Identifier: MIT` header on every individual source file. Those
headers are intact in the vendored copies and must stay that way — they are the
license grant that travels with the code.

## forge-std 1.9.4

- `lib/forge-std`
- License: **MIT** or **Apache-2.0**, at your option
- Source: https://github.com/foundry-rs/forge-std
- The upstream `LICENSE-MIT` and `LICENSE-APACHE` files are present in the
  vendored copy.

## Rules for vendoring

1. Never edit a file under `lib/`. Upgrades are a full replacement.
2. Never change or remove an SPDX header in vendored code.
3. Record the exact version and source in `lib/VENDORED.md` and here.
4. The OpenZeppelin version is part of the deployed bytecode's provenance. Do
   not upgrade it casually — see `lib/VENDORED.md`.
