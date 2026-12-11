# Authorization message

This specification defines the signed bytes for Solana create and join vouchers.
It does not define settlement leaves or economic entitlement.

## Encoding rules

Each message is one fixed-width byte string.
Numbers use unsigned big-endian encoding.
Public keys use their raw 32-byte representation.
Timestamps are unsigned Unix seconds.
No field uses a length prefix.
No field is optional.

The 32-byte authorization tag is the UTF-8 text below followed by five zero bytes:

```text
league.fun/authorization/v4
```

The tag and the encoding version byte are protocol constants.
The program, the backend signer, and the test helpers share them byte for byte.
Version 4 drops the allocation, refund-protocol, and application-identity fields of version 3.
The new tag and version byte make a version 3 signature fail to verify.

| Operation | Value |
|---|---:|
| Create league | `0x01` |
| Join league | `0x02` |

Every message starts with this 236-byte common prefix:

| Offset | Size | Field |
|---:|---:|---|
| 0 | 32 | Authorization tag |
| 32 | 1 | Encoding version, `0x04` |
| 33 | 1 | Operation |
| 34 | 32 | Immutable deployment domain |
| 66 | 32 | Program public key |
| 98 | 32 | Configuration Program Derived Address |
| 130 | 32 | Wallet public key |
| 162 | 32 | Payment mint public key |
| 194 | 8 | Expiry timestamp |
| 202 | 32 | Referrer beneficiary public key |
| 234 | 2 | Referral share in basis points |

A create requires an all-zero referrer and a zero referral share, because a create pays no fee.
A join may name a referrer and a share of at most 5,000 basis points of the protocol fee, the cap on Base.
A join with a zero referrer must carry a zero share, and a wallet cannot refer itself.
The program credits the share to the referrer's balance account, which the referrer claims (docs/DECISIONS.md 2026-09-23 #10).

The deployment domain commits to the network genesis hash, program, and configuration.
Deployment tooling must verify that domain before it initializes the configuration.
The explicit program and configuration fields make each voucher auditable without domain preimage data.

## Create league

The create message is 276 bytes.
It appends these fields to the common prefix:

| Offset | Size | Field |
|---:|---:|---|
| 236 | 16 | League UUID bytes |
| 252 | 8 | Entry fee in payment-token atomic units |
| 260 | 8 | Initial treasury seed in payment-token atomic units |
| 268 | 8 | Settlement eligibility timestamp |

The program derives the league address from `league`, the configuration address, and the UUID.
It checks every signed field against the instruction and account values.
Creation transfers the signed initial seed from the configuration treasury.
The program stores the entry fee and settlement eligibility timestamp in `League`.
The league address is the replay guard.
A second create with the same UUID fails because the league account exists.

## Join league

The join message is 276 bytes.
It appends these fields to the common prefix:

| Offset | Size | Field |
|---:|---:|---|
| 236 | 32 | `League` Program Derived Address |
| 268 | 8 | Exact entry payment in payment-token atomic units |

The entry payment must equal the league's immutable entry fee.
The wallet signs the transaction and authorizes the checked token transfer.
The program keeps no participant account, so it does not enforce one entry per wallet.

## Ed25519 instruction contract

The transaction instruction immediately before create or join must invoke the native Ed25519 program.
It must contain exactly one signature.
Its public key must equal the configuration voucher signer.
Its message must equal the bytes reconstructed by the League.fun program.

All signature, public-key, and message instruction indices must use `u16::MAX`.
This value requires every offset to reference the Ed25519 instruction's own data.
The program rejects malformed ranges, extra signatures, other verification programs, and cross-program invocation.

The program keeps no voucher nonce (docs/DECISIONS.md 2026-09-23 #9).
The signer issues one join voucher per league and wallet, and caps each voucher at 10 minutes.
Until it expires, a join voucher can run again and adds a second paid entry.
A replay only makes the same wallet pay again.
The server ranks the wallet once, and a refund list repays each entry.

## Test vectors

The Rust unit test `authorization_messages_have_literal_tags_lengths_and_hashes` in
`programs/leaguefun-solana/src/lib.rs` pins the Keccak-256 hash of one create and
one join message.
