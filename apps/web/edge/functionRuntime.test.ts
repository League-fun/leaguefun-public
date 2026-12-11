import { beforeEach, describe, expect, it, vi } from "vitest";
import { edgeDeps, resetFontsForTests } from "./functionRuntime";
import { IMAGE_FONT_FILES } from "./leagueImage";

/**
 * The one decision `functions/[[path]].ts` delegates here: WHEN to assemble
 * the image renderer, and how a failure to do so is contained. The render
 * itself is `leagueImage.test.ts`'s job.
 */

const LEAGUE_ID = "11111111-1111-4111-8111-111111111111";
const WASM = new Uint8Array([0, 97, 115, 109]);

function fakeAssets(status = 200) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const pathname = new URL(
      input instanceof Request ? input.url : String(input),
    ).pathname;
    return new Response(`font bytes for ${pathname}`, { status });
  });
  return { ASSETS: { fetch } };
}

beforeEach(() => {
  resetFontsForTests();
});

describe("edgeDeps", () => {
  it("hands a PAGE request no renderer and never touches the asset layer", async () => {
    const env = fakeAssets();
    const deps = await edgeDeps(
      new Request("https://league.fun/leagues"),
      env,
      WASM,
    );

    expect(deps.renderer).toBeUndefined();
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it("fetches both fonts for an IMAGE request, once per isolate", async () => {
    const env = fakeAssets();
    const request = new Request(
      `https://league.fun/og/league/${LEAGUE_ID}/card.png`,
    );

    const first = await edgeDeps(request, env, WASM);
    const second = await edgeDeps(request, env, WASM);

    expect(first.renderer?.wasm).toBe(WASM);
    expect(first.renderer?.fonts.unbounded.byteLength).toBeGreaterThan(0);
    expect(second.renderer?.fonts).toBe(first.renderer?.fonts);
    const paths = env.ASSETS.fetch.mock.calls.map(
      ([input]) =>
        new URL(input instanceof Request ? input.url : String(input)).pathname,
    );
    expect(paths.sort()).toEqual(
      [IMAGE_FONT_FILES.unbounded, IMAGE_FONT_FILES.spaceGrotesk].sort(),
    );
  });

  it("resolves to no renderer when a font is missing, and retries next time", async () => {
    const broken = fakeAssets(404);
    const request = new Request(
      `https://league.fun/og/league/${LEAGUE_ID}/embed.png`,
    );

    const failed = await edgeDeps(request, broken, WASM);
    expect(failed.renderer).toBeUndefined();

    // The memo was cleared, so a healed asset layer is picked up on the
    // very next request rather than after the isolate recycles.
    const healed = fakeAssets();
    const recovered = await edgeDeps(request, healed, WASM);
    expect(recovered.renderer).toBeDefined();
    expect(healed.ASSETS.fetch).toHaveBeenCalledTimes(2);
  });
});
