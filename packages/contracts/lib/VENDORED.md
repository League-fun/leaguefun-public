# Vendored dependencies

Dependencies are vendored (checked in) rather than fetched with git submodules or npm.
Do not "upgrade" them casually — the OpenZeppelin version is part of the deployed
mainnet bytecode's provenance.

## OpenZeppelin

| Package | Version | Source |
| --- | --- | --- |
| `lib/openzeppelin-contracts` | `@openzeppelin/contracts` **5.4.0** | npm tarball `contracts-5.4.0.tgz` |
| `lib/openzeppelin-contracts-upgradeable` | `@openzeppelin/contracts-upgradeable` **5.4.0** | npm tarball `contracts-upgradeable-5.4.0.tgz` |

Exactly the versions pinned by `leaguefun-web3/package-lock.json` (the Hardhat repo the
deployed Gateway was compiled from). Tarball integrity was verified against the lockfile
before extraction:

- `@openzeppelin/contracts@5.4.0`
  `sha512-eCYgWnLg6WO+X52I16TZt8uEjbtdkgLC0SUX/xnAksjjrQI4Xfn4iBRoI5j55dmlOhDv1Y7BoR3cU7e3WWhC6A==`
- `@openzeppelin/contracts-upgradeable@5.4.0`
  `sha512-STJKyDzUcYuB35Zub1JpWW58JxvrFFVgQ+Ykdr8A9PGXgtq/obF5uoh07k2XmFyPxfnZdPdBdhkJ/n2YxJ87HQ==`

## forge-std

| Package | Version |
| --- | --- |
| `lib/forge-std` | **v1.9.4** (`src/` only) |

Test/tooling dependency only — never imported by anything under `src/`.
