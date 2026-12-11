import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FixedPrizeSplitFields } from "./FixedPrizeSplitFields";

describe("FixedPrizeSplitFields", () => {
  it("enables the suggested top-three split", () => {
    const onChange = vi.fn();
    render(<FixedPrizeSplitFields value={[]} onChange={onChange} />);

    fireEvent.click(
      screen.getByRole("switch", { name: "Use fixed paid places" }),
    );

    expect(onChange).toHaveBeenCalledWith([5_000, 3_000, 2_000]);
  });

  it("offers winner-takes-all and reports invalid percentages", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <FixedPrizeSplitFields
        value={[5_000, 3_000, 2_000]}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Winner takes all" }));
    expect(onChange).toHaveBeenCalledWith([10_000]);

    rerender(
      <FixedPrizeSplitFields
        value={[5_000, 2_000, 3_000]}
        onChange={onChange}
      />,
    );
    expect(screen.getByText(/same as or less/)).toBeTruthy();
  });

  it("adds and labels a fourth paid place", () => {
    const onChange = vi.fn();
    const { container, rerender } = render(
      <FixedPrizeSplitFields
        value={[5_000, 3_000, 2_000]}
        onChange={onChange}
      />,
    );

    fireEvent.click(
      within(container).getByRole("button", { name: "Add paid place" }),
    );
    expect(onChange).toHaveBeenCalledWith([5_000, 3_000, 2_000, 100]);

    rerender(
      <FixedPrizeSplitFields
        value={[5_000, 3_000, 2_000, 100]}
        onChange={onChange}
      />,
    );
    expect(within(container).getByLabelText("4th place (%)")).toBeTruthy();
  });

  it("keeps the place a half-typed percentage would otherwise zero", () => {
    const onChange = vi.fn();
    const { container } = render(
      <FixedPrizeSplitFields
        value={[5_000, 3_000, 2_000]}
        onChange={onChange}
      />,
    );

    fireEvent.change(within(container).getByLabelText("1st place (%)"), {
      target: { value: "50." },
    });

    expect(onChange).toHaveBeenCalledWith([5_000, 3_000, 2_000]);
  });
});
