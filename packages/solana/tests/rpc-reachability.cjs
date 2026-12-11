"use strict";

const Module = require("node:module");

const loadedModules = [];
const originalLoad = Module._load;
Module._load = function tracedLoad(request, parent, isMain) {
  loadedModules.push({
    request,
    parent: parent?.filename ?? null,
  });
  return originalLoad.call(this, request, parent, isMain);
};

async function main() {
  const { Connection } = require("@solana/web3.js");
  let rpcMethod = null;
  const connection = new Connection("http://127.0.0.1:18999", {
    commitment: "confirmed",
    fetch: async (_url, options) => {
      const request = JSON.parse(String(options?.body));
      rpcMethod = request.method;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: request.id,
          result: "reachability-test-genesis-hash",
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    },
  });

  const result = await connection.getGenesisHash();
  if (
    result !== "reachability-test-genesis-hash" ||
    rpcMethod !== "getGenesisHash"
  ) {
    throw new Error(
      "the real Connection did not complete the stubbed getGenesisHash request",
    );
  }

  const paths = loadedModules.flatMap(({ request, parent }) => [
    request,
    parent ?? "",
  ]);
  const jaysonBrowserLoaded = paths.some((path) =>
    path.replaceAll("\\", "/").includes("jayson/lib/client/browser"),
  );
  const streamJsonModules = paths.filter((path) =>
    path.replaceAll("\\", "/").includes("stream-json"),
  );
  if (!jaysonBrowserLoaded) {
    throw new Error(
      "the expected jayson browser RPC client path was not loaded",
    );
  }
  if (streamJsonModules.length > 0) {
    throw new Error(
      `the Connection RPC path loaded stream-json: ${streamJsonModules.join(", ")}`,
    );
  }

  process.stdout.write(
    `${JSON.stringify({
      rpcMethod,
      jaysonBrowserLoaded,
      streamJsonLoaded: false,
    })}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? error.stack : String(error)}\n`,
  );
  process.exitCode = 1;
});
