// SPDX-License-Identifier: BUSL-1.1
"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { resolve } = require("node:path");

// Resolve through Anchor's own entry so a hoisted unrelated copy cannot pass.
const repoRoot = resolve(__dirname, "..");
const solanaRequire = createRequire(resolve(repoRoot, "packages/solana/package.json"));
const anchorRequire = createRequire(solanaRequire.resolve("@anchor-lang/core"));
const toml = anchorRequire("toml");
assert.equal(anchorRequire("toml/package.json").version, "5.0.1");

const config = toml.parse(readFileSync(resolve(repoRoot, "packages/solana/Anchor.toml"), "utf8"));
assert.equal(config.toolchain.anchor_version, "1.2.0");
assert.equal(config.provider.cluster, "Localnet");
assert.equal(config.test.validator.rpc_port, 18999);
assert.equal(
  config.programs.localnet.leaguefun_solana,
  "3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut",
);
assert.equal(
  config.programs.localnet.voucher_cpi_attacker,
  "6NZhMNkbGuWAb94fg661oR8xsBCvhczzMosEFP5fLPZM",
);

const deeplyNested = `value=${"[".repeat(3000)}1${"]".repeat(3000)}`;
assert.throws(
  () => toml.parse(deeplyNested),
  (error) => error instanceof Error && !(error instanceof RangeError),
  "excess nesting must be a controlled parse error, not a stack overflow",
);

// GHSA-4qx8-w7c3-pj3p and GHSA-9j65-hcg3-gc64: these took about 5s and 17s on
// 4.2.0, and about 60ms and 20ms on 5.0.1. The bound leaves room for a busy runner.
function parsesWithin(name, source, limitMs) {
  const started = Date.now();
  toml.parse(source);
  const elapsed = Date.now() - started;
  assert(elapsed < limitMs, `${name} took ${elapsed}ms, over ${limitMs}ms`);
}
let arrayOfTables = "";
for (let i = 0; i < 30000; i++) arrayOfTables += `[[t${i}]]
`;
parsesWithin("30000 array-of-tables headers", arrayOfTables, 2000);
parsesWithin("a 40000-segment dotted key", `a${".b".repeat(40000)} = 1`, 2000);

// GHSA-9qmh-m7c6-f92p: an integer longer than any 64-bit value is a parse
// error, refused before conversion. 4.2.0 accepted it.
assert.throws(
  () => toml.parse(`v = ${"1".repeat(2000000)}`),
  (error) => error instanceof Error && !(error instanceof RangeError),
  "an oversized integer literal must be a controlled parse error",
);

// Unsafe key paths may be rejected or decoded as own data. Neither may mutate
// global prototypes; each payload uses a previously absent marker.
for (const payload of [
  '__proto__.leaguefunTomlPolluted = "bad"',
  '[__proto__]\nleaguefunTomlPolluted = "bad"',
  'constructor.prototype.leaguefunTomlPolluted = "bad"',
  // GHSA-v5mp-jgw5-2x6j: scalar descent bypasses direct-table protection.
  '[a.b]\ny = 1\n[a.b.y.__proto__.__proto__]\nleaguefunTomlPolluted = "bad"',
  'aa = 1\n[[a]]\n[aa.__proto__.__proto__]\nleaguefunTomlPolluted = "bad"',
  '[a.b]\ny = 1\n[a.b.y.__proto__.__proto__.leaguefunTomlPolluted]\nvalue = "bad"',
]) {
  assert.equal(Object.hasOwn(Object.prototype, "leaguefunTomlPolluted"), false);
  try {
    toml.parse(payload);
  } catch (error) {
    assert(error instanceof Error);
  }
  assert.equal(Object.hasOwn(Object.prototype, "leaguefunTomlPolluted"), false);
  assert.equal({}.leaguefunTomlPolluted, undefined);
}

process.stdout.write("Anchor TOML dependency: configuration and security regressions pass.\n");
