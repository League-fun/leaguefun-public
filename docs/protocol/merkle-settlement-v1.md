# Merkle settlement version 1

This document defines how a Merkle league pays prizes and refunds on both
chains. It is the design that DECISIONS 2026-09-23 #17 and #18 approved.

## Trust model

The server is trusted to build each list. It already computes the scores, so
it already decides who wins. The chain enforces one rule: a league never pays
more than it holds.

## Lifecycle

1. **Create.** A voucher opens the league and fixes `settlementEligibleAt`.
   The treasury seed, if any, moves into the league pool.
2. **Join.** A voucher admits a wallet once, until `settlementEligibleAt`.
   The chain splits the 5% protocol fee and the referral share, and adds the
   rest to the pool. The join event records the wallet and its refundable
   amount. A join at or after `settlementEligibleAt` fails with
   `LeagueNotJoinable` on both chains. The chain reads the time stored at
   create, not a field of the join voucher.
3. **Sponsor.** Anyone adds to the pool until `settlementEligibleAt`. The
   sponsorship event records the sponsor and the amount.
4. **Publish.** The settlement authority stores one root and one total:
   - the prize list, after `settlementEligibleAt`, which completes the league;
   - the refund list, after cancellation.

   The publish names its kind. The chain refuses a prize list for a cancelled
   league and a refund list for an open one, so a list built before a cancel
   cannot become the refund list.

   The total must not exceed the pool. The rest of the pool goes to excess:
   rounding dust, or the treasury seed of a cancelled league. An empty list
   (zero root, zero total) is valid and releases the whole pool.
5. **Claim.** Anyone submits a leaf and its proof. The chain pays the account
   in the leaf, marks the leaf index in a bitmap, and never pays more than the
   published total.

A cancellation moves no tokens. The pool stays escrowed until the refund list
is published.

The admin or the maintainer can cancel a league while it is open: `Active`
on Base, `Open` on Solana. This includes the time after `settlementEligibleAt`
until the prize list is published, because only a publish completes a league.
Cancellation also works while the chain is paused.

### Tokens sent directly to a league

Only the entry points above change a league's pool. A token transfer outside
them does not:

- **Base.** Every league shares the Gateway balance. A direct transfer to the
  Gateway is excess. ADMIN can recover it with `rescueTokens`, and a treasury
  seed can use it.
- **Solana.** Each league has its own vault. A direct transfer to a league
  vault cannot be recovered. A publish moves only `league.pool - total` to the
  treasury, and claims pay only from the published total, so the extra tokens
  stay in the vault.

## Tree

The tree is the OpenZeppelin standard Merkle tree.

- Leaf: `keccak256(bytes.concat(keccak256(abi.encode(uint256 index, address account, uint256 amount))))`.
  On Solana the account is the wallet's 32-byte public key, encoded as
  `bytes32`.
- Node: `keccak256` of the two children, smaller first.
- The index is the leaf's position in the list, from 0. It keys the claim
  bitmap, so one leaf is paid once.

The root is stored per league, so a proof for one league does not verify in
another. Verification does not depend on the tree's shape, so the server can
use any layout that pairs nodes this way.

### Shared vector

The program's `merkle` unit test and the server's tree builder check this
vector. The accounts are `bytes32` values of one repeated byte.

| Leaf | Index | Account | Amount | Hash |
| --- | --- | --- | --- | --- |
| 0 | 0 | `0x11…11` | 100 | `0xb617547bd05654fbc4a3103475b19fd1c56af167254b4fcfd3bb3fbe83b926da` |
| 1 | 1 | `0x22…22` | 200 | `0x46a3abda8496464dba00f58ce9b3465c2f7a212ecdaf6cdc3704208b7b10bdff` |
| 2 | 2 | `0x33…33` | 300 | `0x98285e9e05c80b6cf81d4d7d16c0ba6e0c516d0771cc8675a0cf8cf2054944b0` |

The tree `node(node(leaf 0, leaf 1), leaf 2)` has the root
`0xc1b750e8fd7c63916a7ade788282f90178a1676235dc057185b6eb45aa15c7b8`.

## Lists

| List | Built from | Rows |
| --- | --- | --- |
| Prize | Final scores and allocation policy 1 | One row per paid rank |
| Refund | The league's join and sponsorship events, in chain order | One row per positive join or sponsorship |

The server writes each list, prize or refund, as a public JSON file
(`pkg/prizefile`), and the publish event carries the file's `keccak256` as
`listHash`, so anyone can rebuild every proof. Anyone can also rebuild a refund
list from the chain's join and sponsorship events.

A file names its chain key, deployment ID, league UUID, the league's reference
on chain (the Gateway league ID, or the Solana League account), and its kind,
then the root, the total, and the entries in leaf order. Its key is:

```text
settlements/<chain key, ':' as '-'>/<reference on chain>/<league UUID>/<prize|refund>.json
```

The bucket is public at `settlement.prize_files.public_url`, and each item of
`GET /users/self/claims` carries its file's URL as `file_url`.

## Deployment ID

Every deployment, league row, and file names its deployment by one ID:
`lfd1_` and the 64 lowercase hex digits of the deployment domain. The domain
is the `keccak256` of 130 bytes, all integers big-endian:

| Offset | Size | Field |
| ---: | ---: | --- |
| 0 | 32 | `keccak256("league.fun/settlement/deployment-domain/v1")` |
| 32 | 1 | Encoding version, `0x01` |
| 33 | 1 | Family: `0x01` EVM, `0x02` Solana |
| 34 | 32 | Network: the EVM chain ID as `uint256`, or the Solana genesis hash |
| 66 | 32 | The Gateway proxy, left-padded, or the program ID |
| 98 | 32 | Zero on EVM, or the Solana Config account |

A Gateway upgrade keeps the ID; a new proxy, program, Config, or network gets a
new one. `pkg/chainidentity`, the Solana program's Config, and
`fixtures/deployment-identity-v1/vectors.json` agree on it.

## Server

The server keeps each league's list in `settlement_lists` and its leaves in
`settlement_leaves`, keyed by the league. A join voucher expires at `settlementEligibleAt`, and
each chain refuses a join from that time, so
the server builds a prize list only after its chain reader has finished a pass
through a chain time later than that. Each reader keeps that time in memory,
empty at boot, so a restart waits for one full pass on each chain. It writes both rows before it sends
the publish transaction. The publish does not wait for the file. A scheduler
loop rebuilds each list's file from those rows, checks it against the stored
`list_hash`, writes it to the store (a directory, or Cloudflare R2), reads it
back, and sets `settlement_lists.offsite_at`. A failed write is retried on the
next pass. `restore-settlements` rebuilds both tables from the store: it
previews by default, writes only with `--apply`, checks each file against the
root its league published on chain, and never replaces a list the database
holds. It does not restore claim marks; a client reads each leaf's claimed bit
before it claims. The indexer then marks the list published from
`SettlementPublished` and each leaf claimed from `SettlementClaimed`.
`GET /users/self/claims` returns every unclaimed leaf of a published list that
pays one of the caller's wallets, with its proof, one card per chain and
wallet. `GET /users/self/rewards` lists every leaf of a published list that
pays one of the same wallets, claimed or not, with its chain and its kind.

On Base the log indexer reads the events. On Solana an event reader per
deployment reads the program's finalized transactions after the slot stored in
`deployment_cursors`. It takes an event only from a self-invocation of the
program whose first account is the event authority, which only the program can
sign for. A refund list is built from the chain's join and sponsorship events
of the league, read after the chain reports the league cancelled.

## Base

`Gateway.sol` implements it directly: `createLeagueV2`, `applyLeagueV2`,
`sponsorLeague`, `publishSettlement`, and `claimSettlement`.
`claimSettlements` pays many leaves of many leagues in one call, each against
its own league's root; one bad leaf reverts the whole batch. It uses
OpenZeppelin `MerkleProof`. The state is three appended variables from slot
16: `_merkleLiability`, `_merkleLeagues`, and `_settlementClaimed`.
`_merkleLiability` counts published totals not yet claimed, and it is part of
every liability sum.

## Solana

The `leaguefun-solana` program implements the same lifecycle with
`create_league`, `join_league`, `sponsor_league`, `cancel_league`,
`publish_settlement`, and `claim_settlement`. Its `merkle` module verifies the
proof with the keccak syscall.

- `League` keeps `pool`, `root`, `total`, `paid`, `state`, and `settled`. It
  keeps no member list.
- `publish_settlement` moves the remainder of the pool to the Config treasury
  in the same transaction.
- `claim_settlement` pays only a token account that the leaf's wallet owns.
  The claim bitmap is `ClaimPage` accounts of 8,192 indexes each, at
  `["claims", league, page index as u64 little-endian]`. The rent vault pays
  their rent.
- Every event goes through `emit_cpi!`, so the event is an inner instruction
  of the program itself. The server reads events from finalized transactions.
- The rent vault pays account rent; `fund_rent_vault` adds SOL, and the admin
  withdraws above its rent-exempt reserve with `withdraw_rent_vault`. The
  scheduler alerts below `rent_vault_alert_lamports`.

`deanmlittle/svm-merkle-tree` was checked and not used: its repository has no
license file, it depends on Anchor 0.30 and Solana 1.18, and it hashes nodes
in index order, not as sorted pairs.
