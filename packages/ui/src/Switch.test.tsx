import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareSortValues,
  DataTable,
  type DataTableColumn,
} from "./DataTable";
import { Switch } from "./Switch";

afterEach(cleanup);

describe("Switch", () => {
  it("is a real switch, and reports its state as on/off", () => {
    // role=switch + aria-checked is what makes a screen reader say "on"/"off"
    // rather than "checked"/"unchecked".
    render(<Switch checked={false} onChange={vi.fn()} label="Super subs" />);

    const control = screen.getByRole("switch", { name: "Super subs" });
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(control).toHaveProperty("type", "button");
  });

  it("toggles to the opposite of its current value", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Switch checked={false} onChange={onChange} label="Super subs" />,
    );

    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenCalledWith(true);

    rerender(<Switch checked onChange={onChange} label="Super subs" />);
    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it("takes its name from an existing label when given one", () => {
    render(
      <>
        <span id="subs-label">Super subs</span>
        <Switch checked onChange={vi.fn()} labelledBy="subs-label" />
      </>,
    );

    const control = screen.getByRole("switch", { name: "Super subs" });
    // aria-label must not ALSO be set, or the two names compete.
    expect(control.getAttribute("aria-label")).toBeNull();
  });

  it("does not fire while disabled", () => {
    const onChange = vi.fn();
    render(
      <Switch
        checked={false}
        onChange={onChange}
        label="Super subs"
        disabled
      />,
    );

    fireEvent.click(screen.getByRole("switch"));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("clears the 44px touch minimum even though the track is 30px", () => {
    // Figma's track is 100x30. jsdom has no layout, so this pins the CLASS
    // that does the padding — the browser suite measures the real geometry.
    render(<Switch checked={false} onChange={vi.fn()} label="Super subs" />);
    expect(screen.getByRole("switch").className).toContain("min-h-11");
  });

  it("shows the state as an ICON, not by colour alone", () => {
    // Figma centres a 24px check/close glyph in the knob. That is the whole
    // reason this control survives a red/green colour deficiency.
    const { container, rerender } = render(
      <Switch checked={false} onChange={vi.fn()} label="Super subs" />,
    );
    const off = container.querySelector("svg path")?.getAttribute("d");

    rerender(<Switch checked onChange={vi.fn()} label="Super subs" />);
    const on = container.querySelector("svg path")?.getAttribute("d");

    expect(off).toBeTruthy();
    expect(on).toBeTruthy();
    expect(on).not.toBe(off);
  });

  it.each([
    [false, false, "bg-text/40"],
    [false, true, "bg-text/20"],
    [true, false, "bg-accent"],
    [true, true, "bg-accent-disabled"],
  ] as const)(
    "paints the knob for checked=%s disabled=%s from the file",
    (checked, disabled, expected) => {
      // Figma's four toggle specimens, one per combination. `accent-disabled`
      // is the "Disabled button Primary" swatch, reused here — which is what
      // makes it a shared token rather than a button one-off.
      const { container } = render(
        <Switch
          checked={checked}
          onChange={vi.fn()}
          label="Super subs"
          disabled={disabled}
        />,
      );
      const knob = container.querySelectorAll("span")[1];
      expect(knob?.className).toContain(expected);
    },
  );
});

interface Row {
  id: string;
  name: string;
  score: number;
}

const rows: Row[] = [
  { id: "a", name: "satoshi", score: 12 },
  { id: "b", name: "hal", score: 7 },
];

const columns: DataTableColumn<Row>[] = [
  { key: "name", header: "Player", cell: (row) => row.name },
  { key: "score", header: "Score", align: "right", cell: (row) => row.score },
];

describe("DataTable", () => {
  it("renders a real table with headers and a row per record", () => {
    render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
        label="Players"
      />,
    );

    const table = screen.getByRole("table", { name: "Players" });
    expect(table).toBeTruthy();
    expect(
      screen.getAllByRole("columnheader").map((c) => c.textContent),
    ).toEqual(["Player", "Score"]);
    // One header row plus one row per record.
    expect(screen.getAllByRole("row").length).toBe(rows.length + 1);
    expect(screen.getByRole("cell", { name: "satoshi" })).toBeTruthy();
  });

  it("marks headers as column scope so a row reads back correctly", () => {
    render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
      />,
    );
    for (const header of screen.getAllByRole("columnheader")) {
      expect(header.getAttribute("scope")).toBe("col");
    }
  });

  it("aligns a column's header and its cells together", () => {
    // Alignment travels with the column precisely so these two cannot drift.
    const { container } = render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
      />,
    );
    const header = screen.getAllByRole("columnheader")[1];
    const cell = container.querySelectorAll("tbody td")[1];
    expect(header?.className).toContain("text-right");
    expect(cell?.className).toContain("text-right");
    expect(screen.getAllByRole("columnheader")[0]?.className).not.toContain(
      "text-right",
    );
  });

  it("scrolls itself horizontally instead of widening the page", () => {
    // A table with real columns cannot reflow onto a 390px screen. Owning the
    // min-width and the scroll box TOGETHER is what stops a future table
    // setting one without the other and pushing the page sideways — which
    // apps/web's browser suite asserts must never happen at 320px.
    const { container } = render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="lg"
      />,
    );
    const scroller = container.firstElementChild;
    expect(scroller?.className).toContain("overflow-x-auto");
    expect(container.querySelector("table")?.className).toContain(
      "min-w-[900px]",
    );
  });

  it("highlights only the rows that rowClassName picks out", () => {
    // The leaderboard's "this is you" line. Without this the call site has to
    // abandon the primitive and re-hand-roll the chrome, which is the
    // duplication DataTable exists to end.
    const { container } = render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
        rowClassName={(row) => row.id === "b" && "bg-accent-soft"}
      />,
    );
    const bodyRows = container.querySelectorAll("tbody tr");
    expect(bodyRows[0]?.className).not.toContain("bg-accent-soft");
    expect(bodyRows[1]?.className).toContain("bg-accent-soft");
    // The base row classes survive the addition.
    expect(bodyRows[1]?.className).toContain("border-b");
  });

  it("renders an empty body rather than throwing on no rows", () => {
    render(
      <DataTable
        columns={columns}
        rows={[]}
        rowKey={(row) => row.id}
        minWidth="sm"
      />,
    );
    // The header row survives; there are no data rows.
    expect(screen.getAllByRole("row").length).toBe(1);
  });

  it("shouts its headers by default and keeps sentence case when asked", () => {
    // The default is the admin table specimen and must not move — five admin
    // pages render through it. `sentence` exists for the production
    // leaderboard, whose header genuinely reads "Ranking & User name"; CSS
    // `uppercase` would silently overrule the literal the call site passes.
    const { container, rerender } = render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
      />,
    );
    expect(container.querySelector("thead tr")?.className).toContain(
      "uppercase",
    );

    rerender(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
        headerCase="sentence"
      />,
    );
    const head = container.querySelector("thead tr")?.className ?? "";
    expect(head).toContain("normal-case");
    expect(head).not.toContain("uppercase");
  });

  it("pads a header and its cells at the same density", () => {
    // The pair has to move together or the columns stop lining up — the same
    // reason alignment is a column property rather than two separate opinions.
    const { container } = render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
        density="roomy"
      />,
    );
    expect(container.querySelector("thead th")?.className).toContain("py-3");
    expect(container.querySelector("tbody td")?.className).toContain("py-3");
  });

  it("stripes and hovers body rows by default, and never the header", () => {
    const { container, rerender } = render(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
      />,
    );
    const bodyRow = container.querySelector("tbody tr");
    expect(bodyRow?.className).toContain("even:bg-surface-raised/50");
    expect(bodyRow?.className).toContain("hover:bg-surface-bright");
    expect(bodyRow?.className).toContain(
      "transition-[background-color,box-shadow]",
    );
    expect(container.querySelector("thead tr")?.className).not.toContain(
      "hover:",
    );

    rerender(
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
        striped={false}
        hoverable={false}
      />,
    );
    const quiet = container.querySelector("tbody tr")?.className ?? "";
    expect(quiet).not.toContain("even:bg-surface-raised");
    expect(quiet).not.toContain("hover:bg-surface-bright");
  });

  it("sorts when a column declares sortValue, and leaves others alone", () => {
    const sortable: DataTableColumn<Row>[] = [
      {
        key: "name",
        header: "Player",
        cell: (row) => row.name,
        sortValue: (row) => row.name,
      },
      {
        key: "score",
        header: "Score",
        align: "right",
        cell: (row) => row.score,
        sortValue: (row) => row.score,
      },
      {
        key: "actions",
        header: "",
        cell: () => "Edit",
      },
    ];

    render(
      <DataTable
        columns={sortable}
        rows={rows}
        rowKey={(row) => row.id}
        minWidth="sm"
        label="Players"
      />,
    );

    const headers = screen.getAllByRole("columnheader");
    expect(headers[0]?.getAttribute("aria-sort")).toBe("none");
    expect(headers[2]?.getAttribute("aria-sort")).toBeNull();
    expect(headers[2]?.querySelector("button")).toBeNull();

    // Default order: satoshi then hal.
    expect(screen.getAllByRole("row").map((row) => row.textContent)).toEqual([
      expect.stringContaining("Player"),
      expect.stringContaining("satoshi"),
      expect.stringContaining("hal"),
    ]);

    fireEvent.click(screen.getByRole("button", { name: /Score/i }));
    expect(headers[1]?.getAttribute("aria-sort")).toBe("ascending");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(
      ["hal", "7", "Edit", "satoshi", "12", "Edit"],
    );

    fireEvent.click(screen.getByRole("button", { name: /Score/i }));
    expect(headers[1]?.getAttribute("aria-sort")).toBe("descending");
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(
      ["satoshi", "12", "Edit", "hal", "7", "Edit"],
    );

    fireEvent.click(screen.getByRole("button", { name: /Score/i }));
    expect(headers[1]?.getAttribute("aria-sort")).toBe("none");
  });
});

describe("compareSortValues", () => {
  it("sinks nullish values and compares numbers, bigints and strings", () => {
    expect(compareSortValues(null, 1)).toBeGreaterThan(0);
    expect(compareSortValues(2, 10)).toBeLessThan(0);
    expect(compareSortValues(10n, 2n)).toBeGreaterThan(0);
    expect(compareSortValues("alpha", "Beta")).toBeLessThan(0);
    expect(compareSortValues(true, false)).toBeGreaterThan(0);
  });
});
