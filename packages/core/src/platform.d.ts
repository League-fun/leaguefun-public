/**
 * Narrow ambient types for the platform globals core is allowed to touch.
 *
 * This package compiles WITHOUT the "DOM" lib (tsconfig `lib: ["ES2023"]`)
 * so accidental `document.` / `window.` usage is a type error — core must
 * run under Expo. `fetch` exists on every target runtime (browser, RN,
 * Node >= 18), so it gets a minimal hand-rolled declaration here instead of
 * pulling in the whole DOM surface.
 */

interface MinimalFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  cache?: "no-store";
  credentials?: "omit";
  redirect?: "error";
}

interface MinimalFetchResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly redirected?: boolean;
  readonly url?: string;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

declare function fetch(
  input: string,
  init?: MinimalFetchInit,
): Promise<MinimalFetchResponse>;

interface AbortSignal {
  readonly aborted: boolean;
  addEventListener(
    type: "abort",
    listener: () => void,
    options?: { once?: boolean },
  ): void;
}
interface AbortController {
  readonly signal: AbortSignal;
  abort(reason?: unknown): void;
}
declare var AbortController: {
  prototype: AbortController;
  new (): AbortController;
};
declare function setTimeout(callback: () => void, milliseconds: number): number;
declare function clearTimeout(timer: number): void;
