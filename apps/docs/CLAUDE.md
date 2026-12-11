# @leaguefun/docs

The public docs site, `docs.league.fun`, built with VitePress.

## Why VitePress

It reads Markdown with near-zero config. It runs on Vite, so it adds no second
build tool (invariant 6). Docusaurus and Nextra add a second framework. mkdocs
and Hugo add a second toolchain.

## Content

- Content follows `docs/WHITEPAPER.md`, not the legacy marketing PDF.
- A dead internal link fails `pnpm build`. That is the content gate.

## Commands

- `pnpm dev`, `pnpm build` (output `.vitepress/dist`), `pnpm check` (tsc,
  biome, full build).
