// What reaches a production bundle.
//
// devLogin.ts reads anvil's private keys and the dev JWT signing key out of
// dev/.state behind an `import.meta.env.DEV` gate, and relies on Vite
// substituting the literal `false` in a production build so Rollup deletes the
// branch. That is a claim about the build, which no unit test can make. This
// greps the build product.
//
// A check that depends on a build product must never pass silently on its
// absence: with no dist/ these greps examine nothing while reporting "no keys
// shipped". So:
//
//   LF_BUNDLE_CHECK=1  — set by dev/ci-local.sh, which builds immediately
//                        before running the suite. A missing dist/ is a hard
//                        failure.
//   unset              — a bare `pnpm test` warns and skips, because requiring
//                        a full production build for the fast loop is how a
//                        suite gets skipped instead.
//
// ci-local builds before the suite, so what is grepped is this commit's build
// rather than whatever `pnpm build` last produced.
import { describe, expect, it } from "vitest";

/** Set by dev/ci-local.sh, which builds immediately before the suite. */
const UNDER_GATE = process.env.LF_BUNDLE_CHECK === "1";

// Read through the bundler as raw text: this package's tests do not use
// node:fs and its tsconfig carries no node types. A glob that matches nothing
// is `{}`, which is the dist-absent case handled below.
const assets = import.meta.glob<string>(
  "../../dist/**/*.{js,mjs,css,html,json}",
  {
    eager: true,
    query: "?raw",
    import: "default",
  },
);
const files = Object.values(assets);
const text = files.length ? files.join("\n") : null;

describe("production bundle", () => {
  it("exists to be checked", () => {
    if (text === null && !UNDER_GATE) {
      console.warn(
        "bundle.test.ts: no dist/ — run `pnpm build` first. Skipping the key greps. " +
          "dev/ci-local.sh sets LF_BUNDLE_CHECK=1, under which this is a failure.",
      );
      return;
    }
    expect(
      text,
      "LF_BUNDLE_CHECK=1 but there is no dist/ to grep. The gate builds before " +
        "running the suite; if that step was reordered or removed, these checks " +
        "have been examining nothing.",
    ).not.toBeNull();
  });

  it("contains no anvil private key", () => {
    if (text === null) return;
    // The ten keys of anvil's standard mnemonic, by value. They are public
    // constants, so naming them costs nothing and says exactly what must not
    // ship.
    //
    // A broad `0x[0-9a-f]{64}` sweep is wrong here: dist/ legitimately carries
    // dozens of such literals from viem and noble — secp256k1 generator
    // coordinates, ed25519 parameters, EIP-712 typehashes, zero words.
    const ANVIL_KEYS = [
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
      "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
      "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
      "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
      "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
      "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba",
      "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e",
      "0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356",
      "0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97",
      "0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6",
    ];
    const leaked = ANVIL_KEYS.filter((key) => text.includes(key));
    expect(
      leaked,
      "An anvil private key reached dist/. devLogin.ts's body must be removed " +
        "by the import.meta.env.DEV substitution — check that the gate is still " +
        "the FIRST statement in every function that touches the key material.",
    ).toEqual([]);
  });

  it("contains no PEM private key", () => {
    if (text === null) return;
    // A PEM block — the marker followed by base64 — not the bare marker.
    // `parseDevLoginText` validates its input with
    // `pkcs8.includes("BEGIN PRIVATE KEY")`, and that string literal survives
    // into dist because the function is exported for testing, so the bare
    // marker is a false positive on the very code that guards the format. A
    // key that actually shipped carries its body with it.
    const pemBlock =
      /BEGIN (?:EC )?PRIVATE KEY-----[\s\\ntrn]*[A-Za-z0-9+/=]{40,}/;
    expect(
      pemBlock.test(text),
      "A PEM private key block reached dist/. The dev JWT signing key must be " +
        "eliminated by the import.meta.env.DEV substitution.",
    ).toBe(false);
  });

  it("does not reference the dev-login file", () => {
    if (text === null) return;
    // Even the name must be gone: its presence means the glob survived the DEV
    // gate, which is the failure that carries the contents.
    expect(text).not.toContain("dev-login.json");
  });
});
