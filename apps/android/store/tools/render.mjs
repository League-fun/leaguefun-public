// Renders the dApp Store screenshots (1080x1920) and banner (1200x600).
//
// Usage, from the repo root, after capture-device.mjs:
//   eval "$(fnm env)" && fnm use && node apps/android/store/tools/render.mjs
//
// Colors come from packages/tokens; fonts, coin icons and the brand texture
// from apps/web/public. Set LF_CHROMIUM to a Chrome binary if Playwright's own
// browser is not installed.
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.resolve(here, "../../../..");
const pub = path.join(repo, "apps/web/public");
const store = path.resolve(here, "..");
const captures = process.env.LF_STORE_CAPTURES ?? path.join(os.tmpdir(), "leaguefun-store");
const spec = JSON.parse(fs.readFileSync(path.join(here, "shots.json"), "utf8"));
const { chromium } = createRequire(path.join(repo, "apps/web/package.json"))("@playwright/test");

const url = (p) => `file://${p}`;
const coinUrl = (n) => url(path.join(pub, "crypto-icons", `${n}.webp`));
const capture = (n) => url(path.join(captures, `${n}.png`));
const logo = fs.readFileSync(path.join(pub, "logo.svg"), "utf8").replace(/<title>.*?<\/title>/, "");
// Each capture is 400 CSS px wide; its height is the phone's viewport.
const CAPTURE_H = 773;

const CSS = `
@font-face{font-family:"Unbounded";font-weight:200 900;src:url("${url(path.join(pub, "fonts/unbounded-latin-var.woff2"))}") format("woff2")}
@font-face{font-family:"Space Grotesk";font-weight:300 700;src:url("${url(path.join(pub, "fonts/space-grotesk-latin-var.woff2"))}") format("woff2")}
*{box-sizing:border-box;margin:0;padding:0}
html,body{background:var(--lf-bg);overflow:hidden}
body{font-family:var(--lf-font-body);color:var(--lf-text);-webkit-font-smoothing:antialiased}
.stage{position:relative;overflow:hidden;background:var(--lf-bg)}
.tex{position:absolute;inset:0;background-size:cover;background-position:center;opacity:.55}
.vignette{position:absolute;inset:0;background:
  radial-gradient(60% 45% at 50% 62%,color-mix(in srgb,var(--lf-brand) 55%,transparent),transparent 70%),
  radial-gradient(40% 30% at 85% 10%,color-mix(in srgb,var(--lf-accent) 14%,transparent),transparent 70%),
  linear-gradient(180deg,color-mix(in srgb,var(--lf-bg) 92%,transparent) 0%,color-mix(in srgb,var(--lf-bg) 35%,transparent) 34%,transparent 60%,color-mix(in srgb,var(--lf-bg) 65%,transparent) 100%)}
.grain{position:absolute;inset:0;opacity:.07;mix-blend-mode:overlay;background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='3'/></filter><rect width='160' height='160' filter='url(%23n)'/></svg>")}
.title{font-family:var(--lf-font-display);font-weight:800;text-transform:uppercase;text-wrap:balance}
.accent{color:var(--lf-accent);text-shadow:var(--lf-text-glow-accent)}
.sub{color:var(--lf-text-secondary);font-weight:500;text-wrap:balance}
/* The Seeker's hardware, not the brand: a dark metal band, black glass, flat
   sides. These greys are the device's, so they live here and not in tokens. */
.phone{position:absolute;--metal-hi:#5b5b62;--metal:#2a2a2e;--metal-lo:#111113;--glass:#030303}
.band{position:absolute;inset:0;background:linear-gradient(135deg,var(--metal-hi) 0%,var(--metal) 18%,var(--metal-lo) 50%,var(--metal) 82%,var(--metal-hi) 100%);
  box-shadow:0 50px 110px -25px rgba(0,0,0,.9),0 0 140px -20px color-mix(in srgb,var(--lf-brand) 70%,transparent)}
.glass{position:absolute;background:var(--glass);box-shadow:inset 0 0 0 1px rgba(255,255,255,.06)}
.btn{position:absolute;background:linear-gradient(90deg,var(--metal-lo),var(--metal-hi) 60%,var(--metal));border-radius:2px}
.screen{position:absolute;overflow:hidden;background:var(--lf-bg)}
.screen img.ui{position:absolute;left:0;width:101.2%;display:block}
.status{position:absolute;top:0;left:0;right:0;z-index:3;display:flex;align-items:center;justify-content:space-between;font-weight:600;background:var(--lf-bg-deep)}
.punch{position:absolute;left:50%;transform:translateX(-50%);border-radius:50%;background:var(--lf-bg-deep);box-shadow:inset 0 0 0 3px var(--lf-line);z-index:4}
.coin{position:absolute;border-radius:50%;box-shadow:0 18px 40px var(--lf-bg-deep),var(--lf-glow-violet)}
.chip{display:inline-flex;align-items:center;gap:14px;border-radius:999px;padding:10px 20px;font-weight:600;background:color-mix(in srgb,var(--lf-bg-deep) 60%,transparent);box-shadow:inset 0 0 0 2px var(--lf-line-strong)}
`;

const head = (extra = "") =>
  `<!doctype html><html><head><link rel="stylesheet" href="${url(path.join(repo, "packages/tokens/src/tokens.css"))}"><style>${CSS}${extra}</style></head><body>`;

// Signal, Wi-Fi and battery, drawn in the text color.
const statusIcons = (h) => `<span style="display:flex;gap:${h * 0.45}px;align-items:center;color:var(--lf-text)">
<svg height="${h}" viewBox="0 0 24 24" fill="currentColor"><path d="M2 21h3v-4H2zm5 0h3v-7H7zm5 0h3V10h-3zm5 0h3V5h-3z"/></svg>
<svg height="${h}" viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.5 1 8.6a16 16 0 0 1 22 0z"/></svg>
<svg height="${h}" viewBox="0 0 28 14" fill="none"><rect x="1" y="1" width="23" height="12" rx="3" stroke="currentColor" stroke-opacity=".6" stroke-width="1.6"/><rect x="3" y="3" width="17" height="8" rx="1.6" fill="currentColor"/><rect x="25" y="5" width="2" height="4" rx="1" fill="currentColor" fill-opacity=".6"/></svg></span>`;

// A Seeker. Every measure scales with w, the screen width, so a small phone
// keeps the same proportions as a large one.
function phone({ x, y, w, img, rot = 0 }) {
  const scale = w / 400;
  const statusH = Math.round(30 * scale);
  const h = Math.round(CAPTURE_H * scale) + statusH;
  const band = Math.max(2, Math.round(w * 0.012));
  const bezel = Math.round(w * 0.03);
  const edge = band + bezel;
  const R = Math.round(w * 0.12);
  const ow = w + 2 * edge;
  const oh = h + 2 * edge;
  const btn = Math.max(2, Math.round(w * 0.008));
  const punch = Math.round(w * 0.032);
  return `<div class="phone" style="left:${x}px;top:${y}px;width:${ow}px;height:${oh}px;transform:rotate(${rot}deg)">
  <div class="btn" style="right:${-btn}px;top:${Math.round(oh * 0.2)}px;width:${btn + 1}px;height:${Math.round(oh * 0.11)}px"></div>
  <div class="btn" style="right:${-btn}px;top:${Math.round(oh * 0.35)}px;width:${btn + 1}px;height:${Math.round(oh * 0.06)}px"></div>
  <div class="band" style="border-radius:${R}px"></div>
  <div class="glass" style="inset:${band}px;border-radius:${R - band}px"></div>
  <div class="screen" style="inset:${edge}px;border-radius:${R - edge}px">
    <div class="status" style="height:${statusH}px;font-size:${Math.round(12.5 * scale)}px;padding:0 ${Math.round(24 * scale)}px">
      <span>9:41</span>${statusIcons(Math.round(11 * scale))}</div>
    <div class="punch" style="top:${Math.round((statusH - punch) / 2)}px;width:${punch}px;height:${punch}px"></div>
    <img class="ui" src="${img}" style="top:${statusH}px">
  </div></div>`;
}

const coin = ([n, x, y, s, blur = 0, rot = 0]) =>
  `<img class="coin" src="${coinUrl(n)}" style="left:${x}px;top:${y}px;width:${s}px;height:${s}px;filter:blur(${blur}px);transform:rotate(${rot}deg)">`;

const screenshot = (s) => `${head()}
<div class="stage" style="width:1080px;height:1920px">
  <div class="tex" style="background-image:url('${url(path.join(pub, "landing/hero-portrait.webp"))}')"></div>
  <div class="vignette"></div>
  ${(s.coins ?? []).map(coin).join("")}
  <div style="position:absolute;top:118px;left:0;right:0;text-align:center;padding:0 70px;z-index:2">
    <div class="title" style="font-size:80px;line-height:1.04;letter-spacing:-1.5px">${s.title}</div>
    <div class="sub" style="margin-top:34px;font-size:38px;line-height:1.3">${s.sub}</div>
  </div>
  ${phone({ x: 175, y: 590, w: 698, img: capture(s.capture) })}
  <div class="grain"></div>
</div></body></html>`;

const banner = () => `${head(`.vignette{background:
  radial-gradient(55% 80% at 78% 55%,color-mix(in srgb,var(--lf-brand) 60%,transparent),transparent 70%),
  radial-gradient(35% 50% at 5% 100%,color-mix(in srgb,var(--lf-accent) 12%,transparent),transparent 70%),
  linear-gradient(90deg,color-mix(in srgb,var(--lf-bg) 95%,transparent) 0%,color-mix(in srgb,var(--lf-bg) 60%,transparent) 45%,color-mix(in srgb,var(--lf-bg) 10%,transparent) 100%)}`)}
<div class="stage" style="width:1200px;height:600px">
  <div class="tex" style="background-image:url('${url(path.join(pub, "landing/hero.webp"))}');opacity:.6"></div>
  <div class="vignette"></div>
  ${coin(["bitcoin", 1105, 34, 70, 0, -12])}${coin(["solana", 700, 470, 68, 0, 8])}
  ${coin(["jupiter-exchange-solana", 1125, 470, 54, 1.5])}${coin(["usd-coin", 735, 40, 54, 1.5, 10])}
  <div style="position:absolute;left:70px;top:0;bottom:0;display:flex;flex-direction:column;justify-content:center;z-index:2;width:560px">
    <div style="width:270px;margin-bottom:34px">${logo.replace("<svg", '<svg style="width:100%;height:auto"')}</div>
    <div class="title" style="font-size:50px;line-height:1.06;letter-spacing:-1px;white-space:nowrap">Fantasy sports<br><span class="accent">for crypto</span></div>
    <div class="sub" style="margin-top:22px;font-size:24px;line-height:1.35">Draft coins. Beat your friends.<br>Climb the leaderboard.</div>
    <div style="margin-top:28px;display:flex;gap:14px;font-size:19px">
      <span class="chip"><img src="${coinUrl("solana")}" style="width:24px;height:24px;border-radius:50%">Built on Solana</span>
    </div>
  </div>
  ${phone({ x: 965, y: 110, w: 205, img: capture(spec.banner.back), rot: 7 })}
  ${phone({ x: 775, y: 58, w: 225, img: capture(spec.banner.front), rot: -5 })}
  <div class="grain"></div>
</div></body></html>`;

const browser = await chromium.launch(process.env.LF_CHROMIUM ? { executablePath: process.env.LF_CHROMIUM } : {});
const page = await browser.newPage({ deviceScaleFactor: 1 });
// A file:// page can load the fonts and images; an about:blank page cannot.
const tmp = path.join(os.tmpdir(), "leaguefun-store-render.html");
async function render(html, width, height, out) {
  await page.setViewportSize({ width, height });
  fs.writeFileSync(tmp, html);
  await page.goto(url(tmp), { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  await page.screenshot({ path: out, type: "jpeg", quality: 92 });
  console.log(path.relative(repo, out));
}
fs.mkdirSync(path.join(store, "screenshots"), { recursive: true });
for (const [i, s] of spec.screens.entries()) {
  await render(screenshot(s), 1080, 1920, path.join(store, "screenshots", `${String(i + 1).padStart(2, "0")}-${s.capture}.jpg`));
}
await render(banner(), 1200, 600, path.join(store, "banner.jpg"));
await browser.close();
