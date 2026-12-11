# @leaguefun/tokens

Design tokens. The only place colors, fonts, radii, gradients and shadows
exist in the monorepo.

## Commands

- `pnpm check`: tsc and biome.

## Invariants

- `src/tokens.css` and `src/tokens.ts` carry the same values. Change them
  together.
- No component code, no React, no DOM. Values only.
- A new color starts here, or it does not exist.

## Where each value comes from

Figma is the source of truth:
<https://www.figma.com/design/lsQly7V4KUt33VWKSeGDej/League.fun>. Read a
frame, then write the value here. Values that predate Figma come from the live
v1 app: the legacy `frontend` repository's `tailwind.css` and components.

| Token group | Source |
|---|---|
| Type sizes 12/14/16/20/24/40/64; line heights 1.24 (Unbounded), 1.276 (Space Grotesk) | Figma named styles |
| `--lf-text-lg` (18px), `--lf-text-3xl` (32px) | v2 only. A new heading uses a Figma size. |
| Faces: Unbounded for headings, Space Grotesk for body | Figma |
| `--lf-glass-card`, `--lf-glass-modal` | Figma-exact |
| `--lf-glass-card-deep` | Figma "Card layout" 905:910, "Notification - To view" 905:1486 |
| `--lf-glass-card-selected` | Figma Colors frame, "Card selected" |
| Liquid glass (`--lf-glass-liquid-*`, `-blur`, `-saturate`, `-shell`) | `docs/DECISIONS.md` (owner, 2026-09-11) |
| Radius `xs` (10px, form field) | Figma |
| Radii 12/16/20/22px; pill buttons | v1 |
| Semantic: positive `#8de529`, negative `#ff1e1e`, warning `#ffbf0d` | Figma SEMANTIC swatches |
| Rank tier gradients and `--lf-rank-<tier>-0…4` | Figma RANK swatches |
| Pro tag: `--lf-rank-pro-fill`, `--lf-rank-pro-edge-*` | Figma Tags 1056:1018 |
| Tier gem, `--lf-rank-gem-shade` | Figma 24×24 gem |
| `--lf-chain-base`, `--lf-chain-solana-0/1` | Each chain's brand kit |
| `--lf-violet`, `--lf-violet-soft`, `--lf-panel-violet`, `--lf-panel-glass`, `--lf-ambient`, `--lf-glow-violet`, `--lf-glow-live`, `--lf-glow-tile`, `--lf-text-glow-accent`, `--lf-text-shadow-hero` | The CCG mockups, `docs/DECISIONS.md` (owner, 2026-11-23) |

Rules that the values do not show:

- `#ffc038` is the Master rank endpoint, not the warning color.
- The Pro tag is not the Pro tier gradient. Its stroke stops differ.
- Chain colors color a chain logo only, never a surface.
- A backdrop filter captures `fixed` descendants. A dialog is a sibling of a
  glass surface, never a child.
