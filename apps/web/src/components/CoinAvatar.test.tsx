import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CoinAvatar } from "./CoinAvatar";

/**
 * The three-stage logo chain: curated local set, CoinGecko's URL, tinted ticker
 * circle. A logo that resolves but 404s must never leave a broken image, at any
 * stage — `cryptoIcon.ts` guesses a filename as a last resort, so a resolved
 * path is not a path that exists.
 *
 * Queried by `<img>` rather than `getByRole("img")`: the icon is decorative
 * (`alt=""`), which several role computations map to `presentation`.
 */

const REMOTE = "https://coin-images.coingecko.com/coins/images/1/large/x.png";

afterEach(cleanup);

describe("CoinAvatar", () => {
  it("renders the real logo for a known coin", () => {
    const { container } = render(<CoinAvatar coinId="bitcoin" label="BTC" />);
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/crypto-icons/bitcoin.webp");
    expect(screen.queryByText("BTC")).toBeNull();
  });

  it("loads its logo lazily, because the draft list draws the whole pool", () => {
    const { container } = render(<CoinAvatar coinId="bitcoin" label="BTC" />);
    expect(container.querySelector("img")?.getAttribute("loading")).toBe(
      "lazy",
    );
  });

  it("renders the real logo for a curated RWA token", () => {
    const { container } = render(<CoinAvatar coinId="monad" label="MON" />);
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/new_crypto/monad.webp");
  });

  it("attempts the guessed crypto-icons path for a coin outside the curated JSON, then falls back once it 404s", () => {
    const { container } = render(
      <CoinAvatar coinId="totally-unknown-coin-xyz" label="ZZZZ" />,
    );
    const img = container.querySelector("img");
    // resolveCoinLogoUrl's last-resort guess is unverified, so the component
    // must recover when it does not exist.
    expect(img?.getAttribute("src")).toBe(
      "/crypto-icons/totally-unknown-coin-xyz.webp",
    );
    expect(screen.queryByText("ZZZZ")).toBeNull();

    fireEvent.error(img as HTMLImageElement);

    expect(screen.getByText("ZZZZ")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders the tinted ticker circle immediately when there is nothing to resolve", () => {
    // No coinId and an unmapped symbol: resolveCoinLogoUrl returns null, so
    // there is no guessed path to attempt.
    const { container } = render(<CoinAvatar coinId="" label="ZZZZ" />);
    expect(screen.getByText("ZZZZ")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("truncates the label to 4 characters in the fallback", () => {
    render(<CoinAvatar coinId="" label="HYPERLONG" />);
    expect(screen.getByText("HYPE")).toBeTruthy();
  });

  it("falls back to the tinted ticker circle when a real, curated logo fails to load", () => {
    const { container } = render(<CoinAvatar coinId="bitcoin" label="BTC" />);
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    fireEvent.error(img as HTMLImageElement);
    expect(screen.getByText("BTC")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("prefers the curated local logo over CoinGecko's", () => {
    // The curated set is service-worker cached, so an installed PWA draws it
    // offline. The remote URL answers the long tail, not the common case.
    const { container } = render(
      <CoinAvatar coinId="bitcoin" label="BTC" imageUrl={REMOTE} />,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/crypto-icons/bitcoin.webp",
    );
  });

  it("falls through curated → CoinGecko → ticker circle, one stage per failure", () => {
    // The whole chain in one test, because the order is the behavior: a coin
    // outside the curated set 404s its guessed local path, and CoinGecko's URL
    // is what renders.
    const { container } = render(
      <CoinAvatar coinId="pons-unknown-xyz" label="PONS" imageUrl={REMOTE} />,
    );

    const guessed = container.querySelector("img");
    expect(guessed?.getAttribute("src")).toBe(
      "/crypto-icons/pons-unknown-xyz.webp",
    );

    fireEvent.error(guessed as HTMLImageElement);

    // Stage 2, not the ticker circle.
    const remote = container.querySelector("img");
    expect(remote?.getAttribute("src")).toBe(REMOTE);
    expect(screen.queryByText("PONS")).toBeNull();

    fireEvent.error(remote as HTMLImageElement);

    // The circle must stay: a chain that forgot the first failure loops back
    // to the local guess forever.
    expect(screen.getByText("PONS")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("forgets a failure when the SAME instance is handed a different coin", () => {
    // A team-panel slot keeps its avatar instance while the coin in it changes.
    // The previous coin's 404 must not send the new one to the ticker circle.
    const { container, rerender } = render(
      <CoinAvatar coinId="pons-unknown-xyz" label="PONS" imageUrl={null} />,
    );
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    expect(screen.getByText("PONS")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();

    rerender(<CoinAvatar coinId="bitcoin" label="BTC" imageUrl={null} />);

    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("/crypto-icons/bitcoin.webp");
    expect(screen.queryByText("PONS")).toBeNull();
  });

  it("retries a remote logo when the SAME coin is handed a new url", () => {
    const { container, rerender } = render(
      <CoinAvatar coinId="pons-unknown-xyz" label="PONS" imageUrl={REMOTE} />,
    );
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    fireEvent.error(container.querySelector("img") as HTMLImageElement);
    expect(screen.getByText("PONS")).toBeTruthy();

    const fresh =
      "https://coin-images.coingecko.com/coins/images/2/large/y.png";
    rerender(
      <CoinAvatar coinId="pons-unknown-xyz" label="PONS" imageUrl={fresh} />,
    );
    // Identity changed (new url), so the chain restarts at the local guess.
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/crypto-icons/pons-unknown-xyz.webp",
    );
  });

  it("uses CoinGecko's logo directly when nothing local resolves at all", () => {
    // No coinId, so `resolveCoinLogoUrl` has neither a mapping nor a filename
    // to guess, and stage 2 is the first stage that exists.
    const { container } = render(
      <CoinAvatar coinId="" label="PONS" imageUrl={REMOTE} />,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(REMOTE);
  });

  it("treats an empty or null imageUrl as no logo at all", () => {
    // The API sends "" on a lookup failure, and an empty src is a request for
    // the current page.
    for (const imageUrl of ["", null, undefined]) {
      const { container } = render(
        <CoinAvatar coinId="" label="PONS" imageUrl={imageUrl} />,
      );
      expect(container.querySelector("img")).toBeNull();
      expect(screen.getByText("PONS")).toBeTruthy();
      cleanup();
    }
  });

  it("gives lineup its own smaller size, not row's sm:size-12", () => {
    // Tailwind orders `size-*` utilities and their `sm:` variants by value in
    // one shared block, so a same-tier className override on `row` cannot
    // reliably beat its baked-in `sm:size-12`. `lineup` must be a real
    // branch on `size` instead.
    const { container } = render(
      <CoinAvatar coinId="bitcoin" label="BTC" size="lineup" />,
    );
    const avatar = container.querySelector('[data-slot="coin-avatar"]');
    expect(avatar?.className).toContain("size-5");
    expect(avatar?.className).toContain("sm:size-6");
    expect(avatar?.className).not.toContain("sm:size-12");
  });

  it("draws no direction badge when the caller passes none", () => {
    // A coin outside a team — the picker's own rows, the marketing marquee —
    // has no direction to report, and must not invent one.
    const { container } = render(<CoinAvatar coinId="bitcoin" label="BTC" />);
    expect(container.querySelector('[data-slot="coin-direction"]')).toBeNull();
    expect(screen.queryByText("Up")).toBeNull();
  });

  it("badges an Up coin, in words as well as colour", () => {
    const { container } = render(
      <CoinAvatar coinId="bitcoin" label="BTC" direction="up" />,
    );
    const badge = container.querySelector('[data-slot="coin-direction"]');
    expect(badge?.getAttribute("data-direction")).toBe("up");
    expect(screen.getByText("Up")).toBeTruthy();
  });

  it("badges a Down coin", () => {
    const { container } = render(
      <CoinAvatar coinId="bitcoin" label="BTC" direction="down" />,
    );
    expect(
      container
        .querySelector('[data-slot="coin-direction"]')
        ?.getAttribute("data-direction"),
    ).toBe("down");
    expect(screen.getByText("Down")).toBeTruthy();
  });

  it("keeps the badge OUTSIDE the aria-hidden avatar, so the word survives", () => {
    // The circle itself is decorative and hidden from the accessibility tree.
    // A badge rendered inside it would take its sr-only text down with it.
    const { container } = render(
      <CoinAvatar coinId="bitcoin" label="BTC" direction="down" />,
    );
    const avatar = container.querySelector('[data-slot="coin-avatar"]');
    expect(avatar?.getAttribute("aria-hidden")).toBe("true");
    expect(avatar?.textContent).not.toContain("Down");
  });

  it("badges the ticker-circle fallback too, not only the logo", () => {
    // The two branches render different boxes; both are wrapped by the same
    // badge, so a coin with no logo still says which way it bets.
    const { container } = render(
      <CoinAvatar coinId="" label="ZZZZ" direction="down" />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("ZZZZ")).toBeTruthy();
    expect(screen.getByText("Down")).toBeTruthy();
  });

  it("gives the same coin id the same tone in the fallback, deterministically", () => {
    const first = render(<CoinAvatar coinId="" label="AAAA" />);
    const classNameA = first.container.querySelector(
      '[data-slot="coin-avatar"]',
    )?.className;
    cleanup();

    const second = render(<CoinAvatar coinId="" label="AAAA" />);
    const classNameB = second.container.querySelector(
      '[data-slot="coin-avatar"]',
    )?.className;

    expect(classNameA).toBeTruthy();
    expect(classNameA).toBe(classNameB);
  });
});

/**
 * Every shippable `.tsx` module: a JSX element can only appear in one, and
 * tests are not in the bundle.
 */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(entry) && !/\.test\.tsx$/.test(entry) ? [path] : [];
  });
}

/** One `<CoinAvatar … />` element, props included, nesting ignored. */
const COIN_AVATAR_ELEMENT = /<CoinAvatar\b[^>]*?\/>/gs;

/**
 * `cx` joins classes and does not merge them, so a `size-*` class passed in
 * `className` competes with the size table's own on stylesheet order and
 * loses whenever the table's value sorts later. Two call sites did exactly
 * that: the standings row asked for 20px coins and drew 30px ones, clipping
 * the fifth, and the match card asked for 26px and drew 30px in a 28px cell.
 * Nothing else fails — the page renders — so this is the check that notices.
 */
describe("a CoinAvatar call site names a size and never overrides one", () => {
  it("passes no size-* class through className", () => {
    // vitest runs from the package root, and `import.meta.url` is not a file
    // URL under the jsdom environment this suite shares with the components.
    const srcRoot = join(process.cwd(), "src");
    const offenders = sourceFiles(srcRoot).flatMap((path) => {
      const source = readFileSync(path, "utf8");
      return [...source.matchAll(COIN_AVATAR_ELEMENT)]
        .filter((match) => /\bsize-\[?\d/.test(match[0]))
        .map(() => path.slice(srcRoot.length + 1));
    });
    expect(offenders).toEqual([]);
  });
});
