import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  button,
  card,
  color,
  effect,
  field,
  gem,
  glass,
  leading,
  podium,
  proTag,
  radius,
  rank,
  tag,
  text,
} from "@leaguefun/tokens";
import { describe, expect, it } from "vitest";

/**
 * The design tokens, pinned.
 *
 * They live here rather than in `packages/tokens` because that package ships no
 * test runner, and apps/web already depends on it, runs vitest, and imports
 * both the typed module and the stylesheet.
 *
 * Two things are checked:
 *
 *  1. The values Figma specifies. Every number below comes from the design
 *     file's node JSON, and the node id is named so a reader can go and look.
 *  2. That `tokens.css` and `tokens.ts` agree. They carry the same values, must
 *     change together, and are edited by hand.
 */

/**
 * The stylesheet, read off disk.
 *
 * A `?raw` CSS import returns an EMPTY STRING under vitest unless `test.css` is
 * enabled, which would compile every stylesheet in the app on every run. This
 * walks upward from the working directory until the repo's own file appears, so
 * the suite reads a checked-in file and nothing else on the machine, from the
 * workspace or the repo root. (`import.meta.url` is an http URL under jsdom, so
 * it cannot anchor the lookup.)
 */
function repoFile(relative: string): string {
  let dir = process.cwd();
  for (let up = 0; up < 6; up += 1) {
    const candidate = join(dir, relative);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`${relative} not found at or above ${process.cwd()}`);
}

const tokensCss = readFileSync(
  repoFile("packages/tokens/src/tokens.css"),
  "utf8",
);

const themeCss = readFileSync(
  repoFile("packages/tokens/src/theme.css"),
  "utf8",
);

/** Collapse whitespace so a prettified multi-line CSS value can be compared. */
function cssVar(name: string): string {
  const match = tokensCss.match(new RegExp(`${name}:\\s*([^;]+);`, "s"));
  if (!match?.[1]) throw new Error(`${name} is not defined in tokens.css`);
  return match[1].replace(/\s+/g, " ").trim();
}

describe("league card border (Figma 851:585 / 621 / 740 / 799 / 835)", () => {
  it("is one white hairline for every state, with no purple variant", () => {
    expect(card.border).toBe("rgba(255, 255, 255, 0.2)");
    expect(cssVar("--lf-card-border")).toBe("rgba(255, 255, 255, 0.2)");
  });

  it("no longer carries a separate completed border", () => {
    // A completed league differs by the glow alone, so a second border token
    // would be a second way to say the same thing.
    expect(tokensCss).not.toContain("--lf-card-border-completed");
    expect(card).not.toHaveProperty("borderCompleted");
  });
});

describe("glass surfaces", () => {
  it("carries Figma's third, darker card gradient (905:910 / 905:1486)", () => {
    const expected =
      "radial-gradient( 45.97% 72.46% at 50% -2.69%, rgba(88, 1, 170, 0.3) 5.41%, rgba(24, 17, 33, 0.3) 74.39% )";
    expect(cssVar("--lf-glass-card-deep")).toBe(expected);
    expect(glass.cardDeep.replace(/\s+/g, " ")).toBe(
      "radial-gradient(45.97% 72.46% at 50% -2.69%, rgba(88, 1, 170, 0.3) 5.41%, rgba(24, 17, 33, 0.3) 74.39%)",
    );
  });

  it("leaves the modal-purple card gradient alone", () => {
    // --lf-glass-card is the gradient that matches Figma's modal family;
    // --lf-glass-card-deep is an addition, not a replacement.
    expect(glass.card).toContain("rgba(119, 4, 227, 0.3)");
    expect(glass.modal).toContain("rgba(119, 4, 227, 0.3)");
  });

  it("keeps the inset hairline every glass surface shares", () => {
    expect(glass.insetHairline).toBe(
      "0 0 1px 0.5px rgba(255, 255, 255, 0.5) inset",
    );
    expect(cssVar("--lf-glass-inset-hairline")).toBe(glass.insetHairline);
  });

  it('pairs the modal wash with a full-opacity edge (Figma "Hedaer" 713:592 — [sic], the layer\'s own name)', () => {
    // The edge is glass.modal's first stop at full opacity.
    expect(glass.modalEdge).toBe("#7704e3");
  });
});

describe("podium grounds", () => {
  const squeeze = (value: string) => value.replace(/\s+/g, "");

  it.each([
    ["--lf-podium-gold", podium.gold],
    ["--lf-podium-silver", podium.silver],
    ["--lf-podium-bronze", podium.bronze],
  ] as const)("%s agrees between tokens.css and tokens.ts", (name, value) => {
    expect(squeeze(cssVar(name))).toBe(squeeze(value));
  });

  it("gives first place a bigger ellipse, lit from the card's own top edge", () => {
    // The whole difference between the leader and the middle card: gold's wash
    // starts at the card's top edge (50% 0%) and is wider and taller, while
    // silver and bronze reuse glass.card's ellipse and are lit from ABOVE the
    // panel (-17.67%).
    expect(podium.gold).toContain("75.41% 92.25% at 50% 0%");
    expect(podium.silver).toContain("62.94% 77% at 50% -17.67%");
    expect(podium.bronze).toContain("62.94% 77% at 50% -17.67%");
    expect(glass.card).toContain("62.94% 77% at 50% -17.67%");
  });

  it("tints gold, silver and bronze and nothing else", () => {
    // Same 0.3 paint opacity as every other glass surface; the metal is the
    // only variable.
    expect(podium.gold).toContain("rgba(255, 205, 3, 0.3)");
    expect(podium.silver).toContain("rgba(197, 197, 197, 0.3)");
    expect(podium.bronze).toContain("rgba(131, 48, 0, 0.3)");
  });
});

describe("button tokens (Figma 554:356 / 645:1198)", () => {
  it("gives the secondary edge its own opaque-white token", () => {
    expect(button.border).toBe("#ffffff");
    expect(cssVar("--lf-button-border")).toBe("#ffffff");
  });

  it("leaves the shared hairline at 10% for everything else", () => {
    expect(color.line).toBe("rgba(255, 255, 255, 0.1)");
  });

  it("defines the hover glow as a 11.8px drop shadow in #78d900", () => {
    expect(color.accentGlow).toBe("#78d900");
    expect(cssVar("--lf-accent-glow")).toBe("#78d900");
    expect(effect.glowHover).toBe("0 0 11.8px 0 #78d900");
    // The CSS composes it from the color token rather than repeating it.
    expect(cssVar("--lf-glow-hover")).toBe(
      "0 0 11.8px 0 var(--lf-accent-glow)",
    );
  });

  it("keeps accent-bright, which other surfaces still use", () => {
    expect(color.accentBright).toBe("#cfff99");
    expect(cssVar("--lf-accent-bright")).toBe("#cfff99");
  });
});

describe("rank tiers (Figma Tags 1049:404)", () => {
  it.each([
    ["rookie", ["#6a3a0a", "#7e511e", "#edba7f", "#7c562a", "#6a3a0a"]],
    ["expert", ["#494949", "#8c8c8c", "#f4f4f4", "#818181", "#515151"]],
    ["master", ["#ffc038", "#a67400", "#fff0a5", "#a67400", "#ffc038"]],
    ["pro", ["#8bff38", "#5ea600", "#cbffa5", "#5ea600", "#8bff38"]],
  ] as const)("exposes %s's five stops individually", (tier, stops) => {
    // The gem's SVG needs colors, not a gradient string; the gradient is
    // composed FROM these so the icon and the badge cannot drift.
    stops.forEach((stop, index) => {
      expect(cssVar(`--lf-rank-${tier}-${index}`)).toBe(stop);
    });
  });

  it.each(["rookie", "expert", "master", "pro"] as const)(
    "builds %s the same way: 225deg, shared sheen offsets",
    (tier) => {
      expect(rank[tier].gradient).toContain("linear-gradient(225deg");
      expect(rank[tier].gradient).toContain("43.74%");
      expect(rank[tier].gradient).toContain("50.81%");
      expect(rank[tier].gradient).toContain("56.21%");
    },
  );

  it("takes PRO's TIER gradient from the canonical RANK swatch list", () => {
    // The Colors frame (1063:1867) draws all four tiers identically. The Tags
    // pill's STROKE is a different paint on a different node, and its colors
    // live on --lf-rank-pro-edge-*.
    expect(rank.pro.gradient).toBe(
      "linear-gradient(225deg, #8bff38 0%, #5ea600 43.74%, #cbffa5 50.81%, #5ea600 56.21%, #8bff38 100%)",
    );
    expect(rank.pro.solid).toBe("#8bff38");
  });

  it("keeps the pill's stroke colours as their own edge tokens", () => {
    const edge = ["#548b14", "#8de529", "#c4ff81", "#8de529", "#548b14"];
    edge.forEach((stop, index) => {
      expect(cssVar(`--lf-rank-pro-edge-${index}`)).toBe(stop);
    });
    expect(proTag.edge).toContain("180deg");
    expect(proTag.edgeWidth).toBe(2);
  });

  it("gives the PRO pill the radial FILL Figma paints inside its ring", () => {
    // The pill is not see-through: Figma paints a radial fill inside the ring
    // (Rectangle 85, stops 15%/80%). Both stops are accent tokens, so the CSS
    // composes them rather than repeating the hexes.
    expect(proTag.fill).toBe(
      "radial-gradient(68.55% 200.29% at 52.37% -26%, #cfff99 15%, #8de529 80%)",
    );
    // Figma darkens that fill with an INNER_SHADOW; the pill wears it and the
    // glow together, since both are box-shadow.
    expect(cssVar("--lf-rank-pro-inner")).toBe(
      "inset 0 0 12px rgba(0, 0, 0, 0.5)",
    );
    expect(cssVar("--lf-rank-pro-fill").replace(/\s+/g, " ")).toBe(
      "radial-gradient( 68.55% 200.29% at 52.37% -26%, var(--lf-accent-bright) 15%, var(--lf-accent) 80% )",
    );
  });

  it("replaces the legacy facet colours with one black inner shadow", () => {
    expect(gem.shade).toBe("#000000");
    // Figma stores a blur RADIUS of 7.2; SVG wants half of it.
    expect(gem.shadeBlur).toBe(3.6);
    expect(gem.shadeSpread).toBe(1);
    for (const facet of ["face-top", "face-bottom", "bevel", "highlight"]) {
      expect(tokensCss).not.toContain(`--lf-rank-rookie-${facet}`);
    }
  });
});

describe("semantic colours (Figma Colors 1063:1867 SEMANTIC + Alerts 655:568)", () => {
  it("takes Negative and Warning from the file, not from Tailwind", () => {
    // Corroborated twice: the SEMANTIC swatch list names them, and the Alert
    // components stroke themselves in exactly these colors.
    expect(color.danger).toBe("#ff1e1e");
    expect(color.warn).toBe("#ffbf0d");
    expect(cssVar("--lf-danger")).toBe("#ff1e1e");
    expect(cssVar("--lf-warn")).toBe("#ffbf0d");
  });

  it("stops conflating the warning colour with the Master rank", () => {
    // The Master gradient's endpoint is a real color, but it is
    // rank.master.solid and not the warning color.
    expect(rank.master.solid).toBe("#ffc038");
    expect(color.warn).not.toBe(rank.master.solid);
  });

  it("drops Tailwind's red, which appears nowhere in the design file", () => {
    // Matched as a DECLARED VALUE rather than anywhere in the file: the
    // stylesheet's own comment names the retired color, so a reader who greps
    // for it lands on the explanation.
    expect(tokensCss).not.toMatch(/:\s*#ef4444\s*;/);
    expect(color.dangerSoft).toBe("rgba(255, 30, 30, 0.16)");
    // The Privy modal's error tint must not hardcode the same red; a literal
    // cannot follow the token.
    const themeCss = readFileSync(
      repoFile("packages/tokens/src/theme.css"),
      "utf8",
    );
    expect(themeCss).not.toMatch(/:\s*rgba\(239, 68, 68/);
  });

  it("names a disabled fill per button family", () => {
    expect(color.accentDisabled).toBe("#73934f");
    expect(color.buttonDisabled).toBe("#a3a3a3");
    expect(cssVar("--lf-accent-disabled")).toBe("#73934f");
    expect(cssVar("--lf-button-disabled")).toBe("#a3a3a3");
  });
});

describe("text colours", () => {
  it("paints text-secondary at the swatch's 75%, not its caption's 50%", () => {
    // The "Text secondary/disabled" RECTANGLE is 75% and its caption reads
    // 50%. The same frame captions the 20% card border as 50% too, so the
    // paint is the authority, not the caption. The search bar's placeholder
    // (655:568) is 75% as well.
    expect(color.textSecondary).toBe("rgba(255, 255, 255, 0.75)");
    expect(cssVar("--lf-text-secondary")).toBe("rgba(255, 255, 255, 0.75)");
  });

  it("keeps text-muted as a documented v2-only third step", () => {
    expect(color.textMuted).toBe("rgba(255, 255, 255, 0.56)");
  });
});

describe("typography (Figma Font 557:392)", () => {
  it("covers all seven sizes Figma's named styles use", () => {
    // 12 Body 4, 14 Body 3, 16 Body 2/CTA Small, 20 Body 1/CTA/H3,
    // 24 Subtitle 1/H2, 40 H1/Data Output 2, 64 Welcome title/Data Output 1.
    for (const size of [12, 14, 16, 20, 24, 40, 64]) {
      expect(Object.values(text)).toContain(size);
    }
  });

  it("adds the 64px step, which had no token at all", () => {
    // A token, but no `Title` level: the only heading at 64px is the marketing
    // hero, whose wordmark half is a fixed-size image the text shares a
    // baseline with.
    expect(text["5xl"]).toBe(64);
    expect(cssVar("--lf-text-5xl")).toBe("4rem");
  });

  it("keeps 18 and 32 as the two v2-only steps Figma never names", () => {
    // Deviations, not oversights: Title's `panel`/`card` levels use 18px, and
    // every league-card heading is one of those.
    expect(text.lg).toBe(18);
    expect(text["3xl"]).toBe(32);
  });

  it("names the two line-height ratios, one per face", () => {
    // Unbounded 64/79.36, 40/49.6, 24/29.76, 20/24.8 all = 1.24.
    // Space Grotesk 20/25.52, 16/20.416, 14/17.864, 12/15.312 all = 1.276.
    expect(leading.display).toBeCloseTo(79.36 / 64, 4);
    expect(leading.display).toBeCloseTo(24.8 / 20, 4);
    expect(leading.body).toBeCloseTo(25.52 / 20, 4);
    expect(leading.body).toBeCloseTo(15.312 / 12, 4);
    expect(cssVar("--lf-leading-display")).toBe("1.24");
    expect(cssVar("--lf-leading-body")).toBe("1.276");
  });
});

describe("form fields (Figma Input 655:568)", () => {
  it("shares one box across all five states", () => {
    // The ground is --lf-surface ALIASED, not a second literal: Figma paints
    // the field box in the same color as a secondary button, and two literals
    // that must stay equal are two chances to drift.
    expect(field.bg).toBe(color.surface);
    expect(cssVar("--lf-field-bg")).toBe("var(--lf-surface)");
    expect(field.radius).toBe(10);
    expect(field.height).toBe(50);
    expect(field.paddingX).toBe(20);
    expect(radius.xs).toBe(10);
    expect(cssVar("--lf-radius-xs")).toBe("10px");
  });

  it("makes the EDGE the state, at rest and once active", () => {
    expect(field.border).toBe("rgba(255, 255, 255, 0.5)");
    expect(field.borderActive).toBe("#ffffff");
    expect(cssVar("--lf-field-border")).toBe("rgba(255, 255, 255, 0.5)");
    expect(cssVar("--lf-field-border-active")).toBe("#ffffff");
  });

  it("keeps the field edge distinct from the 10% shared hairline", () => {
    expect(field.border).not.toBe(color.line);
  });
});

describe("status tags and the selected card", () => {
  it("paints a neutral chip as a lit radial, never a flat fill", () => {
    // Figma's "League Status - Joined" (Tags 1049:404). A flat surface-bright
    // chip is darker than the glass card's own lit top edge, so it reads as a
    // hole punched in the card.
    expect(tag.neutral).toBe(
      "radial-gradient(46.58% 205% at 51.75% -66.67%, #5801aa 0%, #100118 100%)",
    );
    expect(tag.neutralBorder).toBe("#403446");
    expect(cssVar("--lf-tag-neutral-border")).toBe("#403446");
  });

  it("gives the selected card its own glass, as Figma names it", () => {
    // The Colors frame lists "Card selected" as its own swatch: cardDeep's
    // purple and its 5.41%/74.39% stops, at double opacity, lit from BELOW.
    expect(glass.cardSelected).toBe(
      "radial-gradient(84.18% 132.67% at 50% 121.88%, rgba(88, 1, 170, 0.6) 5.41%, rgba(24, 17, 33, 0.6) 74.39%)",
    );
    expect(glass.cardSelected).toContain("5.41%");
    expect(glass.cardSelected).toContain("74.39%");
    expect(glass.cardDeep).toContain("5.41%");
    // The difference is the opacity and the ellipse, nothing else.
    expect(glass.cardSelected).toContain("0.6)");
    expect(glass.cardDeep).toContain("0.3)");
  });
});

describe("the league card's shadow is composed, never stacked", () => {
  /**
   * Two box-shadow utilities on one element do not add up: the later rule in
   * the compiled stylesheet wins outright, so a `hover:` glow beside a
   * resting one REPLACES it. A completed card therefore lost its 30px prize
   * halo — the one thing that marks it completed (Figma 851:740) — the
   * moment a pointer arrived. theme.css composes each state into a single
   * utility for the same reason --shadow-badge-pro is one.
   *
   * This reads theme.css rather than a component, because the composition is
   * what has to hold; `packages/ui/src/ui.test.tsx` pins that the card asks
   * for one utility per state.
   */
  const themeVar = (name: string): string => {
    const match = themeCss.match(new RegExp(`${name}:\\s*([^;]+);`, "s"));
    if (!match?.[1]) throw new Error(`${name} is not defined in theme.css`);
    return match[1].replace(/\s+/g, " ").trim();
  };

  it("gives a completed card the prize glow at rest AND under the pointer", () => {
    expect(themeVar("--shadow-card-completed")).toContain(
      "var(--lf-glow-accent)",
    );
    expect(themeVar("--shadow-card-completed-hover")).toContain(
      "var(--lf-glow-accent)",
    );
    // ...and the hover state adds the button glow rather than swapping it in.
    expect(themeVar("--shadow-card-completed-hover")).toContain(
      "var(--lf-glow-hover)",
    );
  });

  it("puts the pane's drop on every card state, because the shell clips its panel", () => {
    for (const state of [
      "--shadow-card",
      "--shadow-card-hover",
      "--shadow-card-completed",
      "--shadow-card-completed-hover",
    ]) {
      expect(themeVar(state)).toContain("var(--lf-glass-liquid-drop)");
    }
  });

  it("keeps the drop out of the edge, so a clipped pane can take one without the other", () => {
    expect(cssVar("--lf-glass-liquid-edge")).not.toContain("32px");
    expect(themeVar("--shadow-glass-liquid-edge")).not.toContain(
      "var(--lf-glass-liquid-drop)",
    );
    expect(themeVar("--shadow-glass-liquid")).toContain(
      "var(--lf-glass-liquid-drop)",
    );
  });
});

describe("tokens.css and tokens.ts agree", () => {
  it.each([
    ["--lf-bg", color.bg],
    ["--lf-surface", color.surface],
    ["--lf-accent", color.accent],
    ["--lf-accent-glow", color.accentGlow],
    ["--lf-text-inverse", color.textInverse],
    ["--lf-card-bg", card.bg],
    ["--lf-card-border", card.border],
    ["--lf-button-border", button.border],
    ["--lf-glow", effect.glow],
    ["--lf-glow-accent", effect.glowAccent],
    ["--lf-glass-blur", glass.blur],
    ["--lf-rank-pro", rank.pro.solid],
    ["--lf-rank-gem-shade", gem.shade],
    ["--lf-danger", color.danger],
    ["--lf-warn", color.warn],
    ["--lf-text-secondary", color.textSecondary],
    ["--lf-accent-disabled", color.accentDisabled],
    ["--lf-button-disabled", color.buttonDisabled],
    ["--lf-field-border", field.border],
    ["--lf-field-border-active", field.borderActive],
    ["--lf-tag-neutral-border", tag.neutralBorder],
    ["--lf-glass-modal-edge", glass.modalEdge],
    ["--lf-violet", color.violet],
    ["--lf-violet-soft", color.violetSoft],
    ["--lf-panel-violet", color.panelViolet],
    ["--lf-panel-glass", color.panelGlass],
    ["--lf-glow-violet", effect.glowViolet],
    ["--lf-glow-live", effect.glowLive],
    ["--lf-glow-tile", effect.glowTile],
    ["--lf-text-glow-accent", effect.textGlowAccent],
    ["--lf-text-shadow-hero", effect.textShadowHero],
  ] as const)("%s", (name, value) => {
    expect(cssVar(name)).toBe(value);
  });

  /**
   * The liquid-glass values, which the table above cannot carry as they are:
   * the sheen is prettified over several lines in CSS against a one-line TS
   * string, and `saturate` is a number in TS against a unitless CSS value.
   * Both sides are compared with whitespace squeezed out and the TS side
   * stringified, so what is pinned is the values themselves.
   */
  it.each([
    ["--lf-glass-liquid-sheen", glass.liquidSheen],
    ["--lf-glass-liquid-edge", glass.liquidEdge],
    ["--lf-glass-liquid-drop", glass.liquidDrop],
    ["--lf-glass-shell", glass.shell],
    ["--lf-glass-saturate", glass.saturate],
    ["--lf-ambient", effect.ambient],
  ] as const)("%s agrees between tokens.css and tokens.ts", (name, value) => {
    const squeeze = (raw: string) => raw.replace(/\s+/g, "");
    expect(squeeze(cssVar(name))).toBe(squeeze(String(value)));
  });

  it("keeps every gradient token identical on both sides", () => {
    // The CSS composes each gradient from per-stop variables and the formatter
    // breaks it over lines, so both sides are compared with whitespace
    // squeezed out: the colors and offsets are what must match.
    const squeeze = (value: string) => value.replace(/\s+/g, "");
    for (const tier of ["rookie", "expert", "master", "pro"] as const) {
      const composed = cssVar(`--lf-rank-${tier}-gradient`).replace(
        /var\(--lf-rank-\w+-(\d)\)/g,
        (_match, index: string) => cssVar(`--lf-rank-${tier}-${index}`),
      );
      expect(squeeze(composed)).toBe(squeeze(rank[tier].gradient));
    }
  });
});

/**
 * The Privy sign-in sheet's stacking. The two halves pull in opposite
 * directions, so pinning only one is how the sheet breaks next, and nothing
 * catches it at runtime: jsdom does not paint, and the browser suite has no
 * Privy app id to open a real sheet with.
 *
 * Privy nests the sheet in two nodes:
 *
 * - `#privy-modal-content`, the panel, sits inside a Headless UI dialog panel
 *   carrying a transform. A transform creates a stacking context, so the
 *   panel's own z-index is trapped there and its subtree participates at
 *   `auto`. A z-index on the BACKDROP therefore outranks the panel and paints
 *   the dim over the sheet.
 * - `#privy-dialog`, the ancestor above that transform, is not trapped. Its
 *   z-index is the only thing clearing the app shell, and this stylesheet is
 *   its only source — Privy ships none. Without it the `z-40` header paints
 *   over the dim, and on a phone a tab bar link takes the tap meant for the
 *   sheet's bottom control.
 *
 * So: nothing on the backdrop, and something above the app's ladder (header
 * and tab bar 40, dialogs 50, toaster 60) on the dialog.
 */
describe("the Privy sheet's stacking", () => {
  it("declares no z-index on #privy-dialog-backdrop", () => {
    const rule = themeCss.match(/#privy-dialog-backdrop\s*\{([^}]*)\}/);
    expect(rule, "#privy-dialog-backdrop rule not found").not.toBeNull();
    expect(rule?.[1]).not.toMatch(/z-index/);
  });

  it("keeps a z-index on #privy-dialog that clears the app shell", () => {
    const rule = themeCss.match(
      /#privy-dialog,\s*#privy-modal-content\s*\{([^}]*)\}/,
    );
    expect(rule, "#privy-dialog rule not found").not.toBeNull();
    const declared = rule?.[1]?.match(/z-index:\s*(\d+)/)?.[1];
    expect(declared, "#privy-dialog declares no z-index").toBeDefined();
    expect(Number(declared)).toBeGreaterThan(60);
  });
});
