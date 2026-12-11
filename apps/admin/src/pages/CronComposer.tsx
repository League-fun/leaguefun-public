import { Button, Input, Select } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { cronPresetsQuery } from "../lib/queries";

/**
 * Builds a Quartz cron expression, and never reads one.
 *
 * A Quartz expression is six fields, not five, and the day-of-month and
 * day-of-week fields are mutually exclusive: exactly one must be `?`. That rule
 * is the realistic way an operator writes an expression the engine rejects, and
 * the rejection arrives as a paused league.
 *
 * So the shapes below WRITE the expression and the raw field stays editable.
 * Nothing here parses: what an expression means is answered by the server, which
 * plans it with the same `NextFire` the tick uses. A cron parser in TypeScript
 * would be a second implementation of the calendar, and invariant 6 deletes the
 * second way.
 */

export type CronShape = "hourly" | "daily" | "twice" | "weekly" | "custom";

const DAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"] as const;

/** Two digits, so 9 reads as 09 in an expression an operator checks by eye. */
function pad(n: number): string {
  return String(Math.max(0, Math.min(59, n))).padStart(2, "0");
}

/**
 * The expression a shape and its fields produce.
 *
 * `0/N` is Quartz's step syntax and it starts the run at the hour named by the
 * field before it, so `0 0 0/6 * * ?` is 00:00, 06:00, 12:00, 18:00 UTC.
 */
export function cronFor(
  shape: CronShape,
  f: {
    everyHours: number;
    hour: number;
    minute: number;
    secondHour: number;
    days: string[];
  },
): string | null {
  switch (shape) {
    case "hourly":
      return `0 ${pad(f.minute)} 0/${Math.max(1, Math.min(23, f.everyHours))} * * ?`;
    case "daily":
      return `0 ${pad(f.minute)} ${pad(f.hour)} * * ?`;
    case "twice":
      return `0 ${pad(f.minute)} ${pad(f.hour)},${pad(f.secondHour)} * * ?`;
    case "weekly":
      // Day-of-month becomes `?` because day-of-week is set. Quartz refuses an
      // expression that names both.
      return f.days.length === 0
        ? null
        : `0 ${pad(f.minute)} ${pad(f.hour)} ? * ${f.days.join(",")}`;
    case "custom":
      return null;
  }
}

export interface CronComposerProps {
  value: string;
  onChange: (expr: string) => void;
}

export function CronComposer({ value, onChange }: CronComposerProps) {
  const [shape, setShape] = useState<CronShape>("custom");
  const [everyHours, setEveryHours] = useState(6);
  const [hour, setHour] = useState(14);
  const [minute, setMinute] = useState(0);
  const [secondHour, setSecondHour] = useState(2);
  const [days, setDays] = useState<string[]>(["MON", "THU"]);
  const presets = useQuery(cronPresetsQuery());

  const fields = { everyHours, hour, minute, secondHour, days };

  function apply(next: Partial<typeof fields>, nextShape: CronShape = shape) {
    const merged = { ...fields, ...next };
    const expr = cronFor(nextShape, merged);
    if (expr !== null) onChange(expr);
  }

  function toggleDay(day: string) {
    const next = days.includes(day)
      ? days.filter((d) => d !== day)
      : [...days, day];
    setDays(next);
    apply({ days: next });
  }

  return (
    <div className="flex flex-col gap-3">
      <Input
        label="Cron expression (Quartz dialect, UTC)"
        value={value}
        placeholder="0 0 2 * * ?"
        hint="Six fields: second minute hour day-of-month month day-of-week. Exactly one of the two day fields is ?."
        onChange={(event) => {
          setShape("custom");
          onChange(event.target.value);
        }}
      />

      <Select
        label="Build one"
        value={shape}
        options={[
          { value: "custom", label: "Write it myself" },
          { value: "hourly", label: "Every N hours" },
          { value: "daily", label: "Once a day" },
          { value: "twice", label: "Twice a day" },
          { value: "weekly", label: "Weekly, on chosen days" },
        ]}
        onChange={(event) => {
          const next = event.target.value as CronShape;
          setShape(next);
          apply({}, next);
        }}
      />

      {shape === "hourly" && (
        <div className="grid grid-cols-2 gap-3">
          <Input
            label="Every (hours)"
            type="number"
            min={1}
            max={23}
            value={String(everyHours)}
            hint="A flash league is the reason this exists."
            onChange={(event) => {
              const n = Number(event.target.value);
              setEveryHours(n);
              apply({ everyHours: n });
            }}
          />
          <Input
            label="At minute"
            type="number"
            min={0}
            max={59}
            value={String(minute)}
            onChange={(event) => {
              const n = Number(event.target.value);
              setMinute(n);
              apply({ minute: n });
            }}
          />
        </div>
      )}

      {(shape === "daily" || shape === "twice" || shape === "weekly") && (
        <div className="grid grid-cols-3 gap-3">
          <Input
            label="Hour (UTC)"
            type="number"
            min={0}
            max={23}
            value={String(hour)}
            onChange={(event) => {
              const n = Number(event.target.value);
              setHour(n);
              apply({ hour: n });
            }}
          />
          <Input
            label="Minute"
            type="number"
            min={0}
            max={59}
            value={String(minute)}
            onChange={(event) => {
              const n = Number(event.target.value);
              setMinute(n);
              apply({ minute: n });
            }}
          />
          {shape === "twice" && (
            <Input
              label="And at hour"
              type="number"
              min={0}
              max={23}
              value={String(secondHour)}
              onChange={(event) => {
                const n = Number(event.target.value);
                setSecondHour(n);
                apply({ secondHour: n });
              }}
            />
          )}
        </div>
      )}

      {shape === "weekly" && (
        <div className="flex flex-wrap gap-2">
          {DAYS.map((day) => (
            <Button
              key={day}
              type="button"
              size="sm"
              variant={days.includes(day) ? "primary" : "ghost"}
              onClick={() => toggleDay(day)}
            >
              {day}
            </Button>
          ))}
        </div>
      )}

      {presets.data !== undefined && presets.data.presets.length > 0 && (
        <div className="flex flex-col gap-2">
          <span className="text-xs text-text-secondary">
            Or start from one of these. Every one is parsed by the engine before
            it is offered.
          </span>
          <div className="flex flex-wrap gap-2">
            {presets.data.presets.map((preset) => (
              <Button
                key={preset.expr}
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setShape("custom");
                  onChange(preset.expr);
                }}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
