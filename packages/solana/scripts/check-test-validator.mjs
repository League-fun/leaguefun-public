import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  parseUpgradeableProgram,
  parseUpgradeableProgramData,
  verifyProgramBytes,
} from "./deployment-guards.ts";

const RPC_URL = "http://127.0.0.1:18999";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const PROGRAMS = [
  [
    new PublicKey("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut"),
    "target/deploy/leaguefun_solana.so",
  ],
  [
    new PublicKey("6NZhMNkbGuWAb94fg661oR8xsBCvhczzMosEFP5fLPZM"),
    "target/deploy/voucher_cpi_attacker.so",
  ],
];
const authority = Keypair.fromSecretKey(
  Uint8Array.from(
    JSON.parse(readFileSync("tests/fixtures/local-authority.json", "utf8")),
  ),
).publicKey;

if (process.argv[2] === "ports-free") {
  const ports = [18999, 19000, ...range(19001, 19027), 19900];
  const servers = [];
  try {
    for (const port of ports) {
      const server = createServer();
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      servers.push(server);
    }
  } finally {
    await Promise.all(
      servers.map((server) => new Promise((resolve) => server.close(resolve))),
    );
  }
  process.exit(0);
}

if ((await rpc("getHealth")) !== "ok") {
  throw new Error("validator getHealth did not return ok");
}
const latestBlockhash = await rpc("getLatestBlockhash", [
  { commitment: "processed" },
]);
if (
  typeof latestBlockhash?.value?.blockhash !== "string" ||
  latestBlockhash.value.blockhash.length === 0
) {
  throw new Error("validator returned an invalid latest blockhash");
}
for (const [programId, artifactPath] of PROGRAMS) {
  const program = await account(programId);
  if (!program.executable || !program.owner.equals(LOADER)) {
    throw new Error(`program ${programId.toBase58()} is not executable`);
  }
  const linkedProgramData = parseUpgradeableProgram(program.data);
  const [expectedProgramData] = PublicKey.findProgramAddressSync(
    [programId.toBuffer()],
    LOADER,
  );
  if (!linkedProgramData.equals(expectedProgramData)) {
    throw new Error(`program ${programId.toBase58()} links unexpected data`);
  }
  const programData = await account(linkedProgramData);
  if (!programData.owner.equals(LOADER)) {
    throw new Error(`program ${programId.toBase58()} has invalid ProgramData`);
  }
  const state = parseUpgradeableProgramData(programData.data);
  if (!state.upgradeAuthority.equals(authority)) {
    throw new Error(`program ${programId.toBase58()} has invalid authority`);
  }
  verifyProgramBytes(
    state.programBytes,
    readFileSync(artifactPath),
    `program ${programId.toBase58()}`,
  );
}

async function rpc(method, params = []) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(1_500),
  });
  if (!response.ok) {
    throw new Error(`${method} returned HTTP ${response.status}`);
  }
  const payload = await response.json();
  if (
    payload.jsonrpc !== "2.0" ||
    payload.id !== 1 ||
    Object.hasOwn(payload, "result") === Object.hasOwn(payload, "error")
  ) {
    throw new Error(`${method} returned an invalid JSON-RPC envelope`);
  }
  if (Object.hasOwn(payload, "error")) {
    throw new Error(`${method} failed: ${JSON.stringify(payload.error)}`);
  }
  return payload.result;
}

async function account(publicKey) {
  const result = await rpc("getAccountInfo", [
    publicKey.toBase58(),
    { commitment: "processed", encoding: "base64" },
  ]);
  if (result.value === null) {
    throw new Error(`account ${publicKey.toBase58()} is absent`);
  }
  return {
    data: Buffer.from(result.value.data[0], "base64"),
    executable: result.value.executable,
    owner: new PublicKey(result.value.owner),
  };
}

function range(start, end) {
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}
