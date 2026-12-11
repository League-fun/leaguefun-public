import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The Android app (`apps/android`) opens league.fun as a Trusted Web
 * Activity. Android trusts it only when league.fun serves an
 * `assetlinks.json` that names the app's package and signing certificate.
 * A mismatch fails nowhere loudly: the app shows a browser address bar.
 * docs/SOLANA-MOBILE.md has the release steps.
 */
const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

const assetLinks = JSON.parse(read("public/.well-known/assetlinks.json")) as {
  relation: string[];
  target: {
    namespace: string;
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
}[];
const twaManifest = JSON.parse(read("../android/twa-manifest.json")) as {
  packageId: string;
  host: string;
  appVersionName: string;
  appVersionCode: number;
};
const appGradle = read("../android/app/build.gradle");

describe("Android Digital Asset Links", () => {
  it("names the package that the Android app builds", () => {
    const [statement] = assetLinks;
    expect(statement?.target.namespace).toBe("android_app");
    expect(statement?.target.package_name).toBe(twaManifest.packageId);
    expect(appGradle).toContain(`applicationId "${twaManifest.packageId}"`);
  });

  it("delegates every URL and names one SHA-256 certificate", () => {
    const [statement] = assetLinks;
    expect(statement?.relation).toEqual([
      "delegate_permission/common.handle_all_urls",
    ]);
    // build-apk.sh compares the signed APK with this one fingerprint.
    expect(statement?.target.sha256_cert_fingerprints).toHaveLength(1);
    expect(statement?.target.sha256_cert_fingerprints[0]).toMatch(
      /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/,
    );
  });

  it("opens the production host", () => {
    expect(twaManifest.host).toBe("league.fun");
    expect(appGradle).toContain("hostName: 'league.fun'");
  });

  // build-apk.sh names the APK from twa-manifest.json, but Gradle builds the
  // version from build.gradle. Only `bubblewrap update` copies one into the
  // other, and the dApp Store refuses a versionCode that is not higher.
  it("builds the version that twa-manifest.json names", () => {
    expect(appGradle).toContain(`versionCode ${twaManifest.appVersionCode}\n`);
    expect(appGradle).toContain(
      `versionName "${twaManifest.appVersionName}"\n`,
    );
  });

  it("is served as a file, never as the SPA fallback", () => {
    const rules = read("public/_redirects")
      .split("\n")
      .filter((line) => line.trim() && !line.startsWith("#"))
      .map((line) => line.trim().split(/\s+/));
    const own = rules.findIndex(
      ([source]) => source === "/.well-known/assetlinks.json",
    );
    const fallback = rules.findIndex(([source]) => source === "/*");
    expect(own).toBeGreaterThanOrEqual(0);
    expect(rules[own]).toEqual([
      "/.well-known/assetlinks.json",
      "/.well-known/assetlinks.json",
      "200",
    ]);
    expect(own).toBeLessThan(fallback);
  });
});
