import { matchesGlob } from "node:path";
import { describe, expect, it } from "vitest";
import { FS_DENY } from "./fsDeny";

// Vite compiles the list with picomatch; Node's glob agrees on these patterns.
const denied = (file: string) => FS_DENY.some((p) => matchesGlob(file, p));

describe("FS_DENY", () => {
  it("denies the local stack's secrets", () => {
    for (const file of [
      "secrets.yaml",
      "admin-bearer.txt",
      "admin-totp-secret.txt",
      "config.yaml",
      "prize-files/a.json",
    ]) {
      expect(denied(`/workspace/dev/.state/${file}`)).toBe(true);
    }
  });

  it("lets the dev bundle inline dev-login.json", () => {
    expect(denied("/workspace/dev/.state/dev-login.json")).toBe(false);
    expect(denied("/workspace/dev/.state/dev-login.json?raw")).toBe(false);
  });

  it("keeps Vite's default deny list", () => {
    expect(FS_DENY).toEqual(
      expect.arrayContaining([
        ".env",
        ".env.*",
        "*.{crt,pem,key,p12,pfx,cer,der}",
        ".npmrc",
        ".yarnrc.yml",
        "**/.git/**",
      ]),
    );
  });
});
