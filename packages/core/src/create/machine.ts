import type { ApiClient } from "../api/client.ts";
import type {
  CreateLeagueRequest,
  League,
  SignedVoucher,
  SolanaVoucher,
} from "../api/types.ts";
import { type ChainInfo, chainEncoding, findChain } from "../chain/chains.ts";
import {
  encodeCreateLeague,
  encodeCreateLeagueV2,
  isVoucherV2,
  toUint256,
} from "../chain/encode.ts";
import { gatewayPreflight } from "../chain/gatewayConfig.ts";
import {
  type SolanaTransactionWire,
  solanaRequestFromWire,
} from "../chain/solana.ts";
import {
  SolanaTransactionRefused,
  verifySolanaCreate,
} from "../chain/solanaVerify.ts";
import type { HostAdapter } from "../host/HostAdapter.ts";
import { evmTransactionHash, HostTxError } from "../host/HostAdapter.ts";
import { chainCreateIntent, createLeagueIntent } from "../host/intents.ts";
import { toHostTxError } from "../host/txErrors.ts";
import { isVoucherUsable } from "../join/machine.ts";
import { fixedPrizeSplitIssue } from "../prizeShape.ts";

/**
 * The create-league flow, three steps:
 *
 *   1. voucher — POST /leagues/create stores a pending league row and returns
 *      a signed EIP-712 voucher plus the pending row's UUID (`league_id`).
 *   2. create  — Gateway.createLeague or createLeagueV2 on Base, or the
 *      Solana create transaction. The chain echoes the pending league's UUID
 *      back, the correlation id the indexer keys on.
 *   3. confirm — long-poll GET /leagues/:pendingId/confirm until the indexer
 *      has promoted the pending row to a real league.
 *
 * It is resumable: the voucher and the pending league id are persisted before
 * any wallet prompt, so a reload resumes on the same voucher.
 *
 * It never double-creates, three layers deep:
 *   (a) the persisted record makes a reload resume, not restart;
 *   (b) the server replays the same voucher, bound to the same pending UUID,
 *       when the same name is submitted again, so lost storage cannot mint a
 *       second pending row;
 *   (c) the contract burns the voucher's nonce, so a re-submitted voucher
 *       reverts with InvalidNonce. This flow reads that revert as "already
 *       created" and falls through to the confirm poll.
 *
 * Creating is free by construction: the backend signs every createLeague
 * voucher with expectedValue = 0, and preflight refuses one that says
 * otherwise.
 */

/** The backend's entry-code shape: 4 uppercase letters + 2 digits. */
export const ENTRY_CODE_PATTERN = /^[A-Z]{4}[0-9]{2}$/;

const ENTRY_CODE_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const ENTRY_CODE_DIGITS = "0123456789";

/**
 * A random entry code matching ENTRY_CODE_PATTERN, for example "ABCD12". The
 * RNG is injectable so tests are deterministic. The form is pre-filled with
 * one, so the player cannot break the format by hand.
 */
export function generateEntryCode(random: () => number = Math.random): string {
  const pick = (chars: string, count: number): string => {
    let out = "";
    for (let index = 0; index < count; index += 1) {
      out += chars[Math.floor(random() * chars.length) % chars.length];
    }
    return out;
  };
  return pick(ENTRY_CODE_LETTERS, 4) + pick(ENTRY_CODE_DIGITS, 2);
}

/**
 * Normalize what a player typed into a canonical entry code, or null when it
 * cannot be one. Shared by the join-by-code input and the create form so the
 * two cannot disagree about what a valid code looks like.
 */
export function normalizeEntryCode(input: string): string | null {
  const code = input.trim().toUpperCase();
  return ENTRY_CODE_PATTERN.test(code) ? code : null;
}

export const LEAGUE_NAME_MAX_LENGTH = 25;

/** The duration choices, in hours. 168 = 7 days. */
export const LEAGUE_DURATION_HOURS = [24, 48, 72, 168] as const;

/**
 * Enrollment runs for exactly 48 hours from submission, and the league starts
 * when enrollment ends: the server derives start_time = enrollment_end.
 */
export const ENROLLMENT_WINDOW_HOURS = 48;

/** What the create form collects. Everything else is derived. */
export interface CreateLeagueForm {
  name: string;
  entryCode: string;
  /** Whole USDC. The backend accepts integers only and requires at least 1. */
  entryFeeUsdc: number;
  durationHours: number;
  superSubs: boolean;
  /** Empty or absent keeps the platform power-law ladder. */
  fixedPrizeSplitBps?: number[];
  /** The chain to create on; absent means this box's Base chain. */
  chain?: string;
}

export type CreateFormIssueCode =
  | "name_missing"
  | "name_too_long"
  | "entry_code_invalid"
  | "entry_fee_invalid"
  | "duration_invalid"
  | "fixed_prize_split_invalid";

export interface CreateFormIssue {
  code: CreateFormIssueCode;
  message: string;
}

/**
 * Validate the form: every field required, the fee a positive integer, the
 * code in the backend's shape. Pure, so the CTA state and the flow's own gate
 * cannot disagree.
 */
export function validateCreateLeagueForm(
  form: CreateLeagueForm,
): CreateFormIssue[] {
  const issues: CreateFormIssue[] = [];
  const name = form.name.trim();
  if (name.length === 0) {
    issues.push({ code: "name_missing", message: "Give your league a name." });
  } else if (name.length > LEAGUE_NAME_MAX_LENGTH) {
    issues.push({
      code: "name_too_long",
      message: `League names are at most ${LEAGUE_NAME_MAX_LENGTH} characters.`,
    });
  }
  if (normalizeEntryCode(form.entryCode) === null) {
    issues.push({
      code: "entry_code_invalid",
      message: "The entry code must be 4 letters followed by 2 digits.",
    });
  }
  // The entry fee is a free numeric input, not the preset dropdown Figma
  // draws. Change the bounds if the product needs it, but do not replace the
  // input with a picker. See docs/DECISIONS.md (#61 B1).
  if (
    !Number.isInteger(form.entryFeeUsdc) ||
    form.entryFeeUsdc < 1 ||
    form.entryFeeUsdc > 1_000_000
  ) {
    issues.push({
      code: "entry_fee_invalid",
      message: "Set an entry fee of at least 1 USDC (whole numbers).",
    });
  }
  if (
    !LEAGUE_DURATION_HOURS.includes(
      form.durationHours as (typeof LEAGUE_DURATION_HOURS)[number],
    )
  ) {
    issues.push({
      code: "duration_invalid",
      message: "Pick one of the offered league lengths.",
    });
  }
  const splitIssue = fixedPrizeSplitIssue(form.fixedPrizeSplitBps);
  if (splitIssue) {
    issues.push({
      code: "fixed_prize_split_invalid",
      message: splitIssue,
    });
  }
  return issues;
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Derive the wire request from the form: enrollment_start = now,
 * enrollment_end = now + 48h, end_time = enrollment_end + duration.
 * `mode: "auto"` means the server picks the top-200 coin pool, so no coins go
 * on the wire.
 */
export function buildCreateLeagueRequest(
  form: CreateLeagueForm,
  walletAddress: string,
  nowMs: number,
  deploymentId?: string,
): CreateLeagueRequest {
  const enrollmentStart = new Date(nowMs);
  const enrollmentEnd = new Date(nowMs + ENROLLMENT_WINDOW_HOURS * HOUR_MS);
  const endTime = new Date(
    enrollmentEnd.getTime() + form.durationHours * HOUR_MS,
  );
  return {
    name: form.name.trim(),
    entry_code: form.entryCode,
    enrollment_start: enrollmentStart.toISOString(),
    enrollment_end: enrollmentEnd.toISOString(),
    end_time: endTime.toISOString(),
    // Cents on the wire; the form speaks whole USDC.
    entry_fee: form.entryFeeUsdc * 100,
    mode: "auto",
    super_subs: form.superSubs,
    ...(form.fixedPrizeSplitBps?.length
      ? { fixed_prize_split_bps: [...form.fixedPrizeSplitBps] }
      : {}),
    wallet_address: walletAddress,
    ...(deploymentId ? { deployment_id: deploymentId } : {}),
  };
}

export type CreateStep =
  | "idle"
  | "voucher"
  | "preflight"
  | "create"
  | "confirm"
  | "done";

export type CreateErrorKind =
  | "validation"
  | "rejected"
  | "wrong_chain"
  | "voucher_expired"
  /** The backend signed a non-zero fee, which creating a league never has. */
  | "unexpected_fee"
  /** The backend signs for a different Gateway, chain, or voucher tuple. */
  | "gateway_mismatch"
  /** The name is taken, or pending under another account. */
  | "conflict"
  /**
   * An already-open league holds this entry code. Shares 409 with `conflict`,
   * and is separate because the fix is a new code, not a new name.
   */
  | "entry_code_taken"
  /** The player used today's Solana league creates. */
  | "solana_create_limit"
  /** The server refused the voucher: the wallet is not linked to this account. */
  | "wallet_not_owned"
  | "reverted"
  | "timeout"
  | "unavailable"
  | "sponsorship_unavailable"
  | "insufficient_funds"
  | "api"
  | "unknown";

export class CreateError extends Error {
  readonly kind: CreateErrorKind;
  readonly step: CreateStep;
  /** False when a retry could mint a second league or is pointless. */
  readonly retryable: boolean;

  constructor(
    kind: CreateErrorKind,
    step: CreateStep,
    message: string,
    retryable = true,
  ) {
    super(message);
    this.name = "CreateError";
    this.kind = kind;
    this.step = step;
    this.retryable = retryable;
  }
}

/** A Solana create voucher and the transaction the API built around it. */
export interface SolanaCreateTicket {
  encoding: "solana";
  chain: string;
  voucher: SolanaVoucher;
  transaction: SolanaTransactionWire;
}

/** A Base voucher (legacy or Merkle), or a Solana ticket. */
export type CreateVoucher = SignedVoucher | SolanaCreateTicket;

function isSolanaCreate(
  voucher: CreateVoucher | null | undefined,
): voucher is SolanaCreateTicket {
  return (
    voucher !== null &&
    voucher !== undefined &&
    (voucher as Partial<SolanaCreateTicket>).encoding === "solana"
  );
}

function createVoucherUsable(
  voucher: CreateVoucher,
  nowMs: number,
  buffer?: number,
) {
  return isSolanaCreate(voucher)
    ? voucher.voucher.expires_at * 1000 - nowMs > (buffer ?? 45_000)
    : isVoucherUsable(voucher, nowMs, buffer);
}

export interface CreateState {
  /** The pending league UUID, the flow's correlation id. Null until issued. */
  pendingLeagueId: string | null;
  /** The league name, for resume prompts and the done screen. */
  name: string;
  /** The entry code, echoed on the done screen for sharing. */
  entryCode: string;
  step: CreateStep;
  voucher: CreateVoucher | null;
  /** The create transaction's hash, or its signature on Solana. */
  createHash: string | null;
  /** The confirmed league, once the indexer has promoted it. */
  league: League | null;
  error: CreateError | null;
}

/** A resumable in-flight creation, as persisted by the host app. */
export interface PersistedCreate {
  pendingLeagueId: string;
  name: string;
  entryCode: string;
  /** A 0x address on Base, a base58 address on Solana. */
  walletAddress: string;
  voucher: CreateVoucher;
  step: CreateStep;
  createHash: string | null;
  savedAt: number;
}

/** Storage seam mirroring JoinStore, so core stays DOM-free. Synchronous. */
export interface CreateStore {
  read(pendingLeagueId: string): PersistedCreate | null;
  write(record: PersistedCreate): void;
  clear(pendingLeagueId: string): void;
  list(): PersistedCreate[];
}

/** Persisted creations older than this cannot still hold a live voucher. */
export const CREATE_RESUME_MAX_AGE_MS = 60 * 60 * 1000;

/** The confirm long-poll returns after ~30s server-side; loop a few times. */
const CONFIRM_ATTEMPTS = 6;
const CONFIRM_BACKOFF_MS = 2_000;

/** Is a persisted creation worth resuming, or should it be discarded? */
export function isCreateResumable(
  record: PersistedCreate,
  nowMs: number,
  maxAgeMs: number = CREATE_RESUME_MAX_AGE_MS,
): boolean {
  if (record.step === "done" || record.step === "idle") return false;
  if (nowMs - record.savedAt > maxAgeMs) return false;
  // Past create the voucher is consumed on-chain, and the confirm poll does
  // not need a live one.
  if (record.step === "confirm") return true;
  return createVoucherUsable(record.voucher, nowMs, 0);
}

export interface CreateFlowDeps {
  api: ApiClient;
  host: HostAdapter;
  store: CreateStore;
  addresses: { gateway: `0x${string}` };
  chainId: number;
  /** `GET /chains`, read at call time: the deployment and name of a chain. */
  chains?: () => readonly ChainInfo[] | undefined;
  /** Injected for tests. */
  now?: () => number;
  /** Injected for tests — the confirm loop's backoff. */
  sleep?: (ms: number) => Promise<void>;
}

export interface CreateFlow {
  /** Run the whole sequence from a validated form. */
  run(
    form: CreateLeagueForm,
    onState?: (state: CreateState) => void,
  ): Promise<CreateState>;
  /** Resume a persisted creation after a reload. Null when nothing to resume. */
  resume(
    pendingLeagueId: string,
    onState?: (state: CreateState) => void,
  ): Promise<CreateState | null>;
  /** Every resumable in-flight creation. */
  pending(): PersistedCreate[];
  /** Give up on an in-flight creation (user dismissed the resume prompt). */
  abandon(pendingLeagueId: string): void;
}

function initialState(form: CreateLeagueForm): CreateState {
  return {
    pendingLeagueId: null,
    name: form.name.trim(),
    entryCode: form.entryCode,
    step: "idle",
    voucher: null,
    createHash: null,
    league: null,
    error: null,
  };
}

/** Translate a host/tx failure into a create failure without losing the kind. */
function asCreateError(error: unknown, step: CreateStep): CreateError {
  if (error instanceof CreateError) return error;
  if (error instanceof HostTxError) {
    return new CreateError(
      error.kind,
      step,
      error.message,
      !error.nonRetryable,
    );
  }
  const hostError = toHostTxError(error);
  return new CreateError(
    hostError.kind,
    step,
    hostError.message,
    !hostError.nonRetryable,
  );
}

/** A creation's persisted state, advanced one step at a time. */
interface CreateStepper {
  readonly current: CreateState;
  advance(next: Partial<CreateState>): CreateState;
}

export function createCreateLeagueFlow(deps: CreateFlowDeps): CreateFlow {
  const now = deps.now ?? (() => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  function persist(state: CreateState, walletAddress: string): void {
    if (!state.voucher || !state.pendingLeagueId) return;
    deps.store.write({
      pendingLeagueId: state.pendingLeagueId,
      name: state.name,
      entryCode: state.entryCode,
      walletAddress,
      voucher: state.voucher,
      step: state.step,
      createHash: state.createHash,
      savedAt: now(),
    });
  }

  function stepper(
    state: CreateState,
    walletAddress: string,
    emit: (state: CreateState) => void,
  ): CreateStepper {
    let current = state;
    return {
      get current() {
        return current;
      },
      advance(next) {
        current = { ...current, ...next };
        persist(current, walletAddress);
        emit(current);
        return current;
      },
    };
  }

  /** Step 2 on Base, for a legacy or a Merkle voucher. */
  async function driveEvm(
    run: CreateStepper,
    voucher: SignedVoucher,
  ): Promise<void> {
    run.advance({ step: "preflight", error: null });

    if (!(await deps.host.canTransact(deps.chainId))) {
      throw new CreateError(
        "wrong_chain",
        "preflight",
        "Your wallet can't sign on the network League.fun uses.",
      );
    }
    if (!isVoucherUsable(voucher, now())) {
      throw new CreateError(
        "voucher_expired",
        "preflight",
        "This creation pass expired. Start again to get a fresh one.",
      );
    }

    // A backend signing for a different Gateway, chain, or field list
    // produces a well-formed voucher that fails signature recovery on-chain.
    // Only a verified disagreement is fatal: blocking creation on an advisory
    // endpoint would add a failure mode.
    const pre = await gatewayPreflight(deps.api, {
      chainId: deps.chainId,
      gateway: deps.addresses.gateway,
    });
    if (!pre.ok && !pre.unanswerable) {
      throw new CreateError(
        "gateway_mismatch",
        "preflight",
        "This app and the server disagree about the contract to use, so nothing was sent. Contact support.",
        false,
      );
    }

    // The backend signs create vouchers with expectedValue = 0. A non-zero
    // value means the app and the backend disagree about money, so refuse
    // rather than approve an unnamed fee.
    if (toUint256(voucher.expectedValue, "expectedValue") !== 0n) {
      throw new CreateError(
        "unexpected_fee",
        "preflight",
        "This creation pass asks for a fee, which creating a league never does. Contact support.",
        false,
      );
    }

    run.advance({ step: "create" });
    const create = isVoucherV2(voucher)
      ? encodeCreateLeagueV2({
          gatewayAddress: deps.addresses.gateway,
          voucher,
        })
      : encodeCreateLeague({ gatewayAddress: deps.addresses.gateway, voucher });
    try {
      const created = await deps.host.sendTransaction({
        ...create,
        // Silent only for a wallet we provisioned; the adapter decides.
        signing: "auto",
        intent: createLeagueIntent({
          leagueName: run.current.name,
          gatewayAddress: deps.addresses.gateway,
          chainId: deps.chainId,
        }),
      });
      run.advance({ createHash: evmTransactionHash(created) });
    } catch (error) {
      // InvalidNonce() means the voucher's nonce is already consumed: a
      // previous attempt landed on-chain and only the backend confirmation is
      // missing. The contract prevented the double-create, so fall through to
      // the confirm poll.
      const message = error instanceof Error ? error.message : "";
      if (!/InvalidNonce/i.test(message)) throw error;
    }
  }

  /**
   * Step 2 on Solana. The League account derives from the pending UUID, so a
   * second create of the same league fails on an existing account: a resend
   * cannot mint twice, and that failure means the first one landed.
   */
  async function driveSolana(
    run: CreateStepper,
    ticket: SolanaCreateTicket,
    walletAddress: string,
  ): Promise<void> {
    run.advance({ step: "preflight", error: null });
    if (!createVoucherUsable(ticket, now())) {
      throw new CreateError(
        "voucher_expired",
        "preflight",
        "This creation pass expired. Start again to get a fresh one.",
      );
    }
    await verifyCreateTransaction(ticket, walletAddress);
    run.advance({ step: "create" });
    try {
      const sent = await deps.host.sendTransaction(
        solanaRequestFromWire(ticket.transaction, {
          signing: "auto",
          intent: chainCreateIntent({
            leagueName: run.current.name,
            chainName:
              findChain(deps.chains?.(), ticket.chain)?.name ?? "Solana",
          }),
        }),
      );
      run.advance({
        createHash: sent.encoding === "solana" ? sent.signature : null,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!/already in use/i.test(message)) throw error;
    }
  }

  /** The wallet signs with no prompt, so this check is its only confirmation. */
  async function verifyCreateTransaction(
    ticket: SolanaCreateTicket,
    walletAddress: string,
  ): Promise<void> {
    const chain = findChain(deps.chains?.(), ticket.chain);
    if (!chain?.program) {
      throw new CreateError(
        "unavailable",
        "preflight",
        "This app could not check the create transaction yet. Nothing was sent. Try again.",
      );
    }
    try {
      await verifySolanaCreate(ticket.transaction, {
        chain: chain.key,
        program: chain.program,
        mint: chain.payment_token,
        wallet: walletAddress,
      });
    } catch (error) {
      if (!(error instanceof SolanaTransactionRefused)) throw error;
      throw new CreateError(
        "gateway_mismatch",
        "preflight",
        `${error.message} Nothing was sent. Contact support.`,
        false,
      );
    }
  }

  async function confirmCreate(run: CreateStepper): Promise<CreateState> {
    const pendingLeagueId = run.current.pendingLeagueId as string;
    run.advance({ step: "confirm" });
    for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt += 1) {
      const result = await deps.api.confirmLeague(pendingLeagueId);
      if (result.ok && result.data !== null) {
        deps.store.clear(pendingLeagueId);
        return {
          ...run.current,
          step: "done",
          league: result.data,
          error: null,
        };
      }
      // 408 collapses to `data: null` in the client; 0 is a network error.
      // Both are "keep waiting". Anything else is a real failure.
      if (!result.ok && result.status !== 408 && result.status !== 0) {
        throw new CreateError("api", "confirm", result.error);
      }
      if (attempt < CONFIRM_ATTEMPTS - 1) await sleep(CONFIRM_BACKOFF_MS);
    }
    // The chain accepted it and the indexer lags. The record stays persisted
    // so a reload resumes the poll.
    throw new CreateError(
      "timeout",
      "confirm",
      "Your league is on-chain but our servers haven't caught up yet. It will appear shortly.",
      true,
    );
  }

  /** Steps 2-3. Shared by a fresh run and a resume — one code path only. */
  async function drive(
    state: CreateState,
    walletAddress: string,
    emit: (state: CreateState) => void,
    startAt: CreateStep,
  ): Promise<CreateState> {
    const voucher = state.voucher;
    if (!voucher || !state.pendingLeagueId) {
      throw new CreateError("unknown", state.step, "No voucher to submit.");
    }
    const run = stepper(state, walletAddress, emit);
    try {
      // On a resume past create, go straight to the poll: re-submitting a
      // consumed voucher reverts.
      if (startAt !== "confirm") {
        if (isSolanaCreate(voucher))
          await driveSolana(run, voucher, walletAddress);
        else await driveEvm(run, voucher);
      }
      const done = await confirmCreate(run);
      emit(done);
      return done;
    } catch (error) {
      // Tag the throw with the step that actually failed.
      throw asCreateError(error, run.current.step);
    }
  }

  /** Hold the last emitted state so errors are stamped with the live step. */
  function tracked(onState: ((state: CreateState) => void) | undefined) {
    let latest: CreateState | null = null;
    return {
      emit: (state: CreateState) => {
        latest = state;
        onState?.(state);
      },
      latest: () => latest,
    };
  }

  /** The wallet and deployment of the chosen chain. */
  async function targetOf(form: CreateLeagueForm): Promise<{
    walletAddress: string | null;
    deploymentId: string | undefined;
  } | null> {
    const encoding = form.chain ? chainEncoding(form.chain) : "evm";
    if (encoding === null) return null;
    const deploymentId = findChain(deps.chains?.(), form.chain)?.deployment_id;
    const walletAddress =
      encoding === "solana"
        ? await deps.host.getSolanaWalletAddress()
        : await deps.host.getActiveWalletAddress();
    return { walletAddress, deploymentId };
  }

  function refusal(response: {
    code: string | null;
    status: number;
    error: string;
  }): CreateError {
    // The active wallet is not linked to the signed-in account, so a retry
    // with the same wallet can only 403 again.
    if (response.code === "wallet_not_owned") {
      return new CreateError(
        "wallet_not_owned",
        "voucher",
        "A creation pass can only be issued for a wallet linked to your account. Sign in with the wallet you want to host with and try again.",
        false,
      );
    }
    // An open league already holds this entry code, so a retry with the same
    // form can only collide again. Remounting the sheet is what hands the
    // player a fresh code.
    if (response.code === "entry_code_taken") {
      return new CreateError(
        "entry_code_taken",
        "voucher",
        "Another open league is already using this entry code.",
        false,
      );
    }
    // The cap resets at midnight UTC, so a retry today is refused again.
    if (response.code === "solana_create_limit") {
      return new CreateError(
        "solana_create_limit",
        "voucher",
        "You created today's maximum of Solana leagues.",
        false,
      );
    }
    // The cleanup deleted this account's pending league before the replay
    // could re-sign it. The same form now creates it afresh, so a retry is
    // the fix.
    if (response.code === "pending_league_expired") {
      return new CreateError(
        "voucher_expired",
        "voucher",
        "This creation pass expired. Start again to get a fresh one.",
        true,
      );
    }
    // 409 is the name-conflict family: taken, or pending under another
    // account. The server's message is specific, so keep it.
    return new CreateError(
      response.status === 409 ? "conflict" : "api",
      "voucher",
      response.error,
      response.status !== 409,
    );
  }

  async function issue(
    form: CreateLeagueForm,
    walletAddress: string,
    deploymentId: string | undefined,
  ): Promise<{ pendingLeagueId: string; voucher: CreateVoucher }> {
    const response = await deps.api.createLeague(
      buildCreateLeagueRequest(form, walletAddress, now(), deploymentId),
    );
    if (!response.ok) throw refusal(response);
    const data = response.data;
    const pendingLeagueId = data.league_id ?? null;
    if (!pendingLeagueId) {
      throw new CreateError(
        "api",
        "voucher",
        "The server did not return a pending league id.",
        false,
      );
    }
    if (data.encoding !== "solana") {
      return { pendingLeagueId, voucher: data.voucher };
    }
    if (!data.transaction) {
      throw new CreateError(
        "api",
        "voucher",
        "The server returned no transaction for this league.",
        false,
      );
    }
    return {
      pendingLeagueId,
      voucher: {
        encoding: "solana",
        chain: data.chain,
        voucher: data.voucher,
        transaction: data.transaction,
      },
    };
  }

  async function run(
    form: CreateLeagueForm,
    onState?: (state: CreateState) => void,
  ): Promise<CreateState> {
    const tracker = tracked(onState);
    const emit = tracker.emit;
    let state = initialState(form);
    emit(state);

    const raise = (error: CreateError): never => {
      state = { ...(tracker.latest() ?? state), error };
      emit(state);
      throw error;
    };

    const issues = validateCreateLeagueForm(form);
    if (issues.length > 0) {
      return raise(
        new CreateError(
          "validation",
          "idle",
          issues[0]?.message ?? "The form is not complete.",
          false,
        ),
      );
    }

    const target = await targetOf(form);
    if (target === null) {
      return raise(
        new CreateError(
          "unavailable",
          "idle",
          "This app cannot host a league on that chain.",
          false,
        ),
      );
    }
    const walletAddress = target.walletAddress;
    if (!walletAddress) {
      return raise(
        new CreateError(
          "unavailable",
          "idle",
          "Connect a wallet before creating a league.",
        ),
      );
    }

    try {
      state = { ...state, step: "voucher" };
      emit(state);
      const issued = await issue(form, walletAddress, target.deploymentId);
      state = { ...state, ...issued };
      // Persist before the first wallet prompt: a reload mid-sign must reuse
      // this voucher, not request a second one.
      persist(state, walletAddress);
      emit(state);

      return await drive(state, walletAddress, emit, "preflight");
    } catch (error) {
      const createError = asCreateError(error, state.step);
      state = { ...(tracker.latest() ?? state), error: createError };
      emit(state);
      throw createError;
    }
  }

  async function resume(
    pendingLeagueId: string,
    onState?: (state: CreateState) => void,
  ): Promise<CreateState | null> {
    const record = deps.store.read(pendingLeagueId);
    if (!record) return null;
    if (!isCreateResumable(record, now())) {
      deps.store.clear(pendingLeagueId);
      return null;
    }

    const tracker = tracked(onState);
    const emit = tracker.emit;
    let state: CreateState = {
      pendingLeagueId,
      name: record.name,
      entryCode: record.entryCode,
      step: record.step,
      voucher: record.voucher,
      createHash: record.createHash,
      league: null,
      error: null,
    };
    emit(state);

    try {
      return await drive(
        state,
        record.walletAddress,
        emit,
        record.step === "confirm" ? "confirm" : "preflight",
      );
    } catch (error) {
      const createError = asCreateError(error, state.step);
      state = { ...(tracker.latest() ?? state), error: createError };
      emit(state);
      throw createError;
    }
  }

  return {
    run,
    resume,
    pending: () =>
      deps.store.list().filter((record) => isCreateResumable(record, now())),
    abandon: (pendingLeagueId: string) => deps.store.clear(pendingLeagueId),
  };
}
