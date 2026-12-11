import { describe, expect, it } from "vitest";
import { FS_DENY } from "./devFsDeny";

describe("FS_DENY", () => {
  it("denies the local stack's secrets directory", () => {
    expect(FS_DENY).toContain("**/dev/.state/**");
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
