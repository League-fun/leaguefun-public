import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CronComposer, type CronShape, cronFor } from "./CronComposer";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderComposer(onChange = vi.fn()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <CronComposer value="" onChange={onChange} />
    </QueryClientProvider>,
  );
  return onChange;
}

// Quartz is not Unix cron. Six fields, and exactly one of the two day fields
// must be `?` — an expression that names both is refused, and the refusal
// reaches an operator as a league that never opens.
describe("cronFor", () => {
  const fields = {
    everyHours: 6,
    hour: 14,
    minute: 0,
    secondHour: 2,
    days: ["MON", "THU"],
  };

  it("writes six fields for every shape", () => {
    const shapes: CronShape[] = ["hourly", "daily", "twice", "weekly"];
    for (const shape of shapes) {
      const expr = cronFor(shape, fields);
      expect(expr, shape).not.toBeNull();
      expect(expr?.split(" "), shape).toHaveLength(6);
    }
  });

  it("puts ? in day-of-month when it names days of the week, and not before", () => {
    expect(cronFor("weekly", fields)).toBe("0 00 14 ? * MON,THU");
    // Every other shape names days of the month, so day-of-week is the ? one.
    expect(cronFor("daily", fields)).toBe("0 00 14 * * ?");
    expect(cronFor("hourly", fields)).toBe("0 00 0/6 * * ?");
    expect(cronFor("twice", fields)).toBe("0 00 14,02 * * ?");
  });

  it("writes nothing for a weekly shape with no day chosen", () => {
    expect(cronFor("weekly", { ...fields, days: [] })).toBeNull();
  });

  it("clamps an hour a typo puts out of range", () => {
    expect(cronFor("hourly", { ...fields, everyHours: 99 })).toBe(
      "0 00 0/23 * * ?",
    );
    expect(cronFor("hourly", { ...fields, everyHours: 0 })).toBe(
      "0 00 0/1 * * ?",
    );
  });

  it("pads, so an expression reads the way an operator checks it", () => {
    expect(cronFor("daily", { ...fields, hour: 9, minute: 5 })).toBe(
      "0 05 09 * * ?",
    );
  });
});

describe("CronComposer", () => {
  it("writes an expression when a shape is picked", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(jsonResponse(200, { presets: [], timezone: "UTC" })),
    );
    const onChange = renderComposer();

    fireEvent.change(screen.getByLabelText("Build one"), {
      target: { value: "hourly" },
    });
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith("0 00 0/6 * * ?"),
    );

    fireEvent.change(screen.getByLabelText("Every (hours)"), {
      target: { value: "2" },
    });
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith("0 00 0/2 * * ?"),
    );
  });

  it("offers the presets the API vouched for", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(200, {
          presets: [{ label: "Every 2 hours", expr: "0 0 0/2 * * ?" }],
          timezone: "UTC",
        }),
      ),
    );
    const onChange = renderComposer();

    const preset = await screen.findByRole("button", { name: "Every 2 hours" });
    fireEvent.click(preset);
    expect(onChange).toHaveBeenCalledWith("0 0 0/2 * * ?");
  });

  // A composer that cannot be overridden is a cage. The raw field stays the
  // source of truth, and typing in it drops the shape back to custom.
  it("keeps the raw expression editable", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(jsonResponse(200, { presets: [], timezone: "UTC" })),
    );
    const onChange = renderComposer();

    fireEvent.change(
      screen.getByLabelText("Cron expression (Quartz dialect, UTC)"),
      {
        target: { value: "0 0 3 ? * SUN" },
      },
    );
    expect(onChange).toHaveBeenCalledWith("0 0 3 ? * SUN");
  });
});
