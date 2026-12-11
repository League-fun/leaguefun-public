# Re-mirror referral accruals

`ReferralAccrued` identifies a referee by the wallet used for one league
application. That wallet can differ from `users.wallet_address`. The scheduler
now resolves the confirmed league participant first. It checks the matching
pending participant second, which covers event delivery before `PlayerApplied`.
It derives the referrer from the referee's immutable referral relationship.

The `remirror-referral-credits` scheduler subcommand repairs historical events.
It runs before the scheduler starts live chain synchronization. It scans only
the inclusive block range supplied by the operator. Preview is the default.

The command reports one JSON object per canonical event:

| Status | Meaning | Apply behavior |
| --- | --- | --- |
| `processed_correct` | The marker and exact credit exist. | No change. |
| `unprocessed_repairable` | Neither marker nor credit exists. | The normal handler writes both. |
| `repaired` | Apply wrote and verified the marker and exact credit. | Complete. |
| `processed_wrong` | A marker exists without the exact credit. | Refused. |
| `unprocessed_existing` | A credit exists without the marker. | Refused. |
| `unresolved` | League or participant identity is unavailable. | Refused. |
| `inspection_error` | Chain or database inspection failed. | Refused. |

The exact credit comparison includes the league, both users, chain amount,
gross fee, and split. The referral repository writes the credit and pending
earnings in one database transaction. The event marker shares that transaction.

## Deployment

Deploy this scheduler before applying the duplicate-wallet repair from issue
272. The new handler no longer uses the referee's mutable profile wallet.

Choose an exact block range that contains the missing events. The end block
must be below the configured confirmation boundary.

Find the running scheduler image:

```sh
cd /root/leaguefun
img=$(docker ps --filter label=com.docker.compose.project=leaguefun \
                --filter label=com.docker.compose.service=scheduler \
                --format '{{.Image}}' | head -1)
```

Preview the range and save the JSON Lines output:

```sh
LF_API_IMAGE="$img" docker compose run --rm --no-deps -T scheduler \
  /usr/local/bin/scheduler remirror-referral-credits \
  --from-block <first-block> --to-block <last-block> \
  > referral-remirror-preview.jsonl
```

Review every event. Resolve any unsafe status before applying. The command
returns nonzero when it finds an unsafe event or an inspection failure.

Apply only when every missing event is `unprocessed_repairable`:

```sh
LF_API_IMAGE="$img" docker compose run --rm --no-deps -T scheduler \
  /usr/local/bin/scheduler remirror-referral-credits \
  --from-block <first-block> --to-block <last-block> --apply \
  > referral-remirror-apply.jsonl
```

Run preview again. Every repaired event must now be `processed_correct`.
Compare the repaired credit total with the canonical event total. The command
also stores each event's exact gross fee, so no separate fee backfill is needed.

No production record changes without `--apply`.

## Accruals that a claim already paid

A claim pays the whole claimable amount on chain. The mirror reduces pending by
at most the pending amount it holds, and never below 0. A replay of an accrual
that a claim already paid therefore adds pending money that the chain does not
owe (`docs/DECISIONS.md`, 2026-11-17).

Before you apply a range, compare the referrer's `referralClaimable` on chain
with the pending amount the apply will give. Do not apply when the result is
above the chain. The scheduler's referral mirror check reports the gap on its
second run after such an apply.

## Refused states

Do not delete event markers or credits to force a replay. A processed wrong
event can already have changed pending earnings. Replaying it can double-credit
the referrer. Design a transactional correction after inspecting that row.

## Retirement

Remove this subcommand after test and production repairs pass their final
preview. Keep the saved output with each deployment record.
