# Report a vulnerability

If you find a security problem in League.fun, email
[devs@league.fun](mailto:devs@league.fun). Do not post it in public, on
Discord, or on X, until it is fixed.

This page is the policy that
[security.txt](https://league.fun/.well-known/security.txt) links to.

## In scope

- The **Gateway** contract on Base mainnet, proxy
  `0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB`, and its upgrade flow.
- The **League.fun program** on Solana mainnet,
  `LFunTf3nJjdBJDLaLTVX8uWYanRq2MstKDfhAvf78Wd`.
- The app at `league.fun` and the API at `api.league.fun`.

## What to include

- The contract function, program instruction, page, or API route.
- What goes wrong: who can move money, read data, or act as someone else.
- Steps to reproduce. A Foundry or Anchor test is the best proof.

## What happens next

The team replies to confirm that it has your report. Then it agrees with you
on a fix timeline and on when you can disclose. Give the team a reasonable
time to fix the problem before you publish it.

## Out of scope

- A problem that needs one of League.fun's own admin or signer keys. The
  operators hold those keys by design. A report that such a key has leaked
  is in scope.
- Behavior that works as this guide describes it.
- Denial-of-service tests, spam, and social engineering of the team.
