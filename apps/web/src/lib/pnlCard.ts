import {
  type BadgeTier,
  formatDate,
  formatDateTime,
  formatLp,
  formatRoiPercent,
  formatUsdc,
  type PnlTier,
  type SharePnLCard,
} from "@leaguefun/core";
import { color, proTag, rank } from "@leaguefun/tokens";
import { resolveCoinLogoUrl } from "./cryptoIcon";

/**
 * Renders a `SharePnLCard` (the pure view-model from `@leaguefun/core`'s
 * `pnl.ts`) to a `<canvas>`, and turns that canvas into a downloadable PNG.
 *
 * Drawn with the 2D context rather than rasterizing a DOM tree with
 * `html-to-image`: that adds a dependency and a CSS-inlining pass that goes
 * stale the moment a font or a gradient does not serialize the way the browser
 * painted it. The same canvas element is the on-screen preview (see
 * `SharePnLModal.tsx`), so there is one rendering of the card rather than a
 * DOM version and a raster version that can drift apart.
 *
 * DOM-only (Image, canvas, document.fonts), so it cannot live in
 * `@leaguefun/core`, which stays platform-agnostic for Expo.
 */

/** The card's reference size. Exported so the modal can size its container. */
export const PNL_CARD_WIDTH = 600;
export const PNL_CARD_HEIGHT = 400;

/** Drawn at 2x so a shared/downloaded PNG looks sharp on a retina screen. */
const PIXEL_RATIO = 2;

const TIER_ART: Record<PnlTier, string> = {
  none: "/pnl/pnl-no-win.webp",
  win: "/pnl/pnl-win.webp",
  good: "/pnl/pnl-good-win.webp",
  high: "/pnl/pnl-high-win.webp",
};

/** The real lockup (glyph + LEAGUE + sparkle + FUN) — see `LandingHeader`. */
const LOGO_SRC = "/logo.svg";

/**
 * The two content panels (earnings, stats): a neutral translucent grey per
 * Figma, not `@leaguefun/tokens`' purple-tinted `color.glass`. That token is
 * the app's glass-panel recipe; this card's panels are their own design.
 */
const PANEL_FILL = "rgba(196, 196, 204, 0.14)";
const PANEL_STROKE = "rgba(255, 255, 255, 0.18)";

/** The background art path for a tier. Pure, so it is unit-testable. */
export function pnlArtSrc(tier: PnlTier): string {
  return TIER_ART[tier];
}

export interface CoverRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * `background-size: cover` as plain geometry: scale the source up or down
 * until it fills the box in both dimensions, centering the overflow. Pure, so
 * it is unit-testable without a real 2D context.
 */
export function coverFit(
  srcWidth: number,
  srcHeight: number,
  boxWidth: number,
  boxHeight: number,
): CoverRect {
  if (srcWidth <= 0 || srcHeight <= 0) {
    return { x: 0, y: 0, width: boxWidth, height: boxHeight };
  }
  const scale = Math.max(boxWidth / srcWidth, boxHeight / srcHeight);
  const width = srcWidth * scale;
  const height = srcHeight * scale;
  return {
    x: (boxWidth - width) / 2,
    y: (boxHeight - height) / 2,
    width,
    height,
  };
}

/**
 * Truncates `text` to fit `maxWidth`, appending an ellipsis, using the
 * caller's `measure`. Independent of
 * `CanvasRenderingContext2D.measureText` so it is unit-testable with a plain
 * stub — jsdom's canvas has no real text metrics.
 */
export function truncateToWidth(
  text: string,
  maxWidth: number,
  measure: (candidate: string) => number,
): string {
  if (measure(text) <= maxWidth) return text;
  const ellipsis = "…";
  if (measure(ellipsis) > maxWidth) return "";

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(text.slice(0, mid) + ellipsis) <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return text.slice(0, lo) + ellipsis;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`image failed to load: ${src}`));
    img.src = src;
  });
}

/**
 * Best-effort image load: a missing coin logo or a slow avatar must not abort
 * the whole card. Callers fall back to a plain tinted circle.
 */
async function tryLoadImage(
  src: string | null,
): Promise<HTMLImageElement | null> {
  if (!src) return null;
  try {
    return await loadImage(src);
  } catch {
    return null;
  }
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + width, y, x + width, y + height, radius);
  ctx.arcTo(x + width, y + height, x, y + height, radius);
  ctx.arcTo(x, y + height, x, y, radius);
  ctx.arcTo(x, y, x + width, y, radius);
  ctx.closePath();
}

/** Draws one coin as a circle at `(cx, cy)`: its logo, or a tinted initial. */
function drawCoinAvatar(
  ctx: CanvasRenderingContext2D,
  logo: HTMLImageElement | null,
  coinId: string,
  cx: number,
  cy: number,
  radius: number,
  ringColor: string,
  direction?: "up" | "down",
): void {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.closePath();
  ctx.clip();

  if (logo) {
    const rect = coverFit(logo.width, logo.height, radius * 2, radius * 2);
    ctx.drawImage(
      logo,
      cx - radius + rect.x,
      cy - radius + rect.y,
      rect.width,
      rect.height,
    );
  } else {
    ctx.fillStyle = color.surfaceRaised;
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);
    ctx.fillStyle = color.textSecondary;
    ctx.font = `700 ${Math.round(radius * 0.7)}px "Space Grotesk", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(coinId.slice(0, 3).toUpperCase(), cx, cy + 1);
  }
  ctx.restore();

  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.strokeStyle = ringColor;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  if (direction) drawDirectionBadge(ctx, cx, cy, radius, direction);
}

export interface DirectionBadgeGeometry {
  /** Center of the badge disc. */
  cx: number;
  cy: number;
  radius: number;
}

/**
 * Where the direction badge sits on an avatar of `radius` centred at
 * `(cx, cy)`: the same corner `CoinAvatar` uses, a disc 38% of the avatar's
 * width, flush inside the avatar's box so it cannot spill into the next
 * avatar. Pure, so it is testable without a 2D context, like `coverFit`.
 */
export function directionBadgeGeometry(
  cx: number,
  cy: number,
  radius: number,
): DirectionBadgeGeometry {
  const badgeRadius = radius * 0.38;
  const offset = radius - badgeRadius;
  return { cx: cx + offset, cy: cy + offset, radius: badgeRadius };
}

/**
 * The direction badge as `CoinAvatar` draws it: a disc in the bottom-right,
 * green ↗ for Up and red ↘ for Down, colors from `@leaguefun/tokens`.
 */
function drawDirectionBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  direction: "up" | "down",
): void {
  const down = direction === "down";
  const {
    cx: bx,
    cy: by,
    radius: badgeRadius,
  } = directionBadgeGeometry(cx, cy, radius);

  ctx.save();
  ctx.beginPath();
  ctx.arc(bx, by, badgeRadius, 0, Math.PI * 2);
  ctx.fillStyle = down ? color.danger : color.accent;
  ctx.fill();
  ctx.strokeStyle = color.bgDeep;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Drawn in the badge's own units so it scales with the avatar.
  const arm = badgeRadius * 0.5;
  ctx.strokeStyle = down ? color.text : color.textInverse;
  ctx.lineWidth = Math.max(1, badgeRadius * 0.28);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  if (down) {
    ctx.moveTo(bx - arm, by - arm);
    ctx.lineTo(bx + arm, by + arm);
    ctx.moveTo(bx + arm, by - arm * 0.2);
    ctx.lineTo(bx + arm, by + arm);
    ctx.lineTo(bx - arm * 0.2, by + arm);
  } else {
    ctx.moveTo(bx - arm, by + arm);
    ctx.lineTo(bx + arm, by - arm);
    ctx.moveTo(bx - arm * 0.2, by - arm);
    ctx.lineTo(bx + arm, by - arm);
    ctx.lineTo(bx + arm, by + arm * 0.2);
  }
  ctx.stroke();
  ctx.restore();
}

/** The three-point crown that marks the captain's avatar in the team roster. */
function drawCaptainCrown(
  ctx: CanvasRenderingContext2D,
  cx: number,
  baseY: number,
): void {
  const width = 15;
  const height = 9;
  const left = cx - width / 2;
  const right = cx + width / 2;
  const sideTipY = baseY - height * 0.55;
  const centerTipY = baseY - height;
  const valleyY = baseY - height * 0.25;

  ctx.save();
  ctx.shadowColor = color.accent;
  ctx.shadowBlur = 5;
  ctx.fillStyle = color.accent;
  ctx.beginPath();
  ctx.moveTo(left, baseY);
  ctx.lineTo(left, sideTipY);
  ctx.lineTo(left + width * 0.25, valleyY);
  ctx.lineTo(cx, centerTipY);
  ctx.lineTo(right - width * 0.25, valleyY);
  ctx.lineTo(right, sideTipY);
  ctx.lineTo(right, baseY);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/**
 * `@leaguefun/tokens`' `rank.*.gradient` and `proTag.edge` are CSS
 * `linear-gradient(...)` strings built for the DOM's `background`, while a
 * canvas `CanvasGradient` takes offset/color stops. Parsing the same string
 * rather than transcribing it keeps the card's colors and offsets — the pro
 * ring's are not the three points every other tier's sheen uses — from
 * drifting out of sync with `packages/tokens`.
 */
function addGradientStops(gradient: CanvasGradient, cssGradient: string): void {
  const stopPattern = /(#[0-9a-fA-F]{3,8})\s+([\d.]+)%/g;
  for (const match of cssGradient.matchAll(stopPattern)) {
    const [, stopColor, offsetPercent] = match;
    if (stopColor && offsetPercent) {
      gradient.addColorStop(Number(offsetPercent) / 100, stopColor);
    }
  }
}

/**
 * The rank-badge pill beside the viewer's name — `@leaguefun/ui`'s `Badge` on
 * canvas. Pro is Figma's own construction (a wordmark-only pill with a radial
 * fill and a gradient ring, no gem); the other three tiers are a flat diagonal
 * sheen with a small rotated-square gem, as `Badge`/`RankGem` draw in the DOM.
 * Returns the drawn width, so the caller can lay out what follows.
 */
function drawTierBadge(
  ctx: CanvasRenderingContext2D,
  tier: BadgeTier,
  x: number,
  cy: number,
): number {
  const label = tier.toUpperCase();
  const font = '700 11px "Space Grotesk", sans-serif';
  ctx.font = font;
  const labelWidth = ctx.measureText(label).width;
  const isPro = tier === "pro";
  const gemSize = isPro ? 0 : 12;
  const paddingX = 10;
  const gap = isPro ? 0 : 5;
  const height = 20;
  const width = paddingX * 2 + gemSize + gap + labelWidth;
  const y = cy - height / 2;

  ctx.save();
  drawRoundedRectPath(ctx, x, y, width, height, height / 2);
  if (isPro) {
    // Figma's Pro tag: a radial accent fill lit from just above the pill.
    const fill = ctx.createRadialGradient(
      x + width * 0.52,
      y - height * 0.5,
      1,
      x + width * 0.52,
      y - height * 0.5,
      width * 0.85,
    );
    fill.addColorStop(0.15, color.accentBright);
    fill.addColorStop(0.8, color.accent);
    ctx.fillStyle = fill;
    ctx.shadowColor = color.accent;
    ctx.shadowBlur = 10;
  } else {
    const fill = ctx.createLinearGradient(x, y, x + width, y + height);
    addGradientStops(fill, rank[tier].gradient);
    ctx.fillStyle = fill;
  }
  ctx.fill();
  ctx.restore();

  if (isPro) {
    // The 2px gradient ring — its own separate stops (`proTag.edge`).
    ctx.save();
    drawRoundedRectPath(
      ctx,
      x + 1,
      y + 1,
      width - 2,
      height - 2,
      height / 2 - 1,
    );
    const ring = ctx.createLinearGradient(x, y, x, y + height);
    addGradientStops(ring, proTag.edge);
    ctx.strokeStyle = ring;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();
  } else {
    const gcx = x + paddingX + gemSize / 2;
    const side = gemSize / Math.SQRT2;
    ctx.save();
    ctx.translate(gcx, cy);
    ctx.rotate(Math.PI / 4);
    const gemFill = ctx.createLinearGradient(
      -side / 2,
      -side / 2,
      side / 2,
      side / 2,
    );
    addGradientStops(gemFill, rank[tier].gradient);
    ctx.fillStyle = gemFill;
    ctx.fillRect(-side / 2, -side / 2, side, side);
    ctx.restore();
  }

  ctx.fillStyle = color.textInverse;
  ctx.font = font;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x + paddingX + gemSize + gap, cy + 1);
  ctx.textBaseline = "alphabetic";

  return width;
}

export interface PnlCardViewer {
  username: string;
  avatarUrl: string | null;
  /** The rank badge the viewer currently holds — `null`/omitted draws none. */
  badgeTier?: BadgeTier | null;
}

/**
 * Draws `card`, and optionally a viewer identity row, onto `canvas` at
 * `PNL_CARD_WIDTH × PNL_CARD_HEIGHT` (2x pixel ratio). The caller owns the
 * element; in `SharePnLModal` it is the same `<canvas>` React renders as the
 * live preview and the source `canvasToPngBlob` exports from.
 */
export async function renderSharePnlCard(
  canvas: HTMLCanvasElement,
  card: SharePnLCard,
  viewer?: PnlCardViewer | null,
): Promise<void> {
  canvas.width = PNL_CARD_WIDTH * PIXEL_RATIO;
  canvas.height = PNL_CARD_HEIGHT * PIXEL_RATIO;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("This browser doesn't support drawing the share card.");
  }
  ctx.scale(PIXEL_RATIO, PIXEL_RATIO);

  // Wait for the self-hosted faces to finish parsing, or the first fillText
  // silently falls back to the platform default.
  if (typeof document !== "undefined" && document.fonts?.ready) {
    await document.fonts.ready;
  }

  const roster = card.teamCoinIds.slice(0, 5);
  const [bg, viewerAvatar, logo, ...coinLogos] = await Promise.all([
    tryLoadImage(pnlArtSrc(card.tier)),
    viewer ? tryLoadImage(viewer.avatarUrl) : Promise.resolve(null),
    tryLoadImage(LOGO_SRC),
    ...roster.map((id) => tryLoadImage(resolveCoinLogoUrl({ coinId: id }))),
  ]);

  // Ground fill, then the tier art cover-fit over it.
  ctx.fillStyle = color.bgDeep;
  ctx.fillRect(0, 0, PNL_CARD_WIDTH, PNL_CARD_HEIGHT);
  if (bg) {
    const rect = coverFit(bg.width, bg.height, PNL_CARD_WIDTH, PNL_CARD_HEIGHT);
    ctx.drawImage(bg, rect.x, rect.y, rect.width, rect.height);
  }

  // Left-to-right dark veil: the artwork stays visible on the right, the
  // white text stays legible on the left.
  const veil = ctx.createLinearGradient(0, 0, PNL_CARD_WIDTH, 0);
  veil.addColorStop(0, "rgba(12, 1, 23, 0.68)");
  veil.addColorStop(0.45, "rgba(12, 1, 23, 0.38)");
  veil.addColorStop(0.75, "rgba(12, 1, 23, 0.12)");
  veil.addColorStop(1, "rgba(12, 1, 23, 0.12)");
  ctx.fillStyle = veil;
  ctx.fillRect(0, 0, PNL_CARD_WIDTH, PNL_CARD_HEIGHT);

  // Card border — the brand's glass-panel hairline.
  drawRoundedRectPath(ctx, 1, 1, PNL_CARD_WIDTH - 2, PNL_CARD_HEIGHT - 2, 20);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.5)";
  ctx.lineWidth = 1;
  ctx.stroke();

  const PAD = 24;
  const measure = (text: string) => ctx.measureText(text).width;

  // Title and wordmark read as one header line: the logo right-aligned and
  // centered on the title's optical center, not a separate row above it.
  const titleFont = '600 20px Unbounded, "Space Grotesk", sans-serif';
  const titleFontSize = 20;
  const titleBaseline = 40;
  ctx.font = titleFont;
  const titleAscent = ctx.measureText("LEAGUE").actualBoundingBoxAscent || 15;
  const titleInkCenterY = titleBaseline - titleAscent / 2;

  // `/logo.svg`'s ink runs from y≈20 to y≈55 inside a 75-tall viewBox, with
  // whitespace built into the asset, so sizing the drawn box off the title's
  // height draws a mark that reads visibly smaller. Scale so the ink is at
  // least as tall as the title's font size, not just its cap height.
  let logoReservedWidth = 96;
  if (logo) {
    const logoInkRatio = (55 - 20) / 75;
    const logoHeight = titleFontSize / logoInkRatio;
    const logoWidth = logoHeight * (logo.width / logo.height);
    const logoTop = titleInkCenterY - logoHeight / 2;
    ctx.drawImage(
      logo,
      PNL_CARD_WIDTH - PAD - logoWidth,
      logoTop,
      logoWidth,
      logoHeight,
    );
    logoReservedWidth = logoWidth + 16;
  } else {
    ctx.fillStyle = color.text;
    ctx.font = '600 12px Unbounded, "Space Grotesk", sans-serif';
    ctx.textAlign = "right";
    ctx.textBaseline = "alphabetic";
    ctx.fillText("LEAGUE.FUN", PNL_CARD_WIDTH - PAD, 28);
    ctx.textAlign = "left";
  }

  // League name.
  ctx.fillStyle = color.text;
  ctx.font = titleFont;
  ctx.fillText(
    truncateToWidth(
      card.leagueName.toUpperCase(),
      PNL_CARD_WIDTH - PAD * 2 - logoReservedWidth,
      measure,
    ),
    PAD,
    titleBaseline,
  );

  // Date + player count.
  ctx.fillStyle = color.textSecondary;
  ctx.font = '300 14px "Space Grotesk", sans-serif';
  ctx.fillText(
    `${formatDate(card.endedIso)} | ${card.players} Players`,
    PAD,
    62,
  );

  let cursorY = 62;

  // Viewer identity row.
  if (viewer) {
    cursorY += 26;
    const avatarRadius = 11;
    drawCoinAvatar(
      ctx,
      viewerAvatar,
      viewer.username,
      PAD + avatarRadius,
      cursorY,
      avatarRadius,
      "rgba(255, 255, 255, 0.3)",
    );
    ctx.fillStyle = color.text;
    ctx.font = '500 15px "Space Grotesk", sans-serif';
    const usernameX = PAD + avatarRadius * 2 + 10;
    const usernameText = truncateToWidth(viewer.username, 220, measure);
    ctx.fillText(usernameText, usernameX, cursorY + 5);

    // The badge sits on the name's row, matching Figma's identity row.
    if (viewer.badgeTier) {
      const usernameWidth = measure(usernameText);
      drawTierBadge(
        ctx,
        viewer.badgeTier,
        usernameX + usernameWidth + 10,
        cursorY,
      );
    }
  }

  // "Total earnings" glass pill. Both dimensions hug the content — width to
  // the wider of label and value, height to the block plus fixed padding — so
  // a fixed box never reads as mostly empty around a short value.
  const earningsLabel = "Total earnings";
  // A free entry has no stake to divide by, and a percent return on $0 spent
  // is meaningless, so fall back to the dollar amount.
  const earningsValue =
    card.roiPercent === null
      ? `$${formatUsdc(card.totalPrizeAtomic)}`
      : formatRoiPercent(card.roiPercent);
  const earningsLabelFont = '400 18px "Space Grotesk", sans-serif';
  // Figma's spec: Space Grotesk 700, 50px, 100% line-height, 0% tracking —
  // the last two are what `fillText` already does.
  const earningsValueFont = '700 50px "Space Grotesk", sans-serif';
  ctx.font = earningsLabelFont;
  const earningsLabelWidth = measure(earningsLabel);
  const earningsLabelAscent =
    ctx.measureText(earningsLabel).actualBoundingBoxAscent || 13;
  ctx.font = earningsValueFont;
  const earningsValueMetrics = ctx.measureText(earningsValue);
  const earningsValueWidth = earningsValueMetrics.width;
  const earningsValueDescent =
    earningsValueMetrics.actualBoundingBoxDescent || 0;

  const earningsY = cursorY + 26;
  const earningsWidth = Math.max(
    220,
    Math.max(earningsLabelWidth, earningsValueWidth) + 32,
  );
  // The same 16px top and bottom padding the rest of the card uses.
  const earningsPaddingY = 16;
  const earningsRowGap = 58;
  const earningsContentHeight =
    earningsLabelAscent + earningsRowGap + earningsValueDescent;
  const earningsHeight = earningsContentHeight + earningsPaddingY * 2;
  ctx.fillStyle = PANEL_FILL;
  drawRoundedRectPath(ctx, PAD, earningsY, earningsWidth, earningsHeight, 8);
  ctx.fill();
  ctx.strokeStyle = PANEL_STROKE;
  ctx.lineWidth = 1;
  ctx.stroke();

  const earningsLabelBaseline =
    earningsY + earningsPaddingY + earningsLabelAscent;
  const earningsValueBaseline = earningsLabelBaseline + earningsRowGap;

  ctx.fillStyle = color.text;
  ctx.font = earningsLabelFont;
  ctx.fillText(earningsLabel, PAD + 16, earningsLabelBaseline);

  // A won amount glows; a zero or no-win amount stays plain text.
  const isWin = card.totalPrizeAtomic > 0n;
  ctx.save();
  if (isWin) {
    ctx.shadowColor = color.accent;
    ctx.shadowBlur = 32;
  }
  ctx.fillStyle = isWin ? color.accent : color.text;
  ctx.font = earningsValueFont;
  ctx.fillText(earningsValue, PAD + 16, earningsValueBaseline);
  ctx.restore();

  // Bottom stat row: Total Points / Final Rank / Team.
  const statsHeight = 92;
  const statsY = PNL_CARD_HEIGHT - statsHeight - 40;
  ctx.fillStyle = PANEL_FILL;
  drawRoundedRectPath(
    ctx,
    PAD,
    statsY,
    PNL_CARD_WIDTH - PAD * 2,
    statsHeight,
    8,
  );
  ctx.fill();
  ctx.strokeStyle = PANEL_STROKE;
  ctx.lineWidth = 1;
  ctx.stroke();

  const columnX = [PAD + 16, PAD + 176, PAD + 320];
  const labels = ["Total Points", "Final Rank", "Team"];
  const values = [formatLp(card.pointsEarned), `#${card.rank}`];

  // The label+value pair is centered in the pill as one block. The 40px
  // label-to-value baseline gap is fixed, and wide enough that the captain
  // crown above the Team avatars clears the label row; only the block's
  // position comes from measured metrics, so it stays centered however the
  // fonts render.
  const labelFont = '400 14px "Space Grotesk", sans-serif';
  const valueFont = '500 26px "Space Grotesk", sans-serif';
  ctx.font = labelFont;
  const labelAscent =
    ctx.measureText("Total Points").actualBoundingBoxAscent || 10;
  ctx.font = valueFont;
  const valueMetrics = ctx.measureText("0");
  const valueCapHeight = valueMetrics.actualBoundingBoxAscent || 19;
  const valueDescent = valueMetrics.actualBoundingBoxDescent || 0;

  const rowGap = 40;
  const contentHeight = labelAscent + rowGap + valueDescent;
  const contentTop = statsY + (statsHeight - contentHeight) / 2;
  const labelBaseline = contentTop + labelAscent;
  const valueBaseline = labelBaseline + rowGap;

  ctx.font = labelFont;
  labels.forEach((label, index) => {
    ctx.fillStyle = color.textSecondary;
    ctx.fillText(label, columnX[index] ?? 0, labelBaseline);
  });

  ctx.font = valueFont;
  ctx.fillStyle = color.text;
  values.forEach((value, index) => {
    ctx.fillText(value, columnX[index] ?? 0, valueBaseline);
  });

  // The avatar row is centered on the value row's glyphs, not its baseline:
  // `fillText` anchors at the baseline, near the bottom of the glyphs, so a
  // circle centered there sits low beside the numbers. Center on the measured
  // cap height instead.
  const teamX = columnX[2] ?? 0;
  const teamAvatarRadius = 12;
  const shortCoins = new Set(card.teamShortCoinIds);
  roster.forEach((coinId, index) => {
    const cx = teamX + teamAvatarRadius + index * (teamAvatarRadius * 2 + 6);
    const cy = valueBaseline - valueCapHeight / 2;
    drawCoinAvatar(
      ctx,
      coinLogos[index] ?? null,
      coinId,
      cx,
      cy,
      teamAvatarRadius,
      index === 0 ? color.accent : "rgba(255, 255, 255, 0.25)",
      shortCoins.has(coinId) ? "down" : "up",
    );
    if (index === 0) {
      drawCaptainCrown(ctx, cx, cy - teamAvatarRadius - 4);
    }
  });

  // Sharing timestamp.
  ctx.fillStyle = color.textSecondary;
  ctx.font = '300 12px "Space Grotesk", sans-serif';
  ctx.fillText(
    `Sharing time: ${formatDateTime(new Date().toISOString())}`,
    PAD,
    PNL_CARD_HEIGHT - 16,
  );
}

/** Rasterizes a rendered card canvas to a downloadable/shareable PNG blob. */
export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Unable to export the share card image."));
    }, "image/png");
  });
}
