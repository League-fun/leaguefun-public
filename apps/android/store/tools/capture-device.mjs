// Captures the logged-in app screens from an Android phone over USB.
//
// Usage, from the repo root, with the app open and signed in on the phone:
//   adb forward tcp:9333 localabstract:chrome_devtools_remote
//   node apps/android/store/tools/capture-device.mjs <upcomingLeagueId> <liveLeagueId>
//
// The captures hold the signed-in player's data, so they go to a folder
// outside the repo (LF_STORE_CAPTURES, default $TMPDIR/leaguefun-store).
// Each one is 400 CSS px wide at 3x, which is 1200 px on a Seeker.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [upcoming, live] = process.argv.slice(2);
if (!upcoming || !live) {
  console.error("usage: capture-device.mjs <upcomingLeagueId> <liveLeagueId>");
  process.exit(2);
}
const here = path.dirname(new URL(import.meta.url).pathname);
const spec = JSON.parse(fs.readFileSync(path.join(here, "shots.json"), "utf8"));
const out = process.env.LF_STORE_CAPTURES ?? path.join(os.tmpdir(), "leaguefun-store");
fs.mkdirSync(out, { recursive: true });

const pages = await (await fetch("http://localhost:9333/json/list")).json();
const target = pages.find((t) => t.type === "page" && t.url.includes("league.fun"));
if (!target) throw new Error("Open the League.fun app on the phone first.");

const sock = new WebSocket(target.webSocketDebuggerUrl);
const pending = new Map();
let id = 0;
sock.onmessage = (m) => {
  const msg = JSON.parse(m.data);
  pending.get(msg.id)?.(msg);
  pending.delete(msg.id);
};
const send = (method, params = {}) =>
  new Promise((resolve) => {
    id += 1;
    pending.set(id, resolve);
    sock.send(JSON.stringify({ id, method, params }));
  });
const run = async (expression) =>
  (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await new Promise((r) => (sock.onopen = r));

// The page as the phone shows it, minus the browser bar: a taller override
// paints stale pixels below the real surface.
const height = Math.min(890, await run("window.innerHeight"));
await send("Emulation.setDeviceMetricsOverride", { width: 400, height, deviceScaleFactor: 3, mobile: true });

const STEPS = {
  pick: (label) =>
    `[...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === ${JSON.stringify(label)})?.click()`,
  // The join bar shows the signed-in account's own eligibility, not the product.
  hideJoinBar: () =>
    `(() => { let n = [...document.querySelectorAll("*")].find((e) => e.childElementCount === 0 && /can.t join yet/.test(e.textContent));
      while (n && getComputedStyle(n).position !== "fixed") n = n.parentElement; if (n) n.style.display = "none"; })()`,
};

// The store is Solana's, so every capture uses the Solana chain scope
// (docs/DECISIONS.md, 2026-09-23 #15): it shows Solana leagues only and hides
// the chain filter.
const scope = spec.scope ? `?chain=${encodeURIComponent(spec.scope)}` : "";
for (const [name, c] of Object.entries(spec.captures)) {
  const url = `https://league.fun${c.path.replace("{upcoming}", upcoming).replace("{live}", live)}${scope}`;
  await send("Page.navigate", { url });
  await sleep(6000);
  for (const step of c.steps ?? []) {
    const [kind, arg] = step.split(/:(.*)/s);
    await run(STEPS[kind](arg));
    await sleep(500);
  }
  await run(`window.scrollTo(0, ${c.scrollY ?? 0})`);
  await sleep(1500);
  const shot = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(shot.result.data, "base64"));
  console.log("captured", name);
}
await send("Emulation.clearDeviceMetricsOverride");
// The scope sticks for the tab's session; give the phone back unscoped.
await run(`sessionStorage.removeItem("leaguefun.chain-scope")`);
await send("Page.navigate", { url: "https://league.fun/leagues" });
console.log(`Captures in ${out}. Next: node apps/android/store/tools/render.mjs`);
process.exit(0);
