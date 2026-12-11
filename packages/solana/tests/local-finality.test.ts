import { describe, expect, test } from "vitest";
import { waitUntilFinalized } from "../scripts/bounded-local-connection.ts";

// A fake whose finalized slot advances by one on each read.
function chain(confirmed: number, finalizedFrom: number) {
  let finalized = finalizedFrom;
  const reads: string[] = [];
  return {
    reads,
    connection: {
      async getSlot(commitment?: unknown) {
        reads.push(String(commitment));
        return commitment === "confirmed" ? confirmed : finalized++;
      },
    },
  };
}

describe("waitUntilFinalized", () => {
  test("returns once the finalized slot reaches the confirmed slot", async () => {
    const { connection, reads } = chain(10, 7);
    await waitUntilFinalized(connection as never, {
      timeoutMs: 5_000,
      pollMs: 1,
    });
    expect(reads).toEqual([
      "confirmed",
      "finalized",
      "finalized",
      "finalized",
      "finalized",
    ]);
  });

  test("returns at once when the slot is already final", async () => {
    const { connection, reads } = chain(10, 12);
    await waitUntilFinalized(connection as never, {
      timeoutMs: 5_000,
      pollMs: 1,
    });
    expect(reads).toEqual(["confirmed", "finalized"]);
  });

  test("fails when the slot does not finalize in time", async () => {
    const stuck = {
      getSlot: async (c?: unknown) => (c === "confirmed" ? 10 : 3),
    };
    await expect(
      waitUntilFinalized(stuck as never, { timeoutMs: 20, pollMs: 5 }),
    ).rejects.toThrow("slot 10 did not finalize in 20ms");
  });
});
