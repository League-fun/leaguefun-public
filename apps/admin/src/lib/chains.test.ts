import { describe, expect, it } from "vitest";
import type { AdminDeployment } from "./api";
import { chainOf, deploymentLabel, explorerUrl } from "./chains";

const BASE: AdminDeployment = {
  id: "lfd1_base",
  chain: "eip155:8453",
  chain_name: "Base",
  name: "base-mainnet",
  default: true,
  schedulable: true,
};

describe("explorerUrl", () => {
  it("puts the value where the template says, cluster query included", () => {
    expect(
      explorerUrl("https://explorer.solana.com/tx/{}?cluster=devnet", "5sig"),
    ).toBe("https://explorer.solana.com/tx/5sig?cluster=devnet");
    expect(explorerUrl("https://basescan.org/address/{}", "0xabc")).toBe(
      "https://basescan.org/address/0xabc",
    );
  });

  it("gives no link for a template that is not https", () => {
    expect(explorerUrl("http://basescan.org/tx/{}", "0xabc")).toBeNull();
    expect(explorerUrl("javascript:alert('{}')", "0xabc")).toBeNull();
    expect(explorerUrl("/tx/{}", "0xabc")).toBeNull();
  });

  it("gives no link for a chain without an explorer", () => {
    expect(explorerUrl("", "0xabc")).toBeNull();
    expect(explorerUrl(undefined, "0xabc")).toBeNull();
  });
});

describe("chainOf", () => {
  const chains = [
    { key: "eip155:8453", name: "Base", explorer_tx: "", explorer_address: "" },
  ];
  it("finds a configured chain and nothing for an unknown key", () => {
    expect(chainOf(chains, "eip155:8453")?.name).toBe("Base");
    expect(chainOf(chains, "eip155:1")).toBeUndefined();
  });
});

describe("deploymentLabel", () => {
  it("is the chain name when the chain has one deployment", () => {
    expect(deploymentLabel(BASE, [BASE])).toBe("Base");
  });

  it("adds the deployment name when a chain has two", () => {
    const retired = { ...BASE, id: "lfd1_old", name: "base-mainnet-retired" };
    expect(deploymentLabel(retired, [BASE, retired])).toBe(
      "Base (base-mainnet-retired)",
    );
  });
});
