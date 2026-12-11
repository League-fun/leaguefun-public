import {
  formatUsdcCompact,
  isXpOnlyLeague,
  type League,
  summarizeLeague,
} from "@leaguefun/core";
import { color } from "@leaguefun/tokens";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import satori from "satori";
import { SITE_NAME, TAGLINE } from "./brand";
import {
  LEAGUE_IMAGE_VARIANTS,
  type LeagueImageVariant,
  MAX_NAME_LENGTH,
  phaseLine,
  trimWholeDollarCents,
  truncate,
} from "./pageMeta";

/**
 * The per-league share image, rendered at the edge.
 *
 * Until this existed a shared `/leagues/<id>` link unfurled with the same
 * deterministic `/cover/N.webp` hero the grid draws: correct art, but it says
 * nothing about the league — not its name, not the entry fee, not the prize
 * pool, not whether enrollment closes tonight. This draws those into a real
 * card, so the picture carries as much as the description does for the many
 * clients that show a big image and truncate the text.
 *
 * ## The two variants are two ASPECT RATIOS, not two designs
 *
 * `card` is 1200x630 (OG's 1.91:1), which every scraper but one expects.
 * `embed` is 1200x800 — Farcaster's STRICT 3:2, which its clients crop
 * anything else to. Same composition, more vertical padding: a second design
 * would be a second thing to keep in step with the tokens for no gain.
 *
 * ## Everything environment-specific is INJECTED
 *
 * `satori` needs font bytes and `@resvg/resvg-wasm` needs a wasm module, and
 * the three runtimes that render this get them three different ways: the Pages
 * Function imports the wasm as a module and fetches the fonts through
 * `env.ASSETS`, the Vite plugin and the tests read both off disk. So this
 * module takes an {@link ImageRenderer} and reads nothing itself — no
 * `node:fs`, no `import.meta.url`, no `caches`. That is also what keeps it
 * unit-testable at all: the test renders a real PNG with the real fonts.
 *
 * ## Why satori is pinned to ^0.32
 *
 * 0.33 added a `harfbuzzjs` dependency whose loader calls `require("fs")`.
 * Without `nodejs_compat` the Functions bundle does not build. With it, the
 * bundle builds and every render throws in `workerd`, and production has it
 * on. A clean compile proves nothing: render an image under
 * `wrangler pages dev` before a bump (apps/web/CLAUDE.md, "The images are
 * rendered at the edge").
 *
 * ## No DOM, no Node
 *
 * Same rule as `pageMeta.ts`, for the same reason: this file is bundled for
 * `workerd` (the Pages Function) and imported under Node (the Vite plugin and
 * vitest). It is deliberately NOT imported by `pageMeta.ts` — that module is
 * in the browser bundle through `src/components/PageTitle.tsx`, and satori
 * plus a 2.5MB wasm binary have no business there. The dependency runs one
 * way: the renderer knows about the route table, never the reverse. The route
 * matching and the URL shape therefore live in `pageMeta.ts` beside every
 * other route this app describes.
 */

/** Which fonts a render needs, as raw bytes. WOFF — satori cannot read woff2. */
export interface ImageFonts {
  unbounded: ArrayBuffer;
  spaceGrotesk: ArrayBuffer;
}

/** Everything a render needs from its environment, and nothing else. */
export interface ImageRenderer {
  fonts: ImageFonts;
  /** `@resvg/resvg-wasm`'s `index_bg.wasm`, however this runtime got hold of it. */
  wasm: WebAssembly.Module | ArrayBuffer | Uint8Array;
}

/**
 * `initWasm` throws "Already initialized" on a second call — it is a
 * module-level latch inside `@resvg/resvg-wasm`, not an idempotent setup — so
 * the promise is memoised per isolate. A Worker isolate serves many requests
 * and must pay this once; a vitest file that imports this module twice (or two
 * test files sharing one worker) hits the same latch from a *fresh* module
 * instance and has to survive it, which is why the "already initialised" error
 * is swallowed rather than merely avoided.
 *
 * A genuine failure clears the memo, so the next request retries instead of
 * inheriting a permanently rejected promise for the life of the isolate.
 */
let wasmReady: Promise<void> | null = null;

function isAlreadyInitialised(error: unknown): boolean {
  return (
    error instanceof Error && /already initialized/i.test(error.message ?? "")
  );
}

async function ensureWasm(wasm: ImageRenderer["wasm"]): Promise<void> {
  if (wasmReady === null) {
    wasmReady = initWasm(wasm).catch((error: unknown) => {
      if (isAlreadyInitialised(error)) return;
      wasmReady = null;
      throw error;
    });
  }
  return wasmReady;
}

/* --------------------------------- copy ---------------------------------- */

/**
 * The frame's own strings. `TAGLINE` comes from `edge/brand.ts` (bottom-right,
 * and the whole line a league-less frame gets); the wordmark is lowercase
 * because it is the DOMAIN, not the brand name `SITE_NAME` carries.
 */
const WORDMARK = "league.fun";

/**
 * `formatUsdcCompact` and nothing else, because core owns money formatting
 * (invariant 6) and this image has 1056px for three stats side by side — a
 * sponsored `$12,500.00` in full would push the row off the frame, while
 * `$12.5k` reads at a glance, which is the whole job of a share card.
 *
 * The `.00` trim is `pageMeta.ts`'s, imported rather than repeated, so `$5`
 * appears on the image and in the description as the same string.
 */
function statMoney(atomic: bigint): string {
  return trimWholeDollarCents(formatUsdcCompact(atomic));
}

interface Stat {
  value: string;
  label: string;
}

/** Exported for its test: the PNG cannot be read back as text. */
export function leagueStats(
  summary: ReturnType<typeof summarizeLeague>,
): Stat[] {
  return [
    {
      value: summary.isFree ? "Free" : statMoney(summary.entryFee),
      label: "entry",
    },
    // An XP-only league names XP, not $0 (docs/DECISIONS.md, 2026-11-27).
    isXpOnlyLeague(summary)
      ? { value: "XP", label: "prize" }
      : { value: statMoney(summary.prizePool), label: "prize pool" },
    { value: String(summary.league.participant_count), label: "players" },
  ];
}

/* -------------------------------- layout --------------------------------- */

/**
 * satori takes React-shaped elements, but this file has no JSX and no React:
 * a Pages Function bundle should not carry a renderer to describe a rectangle.
 * Plain objects of exactly the shape satori reads are the whole abstraction.
 */
type Style = Record<string, string | number>;
interface Element {
  type: string;
  props: { style?: Style; children?: unknown };
}

/**
 * A childless element gets NO `children` key at all, rather than an empty
 * array. satori's layout pass rejects a `div` whose `children` is an array it
 * did not expect unless the element declares `display`, and the decorative
 * glow layer has neither children nor any business being a flex container —
 * `{ children: [] }` failed with "Expected <div> to have explicit display:
 * flex … if it has more than one child node", which is a confusing way to say
 * "do not hand me an array here".
 */
function h(type: string, style: Style, ...children: unknown[]): Element {
  if (children.length === 0) return { type, props: { style } };
  return {
    type,
    props: {
      style,
      children: children.length === 1 ? children[0] : children,
    },
  };
}

/**
 * The name is set at one of three sizes rather than measured and fitted:
 * satori has no auto-fit, and a share card is not worth a text-measurement
 * pass. The thresholds are where a 60-code-point name stops fitting two lines
 * at 1056px in Unbounded, whose advance is unusually wide.
 */
function titleFontSize(name: string): number {
  const length = Array.from(name).length;
  if (length > 38) return 46;
  if (length > 22) return 58;
  return 72;
}

/** Vertical padding is the only thing the taller Farcaster variant changes. */
const HORIZONTAL_PADDING = 72;
const VERTICAL_PADDING: Record<LeagueImageVariant, number> = {
  card: 60,
  embed: 104,
};

function statColumn(stat: Stat): Element {
  return h(
    "div",
    { display: "flex", flexDirection: "column" },
    h(
      "div",
      {
        display: "flex",
        fontFamily: "Unbounded",
        fontSize: 44,
        color: color.accent,
        lineHeight: 1.2,
      },
      stat.value,
    ),
    h(
      "div",
      { display: "flex", fontSize: 26, color: color.textSecondary },
      stat.label,
    ),
  );
}

interface Frame {
  title: string;
  line: string;
  stats: Stat[];
}

/**
 * The whole composition, from tokens only — the same dark purple ground with a
 * brand glow that `scripts/generate-icons.mjs`'s `drawHero` paints by hand,
 * which is what makes this card and the generated art look like one family.
 */
function frameElement(frame: Frame, variant: LeagueImageVariant): Element {
  const { width, height } = LEAGUE_IMAGE_VARIANTS[variant];
  return h(
    "div",
    {
      position: "relative",
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
      width,
      height,
      padding: `${VERTICAL_PADDING[variant]}px ${HORIZONTAL_PADDING}px`,
      background: `linear-gradient(150deg, ${color.bgDeep} 0%, ${color.brandDeep} 100%)`,
      color: color.text,
      fontFamily: "Space Grotesk",
    },
    // The glow, as its own layer: satori takes one `background` per element,
    // and the ground is already a linear gradient. Sits above centre for the
    // same reason `drawHero` puts it there — the words go underneath it.
    h("div", {
      position: "absolute",
      left: 0,
      top: 0,
      width,
      height,
      opacity: 0.5,
      background: `radial-gradient(circle at 28% 28%, ${color.brand} 0%, ${color.brandSoft} 40%, transparent 70%)`,
    }),
    h(
      "div",
      {
        display: "flex",
        fontFamily: "Unbounded",
        fontSize: 26,
        letterSpacing: 2,
        color: color.accent,
      },
      WORDMARK,
    ),
    h(
      "div",
      { display: "flex", flexDirection: "column" },
      h(
        "div",
        {
          display: "flex",
          fontFamily: "Unbounded",
          fontSize: titleFontSize(frame.title),
          lineHeight: 1.12,
          textTransform: "uppercase",
        },
        frame.title,
      ),
      ...(frame.stats.length > 0
        ? [
            h(
              "div",
              { display: "flex", gap: 72, marginTop: 44 },
              ...frame.stats.map(statColumn),
            ),
          ]
        : []),
    ),
    h(
      "div",
      {
        display: "flex",
        justifyContent: "space-between",
        alignItems: "flex-end",
        fontSize: 28,
      },
      h("div", { display: "flex", color: color.textSecondary }, frame.line),
      // Suppressed on the fallback frame, whose own line IS the tagline —
      // printing it twice across one card reads as a rendering bug.
      ...(frame.line === TAGLINE
        ? []
        : [
            h(
              "div",
              { display: "flex", fontSize: 22, color: color.textSecondary },
              TAGLINE,
            ),
          ]),
    ),
  );
}

/**
 * What the frame says about a league — or, for `null`, about the site.
 *
 * `null` is every reason there might be no league: private, deleted, the API
 * unreachable, the id simply wrong. All of them get a real branded frame
 * rather than a 404, because the alternative a scraper renders for a missing
 * image is a broken-image icon on somebody's shared link.
 *
 * Money is CENTS on the wire (`entry_fee`, `sponsor_amount_usdt`) and atomic
 * USDC everywhere else, so it goes through `summarizeLeague` exactly as
 * `leaguePageMeta` does — never a second conversion. The date locale is pinned
 * for the same reason the card's is: three runtimes render this line and only
 * a browser's locale means anything about the reader.
 */
function frameFor(league: League | null, nowMs: number): Frame {
  if (league === null) {
    return { title: SITE_NAME, line: TAGLINE, stats: [] };
  }
  const summary = summarizeLeague(league, nowMs);
  return {
    title: truncate(league.name, MAX_NAME_LENGTH),
    line: phaseLine(league, summary.phase),
    stats: leagueStats(summary),
  };
}

/** PNG bytes for one league at one variant. Never reads its own environment. */
export async function renderLeagueImage(
  league: League | null,
  variant: LeagueImageVariant,
  renderer: ImageRenderer,
  nowMs: number,
): Promise<Uint8Array<ArrayBuffer>> {
  await ensureWasm(renderer.wasm);
  const { width, height } = LEAGUE_IMAGE_VARIANTS[variant];
  // satori's parameter is typed `ReactNode` because that is how everyone uses
  // it; what it actually reads is `{ type, props: { style, children } }`, which
  // is what {@link h} builds. The cast is the price of not pulling React into
  // a Pages Function bundle to describe four rectangles.
  const element = frameElement(frameFor(league, nowMs), variant);
  const svg = await satori(element as unknown as Parameters<typeof satori>[0], {
    width,
    height,
    fonts: [
      {
        name: "Unbounded",
        data: renderer.fonts.unbounded,
        weight: 700,
        style: "normal",
      },
      {
        name: "Space Grotesk",
        data: renderer.fonts.spaceGrotesk,
        weight: 500,
        style: "normal",
      },
    ],
  });
  const png = new Resvg(svg, {
    fitTo: { mode: "width", value: width },
  })
    .render()
    .asPng();
  // `asPng` is typed `Uint8Array<ArrayBufferLike>`, and TypeScript refuses
  // that as a `BodyInit` because `ArrayBufferLike` admits `SharedArrayBuffer`,
  // which a `Response` genuinely cannot take. resvg allocates a plain buffer;
  // narrowing it once here is what keeps every caller cast-free.
  return png as Uint8Array<ArrayBuffer>;
}

/** The two files a runtime has to hand this module. See `public/fonts/og/`. */
export const IMAGE_FONT_FILES = {
  unbounded: "/fonts/og/unbounded-latin-700-normal.woff",
  spaceGrotesk: "/fonts/og/space-grotesk-latin-500-normal.woff",
} as const;
