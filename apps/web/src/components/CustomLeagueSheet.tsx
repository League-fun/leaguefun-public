import {
  type CreateError,
  type CreateLeagueForm,
  type CreateState,
  type CreateStep,
  FIXED_PRIZE_SPLIT_PRESETS,
  generateEntryCode,
  LEAGUE_DURATION_HOURS,
  LEAGUE_NAME_MAX_LENGTH,
  MAX_FIXED_PRIZE_PLACES,
  ordinal,
  type PersistedCreate,
  prizeShapeDescription,
  validateCreateLeagueForm,
  wholePercentFieldValue,
  wholePercentToBps,
} from "@leaguefun/core";
import {
  Badge,
  Button,
  buttonClasses,
  cx,
  Input,
  Progress,
  Select,
  Sheet,
  Switch,
} from "@leaguefun/ui";
import { useCallback, useId, useState } from "react";
import { Link } from "react-router";
import { usePreferredChain } from "../hooks/useChainBalances";
import { useChainScope } from "../hooks/useChains";
import type { UseCreateLeague } from "../hooks/useCreateLeague";
import { useJoinByCode } from "../hooks/useJoinByCode";
import { useSendSigner } from "../hooks/useSendSigner";
import { useAuth } from "../host/AuthProvider";
import { ChainChoice } from "./ChainChoice";
import { NetworkFeeNote } from "./NetworkFeeNote";
import { SignInCta } from "./SignInCta";

/**
 * The custom-league sheet: create a private league, or join one by its code.
 *
 * The creation sequence lives in `@leaguefun/core`'s `createCreateLeagueFlow`;
 * this renders its state step by step, because one of the steps opens a wallet
 * and a single "Creating…" spinner makes a failure unsupportable.
 */

export type CustomLeagueTab = "create" | "join";

export interface CustomLeagueSheetProps {
  open: boolean;
  onClose: () => void;
  create: UseCreateLeague;
}

export function CustomLeagueSheet({
  open,
  onClose,
  create,
}: CustomLeagueSheetProps) {
  const { isAuthenticated } = useAuth();
  const [tab, setTab] = useState<CustomLeagueTab>("create");

  const done = create.state?.step === "done";
  const creating =
    create.state !== null && create.state.step !== "idle" && !done;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={done ? "League created" : "Custom league"}
      description={
        done
          ? undefined
          : "Private leagues with standard rules. Only people with the entry code can join."
      }
    >
      {!isAuthenticated ? (
        <SignInPrompt onClose={onClose} />
      ) : done && create.state ? (
        <CreateDone state={create.state} onClose={onClose} />
      ) : creating || create.error ? (
        <CreateProgress
          state={create.state}
          error={create.error}
          onRetry={() => void create.retry()}
          onReset={create.reset}
        />
      ) : (
        <div className="flex flex-col gap-4">
          <TabSwitch tab={tab} onChange={setTab} />
          {tab === "create" ? (
            <CreateTab create={create} />
          ) : (
            <JoinByCodeTab onClose={onClose} />
          )}
        </div>
      )}
    </Sheet>
  );
}

/**
 * Two pill buttons rather than the Tabs primitive: these switch form panes
 * inside a dialog, and a tablist's roving tabindex and panel wiring would
 * fight the sheet's own focus trap for no reader benefit.
 */
function TabSwitch({
  tab,
  onChange,
}: {
  tab: CustomLeagueTab;
  onChange: (tab: CustomLeagueTab) => void;
}) {
  const pill = (value: CustomLeagueTab, label: string) => (
    <button
      type="button"
      aria-pressed={tab === value}
      onClick={() => onChange(value)}
      className={cx(
        "min-h-11 flex-1 rounded-full px-4 text-sm font-semibold transition-colors",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        tab === value
          ? "bg-accent text-text-inverse"
          : "bg-surface text-text-secondary hover:bg-surface-bright hover:text-text",
      )}
    >
      {label}
    </button>
  );
  return (
    <div className="flex gap-2 rounded-full bg-bg-deep p-1">
      {pill("create", "Create")}
      {pill("join", "Join with a code")}
    </div>
  );
}

function SignInPrompt({ onClose }: { onClose: () => void }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-text-secondary">
        Sign in to create a custom league or join one with an invite code.
      </p>
      <SignInCta fullWidth onNavigate={onClose}>
        Sign in
      </SignInCta>
    </div>
  );
}

const DURATION_LABELS: Record<number, string> = {
  24: "24 hours",
  48: "48 hours",
  72: "72 hours",
  168: "7 days",
};

function CreateTab({ create }: { create: UseCreateLeague }) {
  const scope = useChainScope();
  const [pickedChain, setPickedChain] = useState<string | null>(null);
  const chain = usePreferredChain(scope.choices, pickedChain);
  const [name, setName] = useState("");
  const [entryFee, setEntryFee] = useState("20");
  const [durationHours, setDurationHours] = useState(24);
  const [superSubs, setSuperSubs] = useState(false);
  const [fixedSplitEnabled, setFixedSplitEnabled] = useState(false);
  const [fixedPrizeSplitBps, setFixedPrizeSplitBps] = useState<number[]>([
    ...FIXED_PRIZE_SPLIT_PRESETS.topThree,
  ]);
  // Pre-filled with a valid code so the format cannot be broken by hand; the
  // user can copy it or roll a new one.
  const [entryCode, setEntryCode] = useState(() => generateEntryCode());
  const [showIssues, setShowIssues] = useState(false);

  // One creation may be parked from a previous visit — offer to finish it
  // before inviting a second one.
  const [pendingRecord] = useState<PersistedCreate | null>(
    () => create.pending()[0] ?? null,
  );
  const [pendingDismissed, setPendingDismissed] = useState(false);

  const form: CreateLeagueForm = {
    name,
    entryCode,
    entryFeeUsdc: /^\d+$/.test(entryFee) ? Number(entryFee) : Number.NaN,
    durationHours,
    superSubs,
    ...(fixedSplitEnabled ? { fixedPrizeSplitBps } : {}),
    ...(chain ? { chain } : {}),
  };
  const issues = validateCreateLeagueForm(form);
  const issueFor = (codes: string[]): string | undefined =>
    showIssues
      ? issues.find((issue) => codes.includes(issue.code))?.message
      : undefined;

  const submit = () => {
    // The visible half of the double-submit guard: `busy` is state, so this
    // cannot catch two submits in the same frame. The ref inside
    // `useCreateLeague.drive` makes a second run impossible; this stops the
    // form from clearing its issues while one is running.
    if (create.busy) return;
    if (issues.length > 0) {
      setShowIssues(true);
      return;
    }
    void create.start(form);
  };

  // A real form, so Enter in a field submits like the CTA. Every other button
  // in here is explicitly type="button". `noValidate` because validation is
  // `validateCreateLeagueForm`'s job — otherwise the browser's required-field
  // bubble fires first and the designed issue copy never appears.
  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {pendingRecord && !pendingDismissed ? (
        <ResumePrompt
          record={pendingRecord}
          onResume={() => void create.resume(pendingRecord.pendingLeagueId)}
          onDiscard={() => {
            create.abandon(pendingRecord.pendingLeagueId);
            setPendingDismissed(true);
          }}
        />
      ) : null}

      {/* A plain bullet list: the rules are context the eye skims past, not a
          callout competing with the fields.

          `list-outside` + `pl-5`, not `list-inside`: with the bullet inside
          the content box, the second line of a wrapping bullet returns flush
          to the marker instead of hanging under its own text. Visible at 390px
          on the 48-hour line, which is the one that wraps. */}
      <ul className="flex list-outside list-disc flex-col gap-1 pl-5 text-xs text-text-secondary">
        <li>Custom leagues follow standard league rules.</li>
        <li>Only people with the entry code can join.</li>
        <li>
          {prizeShapeDescription({
            winner_share_bps: 3_000,
            fixed_prize_split_bps: form.fixedPrizeSplitBps,
          })}
        </li>
        <li>Enrollment stays open for 48 hours, then the league starts.</li>
      </ul>

      <Input
        // Figma 340:440 marks required fields with a trailing "*". It is
        // visual only: `aria-label` keeps it out of the accessible name, where
        // it would be read aloud and say nothing, and `required` carries the
        // semantics.
        label="League name*"
        aria-label="League name"
        required
        value={name}
        onChange={(event) =>
          setName(event.target.value.slice(0, LEAGUE_NAME_MAX_LENGTH))
        }
        placeholder="MasterLeague_PRO"
        maxLength={LEAGUE_NAME_MAX_LENGTH}
        hint={`${name.length}/${LEAGUE_NAME_MAX_LENGTH} characters`}
        error={issueFor(["name_missing", "name_too_long"])}
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          label="Entry fee (USDC)*"
          aria-label="Entry fee (USDC)"
          required
          inputMode="numeric"
          value={entryFee}
          onChange={(event) =>
            // Digits only: the entry fee is whole USDC.
            setEntryFee(event.target.value.replace(/\D+/g, ""))
          }
          placeholder="20"
          error={issueFor(["entry_fee_invalid"])}
        />
        <Select
          label="League length"
          options={LEAGUE_DURATION_HOURS.map((value) => ({
            value: String(value),
            label: DURATION_LABELS[value] ?? `${value} hours`,
          }))}
          value={String(durationHours)}
          onChange={(event) => setDurationHours(Number(event.target.value))}
        />
      </div>

      <SuperSubsSwitch value={superSubs} onChange={setSuperSubs} />

      <FixedPrizeSplitEditor
        enabled={fixedSplitEnabled}
        value={fixedPrizeSplitBps}
        error={issueFor(["fixed_prize_split_invalid"])}
        onEnabledChange={setFixedSplitEnabled}
        onChange={setFixedPrizeSplitBps}
      />

      {!scope.fixed && scope.multi ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium text-text">Chain</p>
          <ChainChoice
            label="Chain"
            choices={scope.choices}
            value={chain}
            onChange={(key) => setPickedChain(key)}
          />
        </div>
      ) : null}

      <EntryCodeField
        code={entryCode}
        onRegenerate={() => setEntryCode(generateEntryCode())}
      />

      {/* `loading` already disables and sets aria-busy (see ui/Button), so a
          separate `disabled` would be a second way to say one thing. */}
      <Button fullWidth size="lg" type="submit" loading={create.busy}>
        {create.busy ? "Creating…" : "Confirm and start"}
      </Button>
    </form>
  );
}

function FixedPrizeSplitEditor({
  enabled,
  value,
  error,
  onEnabledChange,
  onChange,
}: {
  enabled: boolean;
  value: number[];
  error?: string;
  onEnabledChange: (enabled: boolean) => void;
  onChange: (value: number[]) => void;
}) {
  const setPercentage = (index: number, raw: string) => {
    const next = [...value];
    next[index] = wholePercentFieldValue(raw, value[index] ?? 0);
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-3 rounded-md border border-line bg-bg-deep p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          <span className="block text-sm font-medium text-text">
            Prize payout
          </span>
          <span className="block text-xs text-text-muted">
            Use the standard ladder or pay fixed places.
          </span>
        </span>
        <Switch
          checked={enabled}
          onChange={onEnabledChange}
          label="Use a fixed prize split"
        />
      </div>

      {enabled ? (
        <>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() =>
                onChange([...FIXED_PRIZE_SPLIT_PRESETS.winnerTakesAll])
              }
            >
              Winner takes all
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onChange([...FIXED_PRIZE_SPLIT_PRESETS.topThree])}
            >
              Top 3
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            {value.map((bps, index) => (
              <Input
                key={ordinal(index + 1)}
                label={`${ordinal(index + 1)} place (%)`}
                inputMode="numeric"
                value={bps === 0 ? "" : String(bps / 100)}
                onChange={(event) => setPercentage(index, event.target.value)}
              />
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            {value.length < MAX_FIXED_PRIZE_PLACES ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onChange([...value, wholePercentToBps(1)])}
              >
                Add paid place
              </Button>
            ) : null}
            {value.length > 1 ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onChange(value.slice(0, -1))}
              >
                Remove last place
              </Button>
            ) : null}
          </div>
          {error ? <p className="text-xs text-danger">{error}</p> : null}
        </>
      ) : null}
    </div>
  );
}

function ResumePrompt({
  record,
  onResume,
  onDiscard,
}: {
  record: PersistedCreate;
  onResume: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-md border border-line-strong bg-surface p-3">
      <p className="text-sm text-text">
        You already started creating{" "}
        <span className="font-semibold">{record.name}</span>. Finish it instead
        of starting again — the same league can't be created twice.
      </p>
      <div className="flex gap-2">
        <Button variant="ghost" fullWidth onClick={onDiscard}>
          Discard it
        </Button>
        <Button fullWidth onClick={onResume}>
          Finish creating
        </Button>
      </div>
    </div>
  );
}

/**
 * Super subs, as an on/off switch. The row is a plain container, not the
 * control: `Switch` clears 44px on its own (Figma's 100x30 track sits inside a
 * 44px button), and a tappable row would let a stray tap on two lines of
 * explanatory copy flip the setting.
 */
function SuperSubsSwitch({
  value,
  onChange,
}: {
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  const labelId = useId();

  return (
    <div className="flex w-full items-center justify-between gap-3 rounded-md border border-line bg-bg-deep px-3 py-2">
      <span className="min-w-0">
        <span id={labelId} className="block text-sm font-medium text-text">
          Super subs
        </span>
        <span className="block text-xs text-text-muted">
          Everyone must draft 3 reserves and can swap them in mid-league.
        </span>
      </span>
      <Switch checked={value} onChange={onChange} labelledBy={labelId} />
    </div>
  );
}

/**
 * The auto-generated entry code: read-only so the format cannot be broken,
 * with copy and re-roll actions. On the done screen `onRegenerate` is omitted,
 * because the code is fixed once the league exists.
 */
function EntryCodeField({
  code,
  onRegenerate,
}: {
  code: string;
  onRegenerate?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    } catch {
      // Clipboard can be blocked (insecure context, denied permission). No-op
      // silently — the value is visible in the field.
    }
  }, [code]);

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-text-secondary">
        Entry code
      </span>
      <div className="flex items-stretch gap-2">
        <output
          aria-label="Entry code"
          className="flex min-h-11 min-w-0 flex-1 items-center rounded-md border border-line bg-bg-deep px-3 font-mono text-base tracking-widest text-text"
        >
          {code}
        </output>
        <Button variant="ghost" onClick={() => void copy()}>
          {copied ? "Copied" : "Copy"}
        </Button>
        {onRegenerate ? (
          <Button
            variant="ghost"
            onClick={onRegenerate}
            aria-label="Generate a new entry code"
          >
            New
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-text-muted">
        Share this code — it is how people join your league.
      </p>
    </div>
  );
}

const CREATE_STEPS: readonly {
  step: CreateStep;
  label: string;
  detail: string;
}[] = [
  {
    step: "voucher",
    label: "Reserving your league",
    detail: "Getting a signed creation pass from League.fun.",
  },
  {
    step: "preflight",
    label: "Checking your wallet",
    detail: "Network and pass checks — before anything is signed.",
  },
  {
    step: "create",
    label: "Creating on-chain",
    detail:
      "Creating a league is free — no USDC moves. If you use your own wallet, confirm there.",
  },
  {
    step: "confirm",
    label: "Confirming",
    detail: "Waiting for the network and our indexer to catch up.",
  },
];

/** Copy per failure kind. The kind comes from core; the words live here. */
function createErrorCopy(error: CreateError): { title: string; body: string } {
  switch (error.kind) {
    case "validation":
      return { title: "The form is not complete", body: error.message };
    case "conflict":
      return {
        title: "That name is taken",
        body: error.message,
      };
    case "entry_code_taken":
      // "Back" remounts CreateTab, whose `useState(generateEntryCode)`
      // initialiser rolls a fresh code, so this instruction is the whole fix.
      return {
        title: "That entry code is already in use",
        body: "Another open league rolled the same code. Go back and try again — you'll be given a new one.",
      };
    case "solana_create_limit":
      return {
        title: "You've created today's Solana leagues",
        body: "You can create 3 Solana leagues a day. Try again after midnight UTC, or create this league on Base.",
      };
    case "wallet_not_owned":
      return {
        title: "That wallet isn't linked to your account",
        body: "A creation pass can only be issued for a wallet linked to your account. Sign in with the wallet you want to host with and try again.",
      };
    case "rejected":
      return {
        title: "You cancelled the transaction",
        body: "Nothing happened on-chain. You can try again whenever you're ready.",
      };
    case "wrong_chain":
      return {
        title: "Wrong network",
        body: "Your wallet is connected to a different network than League.fun uses. Switch networks and try again.",
      };
    case "voucher_expired":
      return {
        title: "Your creation pass expired",
        body: "Passes are short-lived for security. Start again to get a fresh one — the same league won't be created twice.",
      };
    case "unexpected_fee":
      return {
        title: "Unexpected fee",
        body: "This creation pass asks for money, and creating a league never costs any. Nothing was signed — please contact support.",
      };
    case "timeout":
      return {
        title: "Still confirming",
        body:
          error.step === "confirm"
            ? "Your league is on-chain — our servers just haven't caught up. It will appear on the dashboard shortly; you can safely close this."
            : error.retryable
              ? "Your wallet didn't respond in time. Nothing was sent — try again."
              : "Your wallet didn't respond in time. Check it before retrying.",
      };
    case "unavailable":
      return {
        title: "No wallet available",
        body: "Sign in and make sure your wallet is ready, then try again.",
      };
    default:
      return { title: "Something went wrong", body: error.message };
  }
}

function CreateProgress({
  state,
  error,
  onRetry,
  onReset,
}: {
  state: CreateState | null;
  error: CreateError | null;
  onRetry: () => void;
  onReset: () => void;
}) {
  const signer = useSendSigner();
  const activeIndex = state
    ? CREATE_STEPS.findIndex((entry) => entry.step === state.step)
    : -1;
  const completedCount = Math.max(activeIndex, 0);

  return (
    <div className="flex flex-col gap-4">
      {state ? (
        <p className="text-sm text-text-secondary">
          Creating <span className="font-semibold">{state.name}</span>
        </p>
      ) : null}

      <Progress
        value={completedCount}
        max={CREATE_STEPS.length}
        label="Creation progress"
        captionEnd={`Step ${Math.min(completedCount + 1, CREATE_STEPS.length)} of ${CREATE_STEPS.length}`}
      />
      <NetworkFeeNote signer={signer} />

      <ol className="flex flex-col gap-2.5">
        {CREATE_STEPS.map((entry, index) => {
          const status: StepStatus =
            index < activeIndex
              ? "done"
              : index === activeIndex
                ? error
                  ? "failed"
                  : "active"
                : "pending";
          return (
            <li key={entry.step} className="flex items-start gap-3">
              <StepMarker status={status} />
              <div className="min-w-0 flex-1">
                <p
                  className={
                    status === "pending"
                      ? "text-sm text-text-muted"
                      : status === "failed"
                        ? "text-sm font-semibold text-danger"
                        : "text-sm font-semibold text-text"
                  }
                >
                  {entry.label}
                </p>
                {status === "active" ? (
                  <p className="mt-0.5 text-xs text-text-muted">
                    {entry.detail}
                  </p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {error ? (
        <div role="alert" className="rounded-md bg-danger-soft p-3">
          <p className="text-sm font-semibold text-text">
            {createErrorCopy(error).title}
          </p>
          <p className="mt-1 text-xs text-text-secondary">
            {createErrorCopy(error).body}
          </p>
          {!error.retryable ? (
            <div className="mt-2">
              <Badge tone="warn">This attempt can't be retried</Badge>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div className="flex gap-2">
          <Button variant="ghost" fullWidth onClick={onReset}>
            Back
          </Button>
          {error.retryable ? (
            <Button fullWidth onClick={onRetry}>
              Try again
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type StepStatus = "pending" | "active" | "done" | "failed";

function StepMarker({ status }: { status: StepStatus }) {
  if (status === "active") {
    return (
      <span
        aria-hidden="true"
        className="mt-1 inline-block size-3 shrink-0 animate-pulse rounded-full bg-accent"
      />
    );
  }
  if (status === "done") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="mt-0.5 size-4 shrink-0 text-accent"
      >
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }
  if (status === "failed") {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        className="mt-0.5 size-4 shrink-0 text-danger"
      >
        <path d="M18 6 6 18M6 6l12 12" />
      </svg>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="mt-1 inline-block size-3 shrink-0 rounded-full border border-line-strong"
    />
  );
}

function CreateDone({
  state,
  onClose,
}: {
  state: CreateState;
  onClose: () => void;
}) {
  const leagueId = state.league?.id ?? state.pendingLeagueId;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-text-secondary">
        <span className="font-semibold text-text">{state.name}</span> is live
        on-chain. Enrollment is open for the next 48 hours.
      </p>

      {/* No regenerate here: the code is fixed once the league exists. */}
      <EntryCodeField code={state.entryCode} />

      <div className="flex gap-2">
        <Button variant="ghost" fullWidth onClick={onClose}>
          Close
        </Button>
        {leagueId ? (
          <Link
            to={`/leagues/${leagueId}/draft`}
            onClick={onClose}
            className={buttonClasses({ fullWidth: true })}
          >
            Draft your team
          </Link>
        ) : null}
      </div>
    </div>
  );
}

function JoinByCodeTab({ onClose }: { onClose: () => void }) {
  const { code, setCode, error, joinedLeagueId, busy, submit } =
    useJoinByCode(onClose);

  // A real form, so Enter in the code field looks the league up like the CTA.
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) void submit();
      }}
    >
      <Input
        label="Invite code"
        value={code}
        onChange={(event) => setCode(event.target.value)}
        placeholder="ABCD12"
        autoComplete="off"
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={6}
        hint="Ask the league creator for their 6-character code."
        error={error ?? undefined}
      />

      {joinedLeagueId ? (
        <Link
          to={`/leagues/${joinedLeagueId}`}
          onClick={onClose}
          className={buttonClasses({ variant: "ghost", fullWidth: true })}
        >
          View your league
        </Link>
      ) : null}

      <Button fullWidth size="lg" type="submit" loading={busy}>
        Find league
      </Button>
    </form>
  );
}
