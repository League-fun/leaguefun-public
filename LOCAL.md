# Running League.fun locally

One command starts anvil, the contracts, Postgres, the Go API, the scheduler,
the reporter, the web app, and the admin panel. It needs **no environment
variables**:

```bash
./dev/up.sh
```

It stays in the foreground; `Ctrl-C` tears the whole stack down. This guide is
for someone who has just cloned the repo and wants to actually play with it, and
then contribute.

Every service runs in a container. **Docker is the only TOOLCHAIN you install**
— no Node, no Go, no foundry, no Python, no `nvm`. The toolchain lives in one
image that reads its versions from `.nvmrc`, `package.json` and
`apps/api/go.mod` — the same three files CI reads — so a local run and a CI run
cannot use different compilers.

**On Windows you also need a bash: Git Bash or WSL.** `dev/up.sh` and every
other script in `dev/` are bash (arrays, `set -euo pipefail`), and Docker
Desktop does not ship a shell that runs them. Git for Windows is the smallest
answer — Git Bash, then `./dev/up.sh` as written here.

Do **not** substitute a bare `docker compose -f dev/compose.yaml up` from
PowerShell. It boots, but it skips the database purge that `dev/up.sh` performs
first, and a second boot then serves leagues whose `contract_league_id` points
at a Gateway that was redeployed underneath them — they look joinable and are
not. The purge is the reason the entry point exists.

**Your editor will see empty `node_modules`.** They are named volumes, not
files in the working tree: pnpm's symlink layout and its native binaries
(esbuild, rollup, lightningcss) are platform-specific, so a Windows- or
macOS-installed tree simply cannot execute in a Linux container. Everything in
this repo runs against the volumes and is unaffected — but VS Code / Cursor
IntelliSense reads the disk, so it will not resolve imports until you either run
`pnpm install` on the host as well (purely for the editor; the stack ignores it)
or open the repo in a devcontainer.

For what the project *is*, read [`README.md`](README.md). For where the rebuild
stands, read the open issues. For the rules any change has to satisfy, read
[`CLAUDE.md`](CLAUDE.md).

---

## 1. Prerequisites

Two, and only one of them is a toolchain:

| Tool | Why | Install |
|---|---|---|
| **docker** (running) | every service is a container | [docker.com](https://docs.docker.com/get-docker/) |
| **a bash** | `dev/up.sh` and every script in `dev/` are bash | macOS/Linux: already there. Windows: [Git for Windows](https://git-scm.com/download/win) (Git Bash) or WSL |

**Give Docker memory, not just CPUs — at least 16GB.** On any VM-backed Docker
(Docker Desktop, Colima, OrbStack, Rancher) the memory ceiling is set separately
from the CPU count, and the defaults are well under what this repo's gate needs.
On native Linux there is no VM and the host's own memory applies.

`turbo run test:cov` starts all six packages' vitest suites at once, and each
vitest sizes its own worker pool from the CPU count — so the peak used to scale
with your machine while the ceiling did not, which is why a *better* laptop
failed harder. Both are bounded now (`--concurrency` in the root scripts,
`maxWorkers` in each vitest config), and the measured peak fell from **4.4GiB to
1.3GiB** for identical test results. 8GB is workable again; 16GB is headroom for
the rest of the stack rather than a requirement of the suites.

**The bound costs no wall-clock.** Peak memory and elapsed time are different
axes and a fix for one can hurt the other, so it was measured: two runs each of
`turbo run test:cov --force` on a 10-CPU host with a warm cache, bounded vs the
old unbounded fan-out.

| | run 1 | run 2 |
|---|---|---|
| bounded — `--concurrency=3`, `maxWorkers: 2` | 73.5s | **68.0s** |
| unbounded — turbo default, vitest sizes itself | 72.9s | 69.1s |

Within run-to-run noise in both directions, and the fastest of the four runs is a
bounded one. A flat `2` is therefore the right number rather than a ratio of the
CPU count: it holds the peak flat on any machine and gives up nothing measurable
on a big one.

~~`2` everywhere.~~ **`apps/web` runs `4` since 2026-09-06.** That suite is the
largest in the repo (80 files) and runs twice per signoff (`check`, then
`test:cov`); measured alone in the tools container it took 45s at 2 workers,
23s at 4 and 16s at 8, so 4 is where the next doubling stops paying. The
smaller suites keep 2 — they finish in seconds either way. With the VM at 16GB
the measured peak has the headroom; at 8GB it did not, which is the paragraph
below.

Below it the gate fails at random and the failure never names memory. Measured
2026-08-24 on a 10-CPU / 32GB host with the VM at 8GB: three signoff runs, a
DIFFERENT test failing each time — `apps/web`'s DraftPage, then `packages/core`'s
draft, then a bare `Test timed out in 5000ms` — with `import` phases reaching
984s. None of the three reproduced outside that starvation: every suite passed
when run alone, and one of them is fully synchronous, so no logic of its own can
time it out. At 16GB the same suites ran clean three times and `packages/core`
went from 165s to 5.4s.

That is the whole list. Node, pnpm, Go, foundry (`anvil`/`forge`/`cast`),
Python, `deno`, `gh`, `slither`, `solhint`, `golangci-lint`, `gitleaks` and
`psql` all live inside the image built from `dev/Dockerfile`.

**Versions are read from the repo, never retyped.** The image derives Node from
`.nvmrc`, pnpm from `package.json`'s `packageManager` and Go from
`apps/api/go.mod` — the same files `.github/workflows/ci.yml` reads. The build
*fails* if the Go base image disagrees with `go.mod`. foundry, slither and
golangci-lint have no repo home, so they are pinned to CI's literal values in
the Dockerfile. Check them any time:

```bash
docker compose -f dev/compose.yaml run --rm tools dev/check-pins.sh
```

First boot builds the image and installs dependencies, which takes a while.

### Solana toolchain and migration baseline

The development image includes Rust, Anchor, the Solana validator, and its program compiler.
`dev/solana-toolchain.json` pins their versions, downloaded binary checksums, and source commits.
The image installs compiler components during its build, not during tests or stack startup.
Solana test and stack builds use separate project-scoped target volumes.
A signoff saves the program it built to `dev/.solana-prebuilt.tgz`, keyed by a hash of the Solana sources.
The stack's `solana-deploy` reuses that program when the hash matches, and builds its own when it does not.
The `solana` and `tools` services run with seccomp unconfined: the validator stops at startup when io_uring is blocked.
Only downloaded Cargo registry and Git dependencies share volumes across projects.
The `solana` service keeps its ledger in the stack target volume and exposes RPC 8899 and WebSocket 8900.
Only the human-facing ports override publishes those ports, on loopback.
Program tests use their own ledger and RPC 18999, so they cannot reset the stack ledger or collide with its forwarded RPC.
The validator and `solana-deploy` services do not depend on Base. The
`solana-deploy` one-shot builds the pinned program and deploys it. It verifies
the live loader, code, and authority, and it initializes the local mint and the
program configuration. It records the validated inventory in
`packages/solana/deployments/local.json`. Then
`packages/solana/scripts/prepare-local-stack.ts` funds the rent vault, sets the
PRO price, and creates the fee account. It writes
`packages/solana/deployments/local-stack.json` and a copy of the deployed
interface definition, `local-idl.json`. `configgen` reads `local-stack.json`, so
`config.yaml` names the deployment that is on the validator, not a fixed
address. Changed artifacts or a mismatched ledger fail closed.

To run only the native program, without the application:

```sh
docker compose -f dev/compose.yaml up solana-deploy
```

The ledger and its inventory are a pair. `dev/up.sh` resets both together with
the application database, because anvil also starts empty on every boot.
`dev/up.sh --keep-db` keeps all three. Do not delete one half of the pair to
bypass a mismatch. The program tests use their own ledger and never reset this
deployment.
`dev/check-rust-advisories.sh` checks the committed Rust lockfile against the RustSec advisory database during local and CI verification.
The audit needs network access. An unavailable database fails the check; it does not report a clean result.

The image builds for the host architecture.
On `linux/amd64`, it downloads the pinned Anchor and Agave release binaries.
Anchor and Agave publish no Linux ARM binaries, so on `linux/arm64` the image builds them from the pinned commits.
That first build compiles Agave.
On an 8-CPU Docker VM, the whole image took 37 minutes, and the Solana step took 18 minutes.
A BuildKit cache keeps the toolchains, the downloads and the compiled dependencies for the next rebuild.
Docker prunes that cache when the build cache passes `builder.gc.defaultKeepStorage`, which is 20 GB by default (Docker Desktop: Settings, Docker Engine).
The Solana step's cache alone is several gigabytes, so at 20 GB a rebuild can start cold again.
Some named volumes hold output for one architecture: the Solana target volumes and the `node_modules` volumes.
After the image changes architecture, stop the stack with `docker compose -f dev/compose.yaml down`, then remove those volumes:

```bash
docker volume ls -q | grep -E '^<project>-(solana-target|solana-stack-target|nm-[a-z]+)$' | xargs -r docker volume rm
```

`<project>` is the stack's `LF_STACK_PROJECT`, `leaguefun` in the main clone.
Do not use `down -v` or a name filter: both also remove volumes that other stacks use.
The development image uses Debian Trixie: the pinned Anchor binary requires glibc 2.39 or newer.
The installer checks libc before downloading compilers. This does not change the production API image or PostgreSQL server image.

The default Base deployment uses the candidate contract. It is not the mainnet migration baseline.
`packages/contracts/script/ops/rehearse-base-mainnet-fork.sh` runs the block-pinned fork rehearsal.
The legacy fixture contains the deployed contract before sponsorship. Candidate sponsorship tests run only after its upgrade.

**Playwright's Chromium is in the image too.** On a host it is a ~150MB download
into a machine-wide cache that you have to ask for explicitly (`npx playwright
install chromium`) — the same rule slither follows. Here it is a build step, so
the browser suite has nothing left to install and nothing to forget.

Two things that used to bite people and no longer can:

- **`abigen` bindings.** `apps/api/pkg/gateway/{gateway,erc20}.go` are generated
  from the ABI and gitignored, so a fresh clone has none and `go build` fails
  with `undefined: Gateway`. The `bindings` service generates them on every
  boot, with `abigen` already in the image — nothing is installed at boot time.

---

## 2. What you get

```
web      http://localhost:5173    the player app
admin    http://localhost:5174    the admin panel
docs     http://localhost:5175    docs.league.fun (VitePress, Markdown in apps/docs)
api      http://localhost:8080    REST API (/healthz, /leagues, ...)
sched    http://localhost:8081    scheduler dev API (mock snapshots, matchmaking, ...)
reporter background service       hourly KPI computation and transfer indexing
Discord http://fake-discord:8090  REST fixture on the Compose network
anvil    http://localhost:8545    chain id 31337
solana   http://localhost:8899    independent local validator (WebSocket 8900)
postgres docker container `leaguefun-dev-db` (root/root, trust auth)
```

The development reporter reads `dev/.state/secrets.yaml` through
`REPORTER_SECRETS_PATH`. Its narrow loader ignores every unrelated key.

The `web` service also carries `VITE_DEV_API_TARGET: http://api:8080` — the
same variable the admin service uses for its `/api/*` proxy, but here it is
the dev server itself, not the browser, fetching a league's data to render
that page's link-preview tags. It unlocks per-page Open Graph output:
`curl -s http://localhost:5173/leagues | grep 'og:title'`.

Generated state lives in `dev/.state/` (gitignored): `config.yaml`,
`secrets.yaml`, the dev JWT keypair and the admin bearer token. It is a **bind
mount, not a volume**, on purpose — the end-to-end suite reads the signing key
and the admin bearer straight off your filesystem.

`dev/.state/prize-files` holds each published prize or refund list as a JSON
file. The local Gateway has the Merkle settlement surface, so the scheduler
publishes the list of each Merkle league beside the legacy event sync. For the
local Solana deployment (`solana-local`), the scheduler reads the program's
events from finalized transactions, publishes lists, sends operator cancels, and
creates scheduled leagues. At boot, the API and the scheduler register both
deployments in `chain_deployments`. Every league the scheduler confirms records
its deployment in `deployment_id` and `native_league_reference`. Section 4, "Both
chains", lists the keys and the dual-chain suite.

Service logs are in there too. They include `anvil.log`, `api.log`,
`scheduler.log`, `reporter.log`, `web.log`, and `admin.log`.
`dev/entrypoints/run-logged.sh` writes each service's output to a file and stdout.
Both routes work. `dev/e2e-soak.sh` copies the files for failure reports.
**Read them first when something misbehaves**; `api` and `scheduler` answer most
questions:

```bash
tail -f dev/.state/api.log
tail -f dev/.state/scheduler.log
tail -f dev/.state/reporter.log
```

The same output, live, from Docker:

```bash
docker compose -f dev/compose.yaml logs -f api
docker compose -f dev/compose.yaml logs -f scheduler
docker compose -f dev/compose.yaml logs -f reporter
docker compose -f dev/compose.yaml ps          # what is up, and what is healthy
```

The one-shot boot steps (`bindings`, `deploy`, `configgen`, `deps`, `migrate`,
`adminseed`) run once and exit; their output is in the same place.

```bash
./dev/down.sh            # stop everything, keep the database
./dev/down.sh --purge    # stop everything and drop the database
```

**`dev/up.sh` purges the database every boot**, and that is not tidiness. The
chain is in-memory: anvil restarts empty and the contracts are redeployed, so a
surviving Postgres keeps rows for leagues and joins the new chain has never
heard of. Because anvil is deterministic the Gateway lands at the *same* address
each time, which is what makes the mismatch invisible — the app renders leagues
that cannot be joined instead of failing visibly.

Everything in `dev/.state/` is wiped on every boot for the same reason, and that
part is unconditional: a leftover `config.yaml` or admin TOTP secret describes a
stack that no longer exists. It is all regenerated seconds later anyway.

Boot with `./dev/up.sh --keep-db` to inspect data from a previous run. It keeps
the database and nothing else, and it brings the drift back by definition — use
it to read rows, not to play the game. A volume that PostgreSQL 14 wrote does not
start on the PostgreSQL 18 image: the `db` service exits. Boot once without the
flag to replace it.

**Admin login** is seeded for you: `admin@league.fun` / `password`, with TOTP
already enrolled. 2FA is mandatory by design and there is deliberately no dev
bypass — a dev-only skip is exactly the code path that escapes to production.
So get a valid code on demand:

```bash
./dev/totp.sh          # the code valid right now
./dev/totp.sh --next   # also the next one, and when it starts
```

It needs no python3 on your machine — with none it borrows one from a running
stack container, which takes well under a second. That matters more than it
sounds: a code is only valid for 30 seconds, so the command has to be quick
AND it has to be the one command you already know. On a machine with no bash
at all, skip the middleman:

```powershell
docker exec -w /workspace leaguefun-api-1 dev/totp.sh
```

---

## 3. Environment variables: what is required, what is not

**Nothing is required.** Every variable below is optional and changes what the
stack can do. Set them in your shell before `./dev/up.sh`.

| Variable | Default without it | Set it when |
|---|---|---|
| `LF_COINGECKO_KEY` | The stack serves its **own canned `/coins/markets`** from the scheduler dev API, to the backend. Prices are a fixture: every coin is $1000, and the catalog is 250 coins with ten real ids (`bitcoin`, `ethereum`, `solana`, `cardano`, `ripple`, `polkadot`, `dogecoin`, `litecoin`, `tron`, `stellar`) pinned to the front. The browser has no CoinGecko setting of its own — it reads prices from our API, which reads the table this switch fills. | You want **real market prices**. Setting it opts *out* of the fixture and back onto the live CoinGecko API — whose free tier rate-limits quickly. Leave it unset for anything test-shaped. |
| `LF_PRIVY_APP_ID` | `dev-placeholder`. | You want real browser login — **and only together with the next one.** |
| `LF_PRIVY_VERIFICATION_KEY` | The stack's own self-minted ES256 dev key. | You want real browser login. See below — this is the part that is easy to miss. |

### Real browser login needs *both* Privy variables

`LF_PRIVY_APP_ID` only changes the `aud` claim the API demands. Signature
verification uses **statically configured keys** — `VerifyPrivyAccessToken`
parses the configured key and never fetches Privy's JWKS. So an app id on its
own gets you a matching audience and a *failed signature check*, which presents
confusingly as "Privy logged me in and the API rejects me".

To sign in from the browser for real:

```bash
export LF_PRIVY_APP_ID=your-privy-app-id
export LF_PRIVY_VERIFICATION_KEY=<base64 DER of your app's ES256 public key>
./dev/up.sh
```

That is all — `dev/up.sh` also writes `VITE_PRIVY_APP_ID` into
`apps/web/.env.local` for you. Do **not** hand-edit that file: it is rewritten
from scratch on every boot, so anything you add to it disappears on the next
run.

In that Privy app's dashboard, allow the local web origin
`http://localhost:5173` and exact root OAuth redirect URL
`http://localhost:5173/` before testing social login or account linking.

The verification key must be **base64-encoded DER**, not a PEM. `dev/up.sh`
checks this at boot and refuses to start with the conversion command if it is
wrong, because a malformed key is not a soft failure — the API's verifier bails
out before it can fall back to the dev key, so *every* authenticated request
fails, e2e suite included. If you have a PEM:

```bash
openssl ec -pubin -in key.pem -outform DER | base64 | tr -d '\n'
```

Get both values from [dashboard.privy.io](https://dashboard.privy.io). The app
id is public; the app **secret** belongs to the backend and must never reach
`apps/web`.

### Real Privy on the local chain: three things that are not bugs

Measured on the owner's first real-login test (2026-09-04). Each looked like a
broken PR and was the local stack being honest about what it does not have.

1. **"That wallet isn't linked to your account" on join and PRO purchase.**
   With `dev_api` on, the API runs Privy's wallet resolver in **mock** mode
   (the boot log says so: `Privy wallet resolver: MOCK (dev mode)`), even when
   a real app id is configured — it cannot ask Privy which wallet your DID
   owns, so the ownership gate refuses every voucher. Register the wallet the
   mock is allowed to know about, through the dev endpoint, as the signed-in
   user. The stack's own test key is accepted alongside the real Privy key,
   so a dev-minted JWT for your real DID works (the API e2e suite's
   `signTestJwt` in `apps/api/tests/src/auth.ts` is the reference for the
   claims: `sub`, `aud` = the app id, `iss` = `privy.io`):

   ```bash
   curl -X POST http://127.0.0.1:8080/dev/user/wallet \
     -H "Authorization: Bearer $DEV_JWT_FOR_YOUR_DID" \
     -H "Content-Type: application/json" \
     -d '{"wallet_address":"0x<your embedded wallet>"}'
   ```

   Your DID and wallet are in the API log line that refused you
   (`wallet ownership refused`), and the user row has to exist first — sign
   in once before registering.
2. **"Gas sponsorship is not configured for chain eip155:31337."** There is
   no Privy paymaster on anvil. The web app knows this (`gasSponsored: false`
   on the local chain in `apps/web/src/env.ts`) and does not ask for
   sponsorship there, so the embedded wallet pays its own gas — which means
   it needs ETH, and USDC for a paid league. Anvil's accounts hold both;
   fund the wallet from account #1:

   ```bash
   cast send <USDC address from apps/web/.env.local> "transfer(address,uint256)(bool)" 0x<wallet> 100000000 \
     --private-key 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d --rpc-url http://127.0.0.1:8545
   cast send 0x<wallet> --value 0.5ether \
     --private-key 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d --rpc-url http://127.0.0.1:8545
   ```

   (`cast` is in the `tools` container if it is not on your host.)
3. **Privy still shows its confirmation modal on a join.** The two-click join
   signs silently only when the Privy app's dashboard does not **enforce
   wallet UIs**; the League.fun_TEST app had that toggle on. It is a dashboard
   setting, not a code path — flip it under the app's embedded-wallet
   settings to see the modal-free join.

Also: the Privy app allows the `localhost` origins, not `127.0.0.1`, so open
the app at `http://localhost:5173` for a real login.


The dev keypair stays configured as `test_verification_key` in both modes, so
the e2e suite keeps working either way.

### The draft screen's prices come from the fixture too

The browser needs no setting of its own for this. The draft screen reads
`GET /coins/simple/price` from the API, the API reads `coin_snapshots`, and the
scheduler fills that table from whichever price source the stack selected — the
fixture by default. The browser therefore follows the backend by construction.

One boot step makes it useful. The snapshot tick only ever writes "now", so a
stack that started a minute ago holds one price per coin and no history at all:
every coin row shows a dash and both auto-pick buttons stay disabled.
`dev/entrypoints/marketseed.sh` seeds 24 hours of hourly prices for the fixture
catalog before the boot prints `ALL UP`.

What that unlocks: the draft screen's 24h trend lines and its **Best 24h** /
**Worst 24h** auto-pick buttons work offline, with the same answer on every
boot. Among the fixture's ten real coins the 24h moves step from
**+12.5% (bitcoin)** down to **-10% (stellar)**, so "the best performer" has one
right answer that `dev/e2e-web.sh` can assert on. The percentages shrink as the
stack runs, because the 24h baseline walks up each ramp. Their order does not
change, which is what that assertion depends on.

`LF_COINGECKO_KEY` moves the backend onto the real service. The browser has no
setting of its own — it reads prices from our API, which reads whatever
`coin_snapshots` holds, so it follows the backend's choice by construction.

### Without Privy: sign in as an anvil account

The login screen offers anvil's accounts. Pick one and you are signed in — real
vouchers, real transactions, real indexer, no Privy account and no wallet
extension. Verified end to end: picking `anvil #3` and creating a league
produced `LeagueCreated - Creator: 0x90F79bf6...b906` in the scheduler log.

`dev/up.sh` writes `dev/.state/dev-login.json` (the dev JWT signing key plus
anvil's accounts). `apps/web` reads it behind `import.meta.env.DEV`, which Vite
replaces with the literal `false` in a production build, so Rollup deletes the
branch and none of it can ship —
`apps/web/src/host/bundle.test.ts` greps a real `dist/` to prove that, and
`dev/ci-local.sh` builds before the suite so the grep reads the current build.

**Account #0 is deliberately withheld.** It is the deployer, the backend's
voucher signer and the fee recipient; a signing key in the same picker as the
player accounts is one mis-click from signing vouchers as the backend.

Each picked account also brings its dev Solana wallet from `dev-login.json`.
The app declares it to the API at sign-in and signs Solana transactions with
it on the local validator, so a league on either chain can be created, joined
and claimed from the browser. Open any page with `?chain=<key>` (a key from
`GET /chains`) to see that chain only.

Sign out from the profile menu — it clears the selection, not just the token.

To try "Pay from your wallet", set the localStorage key
`leaguefun.dev-brought-wallet.v1` to another account's index, for example
`8`, then reload. That account acts as a linked MetaMask wallet: the deposit
chooser offers it, and it signs the transfer with its anvil key. The key is
off by default, because a linked wallet also changes the profile, rewards and
referral screens.

Prefer the real thing? Set both Privy variables above and this picker is
replaced by the actual login. To drive the API without a browser at all, mint
JWTs directly — see the next section.

---

## 4. Playing locally, without limits

The local stack is deliberately generous. None of this exists in production.

**Money is free.** `DeployLocal` mints **1,000,000 USDC to each of the ten
well-known anvil accounts** (mnemonic `test test test … junk`), and they are
funded with ETH. Account #0 is the deployer, the backend's voucher signer, and
the fee recipient:

```
#0  0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
#1  0x70997970C51812dc3A010C7d01b50e0d17dc79C8
#2  0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC
    … through #9
```

These keys are public by design. **Never reuse them anywhere real.**

**Rate limits are off.** The generated `config.yaml` sets every limiter to `-1`.
That is the documented local escape hatch and must never be used outside dev.

**Time is skippable.** A league's real lifecycle spans hours. The scheduler dev
API on `:8081` lets you jump straight to any state instead of waiting:

| Endpoint | What it does |
|---|---|
| `POST /snapshots/mock` | write coin prices directly (drive scoring to any outcome) |
| `POST /snapshots/run/:league_id` | snapshot one league's coins now |
| `POST /matchmake/:league_id` | run matchmaking for a league |
| `POST /matchmake/pair/:league_id` | pair players for the next round |
| `POST /matchmake/resolve/:league_id` | resolve the current round |
| `POST /leaderboard/:league_id` | build the leaderboard |
| `POST /sync/player-applied`, `/sync/pro-bought` | inject synthetic chain events |
| `POST /schedule/tick/:job_id` | mint one due schedule without claiming another test's job |
| `POST /rewards/invite-xp` | run the Invite XP sweep now, instead of waiting up to 5 minutes |
| `GET /coingecko/coins/markets` | the canned price fixture (§3) |

The API has its own dev-only routes (all require a normal user JWT):
`POST /dev/user/become_pro`, `/dev/user/remove_pro`,
`/dev/referrals/influencer`, `/dev/user/wallet`, `/dev/user/wallets`,
`/dev/user/x-follow`. The last one sets what the X follow gate on free public
leagues answers for the caller (`{"status": "x_not_following"}`). Locally every
player passes the gate until it is set.
`POST /dev/user/discord` sets or clears the Discord ID returned by the mock
Privy resolver.
`POST /dev/user/xp` sets the caller's lifetime XP (`{"xp": 150}`), so a
player can cross an XP gate without playing leagues first. A free public
league needs 100 XP, so a local browser account needs this call, or the
Reward Hub follow quest, before it can join the seeded free league.
`/dev/user/x-follow` also takes `"handle"`, the X handle the dev gate reports
for the caller, so two players can share one X account in a quest test.

The Reward Hub Discord quest checks `discord.community_guild_id`. The local
config leaves it empty, so the quest shows as unavailable.

The `fake-discord` service keeps local Discord state in memory. It is not
published to the host; call it from the tools container. Its controls are:

- `PUT /_control/guilds/:id` sets a guild, roles, channels, and members.
- `DELETE /_control/guilds/:id` removes a guild.
- `GET /_control/messages?channel_id=` reads posted messages in order.
- `POST /_control/reset` clears guilds and messages.

Every one of these is gated behind `dev.dev_api: true` in `config.yaml`, and
`pkg/config` **panics at boot** if that flag is set while `APP_ENV` resolves to
production. The same is true of the CoinGecko fixture's
`dev.coingecko_base_url`: a host that answers `/coins/markets` decides every
score and therefore every prize, so it is treated as a money-surface flag rather
than a convenience.

### The fastest way to see a full game

With the stack up, in a second terminal:

```bash
cd apps/api/tests
deno task dev          # creates a league, joins three players, plays it out
deno task dev:multi    # two leagues sharing wallets, so one claim settles both
```

This drives the whole money path — create → join → snapshot → matchmake →
resolve → distribute → claim — against the real chain and the real scheduler. It
is the quickest way to get a populated local database to click around in.

### Two scheduled leagues are seeded on every boot

`dev/up.sh` waits for the scheduler to mint two scheduled leagues before it
prints `ALL UP`, so there is always something to look at and join without
running `deno task dev` first:

| League | Entry fee | Sponsored |
|---|---|---|
| **Local League** | 5 USDC | no |
| **Free Local** | free (0) | yes — 50 USDC seeded from the Gateway's treasury |

Both are real, on-chain, immediately-enrollable leagues — `GET /leagues`
lists them (`league_type: "scheduled"`) the moment the stack is up, and the
web app's browse page shows both. The sponsored one carries a non-zero
`sponsor_amount_usdt` and its prize pool starts pre-funded: `dev/up.sh`
transfers 10,000 USDC to the Gateway right after deploying it (contracts have
no balance of their own — `allocablePrizepool()` is the excess over tracked
liabilities, so something has to fund it before a `sponsor_amount` can ever
apply instead of silently degrading to unseeded).

A scheduled league's whole calendar is a `scheduled_jobs` row, so these two are
seeded as rows rather than named in `config.yaml`. `dev/entrypoints/scheduleseed.sh`
writes them right after the schema step:

```sql
INSERT INTO scheduled_jobs (display_name, enabled, kind, anchor_at, interval_ns, ...)
VALUES ('Local League', true, 'interval', now() - interval '1 hour 1 minute', 3600000000000, ...),
       ('Free Local',   true, 'interval', now() - interval '1 hour 1 minute', 3600000000000, ...);
```

One hour between waves, 30 minutes of enrollment, a 1-hour league and 10-minute
rounds — production's shape, compressed so a whole league fits in a sitting.

Two details make it work, and both would be wrong on a server:

- **The anchor sits one interval in the past.** The engine plans the next fire
  strictly after the cursor, so an anchor of "now" would mint nothing for an
  hour. One interval back means the first tick finds a fire that is due and
  still inside its enrollment window, and the stack is joinable seconds after
  boot. Production anchors on the real calendar it already runs.
- **`last_fire_at` is set to the same instant.** `schedule.PlanFire` returns
  nothing at all for a job whose cursor is NULL, so a row seeded without one is
  enabled and inert. Creating a schedule in the admin panel writes the cursor
  too; hand-written SQL has to remember.

The same script **pauses the five production schedules** that
`cmd/migrate`'s post-hook seeds. They carry production's 108-hour cadence, which
mints nothing on a laptop for four days, and they are not this machine's
business. They stay in the table so the admin panel has something realistic to
show.

Want more leagues, or different fees, sponsorship or prize ladders? Two ways,
and the second is the one to prefer:

- Edit `dev/entrypoints/scheduleseed.sh` and re-boot, for something every stack
  should have.
- **Use the admin panel** — Schedules → New schedule. That is the real operator
  surface, it validates what it writes, and it previews the next runs before you
  save. Nothing about a scheduled league is in a config file any more.

Want more leagues, or different fees/sponsorship? Edit the `leagues:` list in
`dev/entrypoints/configgen.sh`'s `config.yaml` heredoc — that is where it moved
when the stack was containerized; editing `dev/up.sh` is now a no-op. (Not
`dev/.state/config.yaml` by hand —
that whole directory is regenerated from scratch on every boot) and reboot.

### Both chains: the local EVM chain and the local Solana validator

Every boot runs two separate money systems. They share no funds.

| Chain | Chain key (CAIP-2) | Where it runs | Deployment |
|---|---|---|---|
| Local EVM | `eip155:31337` | `chain` service, anvil, port 8545 | The Gateway, from `packages/contracts/deployments/local.json` |
| Local Solana | `solana:` and the first 32 characters of the genesis hash | `solana` service, `solana-test-validator`, RPC 8899, WebSocket 8900 | The program `3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut`, from `packages/solana/deployments/local-stack.json` |

The Solana genesis hash changes on every boot, because `dev/up.sh` resets the
ledger. `GET /admin/deployments` lists both deployments and their chain keys.

`configgen` writes the Solana deployment into `config.yaml`
(`settlement.solana`, key `solana-local`) and these keys into `secrets.yaml`:

| Secret | Local value |
|---|---|
| `solana_rpc_url` | `http://solana:8899` |
| `solana_voucher_signer_key` | `packages/solana/tests/fixtures/local-voucher-signer.json` |
| `solana_settlement_authority_key` | `packages/solana/tests/fixtures/local-authority.json` |

Both keys are fixed test keys. The authority key is the program's upgrade
authority, admin, maintainer, settlement authority, and fee recipient, and the
mint authority of the local USDC-equivalent token. This one key stands in for
the 1-of-1 Squads multisig of DECISIONS 2026-09-23 #7. It creates and pays for
scheduled Solana leagues and for every settlement transaction. The rent vault
starts with 20 SOL, and the treasury vault with 1,000 tokens for league seeds.

Every new Base league is a Merkle league, created with `createLeagueV2`; the
flag that switched it is removed. A legacy Base league still settles, refunds,
and claims through the legacy path. On a dev stack, `POST /leagues/create`
takes `"dev_legacy_settlement": true` to create one, so the API suite keeps
covering that path.

`solana-deploy` also creates the deployment's address lookup table and nine
dev Solana wallets, funded with 2 SOL and 1,000,000 tokens each.
`local-stack.json` records both. `configgen` writes the table into
`config.yaml` (`lookup_tables`), and each wallet into `dev-login.json` beside
the anvil account with the same index. Every Solana transaction the API builds
names the table, because a join with its voucher does not fit one packet
without it. A production deployment needs its own table.

**The dual-chain suite** drives both money paths through the API and the
scheduler:

```bash
./dev/e2e-chains.sh           # boot a clean stack, run it, tear down
./dev/e2e-chains.sh --keep    # the same, and leave the stack up
./dev/e2e-chains.sh --dirty   # run against a stack you already have up
```

`dev/e2e-all.sh` runs it after the browser and API suites. A signoff skips
it when the diff against main (prod for a PR into prod) cannot reach it.
`CHAIN_PATHS` in `dev/lib/gate-paths.sh` lists the paths it can reach. To run
it anyway, pass the force variable into the container:

```bash
docker compose -p leaguefun-e2e -f dev/compose.yaml run --rm -e CI_LOCAL_FORCE_E2E_CHAINS=1 tools dev/signoff.sh
```

The suite is `packages/solana/stack/dual-chain.test.ts`. On each chain it
does these steps:

- A referrer buys PRO, and a second player signs up with the referral code.
- It creates three leagues through the scheduler: a paid league with a
  treasury seed, a paid league with no seed, and a free league with a seed.
- Players join, the referred join credits the referrer, and the admin sponsor
  endpoint adds a voluntary sponsorship to both paid leagues.
- It kills the scheduler while the joins finalize, and then checks that each
  effect is recorded once.
- The operator cancels the unseeded league. On Base the Gateway admin sends
  `cancelLeague`, as the Safe does in production, and
  `POST /admin/leagues/:id/cancel` answers 501 (issue #263). On Solana that
  endpoint records the request, and the scheduler sends `cancel_league`.
  The scheduler then publishes the refund list, built from the league's join
  and sponsorship events. The player and the sponsor claim their refunds with
  the proofs `GET /users/self/claims` returns.
- The seeded leagues settle, and the scheduler publishes each prize list.
  Winners claim with `claimSettlements` on Base and `claim_settlement` on
  Solana, and the referrer claims the referral balance. A second claim of the
  same leaf fails.
- The Base claims run while the Solana validator is stopped. The Solana claims
  run while the EVM chain is paused. The EVM chain is paused, not stopped,
  because anvil keeps its state in memory.
- It checks that every claimed leaf leaves the claim list, and that each
  published list has its file in `dev/.state/prize-files` with the root and
  total the database holds.

The leagues stay behind, so `--keep` leaves a seeded league of each kind on each
chain: paid, free, sponsored, claimable (settled), and refundable (cancelled).

`POST /admin/leagues/:id/cancel` cancels a Solana league: the settlement key
must be the Config's maintainer or admin, and the local stack gives it that
role. A Base league, legacy or Merkle, is cancelled through the Safe, because a
backend key must not hold that power (issue #263). The endpoint answers 501 for
Base.

To use a Solana wallet locally, record it for a user through the dev seam:
`POST /dev/user/solana-wallets` with `{"wallet_addresses": ["<base58>"]}`. In
production, Privy lists the wallet, and the API records it on first use.

### A working referral code is seeded too

`dev/entrypoints/adminseed.sh` also inserts one player row, so a referral link
(`/join?ref=TESTC0DE`) has a real code behind it. The public
`GET /auth/referral/verify` finds it too, and so does the profile's
"Referral code" card (`POST /users/self/referrer`):

```
code:      TESTC0DE
owner:     did:privy:localgatekeeper ("gatekeeper")
```

The seeded owner has `is_influencer_referrer = true`, which is what keeps the code
verifiable (`UserReferralActive`, `apps/api/pkg/badges/badges.go`) without also needing
a pro purchase. The insert is an upsert on the user id, so a `--keep-db` reboot is a no-op
when the row is intact and repairs it if it drifted.

### …and five players are already sitting in them

Two empty leagues are something to look at. They are not something to *play*:
standings, matches, next-match and the participant count on a league card all
render their empty state, so the screens that matter are the ones a fresh boot
never shows you.

So the boot also seats five synthetic players, and stops with the stack in this
state (owner requirement, 2026-09-01):

| League | Phase | Players | Entry | What it is for |
|---|---|---|---|---|
| **Local League** | **active** — running, ends in 24h | 3 | 5 USDC | the populated screens: standings, a played round, real matches |
| **Free Local** | **open** — enrolling for 24h | 2 | free | **the third seat is yours** — join it |

`satoshi_stacks`, `wizzer` and `eva_onchain` are playing the active one;
`cap_hodl` and `lello_moons` are waiting in the open one. They have mascots and
names rather than UUIDs, because the point is to see the app the way a player
meets it.

**To be the third player:** sign in (§3 — the anvil picker, or Privy if you
configured it), open `/leagues`, and press Join on **Free Local**. It is free,
so there is no USDC errand first — which is exactly why the free one is the one
left open and the paid one is the one that gets played out.

**These are real joins.** Each of the five drafted a team and paid an on-chain
`applyLeague` that the scheduler observed and promoted, through the same
`utils.joinLeague` the API e2e suite drives on every signoff — not rows inserted
into `league_participants`. A fake participant has no chain entry and no prize
to claim, and every money screen would quietly lie about it.

The 24-hour windows are deliberate: the seeded enrollment window is 30 minutes
wide, so before this a stack left up over lunch had nothing joinable in it.

Where it lives, and how to turn it off:

- `apps/api/tests/src/playseed.ts` does the work (also `deno task playseed`
  from `apps/api/tests`, against a stack that is already up).
- `dev/entrypoints/playseed.sh` is the boot step, run from `adminseed.sh`
  before `ALL UP`.
- `LF_DEV_SEED_PLAY=0 ./dev/up.sh` boots without it, leaving the two leagues
  empty. **`dev/e2e.sh` and `dev/e2e-web.sh` both set it**: the untouched empty
  pair is their fixture, and a gate whose fixture moves is not a gate.
- It is **idempotent by state, not by a marker** — it asks whether an active
  league with 3 players and an open one with 2 already exist, and does nothing
  if so. `./dev/up.sh --keep-db` therefore reboots into the same two leagues.
  A run that seated the players and then died before the time shift is
  **finished** by the next one rather than repeated: each target league is
  asked how many seats it has already taken, so a full one gets no new joins.
  A league found *partway* seeded is refused rather than topped up — purge and
  boot cleanly, which the message says.
  (That flag's usual caveat still applies: the surviving database refers to a
  Gateway that has just been replaced.) More than a day later there is nothing
  enrollable left in that database to seat anyone in, and the seed says so and
  leaves the stack up rather than failing the boot — every other kind of
  failure here **is** fatal, like every step in `adminseed.sh`.

---

## 5. Contributing

### The one command

```bash
docker compose -f dev/compose.yaml run --rm tools pnpm check
```

The `tools` container carries the same pinned toolchain as CI. The pre-push
hook runs that exact command, so a machine with no host Node still gets the
gate.

CI runs *exactly* this, and so does the pre-push hook, so the two cannot
disagree. Run it constantly.

### Before a pull request

GitHub Actions runs on pushes to `main` only, so **a branch push produces no
checks at all**. Verification happens on your machine and is recorded on the PR
with [gh-signoff](https://github.com/basecamp/gh-signoff):

```bash
dev/signoff.sh
```

Run it on the host. Before the gate, it does three things there:

- It copies the main clone's Solana and forge build volumes into a new
  worktree's empty ones. Measured on 2026-11-09: the Solana program build went
  from 198s to 7s, and `cargo clippy` from 39s to under 1s. The pre-push hook
  and `dev/up.sh` seed the same way.
- It runs the preflight in the tools container, so a dirty tree fails in
  seconds.
- It waits while the host's 1-minute load is over 6 tenths of the CPUs, for up
  to 45 minutes. The docker VM cannot see host load, so only the host can wait.
  `LF_SIGNOFF_MAX_LOAD` and `LF_SIGNOFF_WAIT_MAX` (seconds) change the limits
  (`docs/DECISIONS.md`, 2026-11-09).

Then it runs itself in the tools container:
`docker compose -p leaguefun-e2e -f dev/compose.yaml run --rm tools dev/signoff.sh`.
That command still works, without the wait and the seed.

**`-p leaguefun-e2e` is not optional.** The signoff runs `dev/ci-local.sh`,
which runs `dev/e2e.sh`, which boots and tears down the stack — and
`docker compose down` removes every container in its project. Under the
default project name that includes the container the script is running in, so
it would kill itself mid-run. A separate project name keeps the runner outside
the stack it is driving; every volume carries a fixed name, so the two projects
share caches instead of starting empty.

The suites alone, same reason:

```bash
docker compose -p leaguefun-e2e -f dev/compose.yaml run --rm tools dev/e2e-all.sh   # all three, one boot (what the signoff runs; --skip-web, --skip-api, --skip-chains leave one out)
docker compose -p leaguefun-e2e -f dev/compose.yaml run --rm tools dev/e2e.sh       # the API suite alone
docker compose -p leaguefun-e2e -f dev/compose.yaml run --rm tools dev/e2e-web.sh   # the browser suite alone
```

It talks to GitHub. On the host it takes `GH_TOKEN` from `gh auth token`. Without
`gh` on the host, run `gh auth login` once inside the container (its config
persists in a volume).

That runs `dev/ci-local.sh` — all six CI jobs **plus** the ~~182-test~~ API
end-to-end suite ~~(~6 min)~~ **plus** the browser suite ~~(~22s)~~ — and only
on green does it attest on GitHub. There is no skip flag, because running the
tests is what the attestation means.

**It runs as three lanes (2026-09-06).** Serial, a code-change signoff was
measured at ~13.5 minutes on a 10-CPU host, most of it on one or two CPUs. The
steps fall into three chains — `core` (forge build, `pnpm build`, `pnpm check`,
knip, coverage, layout, slither, solhint), `go` (golangci-lint, govulncheck,
gitleaks, schema drift) and `e2e` (one boot, the browser suite, then the API
suite, then the dual-chain suite: `dev/e2e-all.sh`) — and `dev/ci-local.sh` runs them at once when the
docker VM has 6 or more CPUs and 16GiB or more of memory, one after another
below that. The e2e lane starts once the core lane is past its build and its
two vitest passes: a browser suite and an instrumented vitest run sharing the
CPUs each flaked, so they no longer overlap. The core lane's
transcript streams live; the other two print in full when it finishes, with a
one-line notice per step change in the meantime. `LF_CI_LOCAL_LANES=serial`
forces the old order (one readable transcript), `=parallel` forces lanes on a
small machine. Each verdict prints its step's time. The summary lists the eight slowest
steps, and `dev/e2e-all.sh` prints the boot and each suite's time. The figures for this host are in `docs/NIGHTLOG.md` under
2026-09-06.

The API suite runs its test files in parallel (`deno test --parallel`, the
way the legacy repo ran it), the browser suite no longer costs a second boot,
the local deploy does not wait a receipt per transaction, and forge's cache is
no longer rewritten by coverage and slither on every run (each compiles into
its own `out/.x` / `cache/.x`), so the first `forge build` of a signoff stays
warm: 14s instead of 111s.

~~**No PR goes ready for review, and nothing merges, without a signoff.**~~
**A PR opens ready for review before its signoff. Nothing merges without a
green `signoff` and `signoff/e2e`** (`docs/DECISIONS.md`, 2026-11-03). A
signoff is bound to a commit SHA, so rebasing or amending means running it
again.

It also writes this commit's coverage into the PR body, between the markers the
pull request template provides — that is the whole of the "every PR shows
coverage" rule, and there is nothing to remember. Want the table without
touching GitHub? `dev/coverage-report.py` prints it, once `pnpm test:cov` has
run. A docs-only branch skips the coverage gate, and the block says so instead
of showing old numbers.

Two things to know about the e2e suites:

- They take a **lock** (`/tmp/leaguefun-e2e.lock` in the main clone; per
  project otherwise) — the same one, because they boot the same stack. Ports
  and the docker database are per stack, not per script, so two suites at
  once destroy each other's run. If either refuses, another run owns the stack — wait, don't clear the
  lock. The lock is per stack, and a stack is per worktree (next section),
  so it only ever contends within ONE worktree. Run by hand the suites refuse
  at once; inside `dev/ci-local.sh` they WAIT (`LF_E2E_LOCK_WAIT`, 30
  minutes). The lock lives in `dev/lib/e2e-stack.sh` and
  `dev/e2e-lock-test.sh` asserts both behaviours on every signoff.

### Two signoffs at once — one stack per worktree

Can two signoffs run at the same time in two worktrees? **Yes, since
2026-09-06.** Every name the local stack owns is derived from the checkout:
the compose project, its network, the pinned db container and every volume
the stack writes. `dev/lib/container.sh` sets `LF_STACK_PROJECT` — `leaguefun`
in the main clone, `leaguefun-<worktree dir>` in a git worktree — and writes
it to `dev/.env`, which compose reads on its own, so every
`docker compose -f dev/compose.yaml …` from that worktree describes that
worktree's stack. `docker ps` shows which is which.

| Resource | Per worktree | Shared, on purpose |
|---|---|---|
| compose project + network | `leaguefun-<slug>`, `leaguefun-<slug>_default` | |
| the tools image tag | | `leaguefun-dev:<arch>-<hash>`, one tag per toolchain. The hash covers every file `dev/Dockerfile` copies or mounts (`LF_IMAGE_INPUTS` in `dev/lib/container.sh`) and the platform. Worktrees with the same inputs run the same image. A changed input gives a new tag, which compose builds, so two signoffs cannot flip each other's tag. `leaguefun-dev:local` is the fallback when `dev/.env` has no tag. |
| db container | `leaguefun-<slug>-dev-db` (`leaguefun-dev-db` in the main clone) | |
| volumes the stack writes | `-db-data`, `-nm-*` (every `node_modules`), `-forge-out`, `-forge-cache` | |
| content-addressed caches | | `leaguefun-go-mod`, `-go-build`, `-pnpm-home`, `-pnpm-project-store`, `-deno-dir` — built for concurrent use |
| gh config, the e2e-lock volume | | shared volume; the lock **file** inside it is per project |
| published ports | none for a gate stack (`LF_STACK_PUBLISH=0`, set by the e2e scripts) | a human's `dev/up.sh` publishes the usual 5173/5174/5175/8080/8081/8545/5432 through `dev/compose.ports.yaml` — one such stack per machine |
| the schema-drift throwaway postgres | named by container id, no published port when containerized | |

A gate stack needs no host port: the tools container joins the stack's
network and forwards each service onto its own loopback, so the suites'
hard-coded `127.0.0.1` addresses stay true (`dev/lib/container.sh`,
`lf_forward_stack_ports`). `dev/stack-isolation-test.sh` asserts all of the
above through `docker compose config` on every signoff — including that the
ports the override publishes are exactly the ones the forwarder maps.

**What it costs.** A worktree's first boot runs a full `pnpm install` into
its own `node_modules` volumes (from the shared store — copies, since the
volumes are separate devices). A host entry point (`dev/signoff.sh`,
`dev/up.sh`, the pre-push hook) first copies the main clone's Solana and forge
build volumes, so the Solana and forge builds start warm. The Go build cache is
shared, so the Go side is warm. Each worktree's volume set is
a few GB. When you are done with a worktree:

```bash
docker compose -f dev/compose.yaml down -v     # from THAT worktree: its stack and its volumes
```

(`down -v` also removes the shared caches declared in the file; they refill
on the next boot.) After a killed gate, `dev-db exited (1)` means a
half-initialized database volume. Stop the stack with
`docker compose -f dev/compose.yaml down`, then remove only that volume:
`docker volume rm <project>-db-data`. Never use `down -v` for this. Orphans from deleted worktrees: `docker volume ls --filter
name=leaguefun-` and remove the set whose slug no longer exists.

**One lock per side.** A host-side `./dev/e2e.sh` locks under `/tmp`; the
tools container locks in the `leaguefun-e2e-lock` volume (`LF_E2E_LOCK_DIR`).
The two never see each other — true before the per-worktree split as well —
so do not run a host suite and a containerized gate on the same worktree at
once. The signoff path is the containerized one.

**A worktree that has never run a host entry point** still has no
`LF_STACK_PROJECT` in `dev/.env`, so a bare `docker compose … run tools …`
there would be given the shared default volumes. The signoff's preflight
refuses that with the remedy (run `dev/up.sh` once on the host); every
`dev/` script derives and persists the value on its way in.

### The browser suite

```bash
./dev/e2e-web.sh          # boot a clean stack, run it, tear down (the gate)
./dev/e2e-web.sh --dirty  # run against a stack you already have up
cd apps/web && pnpm test:e2e-web   # the same, if a stack is already up
```

A browser suite in Chromium at two viewports — desktop 1280x800 and mobile
390x844 — covering the join journey, the three ways to dismiss a dialog,
touch-target sizes, the scroll lock behind an open dialog, horizontal overflow
down to 320px, and other rules the whole app has to keep. They live in
`apps/web/tests/e2e`, and they are the twin of the deno suite in
`apps/api/tests`: same shape, same one-entry-point rule, same "drive the real
stack, mock nothing". No test count here on purpose — it has drifted stale
more than once already; the spec files under `apps/web/tests/e2e` are the
source of truth for what's actually covered.

It is deliberately small and it is deliberately about RULES rather than screens.
The bug it was written for is why: `JoinConfirmModal` shipped rendered,
accessible, unit tested — and unclickable, because a glass ancestor captured its
`position: fixed` layer and the league card clipped "Pay and Confirm" off the
screen. 181 API tests and a full `pnpm check` all passed. jsdom has no layout,
so none of them could have failed.

On failure it writes a trace and a screenshot per test into
`apps/web/test-results` (gitignored). `cd apps/web && npx playwright show-report`
opens the run, and `npx playwright show-trace <path>` steps through a failure
frame by frame.

`--dirty` runs against whatever league the last thing to touch the stack left
behind, and which league that is depends on how the stack was booted:

- **`./dev/up.sh`** — the playable seed (§4) holds the free league open for 24
  hours, so there is something joinable all day. It is not the *paid* league
  these tests were written against, though, so a failure here is the fixture
  differing, not the app.
- **`./dev/e2e-web.sh` with no `--dirty`** — boots its own stack with
  `LF_DEV_SEED_PLAY=0`, so the fixture is the untouched seeded pair and the
  enrollment window is the configured 30 minutes. This is the only form that
  measures what the gate measures.
- **anything older than its window** — no joinable league at all, and the
  suite fails with a message saying exactly that. Reboot.

### The rules a change has to satisfy

`CLAUDE.md` holds the full list. The ones that catch people out:

1. **Identity is the Privy DID** (`user.id`). A wallet address is a session
   attribute, never an identity.
2. **Money is atomic USDC (6 decimals) end to end.** Format only at the UI edge.
   Cents on the wire, atomic on-chain — this has already caused one real bug.
3. **No hex colours and no `style={{}}` in TSX.** Tokens only
   (`packages/tokens`). Enforced by `check`.
4. **No `useEffect` for data fetching.** Server state lives in TanStack Query via
   `packages/core` query options.
5. **Business logic lives in `packages/core`, not in components.**
6. **One way to do each thing.** A second API client, tx sender or config format
   gets deleted the week it appears.
7. **Every bug fix lands with the test that would have caught it.**
8. **Secrets never enter the repo.** Only `*.example` templates are committed.
9. **The mainnet Gateway proxy is live.** Never change storage layout without an
   upgrade-safety check.

New packages are BUSL-1.1 (converts to MIT on 2029-08-18). Never edit a vendored
file under `lib/` or change its SPDX header.

### Where things live

| Path | What |
|---|---|
| `apps/web` | Vite + React SPA — UI only, no business logic. `tests/e2e` is the browser suite |
| `apps/admin` | admin panel, separate app and separate auth |
| `apps/api` | Go: API + scheduler + on-chain indexer |
| `packages/contracts` | Foundry candidate; the funded Base proxy still runs the separately verified legacy fixture |
| `packages/solana` | Native program, validator tests, and independent local deployment inventory |
| `packages/core` | platform-agnostic TS: API client, query options, domain types |
| `packages/ui` / `packages/tokens` | web primitives and design tokens |
| `dev/` | the local stack scripts |

### Working from a git worktree

It works, and it needs one thing from you: **boot once with `dev/up.sh` on the
host.** A worktree's `.git` is a *file* naming an absolute host path, which no
container can resolve, so the stack mounts the repository's real git directory
at `/gitcommon` instead. `dev/up.sh` derives that path and writes it to
`dev/.env`; compose reads it from then on, and the gate's preflight tells you
if it is missing rather than letting the mount come up empty.

Inside the image, `/usr/local/bin/git` is a small wrapper that points calls
about `/workspace` at that mount — per invocation, never through `GIT_DIR`,
which would make `gh` resolve its own extensions against this repository.

**The escape hatch, for 2am.** If git behaves strangely inside a container,
`unset LF_CONTAINER_GIT_DIR` and every call goes to stock git. That is also
exactly what a plain clone runs, so it is a well-travelled configuration rather
than an untested one — you lose worktree support, nothing else. The wrapper
itself is `dev/git-wrapper.sh`, and `dev/git-wrapper-test.sh` is the table of
invocations it has to get right.

---

## 6. Updating dependencies

Don't bump by hand. The repo has a command that does it under the rules this
project cares about — the 3-day quarantine, the security `overrides` that must
persist, and a changelog review for every bump:

```
/update-deps
```

See [`.claude/commands/update-deps.md`](.claude/commands/update-deps.md) for
what it checks and what it deliberately refuses to do.

The short version if you are doing it manually: **`minimumReleaseAge: 4320`
(3 days) is not negotiable.** It exists to remove the entire class of "installed
the malicious version before anyone noticed", and it applies to every lockfile
entry on every install, not just fresh resolutions. If a genuine emergency needs
a brand-new release, bypass it narrowly with `minimumReleaseAgeExclude` for that
one package rather than lowering the number.

---

## 7. When something is wrong

| Symptom | Cause |
|---|---|
| `docker daemon is not running` | start Docker Desktop. It is the only toolchain you install |
| Build fails saying go.mod wants a different version | the Go base image tag disagrees with `apps/api/go.mod`. Rebuild with `--build-arg GO_VERSION=<the version it named>` |
| No space left / build dies partway | the image plus caches need several GB. `docker system prune`, then check host disk |
| A dependency "does not exist" on install | it is younger than the 3-day quarantine. Wait, or exclude it narrowly |
| A service sits in `Created` and never starts | something it `depends_on` is unhealthy — `docker compose -f dev/compose.yaml ps` names it |
| A shell script fails with `bad interpreter` in a container | CRLF line endings. `.gitattributes` forces LF; re-checkout the file |
| e2e refuses to start, naming a pid — or says it is waiting for the lock | another run owns the stack. Wait for it; a signoff queues on its own for up to 30 minutes |
| `dev/e2e-web.sh` says the Chromium build is not on this machine | `cd apps/web && npx playwright install chromium`, once. See §1 |
| The browser suite says there is no joinable league | you are on `--dirty` against a stack older than its enrollment window. Run `./dev/e2e-web.sh` without `--dirty` — it boots its own, unseeded, for exactly this reason |
| Login does nothing in the browser | no Privy configured — expected. See §3 |
| API rejects a token that Privy accepted | `LF_PRIVY_APP_ID` set without `LF_PRIVY_VERIFICATION_KEY`. See §3 |
| Tests fail with `429` / rate-limit in the api logs | `LF_COINGECKO_KEY` is set, so you are on the real API. Unset it |
| Every service fails on `git`, or `.git` mounts as an empty directory | a worktree with no `dev/.env`. Run `dev/up.sh` once on the host — see §5 |
| `git` misbehaves inside a container | `unset LF_CONTAINER_GIT_DIR` for stock git. See §5 |
| The gate says `dev/Dockerfile has changed since this image was built` | exactly that. `docker compose -f dev/compose.yaml build tools` |
| Stale league ↔ chain ids after a reboot | Cannot happen unless you booted with `--keep-db`: `dev/up.sh` purges Postgres so the database never outlives the chain it indexes. Re-boot without the flag |

## Card purchases

The card integration is disabled on the default local stack. Browser tests stand in for League.fun's card routes and use the existing development wallet.
They do not submit a real card payment. The local stack cannot rehearse against Aurea's sandbox, because the player's IP address is private.

For provider setup, credentials, and sandbox rehearsal, see [Card purchases through Aurea](docs/CARD-ONRAMP.md).

The [card-only plan](docs/plans/2026-09-28-card-onramp.md) records why this integration starts from `main` instead of PR #300, and the browser-side design it replaced.

## Deposits from another network

`VITE_PRIVY_DEPOSITS=1` adds "From another network or token" to the deposit
dialog. It opens Privy's deposit modal. The local stack never shows it: Privy
has no route to the local anvil chain. The dashboard steps it needs are in
[Privy crypto deposits](docs/DEPLOY-RUNBOOK.md#privy-crypto-deposits).
