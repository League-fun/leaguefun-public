// The slash names the npm package, not the Node built-in.
import { Buffer } from "buffer/";

/**
 * Privy's Solana transaction encoder calls the global `Buffer` and throws
 * BUFFER_NOT_DEFINED in a browser, which has none. Only the sponsored path
 * (devnet, mainnet) reaches that encoder; the local validator never does.
 */
export function installBufferGlobal(
  target: { Buffer?: unknown } = globalThis as { Buffer?: unknown },
): void {
  if (typeof target.Buffer === "undefined") target.Buffer = Buffer;
}
