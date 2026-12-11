# @leaguefun/ui

Web React primitives. They hold no data fetching and no business logic.

## Invariants

- Tokens only. No hex, no `style={{}}`. `apps/web/scripts/check-style.sh`
  scans this package.
- A runtime value maps onto a fixed ladder of classes. Tailwind compiles an
  interpolated class to nothing.
- `useEffect` is for DOM lifecycle only, never for data.
- This package ships no CSS. apps/web's Tailwind build scans this source.

## Mobile and accessibility

- Touch targets are 44px or more. `Button` size `sm` goes only inside a row
  that is already tappable.
- No hover-only affordances.
- Inputs use a 16px font or larger. iOS Safari zooms on smaller text.
- Bottom-anchored surfaces pad with `env(safe-area-inset-bottom)`.
- Use real `<button>` and `<a>` elements. Every dialog has an accessible name.
- Use one `box-shadow` utility per state, composed as one token. A second
  utility replaces the first. It does not add to it.

## Dialogs

- The outermost dialog portals to `document.body`. A glass ancestor otherwise
  traps its `position: fixed` layer.
- A nested dialog stays in place. `dialogStack` decides by DOM containment.
