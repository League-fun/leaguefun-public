/** Release bundles must use an explicit secure Solana endpoint. */
export function resolveSolanaRpcUrl(
  value: string | undefined,
  remoteRequired: boolean,
): string {
  const rpc = (value ?? "").trim();
  if (!remoteRequired && rpc === "") return "http://127.0.0.1:8899";
  if (rpc === "") {
    throw new Error("VITE_SOLANA_RPC_URL is required in a release build");
  }
  let url: URL;
  try {
    url = new URL(rpc);
  } catch {
    throw new Error(`VITE_SOLANA_RPC_URL="${rpc}" is not a URL`);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`VITE_SOLANA_RPC_URL="${rpc}" must use HTTP or HTTPS`);
  }
  if (remoteRequired && url.protocol !== "https:") {
    throw new Error(
      `VITE_SOLANA_RPC_URL="${rpc}" must use HTTPS in a release build`,
    );
  }
  if (
    remoteRequired &&
    ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)
  ) {
    throw new Error(
      `VITE_SOLANA_RPC_URL="${rpc}" points at localhost in a release build`,
    );
  }
  return rpc;
}

/**
 * The cluster's subscriptions endpoint. Unset, it is the RPC URL on ws, with
 * the local validator's 8899 moved to 8900. Set it for a provider that serves
 * WebSockets on another host.
 */
export function resolveSolanaWsUrl(
  value: string | undefined,
  rpcUrl: string,
  remoteRequired: boolean,
): string {
  const ws = (value ?? "").trim();
  if (ws === "") {
    return rpcUrl.replace(/^http/, "ws").replace(/:8899(\/|$)/, ":8900$1");
  }
  let url: URL;
  try {
    url = new URL(ws);
  } catch {
    throw new Error(`VITE_SOLANA_WS_URL="${ws}" is not a URL`);
  }
  const allowed = remoteRequired ? ["wss:"] : ["ws:", "wss:"];
  if (!allowed.includes(url.protocol)) {
    throw new Error(
      `VITE_SOLANA_WS_URL="${ws}" must use ${remoteRequired ? "WSS in a release build" : "WS or WSS"}`,
    );
  }
  if (
    remoteRequired &&
    ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)
  ) {
    throw new Error(
      `VITE_SOLANA_WS_URL="${ws}" points at localhost in a release build`,
    );
  }
  return ws;
}

/** Base release chains identify builds that cannot use a local Solana RPC. */
export function requiresRemoteSolanaRpc(chain: string | undefined): boolean {
  return chain === "base" || chain === "base-sepolia";
}
