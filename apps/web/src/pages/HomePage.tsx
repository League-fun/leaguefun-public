import { entryFeeSplitPercents } from "@leaguefun/core";
import { cx, glassSurface, Title } from "@leaguefun/ui";
import type { ReactNode } from "react";
import { Link, Navigate } from "react-router";
import { FAQS } from "../../edge/faq";
import { HERO_ART } from "../../edge/heroArt";
import { CoinAvatar } from "../components/CoinAvatar";
import { HexCta } from "../components/HexCta";
import { LandingHeader } from "../components/LandingHeader";
import {
  HeroLeagueStack,
  LandingLeagueGrid,
  OpenNowPill,
  useLandingLeagues,
} from "../components/LandingLeagues";
import {
  Reveal,
  type RevealStep,
  revealClasses,
  useReveal,
} from "../components/Reveal";
import { docsConfigured, env } from "../env";
import { useLandingCta } from "../hooks/useLandingCta";
import { maybeInMiniApp } from "../host/miniapp";

/**
 * The marketing home (docs/DECISIONS.md, 2026-11-20).
 *
 * It renders outside the app `Layout` and brings its own shell
 * (`components/LandingHeader`), so the hero runs the full width of the
 * viewport.
 *
 * Every image on the page is decorative, beside real HTML copy, so the content
 * stays translatable and readable by a screen reader.
 *
 * Public, no auth required. The CTA target comes from core's
 * `landingCta`, through `useLandingCta`.
 */

const SECTION = "scroll-mt-6";
const LINK_FOCUS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

interface Partner {
  name: string;
  href: string;
  logo: string;
  width: number;
  height: number;
}

/** Each file is cropped to its artwork, so one width gives an even row. */
const PARTNERS: readonly Partner[] = [
  {
    name: "Perps.inc",
    href: "https://perps.inc/",
    logo: "/partners/perpsinc.webp",
    width: 245,
    height: 66,
  },
  {
    name: "noah",
    href: "https://noah.com/en/eu",
    logo: "/partners/noah.webp",
    width: 238,
    height: 66,
  },
  {
    name: "Limitless",
    href: "https://limitless.exchange/markets",
    logo: "/partners/limitless.webp",
    width: 311,
    height: 76,
  },
  {
    name: "aurea",
    href: "https://www.aureahub.com/",
    logo: "/partners/aurea.webp",
    width: 248,
    height: 68,
  },
  {
    name: "Hyperoute",
    href: "https://hyperoute.xyz/",
    logo: "/partners/hyperoute.webp",
    width: 236,
    height: 77,
  },
  {
    name: "Superteam Italy",
    href: "https://it.superteam.fun/",
    logo: "/partners/superteam-italy.webp",
    width: 285,
    height: 46,
  },
  {
    name: "CodeCraft",
    href: "https://codecraft.io/",
    logo: "/partners/codecraft.webp",
    width: 206,
    height: 73,
  },
  {
    name: "blueshift",
    href: "https://blueshift.gg/",
    logo: "/partners/blueshift.webp",
    width: 246,
    height: 38,
  },
];

function PartnerLink({ partner, copy }: { partner: Partner; copy: boolean }) {
  return (
    <li
      aria-hidden={copy || undefined}
      className={copy ? "motion-reduce:hidden" : undefined}
    >
      <a
        href={partner.href}
        target="_blank"
        rel="noreferrer noopener"
        tabIndex={copy ? -1 : undefined}
        className={cx(
          "inline-flex min-h-11 items-center opacity-70 transition-opacity hover:opacity-100 focus-visible:opacity-100",
          LINK_FOCUS,
        )}
      >
        <img
          src={partner.logo}
          alt={partner.name}
          width={partner.width}
          height={partner.height}
          decoding="async"
          className="h-auto w-28 sm:w-32"
        />
      </a>
    </li>
  );
}

/**
 * The backers band (docs/DECISIONS.md, 2026-11-23). The list renders twice and
 * slides by half its width, so the loop has no seam. The second copy is hidden
 * from assistive technology and the tab order. Reduced motion gets one static,
 * wrapped row.
 */
function BackersBand() {
  return (
    <section
      aria-label="Backed by"
      className="flex flex-col items-center gap-4"
    >
      <span className="font-display text-xs font-semibold uppercase tracking-[0.18em] text-text-muted">
        Backed by
      </span>
      <div className="group w-full overflow-hidden [mask-image:linear-gradient(90deg,transparent,black_12%,black_88%,transparent)] motion-reduce:[mask-image:none]">
        <ul className="flex w-max animate-[lf-marquee_40s_linear_infinite] items-center gap-12 pr-12 group-focus-within:[animation-play-state:paused] group-hover:[animation-play-state:paused] motion-reduce:w-auto motion-reduce:animate-none motion-reduce:flex-wrap motion-reduce:justify-center motion-reduce:gap-x-8 motion-reduce:gap-y-1 motion-reduce:pr-0 sm:gap-16 sm:pr-16">
          {[false, true].flatMap((copy) =>
            PARTNERS.map((partner) => (
              <PartnerLink
                key={`${partner.name}${copy ? "-copy" : ""}`}
                partner={partner}
                copy={copy}
              />
            )),
          )}
        </ul>
      </div>
    </section>
  );
}

/** Step 1's art: two example rows, not live leagues. */
function StepLeaguesArt() {
  const rows = [
    { name: "Degen Summer", entry: "$5.00" },
    { name: "Alt Season", entry: "$10.00" },
  ];
  return (
    <div className="flex w-full flex-col gap-2">
      {rows.map((row) => (
        <div
          key={row.name}
          className="flex items-center justify-between rounded-sm bg-surface-bright/60 px-3 py-2 text-xs font-bold"
        >
          <span className="text-text">{row.name}</span>
          <span className="text-text-secondary">{row.entry}</span>
        </div>
      ))}
    </div>
  );
}

const STEP_TEAM = [
  { coinId: "ethereum", label: "ETH" },
  { coinId: "solana", label: "SOL" },
  { coinId: "dogecoin", label: "DOGE" },
  { coinId: "hyperliquid", label: "HYPE" },
] as const;

/** Step 2's art: a captain with the 2× mark, then four starters. */
function StepTeamArt() {
  return (
    <div className="flex items-center gap-3">
      <span className="relative">
        <CoinAvatar coinId="bitcoin" label="BTC" size="slot" />
        <span className="absolute -right-2 -top-2 rounded-full bg-accent px-1.5 py-0.5 text-[0.6rem] font-bold leading-none text-text-inverse">
          2×
        </span>
      </span>
      {STEP_TEAM.map((coin) => (
        <CoinAvatar
          key={coin.coinId}
          coinId={coin.coinId}
          label={coin.label}
          size="matchCoin"
        />
      ))}
    </div>
  );
}

/** Step 3's art: a podium. */
function StepPodiumArt() {
  const block =
    "flex w-12 items-start justify-center rounded-t-sm pt-2 font-display text-xs font-bold";
  return (
    <div className="flex items-end gap-2">
      <span className={cx(block, "h-14 bg-surface-bright text-text")}>2</span>
      <span className={cx(block, "h-20 bg-accent text-text-inverse")}>1</span>
      <span className={cx(block, "h-10 bg-surface-bright text-text")}>3</span>
    </div>
  );
}

const STEPS: ReadonlyArray<{ title: string; body: string; art: ReactNode }> = [
  {
    title: "Join a league",
    body: "Sponsored leagues, Bronze, Silver and Gold tiers, or a private league with your mates.",
    art: <StepLeaguesArt />,
  },
  {
    title: "Build your team",
    body: "Five coins from the league pool. One is your captain and scores double. You're the coach.",
    art: <StepTeamArt />,
  },
  {
    title: "Compete and win",
    body: "Climb the live leaderboard. When the league ends, winners claim USDC straight from the contract.",
    art: <StepPodiumArt />,
  },
];

/** Bar widths are relative to the longest bar, so 30% fills the track. */
const ODDS = [
  { label: "League.fun", share: "~30%", bar: "w-full bg-accent", lead: true },
  { label: "Trading", share: "~10%", bar: "w-1/3 bg-brand", lead: false },
  { label: "Gambling", share: "~3%", bar: "w-[10%] bg-brand", lead: false },
] as const;

const EXAMPLE_PLAYERS = 100;
const EXAMPLE_ENTRY_USD = 5;

/** The fee comes from core, so the example cannot drift from the contract. */
function moneyRows() {
  const { kept } = entryFeeSplitPercents();
  const total = EXAMPLE_PLAYERS * EXAMPLE_ENTRY_USD;
  const fee = (total * kept) / 100;
  return [
    {
      label: `${EXAMPLE_PLAYERS} players × $${EXAMPLE_ENTRY_USD} entry`,
      value: `$${total}`,
      accent: false,
    },
    { label: `Platform fee (${kept}%)`, value: `−$${fee}`, accent: false },
    {
      label: "Prize pool, held onchain",
      value: `$${total - fee}`,
      accent: true,
    },
    {
      label: "Players paid",
      value: `~30 of ${EXAMPLE_PLAYERS}`,
      accent: false,
    },
  ];
}

/**
 * The odds chart. Each bar grows from its start when the chart is first seen:
 * the comparison is the point of the card, so the bars arrive in order.
 */
function OddsBars() {
  const { ref, inView } = useReveal();
  const delays = ["", "[animation-delay:140ms]", "[animation-delay:280ms]"];
  return (
    <dl ref={ref} className="flex flex-col gap-5">
      {ODDS.map((row, index) => (
        <div key={row.label} className="flex flex-col gap-2">
          <div className="flex items-baseline justify-between gap-3 font-bold">
            <dt className="text-text">{row.label}</dt>
            <dd className={row.lead ? "text-accent" : "text-text-secondary"}>
              {row.share}
            </dd>
          </div>
          <div
            aria-hidden="true"
            className="h-2.5 overflow-hidden rounded-full bg-surface-bright/60"
          >
            <div
              className={cx(
                "h-full origin-left rounded-full",
                row.bar,
                inView
                  ? cx("animate-(--lf-anim-grow-x)", delays[index])
                  : "motion-safe:scale-x-0",
              )}
            />
          </div>
        </div>
      ))}
    </dl>
  );
}

/**
 * `/` — the front door, and the marketing home for everybody, signed in or
 * not. A signed-in player sees the same pitch with "Dashboard" in the header.
 *
 * The one redirect is the Farcaster one: a host opens the manifest's homeUrl,
 * which is `/`. That is a host-context decision, not an auth one. `/home` is an
 * alias, so links in the wild still resolve.
 */
export function HomeRoute() {
  if (maybeInMiniApp()) {
    return <Navigate to="/leagues" replace />;
  }
  return <HomePage />;
}

export function HomePage() {
  const { link: cta } = useLandingCta();
  const leagues = useLandingLeagues();

  return (
    // `relative` is what the landing header anchors to.
    <div className="relative min-h-dvh bg-bg text-text">
      <LandingHeader />

      {/* Hero. The art is the LCP element, so it is eager and high priority.
          Full-bleed: the fabric runs edge to edge and the header floats on
          it. The top padding clears the header. */}
      <section className="relative overflow-hidden px-3 pb-12 pt-[calc(72px+var(--lf-safe-top)+3.5rem)] sm:px-4 sm:pb-20 sm:pt-[calc(72px+var(--lf-safe-top)+5.5rem)] md:px-6">
        {/* A phone's hero box is portrait, so object-cover shows only the
            middle of the wide art. The portrait file is that middle, cut at
            full resolution. */}
        <picture>
          <source media={HERO_ART.portraitMedia} srcSet={HERO_ART.portrait} />
          <img
            src={HERO_ART.wide}
            alt=""
            aria-hidden="true"
            fetchPriority="high"
            width={2966}
            height={1720}
            className="pointer-events-none absolute inset-0 size-full scale-105 animate-(--lf-anim-drift) object-cover"
          />
        </picture>
        {/* Copy-legibility scrim, and the fade into the page below. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-linear-to-b from-bg-deep/40 via-bg-deep/30 to-bg"
        />
        <div className="relative mx-auto grid max-w-[1240px] items-center gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)] lg:gap-16">
          <div className="flex min-w-0 flex-col items-start gap-6 px-1 sm:px-5">
            <Title
              as="h1"
              level="hero"
              align="start"
              className={cx(
                "text-[clamp(32px,9.8vw,64px)] font-bold leading-none",
                revealClasses(true),
              )}
            >
              Draft coins.
              <br />
              Beat your friends.
              <br />
              <span className="text-accent">Win USDC.</span>
            </Title>
            <p
              className={cx(
                "max-w-lg text-lg text-text sm:text-xl",
                revealClasses(true, 1),
              )}
            >
              Fantasy sports, but your players are tokens. Pick five coins, name
              a captain, and finish top of the league to take home the prize
              pool.
            </p>
            <div
              className={cx(
                "flex flex-wrap items-center gap-x-8 gap-y-4 pt-2",
                revealClasses(true, 2),
              )}
            >
              <HexCta {...cta}>Play now</HexCta>
              <Link
                {...cta}
                className={cx(
                  "inline-flex min-h-11 items-center border-b border-text/60 text-base font-semibold text-text transition-colors hover:border-accent hover:text-accent",
                  LINK_FOCUS,
                )}
              >
                Create a private league
              </Link>
            </div>
            {leagues.featured ? (
              <div className={cx("max-w-full", revealClasses(true, 3))}>
                <OpenNowPill summary={leagues.featured} nowMs={leagues.nowMs} />
              </div>
            ) : null}
          </div>
          <div className={cx("min-w-0", revealClasses(true, 2))}>
            <HeroLeagueStack state={leagues} />
          </div>
        </div>
      </section>

      <div className="mx-auto flex min-w-0 max-w-[1240px] flex-col gap-16 px-3 pb-10 pt-4 sm:gap-24 sm:px-4 sm:pb-14 md:px-6">
        <BackersBand />

        <section id="how-to-play" className={cx(SECTION, "flex flex-col")}>
          <Reveal>
            <Title
              as="h2"
              level="page"
              className="text-[clamp(26px,6vw,40px)] font-bold"
            >
              Select. Compete. <span className="text-accent">Win.</span>
            </Title>
            <p className="mx-auto mt-3 max-w-md text-center text-lg text-text-secondary">
              The most famous competition between friends, now with coins
              instead of players.
            </p>
          </Reveal>
          <ol className="mt-10 grid gap-4 md:grid-cols-3">
            {STEPS.map((step, index) => (
              <Reveal
                as="li"
                key={step.title}
                // The row rises left to right. Stacked below `md`, each card
                // has its own sighting, so the delay is short enough to pass.
                step={index as RevealStep}
                className={cx(
                  "flex flex-col gap-2 rounded-lg border border-line p-6",
                  glassSurface.card,
                )}
              >
                <div
                  aria-hidden="true"
                  className="mb-4 flex h-32 items-center justify-center rounded-md bg-bg-deep/60 px-4"
                >
                  {step.art}
                </div>
                <span className="font-display text-sm font-bold text-accent">
                  {String(index + 1).padStart(2, "0")}
                </span>
                <Title as="h3" level="panel" className="font-bold">
                  {step.title}
                </Title>
                <p className="text-base text-text-secondary">{step.body}</p>
              </Reveal>
            ))}
          </ol>
        </section>

        <section id="leagues" className={cx(SECTION, "flex flex-col gap-6")}>
          <Reveal className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
            <div>
              <Title
                as="h2"
                level="page"
                align="start"
                className="text-[clamp(26px,6vw,40px)] font-bold"
              >
                Pick your league
              </Title>
              <p className="mt-2 text-lg text-text-secondary">
                New public leagues open in waves on Base and Solana.
              </p>
            </div>
            <Link
              to="/leagues"
              className={cx(
                "inline-flex min-h-11 items-center text-base font-bold text-accent transition-opacity hover:opacity-80",
                LINK_FOCUS,
              )}
            >
              See all leagues →
            </Link>
          </Reveal>
          <Reveal step={1}>
            <LandingLeagueGrid state={leagues} />
          </Reveal>

          <Reveal className="relative overflow-hidden rounded-lg">
            <img
              src="/cover/19.webp"
              alt=""
              aria-hidden="true"
              loading="lazy"
              width={1200}
              height={800}
              className="absolute inset-0 size-full object-cover"
            />
            <div
              aria-hidden="true"
              className="absolute inset-0 bg-linear-to-r from-bg via-bg/80 to-transparent"
            />
            <div className="relative flex max-w-xl flex-col items-start gap-4 p-6 sm:p-14">
              <Title
                as="h2"
                level="page"
                align="start"
                className="font-bold leading-none"
              >
                Your mates.
                <br />
                Your rules.
              </Title>
              <p className="text-lg text-text">
                Create a private league, set your own entry fee, share the code.
                Settle the group chat once and for all.
              </p>
              <HexCta {...cta} size="sm" className="mt-2">
                Create private league
              </HexCta>
            </div>
          </Reveal>
        </section>

        <section
          id="prizes"
          className={cx(SECTION, "grid gap-4 lg:grid-cols-2")}
        >
          <Reveal
            className={cx(
              "flex flex-col gap-6 rounded-lg border border-line p-6 sm:p-10",
              glassSurface.card,
            )}
          >
            <Title as="h2" level="page" align="start" className="font-bold">
              The odds,
              <br />
              <span className="text-accent">for once in your favor</span>
            </Title>
            <OddsBars />
            <p className="text-sm text-text-muted">
              Share of players who come out ahead. By default about 30% of each
              league is paid; some leagues use fixed paid places.
            </p>
          </Reveal>

          <Reveal
            step={1}
            className={cx(
              "flex flex-col gap-6 rounded-lg border border-line p-6 sm:p-10",
              glassSurface.card,
            )}
          >
            <Title as="h2" level="page" align="start" className="font-bold">
              Where the
              <br />
              <span className="text-accent">money goes</span>
            </Title>
            <dl className="flex flex-col divide-y divide-line">
              {moneyRows().map((row) => (
                <div
                  key={row.label}
                  className="flex items-baseline justify-between gap-3 py-3.5"
                >
                  <dt className="text-text-secondary">{row.label}</dt>
                  <dd
                    className={cx(
                      "font-bold tabular-nums",
                      row.accent ? "text-lg text-accent" : "text-text",
                    )}
                  >
                    {row.value}
                  </dd>
                </div>
              ))}
            </dl>
            <p className="text-sm text-text-muted">
              Example. The team never touches the pool: winners claim directly
              from the smart contract.
            </p>
          </Reveal>
        </section>

        <Reveal
          as="section"
          id="faq"
          className={cx(SECTION, "mx-auto w-full max-w-3xl")}
        >
          <Title
            as="h2"
            level="page"
            className="mb-8 text-[clamp(26px,6vw,40px)] font-bold"
          >
            FAQ
          </Title>
          <div className="flex flex-col gap-3">
            {FAQS.map((faq, index) => (
              <details
                key={faq.question}
                open={index === 0}
                className={cx(
                  "group rounded-md border border-line px-5 py-3",
                  glassSurface.card,
                )}
              >
                <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-base font-bold text-text [&::-webkit-details-marker]:hidden">
                  {faq.question}
                  {/* One glyph: the plus turns into a cross when open. */}
                  <span
                    aria-hidden="true"
                    className="text-xl leading-none text-accent transition-transform duration-200 group-open:rotate-45"
                  >
                    +
                  </span>
                </summary>
                <p className="pb-2 pt-1 text-base text-text-secondary group-open:animate-(--lf-anim-fade-in)">
                  {faq.answer}
                </p>
              </details>
            ))}
          </div>
        </Reveal>

        <Reveal as="section" className="relative overflow-hidden rounded-lg">
          {/* The cover drifts. The section clips it, so no edge shows. */}
          <img
            src="/cover/9.webp"
            alt=""
            aria-hidden="true"
            loading="lazy"
            width={1200}
            height={800}
            className="absolute inset-0 size-full animate-(--lf-anim-drift) object-cover"
          />
          <div aria-hidden="true" className="absolute inset-0 bg-bg-deep/45" />
          <div className="relative flex flex-col items-center gap-5 px-6 py-16 text-center sm:py-24">
            <Title
              as="h2"
              level="hero"
              className="text-[clamp(26px,7vw,52px)] font-bold leading-none"
            >
              League.fun is yours.
            </Title>
            <p className="text-lg text-text">
              Draft five coins and see where you land.
            </p>
            <HexCta {...cta}>Play now</HexCta>
          </div>
        </Reveal>

        <HomeFooter />
      </div>
    </div>
  );
}

const FOOTER_LINK = cx(
  "inline-flex min-h-11 items-center text-sm font-medium text-text-secondary transition-colors hover:text-text",
  LINK_FOCUS,
);

/** The landing footer. */
function HomeFooter() {
  return (
    <footer className="flex flex-wrap items-center justify-between gap-x-8 gap-y-2 border-t border-line pt-6">
      <div className="flex flex-wrap items-center gap-x-4">
        <img
          src="/logo.svg"
          alt="League.fun"
          loading="lazy"
          width={323}
          height={75}
          className="h-8 w-auto"
        />
        <p className="text-sm text-text-muted">&copy; 2026 League.fun</p>
      </div>
      <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-6">
        {/* Only when the docs site is deployed: it is a separate host
            (docs/DEPLOY.md §8). */}
        {docsConfigured ? (
          <a
            href={env.docsUrl}
            target="_blank"
            rel="noreferrer noopener"
            className={FOOTER_LINK}
          >
            Docs
          </a>
        ) : null}
        <a href="mailto:business@league.fun" className={FOOTER_LINK}>
          Partner with us
        </a>
        <a
          href="https://discord.gg/wChwkCryVJ"
          target="_blank"
          rel="noreferrer"
          aria-label="Support, on Discord"
          className={FOOTER_LINK}
        >
          Support
        </a>
        <a
          href="https://discord.gg/wChwkCryVJ"
          target="_blank"
          rel="noreferrer"
          className={FOOTER_LINK}
        >
          Discord
        </a>
        <a
          href="https://x.com/Leaguedotfun"
          target="_blank"
          rel="noreferrer"
          className={FOOTER_LINK}
        >
          X
        </a>
      </nav>
    </footer>
  );
}
