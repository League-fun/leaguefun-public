import type { ChainInfo } from "@leaguefun/core";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChainChoice } from "./ChainChoice";

const chain = (key: string, name: string, encoding: "evm" | "solana") =>
  ({
    key,
    name,
    encoding,
    deployment_id: name,
    explorer_tx: "",
    explorer_address: "",
    payment_token: "x",
    token_decimals: 6,
  }) satisfies ChainInfo;

afterEach(cleanup);

describe("ChainChoice", () => {
  it("draws each chain's logo beside its name", () => {
    render(
      <ChainChoice
        label="Pay on"
        choices={[
          chain("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", "Solana", "solana"),
          chain("eip155:8453", "Base", "evm"),
        ]}
        value={null}
        onChange={() => {}}
      />,
    );
    const solana = screen.getByRole("button", { name: "Solana" });
    const base = screen.getByRole("button", { name: "Base" });
    expect(solana.querySelector('[data-chain-logo="solana"]')).not.toBeNull();
    expect(base.querySelector('[data-chain-logo="base"]')).not.toBeNull();
  });
});
