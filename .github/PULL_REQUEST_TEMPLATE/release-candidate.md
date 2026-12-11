<!--
The release candidate: `main` into `prod`. Open the repository's
`compare/prod...main` page, and add `?template=release-candidate.md` to its URL.

Fill every table. Delete a row only after you check that it does not apply. An
empty section reads as "there is nothing here", so write "None." when that is
what you mean.

Enumerate the operations from the branches, never from another pull request's
body:

  git diff --name-status origin/prod..origin/main -- apps/api/cmd/
  git diff origin/prod..origin/main -- apps/api/scheduler/main.go | grep 'os.Args\[1\] =='
  git diff --name-status origin/prod..origin/main -- apps/api/db/migrations/
  git diff --name-status origin/prod..origin/main -- apps/api/pkg/config/ deploy/ .github/
  diff <(git show origin/prod:apps/api/Dockerfile | grep -oE "usr/local/bin/[a-z-]+" | sort -u) \
       <(git show origin/main:apps/api/Dockerfile | grep -oE "usr/local/bin/[a-z-]+" | sort -u)

Leave the coverage block at the end alone. `dev/signoff.sh` fills it in.
-->

## Release candidate: main to prod

This PR merges `main` into `prod`. Check every row before you merge.

### Gate

- [ ] `signoff` green on the head commit.
- [ ] `signoff/e2e` green on the head commit.

A signoff is bound to one commit. `main` advanced with the `#NNN` merge
(`sha`), so any signoff taken before that SHA no longer covers this head.
Re-run `dev/signoff.sh` after the last merge into `main`.

### Operations this release requires

Write "None." when the release ships no operator command. "No stack stop" is
not the same answer as "nothing to run".

| Order | Command | PR | Precondition | Stack |
|---|---|---|---|---|
| 1 |  |  |  | up |

Say why the order is what it is, when there is more than one command.

### Manual preflight

Everything below happens before you merge. `Stack` is `up` unless the action
needs the services stopped, and then it is **OFFLINE**.

| # | Action | Stack | Done |
|---|---|---|---|
| 1 | Back up the production database, then restore it into a throwaway server. A dump nobody restored is not a backup. | up | [ ] |
| 2 | Confirm the box before any write. `gateway_chain_id` 8453 is production and 84532 is test. The hostnames say the opposite. | up | [ ] |
| 3 | Confirm production holds a migration ledger, when this release adds a numbered migration. Without one `cmd/migrate` refuses and the deploy rolls back. | up | [ ] |
| 4 | Set every variable and secret the release adds. Check whether the workflow reads `vars.` or `secrets.`, because the two do not substitute for each other. | up | [ ] |
| 5 | Run the release's operator commands on test, and keep their output files. | up | [ ] |
| 6 | Read what the test run does not prove, and write it below. | up | [ ] |

### Manual postflight

Everything below happens after the deploy. Mark an action **OFFLINE** when it
needs the services stopped, and say which services and for how long.

| # | Action | Stack | Done |
|---|---|---|---|
| 1 | Confirm the deploy: every numbered migration is in `schema_migrations`, every new index is present and `indisvalid`, every new column exists, and `/healthz` answers 200. | up | [ ] |
| 2 | Run each operator command from the table above, in order. Preview, review, `--apply`, then preview again. | up | [ ] |
| 3 | Keep every JSON Lines file with the deployment record. | up | [ ] |
| 4 | Smoke the paths this release touches. | up | [ ] |

A repair that rewrites rows a running service also writes is **OFFLINE** work:
stop that service, run it, start it again. Say so here rather than finding out
during the run.

### Schema changes on prod merge

`cmd/migrate` finishes before the API and the scheduler start. Both declare
`depends_on: migrate: condition: service_completed_successfully` in
`deploy/prod/compose.yaml`, so neither serves a request against the old schema.

State each change, whether AutoMigrate or a numbered file makes it, what it
locks, and for how long at production's measured row count.

### Changes and tests

| PR | Change | Test before merge |
|----|--------|-------------------|
|  |  |  |

### Not in this release

Pull requests that stay open against `main` and do not ship here.

### What this release deploys

Which images rebuild, and which paths trigger them. Name any new binary or
subcommand the image carries.

### Read before merging

Anything a reader must know that the tables above do not carry. Measured
numbers belong here, with the environment they were measured on.

<!-- coverage:start -->
### Coverage

Not measured yet — run `dev/signoff.sh`, which replaces this block with the
numbers from the commit being reviewed.
<!-- coverage:end -->
