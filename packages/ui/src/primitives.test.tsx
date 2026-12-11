import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Avatar } from "./Avatar";
import { Badge, RankGem } from "./Badge";
import { Card } from "./Card";
import { CheckIcon } from "./CheckIcon";
import { DataStat } from "./DataStat";
import { Input } from "./Input";
import { ListRow } from "./ListRow";
import { ListRowHeader } from "./ListRowHeader";
import { Modal } from "./Modal";
import { Pagination, pageWindow } from "./Pagination";
import { Progress } from "./Progress";
import { Select } from "./Select";
import { Sheet } from "./Sheet";
import { StatTile } from "./StatTile";
import { TabPanel, Tabs } from "./Tabs";
import { Title } from "./Title";
import { ToastProvider, useToast } from "./Toast";

afterEach(cleanup);

describe("Sheet", () => {
  function Harness({ onClose = vi.fn() }: { onClose?: () => void }) {
    return (
      <Sheet
        open
        title="Join league"
        description="Pick your team"
        onClose={onClose}
      >
        <button type="button">First</button>
        <button type="button">Last</button>
      </Sheet>
    );
  }

  it("is a labelled modal dialog", () => {
    render(<Harness />);
    const dialog = screen.getByRole("dialog", { name: "Join league" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.textContent).toContain("Pick your team");
  });

  it("renders nothing when closed", () => {
    render(
      <Sheet open={false} title="Hidden" onClose={vi.fn()}>
        content
      </Sheet>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes when the scrim is clicked", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    // Both the scrim and the header X are labelled "Close".
    fireEvent.click(
      screen.getAllByRole("button", { name: "Close" })[0] as HTMLElement,
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("moves focus to the dialog itself, not to its close button", () => {
    // Landing on Close means an Enter dismisses the sheet just opened.
    render(<Harness />);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("renders a footer when given one", () => {
    render(
      <Sheet
        open
        title="T"
        onClose={vi.fn()}
        footer={<button type="button">Confirm</button>}
      >
        body
      </Sheet>,
    );
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
  });

  it("renders the shell pane by default", () => {
    render(<Harness />);
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("bg-glass-liquid-shell");
    expect(dialog.className).not.toContain("bg-glass-liquid-modal");
  });

  it("swaps to the purple wash when asked, never both backgrounds at once", () => {
    render(
      <Sheet open title="Join league" onClose={vi.fn()} glass>
        content
      </Sheet>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("bg-glass-liquid-modal");
    expect(dialog.className).not.toContain("bg-glass-liquid-shell");
  });

  it("brings the whole pane, not just the wash", () => {
    // Wash, lit edge, blur and saturation are one treatment, and every
    // other glass surface renders all of them (`glassSurface`).
    render(
      <Sheet open title="Join league" onClose={vi.fn()} glass>
        content
      </Sheet>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).toContain("shadow-glass-liquid");
    expect(dialog.className).toContain("backdrop-blur-glass");
    expect(dialog.className).toContain(
      "backdrop-saturate-(--lf-glass-saturate)",
    );
  });

  it("keeps the dialog semantics under the right-rail placement", () => {
    // `right` changes geometry only: the trap, scrim and labelling stay the
    // one implementation.
    const onClose = vi.fn();
    render(
      <Sheet open title="Notifications" onClose={onClose} placement="right">
        content
      </Sheet>,
    );
    const dialog = screen.getByRole("dialog", { name: "Notifications" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    // Rail geometry: fixed width from md up, full height.
    expect(dialog.className).toContain("md:w-[420px]");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Modal", () => {
  it("is the same dialog, centered", () => {
    render(
      <Modal open title="Confirm" onClose={vi.fn()}>
        body
      </Modal>,
    );
    expect(screen.getByRole("dialog", { name: "Confirm" })).toBeTruthy();
  });

  it("forwards glass to the shared Sheet implementation", () => {
    render(
      <Modal open title="Join league" onClose={vi.fn()} glass>
        body
      </Modal>,
    );
    expect(screen.getByRole("dialog").className).toContain(
      "bg-glass-liquid-modal",
    );
  });
});

describe("Tabs", () => {
  const items = [
    { value: "all", label: "All", count: 4 },
    { value: "enrolling", label: "Enrolling", count: 2 },
    { value: "active", label: "Active", count: 1 },
  ] as const;

  function Harness() {
    const [value, setValue] = useState<string>("all");
    return (
      <>
        <Tabs items={items} value={value} onChange={setValue} label="Filter" />
        <TabPanel value={value}>Showing {value}</TabPanel>
      </>
    );
  }

  it("marks exactly one tab selected and wires it to its panel", () => {
    render(<Harness />);
    const selected = screen.getByRole("tab", { selected: true });
    expect(selected.textContent).toContain("All");
    expect(selected.getAttribute("aria-controls")).toBe("tabpanel-all");
    expect(screen.getByRole("tabpanel").textContent).toContain("Showing all");
  });

  it("switches panels on click", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("tab", { name: /Enrolling/ }));
    expect(screen.getByRole("tabpanel").textContent).toContain(
      "Showing enrolling",
    );
  });

  it("renders counts next to labels", () => {
    render(<Harness />);
    expect(
      screen.getByRole("tab", { name: /Enrolling/ }).textContent,
    ).toContain("2");
  });

  it("moves focus with arrow keys without selecting (manual activation)", () => {
    // Automatic activation refetches on every arrow press.
    render(<Harness />);
    const first = screen.getByRole("tab", { name: /All/ });
    first.focus();

    fireEvent.keyDown(first, { key: "ArrowRight" });

    expect(document.activeElement?.textContent).toContain("Enrolling");
    expect(screen.getByRole("tab", { selected: true }).textContent).toContain(
      "All",
    );
  });

  it("wraps arrow navigation and supports Home/End", () => {
    render(<Harness />);
    const first = screen.getByRole("tab", { name: /All/ });
    first.focus();

    fireEvent.keyDown(first, { key: "ArrowLeft" });
    expect(document.activeElement?.textContent).toContain("Active");

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Home" });
    expect(document.activeElement?.textContent).toContain("All");

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "End" });
    expect(document.activeElement?.textContent).toContain("Active");
  });

  it("uses a roving tabindex so the group is one tab stop", () => {
    render(<Harness />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("tabindex"))).toEqual([
      "0",
      "-1",
      "-1",
    ]);
  });
});

describe("Input", () => {
  it("associates its label with the control", () => {
    render(<Input label="Entry code" />);
    expect(screen.getByLabelText("Entry code")).toBeTruthy();
  });

  it("announces an error and marks the field invalid", () => {
    render(<Input label="Entry code" error="That code is not valid" />);
    const field = screen.getByLabelText("Entry code");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe(
      "That code is not valid",
    );
  });

  it("shows a hint when there is no error, and the error wins when there is", () => {
    const { rerender } = render(<Input label="Code" hint="6 characters" />);
    expect(screen.getByText("6 characters")).toBeTruthy();

    rerender(<Input label="Code" hint="6 characters" error="Nope" />);
    expect(screen.queryByText("6 characters")).toBeNull();
  });

  it("keeps the label available to screen readers when visually hidden", () => {
    render(<Input label="Search" hideLabel />);
    expect(screen.getByLabelText("Search")).toBeTruthy();
  });
});

/**
 * `aria-describedby` promises that each id it names is in the document. A
 * dangling one is silent: the attribute looks right, nothing throws, and the
 * description never reaches the screen reader.
 *
 * These assert the property over the whole attribute rather than against one
 * expected id, because an equality check keeps passing the day a third message
 * type is added. `Input` and `Select` route through the same `FieldShell`, so
 * both are covered.
 */
describe("field descriptions resolve", () => {
  function describedIds(control: HTMLElement): string[] {
    return (control.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .filter(Boolean);
  }

  function expectEveryDescriptionToExist(control: HTMLElement): string[] {
    const ids = describedIds(control);
    for (const id of ids) {
      expect(
        document.getElementById(id),
        `aria-describedby names #${id}, which is not in the document`,
      ).not.toBeNull();
    }
    return ids;
  }

  const cases = [
    [
      "Input",
      (props: Record<string, string>) => <Input label="Code" {...props} />,
    ],
    [
      "Select",
      (props: Record<string, string>) => (
        <Select
          label="Code"
          options={[{ value: "a", label: "A" }]}
          {...props}
        />
      ),
    ],
  ] as const;

  for (const [name, renderField] of cases) {
    describe(name, () => {
      it("describes the field by the error alone when it has both a hint and an error", () => {
        render(renderField({ hint: "6 characters", error: "Nope" }));
        const ids = expectEveryDescriptionToExist(
          screen.getByLabelText("Code"),
        );

        // The error wins the one slot the footer renders, so it must be the
        // only thing named, not merely the first.
        expect(ids).toHaveLength(1);
        expect(document.getElementById(ids[0] as string)?.textContent).toBe(
          "Nope",
        );
        expect(screen.queryByText("6 characters")).toBeNull();
      });

      it("describes the field by the hint when that is what is rendered", () => {
        render(renderField({ hint: "6 characters" }));
        const ids = expectEveryDescriptionToExist(
          screen.getByLabelText("Code"),
        );
        expect(ids).toHaveLength(1);
        expect(document.getElementById(ids[0] as string)?.textContent).toBe(
          "6 characters",
        );
      });

      it("describes the field by the error when that is the only message", () => {
        render(renderField({ error: "Nope" }));
        const ids = expectEveryDescriptionToExist(
          screen.getByLabelText("Code"),
        );
        expect(ids).toHaveLength(1);
        expect(document.getElementById(ids[0] as string)?.textContent).toBe(
          "Nope",
        );
      });

      it("marks the control invalid for an error and not otherwise", () => {
        const { unmount } = render(renderField({ error: "Nope" }));
        expect(screen.getByLabelText("Code").getAttribute("aria-invalid")).toBe(
          "true",
        );
        unmount();

        render(renderField({ hint: "6 characters" }));
        // Absent, never `aria-invalid="false"`, which assistive tech reads as
        // a field that has a validity state and passed.
        expect(
          screen.getByLabelText("Code").getAttribute("aria-invalid"),
        ).toBeNull();
      });

      it("announces an error but not a hint", () => {
        // role="alert" interrupts the user. A hint is ordinary supporting copy
        // and must not.
        const { unmount } = render(renderField({ error: "Nope" }));
        expect(screen.getByRole("alert").textContent).toBe("Nope");
        unmount();

        render(renderField({ hint: "6 characters" }));
        expect(screen.queryByRole("alert")).toBeNull();
      });

      it("describes nothing when there is no message", () => {
        render(renderField({}));
        expect(describedIds(screen.getByLabelText("Code"))).toHaveLength(0);
      });
    });
  }
});

describe("Select", () => {
  const options = [
    { value: "bronze", label: "Bronze" },
    { value: "gold", label: "Gold" },
  ];

  it("renders a labelled native select with its options", () => {
    render(<Select label="Tier" options={options} defaultValue="gold" />);
    const select = screen.getByLabelText("Tier") as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect(select.value).toBe("gold");
    expect(screen.getByRole("option", { name: "Bronze" })).toBeTruthy();
  });

  it("fires onChange with the chosen value", () => {
    const onChange = vi.fn();
    render(<Select label="Tier" options={options} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("Tier"), {
      target: { value: "gold" },
    });
    expect(onChange).toHaveBeenCalled();
  });

  it("renders a placeholder as a disabled first option", () => {
    render(<Select label="Tier" options={options} placeholder="Choose…" />);
    const placeholder = screen.getByRole("option", {
      name: "Choose…",
    }) as HTMLOptionElement;
    expect(placeholder.disabled).toBe(true);
  });
});

describe("Toast", () => {
  function Harness() {
    const { toast } = useToast();
    return (
      <>
        <button
          type="button"
          onClick={() => toast({ message: "Saved", tone: "success" })}
        >
          Save
        </button>
        <button
          type="button"
          onClick={() =>
            toast({
              message: "Update available",
              action: { label: "Reload", onClick: () => {} },
            })
          }
        >
          Update
        </button>
      </>
    );
  }

  it("shows a toast and dismisses it on demand", () => {
    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("status").textContent).toContain("Saved");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("announces errors assertively and info politely", () => {
    function Errors() {
      const { toast } = useToast();
      return (
        <button
          type="button"
          onClick={() => toast({ message: "Join failed", tone: "error" })}
        >
          Fail
        </button>
      );
    }
    render(
      <ToastProvider>
        <Errors />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Fail" }));
    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("aria-live")).toBe("assertive");
  });

  it("auto-dismisses a plain toast", async () => {
    vi.useFakeTimers();
    try {
      render(
        <ToastProvider>
          <Harness />
        </ToastProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      expect(screen.getByRole("status")).toBeTruthy();

      act(() => {
        vi.advanceTimersByTime(5_100);
      });

      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never auto-dismisses a toast with an action", async () => {
    // The PWA update prompt depends on this: a countdown the user cannot see
    // is a trap when there is something to click.
    vi.useFakeTimers();
    try {
      render(
        <ToastProvider>
          <Harness />
        </ToastProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Update" }));

      act(() => {
        vi.advanceTimersByTime(60_000);
      });

      expect(screen.getByRole("status").textContent).toContain(
        "Update available",
      );
      expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs the action and closes the toast when it is clicked", async () => {
    const onClick = vi.fn();
    function Actionable() {
      const { toast } = useToast();
      return (
        <button
          type="button"
          onClick={() =>
            toast({ message: "Ready", action: { label: "Go", onClick } })
          }
        >
          Show
        </button>
      );
    }
    render(
      <ToastProvider>
        <Actionable />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    fireEvent.click(screen.getByRole("button", { name: "Go" }));

    expect(onClick).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("throws a useful error when used outside a provider", () => {
    function Orphan() {
      useToast();
      return null;
    }
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => render(<Orphan />)).toThrow(/ToastProvider/);
    spy.mockRestore();
  });

  it("renders success as Figma's solid accent card with dark text", () => {
    // Figma's only toast specimen (652:466) is a solid accent card at radius
    // 20 with 20px padding. Every tone takes its geometry; the fill is
    // success-only until the file has specimens for the other two.
    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const toast = screen.getByRole("status");
    expect(toast.className).toContain("bg-accent");
    expect(toast.className).toContain("text-text-inverse");
    expect(toast.className).toContain("rounded-lg");
    expect(toast.className).toContain("p-5");
    expect(toast.className).not.toContain("bg-glass-liquid-shell");
  });

  it("keeps info and error on the shell pane, pending their specimens", () => {
    function Tones() {
      const { toast } = useToast();
      return (
        <button
          type="button"
          onClick={() => toast({ message: "Join failed", tone: "error" })}
        >
          Fail
        </button>
      );
    }
    render(
      <ToastProvider>
        <Tones />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Fail" }));
    const toast = screen.getByRole("alert");
    expect(toast.className).toContain("bg-glass-liquid-shell");
    expect(toast.className).toContain("border-danger/50");
  });

  it("inverts the success toast's controls so they stay legible on green", () => {
    function Actionable() {
      const { toast } = useToast();
      return (
        <button
          type="button"
          onClick={() =>
            toast({
              message: "Claimed",
              tone: "success",
              action: { label: "View", onClick: () => {} },
            })
          }
        >
          Show
        </button>
      );
    }
    render(
      <ToastProvider>
        <Actionable />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    // text-accent on an accent fill is invisible; both controls invert.
    expect(screen.getByRole("button", { name: "View" }).className).toContain(
      "text-text-inverse",
    );
    expect(screen.getByRole("button", { name: "Dismiss" }).className).toContain(
      "text-text-inverse/70",
    );
  });
});

describe("Avatar", () => {
  it("is deterministic for a given index and names itself when given a username", () => {
    const { container: a } = render(<Avatar pfpIndex={3} username="satoshi" />);
    const { container: b } = render(<Avatar pfpIndex={3} username="satoshi" />);
    expect(a.innerHTML).toBe(b.innerHTML);
    expect(
      screen.getAllByRole("img", { name: "satoshi's avatar" }),
    ).toHaveLength(2);
  });

  it("hides itself from the a11y tree when it has no name to give", () => {
    const { container } = render(<Avatar pfpIndex={1} />);
    expect(container.firstElementChild?.getAttribute("aria-hidden")).toBe(
      "true",
    );
  });

  it("wraps out-of-range and negative indices into the palette", () => {
    // pfp_index is an arbitrary int from the API and must never produce an
    // undefined class.
    for (const index of [-7, 0, 99]) {
      const { container } = render(<Avatar pfpIndex={index} />);
      expect(container.firstElementChild?.className).toContain("bg-");
      cleanup();
    }
  });

  it("renders a resolved imageUrl instead of the generated mark, named for the user", () => {
    render(
      <Avatar pfpIndex={1} username="satoshi" imageUrl="/player/robbo.png" />,
    );
    const img = screen.getByRole("img", {
      name: "satoshi's avatar",
    }) as HTMLImageElement;
    expect(img.tagName).toBe("IMG");
    expect(img.src).toContain("/player/robbo.png");
    expect(screen.queryByText("S")).toBeNull();
  });

  it("renders a decorative imageUrl with an empty alt when there is no username", () => {
    const { container } = render(
      <Avatar pfpIndex={1} imageUrl="/player/robbo.png" />,
    );
    expect(container.firstElementChild?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    const img = container.querySelector("img");
    expect(img?.getAttribute("alt")).toBe("");
  });

  it("falls back to the generated initial mark when the image fails to load", () => {
    render(
      <Avatar pfpIndex={1} username="satoshi" imageUrl="/player/missing.png" />,
    );
    const img = screen.getByRole("img", { name: "satoshi's avatar" });
    fireEvent.error(img);

    expect(screen.getByRole("img", { name: "satoshi's avatar" }).tagName).toBe(
      "SPAN",
    );
    expect(screen.getByText("S")).toBeTruthy();
  });

  it("does not attempt an image at all when imageUrl is null", () => {
    const { container } = render(
      <Avatar pfpIndex={1} username="satoshi" imageUrl={null} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("S")).toBeTruthy();
  });
});

describe("Badge", () => {
  it("renders its content and an optional dot", () => {
    const { container } = render(
      <Badge tone="success" dot>
        Enrolling
      </Badge>,
    );
    expect(screen.getByText("Enrolling")).toBeTruthy();
    expect(container.querySelector("span[aria-hidden]")).toBeTruthy();
  });

  it("does not render the tier gem for a non-rank tone", () => {
    const { container } = render(<Badge tone="accent">3 open</Badge>);
    expect(container.querySelector("svg")).toBeNull();
  });

  it.each(["rookie", "expert", "master"] as const)(
    "renders a gem on a filled gradient pill for the %s rank tone",
    (tone) => {
      // Pro is absent: Figma's Pro tag is a wordmark pill with no gem.
      // `RankGem tier="pro"` is covered on its own below.
      const { container } = render(<Badge tone={tone}>{tone}</Badge>);
      const svg = container.querySelector("svg");
      expect(svg).toBeTruthy();
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      // The gem is decorative and the label is the accessible name, so the svg
      // must never carry its own name and get announced twice.
      expect(svg?.getAttribute("aria-label")).toBeNull();
      // Figma's construction: one gradient and one shape, bevelled by an inner
      // shadow — never a faceted diamond with its own radial highlight.
      expect(container.querySelectorAll("linearGradient").length).toBe(1);
      expect(container.querySelectorAll("radialGradient").length).toBe(0);
      expect(container.querySelectorAll("rect").length).toBe(1);
      expect(container.querySelector("span")?.className).toContain(
        `bg-badge-${tone}`,
      );
    },
  );

  it("draws the gem as one rotated square inside a 24x24 box", () => {
    // 24/sqrt(2) is the side whose 45-degree bounding box is exactly Figma's
    // 24x24 icon.
    const { container } = render(<RankGem tier="master" />);
    expect(container.querySelector("svg")?.getAttribute("viewBox")).toBe(
      "0 0 24 24",
    );
    const shape = container.querySelector("rect");
    expect(shape?.getAttribute("transform")).toBe("rotate(-45 12 12)");
    expect(Number(shape?.getAttribute("width"))).toBeCloseTo(16.97, 2);
    expect(Number(shape?.getAttribute("height"))).toBeCloseTo(16.97, 2);
  });

  it("bevels the gem with a token-backed black inner shadow, not facets", () => {
    const { container } = render(<RankGem tier="rookie" />);
    const flood = container.querySelector("feFlood");
    expect(flood?.getAttribute("class")).toBe(
      "[flood-color:var(--lf-rank-gem-shade)]",
    );
    // Figma stores a blur RADIUS of 7.2; SVG wants half of it.
    expect(
      container.querySelector("feGaussianBlur")?.getAttribute("stdDeviation"),
    ).toBe("3.6");
    // The 1px spread is an erode on the source alpha.
    const erode = container.querySelector("feMorphology");
    expect(erode?.getAttribute("operator")).toBe("erode");
    expect(erode?.getAttribute("radius")).toBe("1");
  });

  it("gives every tier's gem a distinct set of token-backed stops", () => {
    const tiers = ["rookie", "expert", "master", "pro"] as const;
    const stopSets = tiers.map((tier) => {
      const { container } = render(<RankGem tier={tier} />);
      const stops = Array.from(container.querySelectorAll("stop")).map((stop) =>
        stop.getAttribute("class"),
      );
      cleanup();
      return stops;
    });
    expect(new Set(stopSets.map((set) => set.join("|"))).size).toBe(
      tiers.length,
    );
    for (const stops of stopSets) {
      // Figma's gradients are five stops, and every colour resolves through
      // @leaguefun/tokens rather than a hex literal in the component.
      expect(stops.length).toBe(5);
      for (const stop of stops) {
        expect(stop).toMatch(/^\[stop-color:var\(--lf-rank-\w+-[0-4]\)\]$/);
      }
    }
  });

  it("draws PRO as a FILLED pill inside a gradient edge", () => {
    // Figma's Pro tag (1056:1018) has three layers: a radial accent fill, a
    // 2px gradient ring, and the wordmark in text-inverse. Reading the ring
    // alone gives a see-through pill with a green label.
    const { container } = render(<Badge tone="pro">PRO</Badge>);
    const pill = container.querySelector("span");
    expect(pill?.className).toContain("rank-pro-edge");
    expect(pill?.className).toContain("bg-badge-pro-fill");
    expect(pill?.className).toContain("shadow-badge-pro");
    expect(pill?.className).toContain("text-text-inverse");
    expect(pill?.className).not.toContain("text-accent");
  });

  it("gives PRO no gem, because Figma's Pro tag has none", () => {
    // Rookie/Expert/Master are 24x24 gems in the file; Pro is a 50x24
    // wordmark pill with no gem.
    const { container } = render(<Badge tone="pro">PRO</Badge>);
    expect(container.querySelector("svg")).toBeNull();
  });

  it("paints a neutral chip as a lit radial, not a flat fill", () => {
    // A flat surface-bright chip is darker than the glass Card's own lit top
    // edge and reads as a hole punched in it. Figma never paints a status chip
    // flat ("League Status - Joined", Tags 1049:404).
    const { container } = render(<Badge>Joined</Badge>);
    const pill = container.querySelector("span");
    expect(pill?.className).toContain("bg-tag-neutral");
    expect(pill?.className).not.toContain("bg-surface-bright");
  });

  /*
   * The three tests below pin the BOX. A border on any badge breaks Pro: the
   * `rank-pro-edge` ring is a `::before` at `inset: 0`, whose containing block
   * is the padding box, while the pill's background clips to the border box,
   * so a 1px transparent border leaks a pale halo of the radial fill outside
   * the ring. jsdom has no layout and cannot see that, but it can check the
   * structural precondition: no border on a badge, and no tone changing the
   * box.
   */
  const ALL_TONES = [
    "neutral",
    "accent",
    "brand",
    "success",
    "warn",
    "danger",
    "rookie",
    "expert",
    "master",
    "pro",
  ] as const;

  function toneClassList(tone: (typeof ALL_TONES)[number]): string[] {
    const { container } = render(<Badge tone={tone}>x</Badge>);
    const list = (container.querySelector("span")?.className ?? "").split(
      /\s+/,
    );
    cleanup();
    return list.filter(Boolean);
  }

  it("puts NO border on any tone, so nothing can leak past Pro's ring", () => {
    for (const tone of ALL_TONES) {
      const offending = toneClassList(tone).filter((c) => /^border/.test(c));
      expect(
        offending,
        `tone "${tone}" carries ${offending.join(" ")} — a border makes the badge's background clip wider than its ::before ring`,
      ).toEqual([]);
    }
  });

  it("never puts two border-colour utilities on one badge", () => {
    // Two border-color utilities on one element resolve by stylesheet order,
    // not by class-attribute order — the same trap `Sheet` documents for
    // competing `bg-*`.
    for (const tone of ALL_TONES) {
      const colours = toneClassList(tone).filter((c) =>
        /^border-(?!\d)/.test(c),
      );
      expect(colours.length).toBeLessThanOrEqual(1);
    }
  });

  it("gives every tone an identical box, so a mixed row sits level", () => {
    // The shared base is whatever every tone has in common. A tone may add
    // paint on top of it, never geometry, or it sits larger than the pill
    // beside it.
    const lists = ALL_TONES.map((tone) => ({
      tone,
      classes: toneClassList(tone),
    }));
    const shared = (lists[0]?.classes ?? []).filter((c) =>
      lists.every((entry) => entry.classes.includes(c)),
    );
    const geometry = /^(border|p[xytrbl]?-|m[xytrbl]?-|size-|[hw]-|gap-)/;
    for (const { tone, classes } of lists) {
      const boxChanging = classes.filter(
        (c) => !shared.includes(c) && geometry.test(c),
      );
      expect(
        boxChanging,
        `tone "${tone}" changes the box with ${boxChanging.join(" ")}`,
      ).toEqual([]);
    }
  });

  it("gives neutral its edge as an inset RING, which costs no layout", () => {
    const classes = toneClassList("neutral");
    expect(classes).toContain("inset-ring");
    expect(classes).toContain("inset-ring-tag-edge");
    // Pro's edge is its ::before gradient ring, not a ring utility: a ring
    // utility would paint a second, flat edge over the gradient.
    expect(toneClassList("pro")).not.toContain("inset-ring");
  });

  it("draws every tier's gem with ONE construction", () => {
    // All four tiers share the 225deg axis and the 43.74/50.81/56.21 sheen in
    // Figma's canonical RANK swatch list. The vertical, differently-offset
    // paint belongs to the Pro pill's stroke, a different node.
    const axes = (["rookie", "expert", "master", "pro"] as const).map(
      (tier) => {
        const { container } = render(<RankGem tier={tier} />);
        const gradient = container.querySelector("linearGradient");
        const offsets = Array.from(container.querySelectorAll("stop")).map(
          (stop) => stop.getAttribute("offset"),
        );
        const axis = ["x1", "y1", "x2", "y2"]
          .map((attribute) => gradient?.getAttribute(attribute))
          .join(",");
        cleanup();
        return { axis, offsets };
      },
    );
    for (const { axis, offsets } of axes) {
      expect(axis).toBe("1,0,0,1");
      expect(offsets).toEqual(["0%", "43.74%", "50.81%", "56.21%", "100%"]);
    }
  });
});

describe("StatTile", () => {
  it("shows a label and value, and a skeleton while loading", () => {
    const { rerender, container } = render(
      <StatTile label="Prize pool" value="$240" />,
    );
    expect(screen.getByText("Prize pool")).toBeTruthy();
    expect(screen.getByText("$240")).toBeTruthy();

    rerender(<StatTile label="Prize pool" value="$240" loading />);
    expect(container.querySelector('[data-slot="skeleton"]')).toBeTruthy();
    expect(screen.queryByText("$240")).toBeNull();
  });

  // jsdom resolves no stylesheet, so this checks which classes are present,
  // not which wins the cascade. `plain` closes that gap by making the
  // fill/radius classes one of two mutually-exclusive branches, so "present"
  // and "wins" are the same question.
  it("plain drops the fill/radius classes instead of racing them with an override", () => {
    const { container, rerender } = render(<StatTile label="Wins" value="3" />);
    const filled = container.firstElementChild;
    expect(filled?.className).toContain("bg-surface-bright/60");
    expect(filled?.className).toContain("rounded-md");

    rerender(<StatTile label="Wins" value="3" plain />);
    const plain = container.firstElementChild;
    expect(plain?.className).not.toContain("bg-surface-bright");
    expect(plain?.className).not.toContain("rounded-md");
    expect(plain?.className).not.toContain("rounded-none");
    expect(plain?.className).not.toContain("bg-transparent");
  });
});

describe("ListRow", () => {
  it("renders as a button when clickable", () => {
    const onClick = vi.fn();
    render(<ListRow title="satoshi" subtitle="1,204 XP" onClick={onClick} />);
    const row = screen.getByRole("button", { name: /satoshi/ });
    fireEvent.click(row);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("renders as a link when given an href", () => {
    render(<ListRow title="League" href="/leagues/1" />);
    expect(
      screen.getByRole("link", { name: /League/ }).getAttribute("href"),
    ).toBe("/leagues/1");
  });

  it("renders as a plain row when neither is given", () => {
    render(<ListRow title="Static" />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Static")).toBeTruthy();
  });

  it("centers leading/trailing against the title by default", () => {
    const { container } = render(<ListRow title="satoshi" />);
    expect(container.firstElementChild?.className).toContain("items-center");
  });

  it('bottom-aligns leading/trailing with align="end"', () => {
    const { container } = render(<ListRow title="satoshi" align="end" />);
    expect(container.firstElementChild?.className).toContain("items-end");
    expect(container.firstElementChild?.className).not.toContain(
      "items-center",
    );
  });

  it("truncates a plain-text title by default", () => {
    const { container } = render(<ListRow title="satoshi" />);
    const title = container.querySelector(".text-sm.font-semibold");
    expect(title?.className).toContain("truncate");
  });

  it('drops truncate for a rich title with titleOverflow="visible"', () => {
    // A flex child doesn't ellipsize from an ancestor's overflow, and the
    // wrapper was clipping a badge's own glow.
    const { container } = render(
      <ListRow title="satoshi" titleOverflow="visible" />,
    );
    const title = container.querySelector(".text-sm.font-semibold");
    expect(title?.className).not.toContain("truncate");
  });
});

describe("ListRowHeader", () => {
  it("mirrors ListRow's box model so a label lands over its column", () => {
    // Same horizontal padding and gap as ListRow, or every label sits a few
    // pixels off the column it names. jsdom has no layout, so the class list
    // is the assertion, and it fails the day one file's spacing moves alone.
    const { container: headerBox } = render(
      <ListRowHeader title="Player" trailing="Payout" />,
    );
    const { container: rowBox } = render(
      <ListRow title="satoshi" trailing="$40" />,
    );
    const header = headerBox.firstElementChild as HTMLElement;
    const row = rowBox.firstElementChild as HTMLElement;
    for (const shared of ["px-3", "gap-3", "flex", "w-full", "items-center"]) {
      expect(header.className).toContain(shared);
      expect(row.className).toContain(shared);
    }
  });

  it("hides its labels from assistive tech by default", () => {
    // Every row already says "12.5 LP" and "$40" in its own text, so a screen
    // reader that also reads the header gains nothing.
    const { container } = render(<ListRowHeader title="Player" />);
    expect(container.firstElementChild?.getAttribute("aria-hidden")).toBe(
      "true",
    );
    expect(screen.queryByText("Player")).toBeTruthy();
  });

  it("exposes them when the caller opts in", () => {
    const { container } = render(<ListRowHeader announce title="Player" />);
    expect(container.firstElementChild?.getAttribute("aria-hidden")).toBeNull();
  });

  it("omits the leading and trailing slots when they have nothing in them", () => {
    // A caller that labels only the left side must not pay for two empty spans
    // that still take the gap.
    const { container } = render(<ListRowHeader title="Player" />);
    expect(container.querySelectorAll("span")).toHaveLength(1);
  });
});

describe("Progress", () => {
  it("exposes the real numbers to assistive tech", () => {
    render(<Progress value={3} max={8} label="Streak progress" />);
    const bar = screen.getByRole("progressbar", { name: "Streak progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("3");
    expect(bar.getAttribute("aria-valuemax")).toBe("8");
  });

  it("clamps out-of-range values instead of overflowing the bar", () => {
    const { rerender } = render(
      <Progress value={99} max={8} label="Streak progress" />,
    );
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "8",
    );

    rerender(<Progress value={-5} max={8} label="Streak progress" />);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "0",
    );
  });

  it("draws the large size taller", () => {
    render(<Progress value={4} max={8} label="Headline" size="lg" />);
    const bar = screen.getByRole("progressbar", { name: "Headline" });
    expect(bar.className).toContain("h-3");
  });

  it("survives a zero max without dividing by zero", () => {
    render(<Progress value={0} max={0} label="Empty" />);
    expect(screen.getByRole("progressbar")).toBeTruthy();
  });

  it("renders captions when given", () => {
    render(
      <Progress
        value={3}
        max={8}
        label="Streak"
        caption="Next: Expert"
        captionEnd="3 / 8"
      />,
    );
    expect(screen.getByText("Next: Expert")).toBeTruthy();
    expect(screen.getByText("3 / 8")).toBeTruthy();
  });
});

describe("CheckIcon", () => {
  it("sizes itself, because a bare svg falls back to 300x150", () => {
    const { container } = render(<CheckIcon />);
    expect(container.querySelector("svg")?.getAttribute("class")).toContain(
      "size-",
    );
  });

  it("takes the caller's classes in place of the default", () => {
    const { container } = render(
      <CheckIcon className="size-3.5 text-text-inverse" />,
    );
    expect(container.querySelector("svg")?.getAttribute("class")).toBe(
      "size-3.5 text-text-inverse",
    );
  });
});

describe("Card", () => {
  it("renders a heading and an action in its header", () => {
    render(
      <Card title="Leagues" action={<Badge>3 open</Badge>}>
        body
      </Card>,
    );
    expect(screen.getByRole("heading", { name: "Leagues" })).toBeTruthy();
    expect(screen.getByText("3 open")).toBeTruthy();
  });

  it("omits the header entirely when there is nothing to put in it", () => {
    render(<Card>just content</Card>);
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("can render as a list item so list semantics survive", () => {
    const { container } = render(
      <ul>
        <Card as="li" padding="none">
          row
        </Card>
      </ul>,
    );
    expect(container.querySelector("li")).toBeTruthy();
  });

  it("is a glass surface, not a flat fill", () => {
    // Figma's generic card specimen ("Card layout" 905:910) is glass: the
    // deep-purple wash as a liquid pane — lit edge, blur, saturation.
    const { container } = render(<Card>body</Card>);
    const surface = container.querySelector("section");
    expect(surface?.className).toContain("bg-glass-liquid-card-deep");
    expect(surface?.className).toContain("shadow-glass-liquid");
    expect(surface?.className).toContain("backdrop-blur-glass");
    expect(surface?.className).toContain("border-line");
    expect(surface?.className).not.toContain("bg-surface");
  });
});

describe("Title", () => {
  it("renders every level as uppercase Unbounded — the brand's whole voice", () => {
    for (const level of ["page", "section", "panel", "card"] as const) {
      cleanup();
      render(
        <Title as="h2" level={level}>
          Build your team
        </Title>,
      );
      const heading = screen.getByRole("heading", { name: "Build your team" });
      expect(heading.className).toContain("font-display");
      expect(heading.className).toContain("uppercase");
    }
  });

  it("renders `page` at 40px (text-4xl), not the 32px text-3xl", () => {
    // `page` is 40px/600, so the welcome headline cannot shrink to text-3xl.
    render(
      <Title as="h1" level="page">
        Welcome back, player
      </Title>,
    );
    const heading = screen.getByRole("heading", {
      name: "Welcome back, player",
    });
    expect(heading.className).toContain("text-4xl");
    expect(heading.className).not.toContain("text-3xl");
  });

  it("centers `page` by default and only `align=start` opts out", () => {
    // `page` is the hero treatment, centered inside a 1240px measure, and call
    // sites rely on that without passing `align`. A heading that belongs in
    // the content flow keeps the 40px face and drops the layout.
    const { container } = render(
      <>
        <Title as="h1" level="page">
          Hero
        </Title>
        <Title as="h1" level="page" align="start">
          Invite friends
        </Title>
      </>,
    );
    const [hero, flow] = Array.from(container.querySelectorAll("h1"));
    expect(hero?.className).toContain("text-center");
    expect(hero?.className).toContain("mx-auto");
    expect(flow?.className).not.toContain("text-center");
    expect(flow?.className).not.toContain("mx-auto");
    // Still the 40px display face, not a smaller level.
    expect(flow?.className).toContain("text-4xl");
  });

  it("ignores `align` on the levels that never centered themselves", () => {
    // `align` exists for `page`'s layout only. The other levels must emit no
    // alignment class, because they inherit one from their container.
    const { container } = render(
      <Title level="section" align="start">
        Referrals details
      </Title>,
    );
    const heading = container.querySelector("h2");
    expect(heading?.className).not.toContain("text-center");
    expect(heading?.className).not.toContain("text-start");
  });

  it("keeps the photo text-shadow on `card` and off `panel`", () => {
    // `card` sits on a hero photo; `panel` sits on flat glass, where the same
    // shadow reads as smudge.
    const { container } = render(
      <>
        <Title level="card">On a photo</Title>
        <Title level="panel">On glass</Title>
      </>,
    );
    const [card, panel] = Array.from(container.querySelectorAll("h2"));
    expect(card?.className).toContain("text-shadow");
    expect(panel?.className).not.toContain("text-shadow");
  });
});

describe("DataStat", () => {
  it("shows a label and a figure, and a skeleton while loading", () => {
    const { rerender, container } = render(
      <DataStat label="Total volume" value="$35.00" />,
    );
    expect(screen.getByText("Total volume")).toBeTruthy();
    expect(screen.getByText("$35.00")).toBeTruthy();

    rerender(<DataStat label="Total volume" value="$35.00" loading />);
    expect(container.querySelector('[data-slot="skeleton"]')).toBeTruthy();
    expect(screen.queryByText("$35.00")).toBeNull();
  });

  it("renders a hint of zero, which is a hint and not an absence", () => {
    render(<DataStat label="Leagues played" value="3" hint={0} />);
    expect(screen.getByText("0")).toBeTruthy();
  });

  it("paints no fill of its own — that is StatTile's job", () => {
    const { container } = render(<DataStat label="Win rate" value="60%" />);
    expect(container.firstElementChild?.className).not.toContain("bg-");
  });
});

describe("pageWindow", () => {
  it("lists every page up to five", () => {
    expect(pageWindow(1, 1)).toEqual([1]);
    expect(pageWindow(3, 5)).toEqual([1, 2, 3, 4, 5]);
  });

  it("keeps the first and last page and a run of three around the current one", () => {
    expect(pageWindow(1, 100)).toEqual([1, 2, 3, "trailing-gap", 100]);
    expect(pageWindow(2, 100)).toEqual([1, 2, 3, "trailing-gap", 100]);
    expect(pageWindow(50, 100)).toEqual([
      1,
      "leading-gap",
      49,
      50,
      51,
      "trailing-gap",
      100,
    ]);
    expect(pageWindow(99, 100)).toEqual([1, "leading-gap", 98, 99, 100]);
    expect(pageWindow(100, 100)).toEqual([1, "leading-gap", 98, 99, 100]);
  });

  it("draws no gap where the runs touch", () => {
    expect(pageWindow(3, 6)).toEqual([1, 2, 3, 4, "trailing-gap", 6]);
    expect(pageWindow(4, 6)).toEqual([1, "leading-gap", 3, 4, 5, 6]);
  });
});

describe("Pagination", () => {
  it("renders nothing for a single page", () => {
    const { container } = render(
      <Pagination
        page={1}
        pageCount={1}
        onPageChange={() => {}}
        label="Pages"
      />,
    );
    expect(container.firstElementChild).toBeNull();
  });

  it("marks the current page, disables the dead arrow, and reports a tap", () => {
    const onPageChange = vi.fn();
    render(
      <Pagination
        page={1}
        pageCount={8}
        onPageChange={onPageChange}
        label="Past leagues pages"
      />,
    );
    const nav = screen.getByRole("navigation", { name: "Past leagues pages" });
    expect(nav).toBeTruthy();
    expect(
      screen
        .getByRole("button", { name: "Page 1" })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(
      (
        screen.getByRole("button", {
          name: "Previous page",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Page 8" }));
    expect(onPageChange).toHaveBeenCalledWith(8);
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(onPageChange).toHaveBeenCalledWith(2);
  });
});
