#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { color } from "../../../packages/tokens/src/tokens.ts";

/**
 * Generates every raster brand image from the two SVG assets the v1 site
 * ships: the mark (`public/favicon.svg`, also the tab icon) and the wordmark
 * (`public/logo.svg`). One source for the mark, so no surface can drift.
 *
 * `@resvg/resvg-wasm` rasterizes them. It is already a dependency: the edge
 * league cards render through it. The ground and glow colors come from
 * packages/tokens, so the icons are not a second place where hex values live.
 *
 *   node scripts/generate-icons.mjs
 *
 * public/farcaster/ (sizes dictated by Farcaster, not the PWA sizes):
 *   hero.png    1200x800  strict 3:2, the card in a cast, cropped otherwise
 *   icon.png    1024x1024 the app icon in the client's directory
 *   splash.png  200x200   shown while the app boots, before `ready()`
 *
 * public/og/card.png (1200x630): the default `og:image` every other scraper
 * unfurls, at OG's own 1.91:1 (see apps/web/edge/pageMeta.ts). A second
 * render rather than a reuse of hero.png, because every scraper but
 * Farcaster crops or letterboxes a 3:2 image.
 */

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "..", "public");
const require = createRequire(import.meta.url);

await initWasm(
  readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm")),
);

/* ------------------------------- assets --------------------------------- */

/** An SVG file's drawing and its viewBox size, ready to place in another SVG. */
function asset(file) {
  const text = readFileSync(join(publicDir, file), "utf8");
  const open = text.match(/<svg\b[^>]*>/);
  const [, , width, height] = open[0]
    .match(/viewBox="([^"]+)"/)[1]
    .split(/\s+/)
    .map(Number);
  const inner = text
    .slice(open.index + open[0].length)
    .replace(/<\/svg>\s*$/, "")
    .replace(/<title>[^<]*<\/title>/, "");
  return { inner, width, height };
}

const MARK = asset("favicon.svg");
const WORDMARK = asset("logo.svg");

/** The asset scaled to `width` and centered on (cx, cy). */
function place(item, cx, cy, width) {
  const scale = width / item.width;
  const x = cx - width / 2;
  const y = cy - (item.height * scale) / 2;
  return `<g transform="translate(${x} ${y}) scale(${scale})">${item.inner}</g>`;
}

/** A brand glow that fades to nothing by `radius`, quadratic falloff. */
function glow(id, cx, cy, radius, strength) {
  const stops = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => {
      const opacity = (strength * (1 - t) ** 2).toFixed(3);
      return `<stop offset="${t}" stop-color="${color.brand}" stop-opacity="${opacity}"/>`;
    })
    .join("");
  return `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${cx}" cy="${cy}" r="${radius}">${stops}</radialGradient>`;
}

/* ------------------------------- drawing -------------------------------- */

/**
 * An app icon: a rounded-square ground with a radial brand glow and the mark
 * centered on it. Maskable icons are cropped to a circle by the launcher, so
 * they are full-bleed with the mark inside the 80% safe zone. Regular icons
 * get a rounded square with breathing room instead.
 */
function iconSvg(size, { maskable }) {
  const inset = maskable ? 0 : Math.round(size * 0.06);
  const radius = maskable ? 0 : Math.round(size * 0.22);
  const box = size - inset * 2;
  const center = size / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <defs>
    ${glow("glow", center, center, size * (maskable ? 0.62 : 0.55), 0.85)}
    <clipPath id="ground"><rect x="${inset}" y="${inset}" width="${box}" height="${box}" rx="${radius}"/></clipPath>
  </defs>
  <g clip-path="url(#ground)">
    <rect width="${size}" height="${size}" fill="${color.bgDeep}"/>
    <rect width="${size}" height="${size}" fill="url(#glow)"/>
  </g>
  ${place(MARK, center, center, size * (maskable ? 0.5 : 0.6))}
</svg>`;
}

/** The wordmark band: the brand glow with the wordmark centered on it. */
function heroSvg(width, height) {
  const cx = width / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>${glow("glow", cx, height * 0.45, Math.hypot(width, height) * 0.45, 0.9)}</defs>
  <rect width="${width}" height="${height}" fill="${color.bgDeep}"/>
  <rect width="${width}" height="${height}" fill="url(#glow)"/>
  ${place(WORDMARK, cx, height / 2, width * 0.5)}
</svg>`;
}

/* -------------------------------- output -------------------------------- */

function write(dir, file, svg) {
  mkdirSync(join(publicDir, dir), { recursive: true });
  const png = new Resvg(svg).render().asPng();
  writeFileSync(join(publicDir, dir, file), png);
  console.log(`wrote ${dir}/${file} (${png.length} bytes)`);
}

for (const [file, size, maskable] of [
  ["icon-192.png", 192, false],
  ["icon-512.png", 512, false],
  ["maskable-192.png", 192, true],
  ["maskable-512.png", 512, true],
  // iOS ignores the manifest for home-screen icons and has no maskable
  // concept: it needs an opaque, full-bleed square it will round itself.
  ["apple-touch-icon.png", 180, true],
]) {
  write("icons", file, iconSvg(size, { maskable }));
}

// Full-bleed: Farcaster rounds the icon itself, and a transparent border
// would show as a gap against the client's background.
write("farcaster", "icon.png", iconSvg(1024, { maskable: true }));
write("farcaster", "splash.png", iconSvg(200, { maskable: true }));
write("farcaster", "hero.png", heroSvg(1200, 800));
write("og", "card.png", heroSvg(1200, 630));
