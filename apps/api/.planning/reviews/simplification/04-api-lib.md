# api-lib Simplification & Safety-of-Change Audit

Scope: `/home/marco/Documents/projects/lockedin/api-lib` (Deno workspace, npm `@dedraft/api-lib`).
Files: `src/index.ts` (Api class), `src/models.ts` (Zod schemas), `src/types.ts` (envelope types), `scripts/`.
Mode: READ-ONLY review. No files modified.

The library is in genuinely good shape: there is **one** request helper, `safeParse` already converts schema skew into a structured `schema_mismatch` error instead of throwing, atomic-amount money fields are (mostly) correctly typed as `z.string()`, and the notification discriminated union is well-modeled. The findings below are refinements, not rewrites. They are ordered by payoff.

---

## 1. Each endpoint restates its status-code union AND its schema — change is a 3-place edit

- **Where:** `src/index.ts` — every method (e.g. `register` L147-164, `getLeagues` L322-345, `getLeague` L347-359). Pattern repeated ~30×.
- **Category:** request-boilerplate / schema-duplication
- **Problem:** Adding or changing an endpoint requires editing in three coupled spots that must agree: (a) the `<E, S, T>` generic union of status strings, (b) the `models.X` type argument `T`, and (c) the runtime `schema` argument passed positionally. (b) and (c) **must be the same model** but nothing enforces it — you can pass `models.User` as the type and `models.League` as the runtime validator and TypeScript will not complain (the `schema` param is `z.ZodType<T>` but `T` is inferred from the explicit type arg, and a mismatched schema still structurally satisfies it loosely). The `'OK'` / `'Created'` success string and the array-vs-single wrapping (`z.array(models.X)` vs `models.X`) are also hand-repeated.
- **Simplification:** Introduce a small endpoint-descriptor / thin per-endpoint wrapper so the model is named **once** and `T` is inferred from the schema rather than supplied separately. Two viable shapes:
  - Make `request` infer `T` from `schema` (`schema: z.ZodType<T>` with `T` defaulted from `z.infer`), so callers pass only the schema and the data type follows automatically. This removes the (b)/(c) divergence class of bug entirely for the ~25 schema-validated endpoints.
  - Optionally a `defineEndpoint({ path, method, errors, success, schema })` table to also centralize the status unions and path. Higher payoff but larger change.
  - Minimal first step (low risk): change the signature so `T = z.infer<typeof schema>` is derived, drop the explicit third type parameter at call sites where a schema is passed.
- **Risk:** MED (touches the core generic; needs a full deno test pass). **Payoff:** HIGH (kills the most likely future-drift bug: type arg and validator disagreeing).

---

## 2. `League.entry_code` output validator is stricter than the backend contract

- **Where:** `src/models.ts:25` — `entry_code: z.string().regex(/^[A-Z]{4}[0-9]{2}$/).nullable()`. Same regex also on `CreateLeagueRequest.entry_code` (L134) and `JoinLeagueRequest.entry_code` (L153).
- **Backend:** `api/models/models.go:24` `EntryCode *string \`json:"entry_code"\`` — a plain nullable string with **no format guarantee on the response path**. The `^[A-Z]{4}[0-9]{2}$` regex is enforced server-side only on *input* (`leagues.go:302`) and on the by-code lookup param.
- **Category:** schema-drift-risk
- **Problem:** This is an **output** validator on the read path. If the backend ever stores/returns a code in a different shape (format change, legacy row, admin-seeded code), `League.parse` fails the *entire* object → the whole `getLeagues`/`getLeague` call returns `schema_mismatch` and the league is invisible to the client. A response validator should accept what the server *can* send, not re-assert an input rule. (Matches the prior bulletproofing audit's "entry_code output validator" flag.)
- **Simplification:** On the **response** schema (`League`), relax to `z.string().nullable()`. Keep the strict regex on the two **request** schemas (`CreateLeagueRequest`, `JoinLeagueRequest`) where client-side rejection is genuinely desirable. This also de-duplicates the regex literal: define one `EntryCode = z.string().regex(...)` for requests, and use a bare `z.string().nullable()` for the response field.
- **Risk:** LOW. **Payoff:** MED (removes a silent "league disappears" failure mode).

---

## 3. `total_volume` is `uint64` server-side but typed/parsed as a JS number — precision loss

- **Where:** `src/models.ts:87` — `total_volume: z.number().int().nonnegative()`.
- **Backend:** `api/models/models.go:48` `TotalVolume uint64 \`json:"total_volume"\``. Go marshals `uint64` as a bare JSON number.
- **Category:** schema-drift-risk
- **Problem:** A `uint64` can exceed `Number.MAX_SAFE_INTEGER` (2^53-1). By the time Zod runs, `JSON.parse` has **already** silently rounded the value — Zod cannot recover it and `.int()` won't even reject it (the rounded value is still an integer). Note the library is otherwise consistent about money: `amount_usdt`, `pending_amount`, `expected_payout_usdt`, `price`, etc. are all correctly `z.string()` (atomic units stringified). `total_volume` is the lone atomic-amount field modeled as a number, so it's both a precision bug **and** an inconsistency. (Matches the prior audit's "total_volume precision" flag.)
- **Simplification:** Cleanest fix is server-side: marshal `total_volume` as a string like every other atomic amount, then make the schema `z.string()` (or `z.coerce.bigint()`). If the backend can't change now, document the cap; but the real fix is string-on-the-wire to match the established convention. Worth coordinating with the backend review.
- **Risk:** MED (requires a backend wire change to fully fix; lib-only change would break parsing until backend follows). **Payoff:** MED.

---

## 4. `global_rank` uses `.positive()` — one notch stricter than the backend guarantee

- **Where:** `src/models.ts:94` — `global_rank: z.number().int().positive()`.
- **Backend:** `api/models/models.go:56` `GlobalRank int`; derived as `COUNT(*)+1` (`pkg/store/gorm/user.go:141`, used in `users.go:88`), so in practice always ≥ 1.
- **Category:** schema-drift-risk
- **Problem:** `.positive()` rejects 0. Today the formula guarantees ≥1, so this is *correct now*, but it's a tighter assertion than the Go type (`int`, which permits 0/negative) advertises. If anyone ever changes the rank derivation (e.g. 0-based, or a sentinel 0 for "unranked"), the whole `User` parse breaks → `schema_mismatch` on every profile fetch. Output validators should track the type's guarantee, not a current implementation detail.
- **Simplification:** Relax to `z.number().int().nonnegative()` (or just `z.number().int()`), matching `LeaderboardEntry.rank` (L239) which is already the looser `z.number().int()`. Also note the inconsistency between the two rank fields is itself worth aligning.
- **Risk:** LOW. **Payoff:** LOW-MED.

---

## 5. Auth-injection override duplicates the `Headers`-building boilerplate

- **Where:** `src/index.ts:116-133` (`Api.request` override) vs base `TypedApi.request:15-29`.
- **Category:** request-boilerplate
- **Problem:** The override exists only to add an `Authorization` header, but to do so it re-creates `new Headers(options.headers)`, then base `request` *also* does `new Headers(options.headers)` again (L20). Two Headers constructions per call, and the auth concern is split awkwardly across two methods in two classes.
- **Simplification:** Fold auth into the base via a `protected` hook — e.g. an overridable `async authHeaders(): Promise<HeadersInit>` (default `{}` in `TypedApi`, returns the Bearer token in `Api`) that base `request` merges once. Removes the override entirely and the double Headers build. Alternatively collapse `TypedApi`/`Api` into one class with an optional `authProvider` (the `MockApi`/`TypedApi` split is the only reason two classes exist — see #7).
- **Risk:** LOW. **Payoff:** LOW-MED.

---

## 6. Query-string building is hand-rolled and repeated 3×

- **Where:** `getLeagues` L322-333, `getGlobalLeaderboard` L523-529, `getNotifications` L650-656. Each does `new URLSearchParams()` + a stack of `if (x !== undefined) params.append(...)` + the `query ? \`?${query}\`` dance.
- **Category:** request-boilerplate
- **Problem:** Same ~6-line pattern thrice, each with its own snake_case key mapping (`enrollment_status`, `include_read`, etc.) inline — a typo'd query-param key is a silent no-op (server ignores unknown params, filter silently doesn't apply).
- **Simplification:** One helper `buildQuery(params: Record<string, string|number|boolean|undefined>): string` that skips `undefined` and returns `''` or `?...`. Each endpoint then passes a plain object with the exact server keys. Centralizes the empty-handling and makes the param-name surface scannable.
- **Risk:** LOW. **Payoff:** LOW-MED.

---

## 7. `Record<PropertyKey, never>` empty-body endpoints pass no schema — no runtime check, and the type is awkward

- **Where:** `becomePro` L170, `removePro` L186, `confirmParticipation` L466, `markNotificationRead` L679, plus all of `MockApi` (L692-771). All declare `T = Record<PropertyKey, never>` and pass **no** `schema` arg.
- **Category:** schema-drift-risk / naming
- **Problem:** With no schema, `request` returns `data: json as T` (L94) — an unchecked cast. If such an endpoint ever starts returning a body, `data` is silently mistyped. The empty-body story is also handled twice: `request` already maps empty body → `null` (L37-38), and the `.nullable()` endpoints (`getLeagueReward` L550, `getNextMatch` L580) rely on that, but the `Record<PropertyKey, never>` ones don't pass a schema so they bypass the safety net. The `Record<PropertyKey, never>` type is also a verbose stand-in for "empty object".
- **Simplification:** Define one shared `const EmptyResponse = z.object({}).strict()` (or `z.null()` given the empty-body→null mapping) and pass it as the `schema` for all no-content endpoints, with `T = z.infer<typeof EmptyResponse>`. Gives these endpoints the same `schema_mismatch`-on-skew protection as the rest and removes the repeated `Record<PropertyKey, never>` literal. (Ties into #1.)
- **Risk:** LOW. **Payoff:** LOW-MED.

---

## 8. `MockApi` ships in the published package

- **Where:** `src/index.ts:692-771`, re-exported via `export class MockApi` (and `src/index.ts:6` re-exports all of models). Endpoints `/snapshots/mock`, `/matchmake/*`, `/leaderboard/{id}` are dev/test-only (the Go side gates them behind dev flags).
- **Category:** dead-code (for production consumers)
- **Problem:** `MockApi` is a test-harness surface bundled into the npm artifact (`scripts/build_npm.ts` builds from the single `src/index.ts` entrypoint, L8). It enlarges the public API and invites a frontend to call dev-only routes that 404 in prod. Not a bug, but it widens the "things a consumer can get wrong" surface.
- **Simplification:** Move `MockApi` to a separate export path (e.g. `src/testing.ts`, exported as a `./testing` subpath export) so the default import surface is production-only. Or, if `backend/tests` is the only consumer (it's the other workspace member), keep it out of the dnt entrypoints entirely.
- **Risk:** LOW (need to confirm no prod consumer imports it). **Payoff:** LOW.

---

## Minor / nits (low payoff, noted for completeness)

- **`swapTeam` inline schema** (`index.ts:498`, `:505`): `{ message: string }` / `z.object({ message: z.string() })` is the only ad-hoc inline response schema. Promote to a named `models.MessageResponse` for consistency and reuse. Category: schema-duplication. Risk LOW / Payoff LOW.
- **`RegisterRequest` schema is unused** (`models.ts:117-122`): the actual `register()` method (`index.ts:147`) builds the body inline as a literal object and never references `models.RegisterRequest`, and it lacks the `referrer_code` field the method supports — so it's both dead and already drifted. Either wire `register()` to `satisfies models.RegisterRequest` (after adding `referrer_code`) or delete the schema. Category: dead-code / schema-drift-risk. Risk LOW / Payoff LOW.
- **`VoucherResponse.voucher: z.any()`** (`models.ts:193`): fully unvalidated. Acceptable if the voucher is opaque pass-through to the contract, but worth a comment saying so explicitly so nobody assumes it's checked. Category: schema-drift-risk. Risk LOW / Payoff LOW.
- **Endpoint path strings are inlined everywhere** (`/auth/register`, `/users/self`, `/leagues/...`). Centralizing into a `paths` module is possible but low value here since each path appears once; only worth it if #1's endpoint-table refactor lands. Category: magic-string. Risk LOW / Payoff LOW.
- **Status-string unions are stringly-typed and unverified against the backend.** `<'BadRequest' | 'Conflict', 'OK', T>` documents intent but nothing checks the listed codes match what the handler actually returns. No cheap fix without a contract source; noted as the residual drift surface.

---

## Summary of structural recommendations

The single highest-leverage change is **#1 + #7**: make `request` infer `T` from the `schema` argument and always pass a schema (including a shared `EmptyResponse`). That collapses the "type arg vs validator can disagree" bug class and gives every endpoint uniform runtime validation. After that, the **output-validator relaxations (#2, #4)** and the **`total_volume` precision fix (#3)** are the changes that keep the lib automatically in sync with the backend instead of silently rejecting valid responses.
