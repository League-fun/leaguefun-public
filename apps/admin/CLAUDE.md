# @leaguefun/admin

Internal admin panel SPA. It reaches the Go API only through the same-origin
`/api/*` proxy (cookie auth, see `docs/ADMIN_AUTH.md`). Scheduled-league
behavior is in `docs/SCHEDULED-LEAGUES.md`.

## Commands

- `pnpm dev` (port 5174), `pnpm check`, `pnpm test`, `pnpm build`.

## Invariants

Code cites these by number.

1. Tokens only: no hex colors, no `style={{}}` in TSX (`scripts/check-style.sh`).
2. No `useEffect` for data. Use the query options in `src/lib/queries.ts`.
3. `apps/web` never imports admin code, and admin never imports `apps/web`.
   Share only types and helpers from `@leaguefun/core`.
4. Every data view renders Skeleton, ErrorState with retry, and EmptyState.
5. Never indexed: `public/robots.txt` and `noindex` in `index.html`.
6. The TOTP otpauth URI never goes to an external service, error tracking
   included. The QR renders client-side.

## Error tracking

- Never import `@sentry/react` at module scope. Load it only by dynamic
  `import()`. That is why `AppErrorBoundary` is hand-rolled.
  `scripts/check-sentry-dormant.sh` fails `pnpm check` if a DSN-less build
  contains Sentry.
- `src/lib/errorScrub.ts` mirrors `apps/api/pkg/errtrack/scrub.go` rule for
  rule. Change both together.
