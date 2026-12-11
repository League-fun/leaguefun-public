import { createSolanaRpc } from "@leaguefun/core";
import { env } from "../env";

/** The one Solana balance reader, over core's fetch-based client. */
export const solanaRpc = createSolanaRpc(env.solanaRpcUrl);
