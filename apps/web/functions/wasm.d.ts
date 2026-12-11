/**
 * `import resvgWasm from "@resvg/resvg-wasm/index_bg.wasm"` — Cloudflare's
 * Pages Functions bundler turns a `.wasm` import into a compiled
 * `WebAssembly.Module`, instantiated once when the isolate starts. TypeScript
 * has no idea, so this is the declaration that makes the import typed rather
 * than an error. It lives beside the Function because it describes the
 * BUNDLER's behaviour, not anything `edge/` can rely on: `edge/leagueImage.ts`
 * takes the module as a parameter precisely so it never has to know.
 */
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
