import { HostTxError } from "@leaguefun/core";
import {
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
  SolanaError,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  afterSignedSendFailure,
  afterSolanaBroadcastFailure,
  privyCluster,
} from "./solana";

describe("afterSolanaBroadcastFailure", () => {
  it("blocks a retry when status is unavailable after broadcast", () => {
    expect(
      afterSolanaBroadcastFailure(
        new HostTxError("timeout", "status unavailable", {
          nonRetryable: false,
        }),
      ),
    ).toMatchObject({ kind: "timeout", nonRetryable: true });
  });

  it("allows a retry after the chain proves the transaction failed", () => {
    expect(
      afterSolanaBroadcastFailure(
        new HostTxError("reverted", "instruction failed", {
          nonRetryable: false,
        }),
      ),
    ).toMatchObject({ kind: "reverted", nonRetryable: false });
  });
});

describe("afterSignedSendFailure", () => {
  const preflight = new SolanaError(
    SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
    {} as never,
  );

  it("keeps a preflight refusal of bytes only the app holds retryable", () => {
    expect(
      afterSignedSendFailure(preflight, { unsentOnPreflightRefusal: true }),
    ).toMatchObject({ kind: "reverted", nonRetryable: false });
  });

  it("blocks every other failure, and a refusal of bytes a wallet holds", () => {
    expect(afterSignedSendFailure(preflight, {})).toMatchObject({
      nonRetryable: true,
    });
    expect(
      afterSignedSendFailure(new Error("Transaction simulation failed"), {
        unsentOnPreflightRefusal: true,
      }),
    ).toMatchObject({ nonRetryable: true });
  });
});

describe("privyCluster", () => {
  // CAIP-2 keeps the first 32 characters of the genesis hash, as the API's
  // chainidentity does; each key is derived here rather than typed.
  const chainKey = (genesisHash: string) =>
    `solana:${genesisHash.slice(0, 32)}`;

  it("names mainnet and devnet by the chain keys the API sends", () => {
    expect(
      privyCluster(chainKey("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")),
    ).toBe("solana:mainnet");
    expect(
      privyCluster(chainKey("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG")),
    ).toBe("solana:devnet");
  });

  it("leaves any other cluster to the app", () => {
    expect(privyCluster("solana:localvalidatorgenesishash0000000")).toBeNull();
  });
});
