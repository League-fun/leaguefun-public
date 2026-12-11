import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ChainLogo } from "./ChainLogo";

afterEach(cleanup);

describe("ChainLogo", () => {
  it("names its chain to a screen reader", () => {
    render(
      <>
        <ChainLogo network="base" />
        <ChainLogo network="solana" />
      </>,
    );
    expect(screen.getByRole("img", { name: "Base" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Solana" })).toBeTruthy();
  });

  it("stays silent beside the chain's name", () => {
    const { container } = render(<ChainLogo network="base" decorative />);
    expect(screen.queryByRole("img")).toBeNull();
    expect(
      container
        .querySelector('[data-chain-logo="base"]')
        ?.getAttribute("aria-hidden"),
    ).toBe("true");
  });

  it("colors each logo from the chain tokens", () => {
    const { container } = render(
      <>
        <ChainLogo network="base" />
        <ChainLogo network="solana" />
      </>,
    );
    expect(container.querySelector("svg.fill-chain-base")).toBeTruthy();
    const stops = [...container.querySelectorAll("stop")].map(
      (stop) => stop.getAttribute("class") ?? "",
    );
    expect(stops.join(" ")).toContain("--lf-chain-solana-0");
    expect(stops.join(" ")).toContain("--lf-chain-solana-1");
  });

  it("gives each Solana logo its own gradient", () => {
    const { container } = render(
      <>
        <ChainLogo network="solana" />
        <ChainLogo network="solana" />
      </>,
    );
    const ids = [...container.querySelectorAll("linearGradient")].map(
      (gradient) => gradient.id,
    );
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^solana-[a-zA-Z0-9]+$/);
    const fills = [...container.querySelectorAll("g")].map((g) =>
      g.getAttribute("fill"),
    );
    expect(fills).toEqual(ids.map((id) => `url(#${id})`));
  });
});
