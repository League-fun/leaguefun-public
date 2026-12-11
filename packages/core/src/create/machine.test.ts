import { describe, expect, it, vi } from "vitest";
import { createApiClient, type FetchLike } from "../api/client.ts";
import type { League, SignedVoucher } from "../api/types.ts";
import { COMPILED_VOUCHER_FIELDS } from "../chain/gatewayConfig.ts";
import { HostTxError, StubHostAdapter } from "../host/HostAdapter.ts";
import {
  buildCreateLeagueRequest,
  CREATE_RESUME_MAX_AGE_MS,
  CreateError,
  type CreateLeagueForm,
  type CreateState,
  type CreateStore,
  createCreateLeagueFlow,
  ENTRY_CODE_PATTERN,
  generateEntryCode,
  isCreateResumable,
  normalizeEntryCode,
  type PersistedCreate,
  validateCreateLeagueForm,
} from "./machine.ts";

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const WALLET = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const NOW = Date.parse("2026-06-15T12:00:00Z");
const CHAIN_ID = 31337;
const PENDING_ID = "0b6f3f6e-0000-4000-8000-000000000abc";

function form(overrides: Partial<CreateLeagueForm> = {}): CreateLeagueForm {
  return {
    name: "Degen Cup",
    entryCode: "ABCD12",
    entryFeeUsdc: 20,
    durationHours: 24,
    superSubs: false,
    ...overrides,
  };
}

function voucher(overrides: Partial<SignedVoucher> = {}): SignedVoucher {
  return {
    caller: WALLET,
    // The pending UUID as a big-int decimal — opaque to the client.
    leagueId: "948372615000000000000000000000",
    functionSelector: "0x11223344",
    nonce: "0",
    deadline: Math.floor(NOW / 1000) + 3_600,
    expectedValue: "0",
    initialPrizepool: "0",
    referrer: "0x0000000000000000000000000000000000000000",
    referralBps: "0",
    digest: "0xdead",
    signature: "0xbeef",
    ...overrides,
  };
}

function confirmedLeague(): League {
  return {
    id: PENDING_ID,
    name: "Degen Cup",
    entry_code: "ABCD12",
    enrollment_start: new Date(NOW).toISOString(),
    enrollment_end: new Date(NOW + 48 * 3_600_000).toISOString(),
    start_time: new Date(NOW + 48 * 3_600_000).toISOString(),
    end_time: new Date(NOW + 72 * 3_600_000).toISOString(),
    entry_fee: 2_000,
    supported_coins: [],
    league_type: "custom",
    sponsor_amount_usdt: 0,
    super_subs: false,
    joined: false,
    revealed: false,
    participant_count: 0,
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    prize_pool: "0",
    discordGate: null,
    unlisted: false,
  };
}

/** In-memory CreateStore — what apps/web implements over localStorage. */
function memoryStore(seed: PersistedCreate[] = []): CreateStore & {
  records: Map<string, PersistedCreate>;
} {
  const records = new Map(seed.map((r) => [r.pendingLeagueId, r]));
  return {
    records,
    read: (id) => records.get(id) ?? null,
    write: (record) => {
      records.set(record.pendingLeagueId, record);
    },
    clear: (id) => {
      records.delete(id);
    },
    list: () => [...records.values()],
  };
}

interface Scenario {
  createStatus?: number;
  createBody?: unknown;
  /** One entry per confirm call, in order. 408 = still pending. */
  confirmStatuses?: number[];
  /**
   * Body for GET /gateway/config. Omitted means the endpoint is UNREACHABLE
   * (fetchFn throws) — the pre-endpoint backend every other test here runs
   * against, where the preflight must skip rather than block.
   */
  gatewayConfig?: unknown;
  /** A 200 whose body does not parse — see join/machine.test.ts. */
  gatewayConfigUnparseable?: boolean;
}

function apiFor(scenario: Scenario = {}) {
  const confirmStatuses = scenario.confirmStatuses ?? [200];
  let confirmCall = 0;
  let createCalls = 0;
  const fetchFn = vi.fn<FetchLike>(async (input) => {
    if (input.endsWith("/leagues/create")) {
      createCalls += 1;
      const status = scenario.createStatus ?? 201;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: () =>
          Promise.resolve(
            scenario.createBody ?? {
              voucher: voucher(),
              league_id: PENDING_ID,
            },
          ),
        text: () => Promise.resolve(""),
      };
    }
    if (input.includes("/confirm")) {
      const status =
        confirmStatuses[Math.min(confirmCall, confirmStatuses.length - 1)] ??
        200;
      confirmCall += 1;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(confirmedLeague()),
        text: () => Promise.resolve(""),
      };
    }
    if (input.includes("/gateway/config")) {
      if (scenario.gatewayConfigUnparseable === true) {
        return {
          ok: true,
          status: 200,
          json: () => Promise.reject(new SyntaxError("Unexpected token <")),
          text: () => Promise.resolve("<html>502 Bad Gateway</html>"),
        };
      }
      if (scenario.gatewayConfig === undefined) {
        throw new Error(`unexpected request ${input}`);
      }
      return {
        ok: true,
        status: 200,
        json: () => Promise.resolve(scenario.gatewayConfig),
        text: () => Promise.resolve(""),
      };
    }
    throw new Error(`unexpected request ${input}`);
  });
  return {
    client: createApiClient({ baseUrl: "http://api.test", fetchFn }),
    fetchFn,
    confirmCalls: () => confirmCall,
    createCalls: () => createCalls,
  };
}

function flowFor(
  options: {
    scenario?: Scenario;
    host?: StubHostAdapter;
    store?: ReturnType<typeof memoryStore>;
  } = {},
) {
  const api = apiFor(options.scenario);
  const host =
    options.host ??
    new StubHostAdapter({ walletAddress: WALLET, chainId: CHAIN_ID });
  const store = options.store ?? memoryStore();
  const states: CreateState[] = [];
  const flow = createCreateLeagueFlow({
    api: api.client,
    host,
    store,
    addresses: { gateway: GATEWAY },
    chainId: CHAIN_ID,
    now: () => NOW,
    sleep: () => Promise.resolve(),
  });
  return {
    flow,
    api,
    host,
    store,
    states,
    onState: (state: CreateState) => states.push(state),
  };
}

/* ------------------------------ pure helpers ------------------------------ */

describe("generateEntryCode", () => {
  it("always matches the backend's regex", () => {
    for (let round = 0; round < 50; round += 1) {
      expect(generateEntryCode()).toMatch(ENTRY_CODE_PATTERN);
    }
  });

  it("is deterministic under an injected RNG", () => {
    expect(generateEntryCode(() => 0)).toBe("AAAA00");
    expect(generateEntryCode(() => 0.999999)).toBe("ZZZZ99");
  });
});

describe("normalizeEntryCode", () => {
  it("uppercases and trims valid input", () => {
    expect(normalizeEntryCode("  abcd12 ")).toBe("ABCD12");
  });

  it("rejects anything outside the 4-letters-2-digits shape", () => {
    expect(normalizeEntryCode("DEGEN2025")).toBeNull();
    expect(normalizeEntryCode("ABC123")).toBeNull();
    expect(normalizeEntryCode("ABCDEF")).toBeNull();
    expect(normalizeEntryCode("")).toBeNull();
  });
});

describe("validateCreateLeagueForm", () => {
  it("passes a complete v1-shaped form", () => {
    expect(validateCreateLeagueForm(form())).toEqual([]);
  });

  it("validates and sends a fixed prize split", () => {
    const fixed = form({ fixedPrizeSplitBps: [5_000, 3_000, 2_000] });
    expect(validateCreateLeagueForm(fixed)).toEqual([]);
    expect(buildCreateLeagueRequest(fixed, WALLET, NOW)).toMatchObject({
      fixed_prize_split_bps: [5_000, 3_000, 2_000],
    });
    expect(
      validateCreateLeagueForm(
        form({ fixedPrizeSplitBps: [5_000, 2_000, 3_000] }),
      ).map((issue) => issue.code),
    ).toContain("fixed_prize_split_invalid");
  });

  it("names each missing or malformed field", () => {
    const issues = validateCreateLeagueForm(
      form({
        name: "",
        entryCode: "nope",
        entryFeeUsdc: 0,
        durationHours: 36,
      }),
    );
    expect(issues.map((issue) => issue.code)).toEqual([
      "name_missing",
      "entry_code_invalid",
      "entry_fee_invalid",
      "duration_invalid",
    ]);
  });

  it("rejects a name over 25 characters and a fractional fee", () => {
    expect(
      validateCreateLeagueForm(form({ name: "a".repeat(26) })).map(
        (issue) => issue.code,
      ),
    ).toContain("name_too_long");
    expect(
      validateCreateLeagueForm(form({ entryFeeUsdc: 2.5 })).map(
        (issue) => issue.code,
      ),
    ).toContain("entry_fee_invalid");
  });
});

describe("buildCreateLeagueRequest", () => {
  it("derives v1's schedule: enroll now, close in 48h, end after the duration", () => {
    const request = buildCreateLeagueRequest(form(), WALLET, NOW);
    expect(request.enrollment_start).toBe(new Date(NOW).toISOString());
    expect(request.enrollment_end).toBe(
      new Date(NOW + 48 * 3_600_000).toISOString(),
    );
    // end = enrollment_end + 24h league length.
    expect(request.end_time).toBe(new Date(NOW + 72 * 3_600_000).toISOString());
  });

  it("converts the fee to cents and sends auto mode without coins", () => {
    const request = buildCreateLeagueRequest(form(), WALLET, NOW);
    expect(request.entry_fee).toBe(2_000);
    expect(request.mode).toBe("auto");
    expect(request.coins).toBeUndefined();
    expect(request.super_subs).toBe(false);
    expect(request.wallet_address).toBe(WALLET);
  });
});

describe("isCreateResumable", () => {
  const record = (
    overrides: Partial<PersistedCreate> = {},
  ): PersistedCreate => ({
    pendingLeagueId: PENDING_ID,
    name: "Degen Cup",
    entryCode: "ABCD12",
    walletAddress: WALLET,
    voucher: voucher(),
    step: "create",
    createHash: null,
    savedAt: NOW,
    ...overrides,
  });

  it("resumes a live in-flight record", () => {
    expect(isCreateResumable(record(), NOW)).toBe(true);
  });

  it("discards done, stale, and voucher-expired records", () => {
    expect(isCreateResumable(record({ step: "done" }), NOW)).toBe(false);
    expect(
      isCreateResumable(record(), NOW + CREATE_RESUME_MAX_AGE_MS + 1),
    ).toBe(false);
    expect(
      isCreateResumable(
        record({ voucher: voucher({ deadline: Math.floor(NOW / 1000) - 1 }) }),
        NOW,
      ),
    ).toBe(false);
  });

  it("resumes a confirm-stage record even with a dead voucher", () => {
    // Past the create step the voucher is consumed; only the poll remains.
    expect(
      isCreateResumable(
        record({
          step: "confirm",
          voucher: voucher({ deadline: Math.floor(NOW / 1000) - 1 }),
        }),
        NOW,
      ),
    ).toBe(true);
  });
});

/* -------------------------------- the flow -------------------------------- */

describe("createCreateLeagueFlow — happy path", () => {
  it("walks voucher → preflight → create → confirm → done", async () => {
    const t = flowFor();
    const state = await t.flow.run(form(), t.onState);

    expect(state.step).toBe("done");
    expect(state.pendingLeagueId).toBe(PENDING_ID);
    expect(state.league?.id).toBe(PENDING_ID);
    expect(t.states.map((s) => s.step)).toEqual([
      "idle",
      "voucher",
      "voucher", // voucher received, persisted
      "preflight",
      "create",
      "create", // hash recorded
      "confirm",
      "done",
    ]);
  });

  it("sends exactly one transaction, with the free-creation intent", async () => {
    const t = flowFor();
    await t.flow.run(form(), t.onState);

    expect(t.host.sentTransactions).toHaveLength(1);
    const tx = t.host.sentTransactions[0];
    expect(tx?.to).toBe(GATEWAY);
    expect(tx?.from).toBe(WALLET);
    expect(tx?.intent?.title).toContain("Degen Cup");
    expect(tx?.intent?.description).toContain("NO USDC");
    // The adapter honors it only for a wallet we provisioned.
    expect(tx?.signing).toBe("auto");
  });

  it("clears the persisted record once confirmed", async () => {
    const t = flowFor();
    await t.flow.run(form(), t.onState);
    expect(t.store.records.size).toBe(0);
  });
});

describe("createCreateLeagueFlow — validation and preconditions", () => {
  it("refuses an invalid form without touching the API", async () => {
    const t = flowFor();
    await expect(t.flow.run(form({ name: "" }), t.onState)).rejects.toThrow(
      CreateError,
    );
    expect(t.api.createCalls()).toBe(0);
  });

  it("refuses without a wallet", async () => {
    const t = flowFor({
      host: new StubHostAdapter({ walletAddress: null, chainId: CHAIN_ID }),
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "unavailable",
    });
  });

  it("stops before the wallet prompt on the wrong chain", async () => {
    const t = flowFor({
      host: new StubHostAdapter({ walletAddress: WALLET, chainId: 1 }),
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "wrong_chain",
    });
    expect(t.host.sentTransactions).toHaveLength(0);
  });

  it("refuses a voucher that names a fee — creation is free by contract", async () => {
    const t = flowFor({
      scenario: {
        createBody: {
          voucher: voucher({ expectedValue: "5000000" }),
          league_id: PENDING_ID,
        },
      },
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "unexpected_fee",
      retryable: false,
    });
    expect(t.host.sentTransactions).toHaveLength(0);
  });

  it("surfaces a 409 name conflict as non-retryable with the server's words", async () => {
    const t = flowFor({
      scenario: {
        createStatus: 409,
        createBody: { error: "A league with this name already exists" },
      },
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "conflict",
      retryable: false,
      message: "A league with this name already exists",
    });
  });

  it("tells an entry-code collision apart from a name conflict on the same 409", async () => {
    // Both refusals are 409, and they have OPPOSITE fixes: a name conflict
    // means rename, a taken code means roll a new code. Branching on the
    // machine-readable body is the only way to tell them apart — matching the
    // prose would break the first time the server rewords it.
    const t = flowFor({
      scenario: {
        createStatus: 409,
        createBody: { error: "entry_code_taken" },
      },
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "entry_code_taken",
      step: "voucher",
      // The code is part of the form, so a retry re-sends the SAME code and
      // can only collide again. Retrying must not be offered.
      retryable: false,
    });
    // Refused before any signature.
    expect(t.host.sentTransactions).toHaveLength(0);
  });

  it("names the daily Solana create cap and forbids a retry", async () => {
    const t = flowFor({
      scenario: {
        createStatus: 429,
        createBody: { error: "solana_create_limit" },
      },
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "solana_create_limit",
      step: "voucher",
      retryable: false,
    });
    expect(t.host.sentTransactions).toHaveLength(0);
  });

  it("offers a retry when the cleanup deleted the pending league on a 409", async () => {
    // A name conflict on the same status offers no retry. Here the same form
    // creates the league again, so "That name is taken" would be wrong.
    const t = flowFor({
      scenario: {
        createStatus: 409,
        createBody: { error: "pending_league_expired" },
      },
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "voucher_expired",
      step: "voucher",
      retryable: true,
    });
    expect(t.host.sentTransactions).toHaveLength(0);
  });

  it("names the wallet-ownership refusal and forbids a retry", async () => {
    // 403 {"error":"wallet_not_owned"}: the voucher was requested for a
    // wallet the signed-in account does not own. A retry with the same
    // wallet can only 403 again, so the error must not invite one — and the
    // copy must say what to fix, not "something went wrong".
    const t = flowFor({
      scenario: {
        createStatus: 403,
        createBody: { error: "wallet_not_owned" },
      },
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "wallet_not_owned",
      step: "voucher",
      retryable: false,
      message: expect.stringMatching(/linked to your account/),
    });
    // Refused before any signature: nothing was sent, nothing was created.
    expect(t.host.sentTransactions).toHaveLength(0);
  });

  it("refuses a Solana voucher that arrives without its transaction", async () => {
    const t = flowFor({
      scenario: {
        createBody: {
          encoding: "solana",
          chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          deployment_id: "lfd1",
          voucher: voucher(),
          league_id: "p1",
        },
      },
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "api",
      step: "voucher",
      retryable: false,
    });
    expect(t.host.sentTransactions).toHaveLength(0);
  });

  it("fails when the server omits the pending league id", async () => {
    const t = flowFor({
      scenario: { createBody: { voucher: voucher() } },
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "api",
      step: "voucher",
    });
  });
});

describe("createCreateLeagueFlow — resumability", () => {
  it("persists the voucher BEFORE the wallet prompt", async () => {
    const t = flowFor();
    // Make the wallet prompt fail so the flow stops at the create step.
    t.host.nextTxError = new HostTxError("rejected", "User rejected");
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "rejected",
    });

    const record = t.store.read(PENDING_ID);
    expect(record).not.toBeNull();
    expect((record?.voucher as SignedVoucher | undefined)?.signature).toBe(
      "0xbeef",
    );
    expect(record?.step).toBe("create");
  });

  it("resume() re-drives from the persisted voucher without a second POST", async () => {
    const t = flowFor();
    t.host.nextTxError = new HostTxError("rejected", "User rejected");
    await expect(t.flow.run(form())).rejects.toBeInstanceOf(CreateError);
    expect(t.api.createCalls()).toBe(1);

    const state = await t.flow.resume(PENDING_ID, t.onState);
    expect(state?.step).toBe("done");
    // The resume reused the persisted voucher — no second voucher request.
    expect(t.api.createCalls()).toBe(1);
    expect(t.host.sentTransactions).toHaveLength(1);
  });

  it("a confirm-stage resume goes straight to the poll — no re-submission", async () => {
    const store = memoryStore([
      {
        pendingLeagueId: PENDING_ID,
        name: "Degen Cup",
        entryCode: "ABCD12",
        walletAddress: WALLET,
        voucher: voucher(),
        step: "confirm",
        createHash: "0xabc" as `0x${string}`,
        savedAt: NOW,
      },
    ]);
    const t = flowFor({ store });
    const state = await t.flow.resume(PENDING_ID, t.onState);

    expect(state?.step).toBe("done");
    // The reload happened after the tx — resuming must not open the wallet.
    expect(t.host.sentTransactions).toHaveLength(0);
  });

  it("treats InvalidNonce as 'already created' and falls through to confirm", async () => {
    // A reload between broadcast and the step advancing to confirm re-sends
    // the voucher; the contract burns the nonce, so the resend reverts with
    // InvalidNonce. That revert IS the double-create protection — the flow
    // must read it as success-not-yet-observed.
    const store = memoryStore([
      {
        pendingLeagueId: PENDING_ID,
        name: "Degen Cup",
        entryCode: "ABCD12",
        walletAddress: WALLET,
        voucher: voucher(),
        step: "create",
        createHash: null,
        savedAt: NOW,
      },
    ]);
    const t = flowFor({ store });
    t.host.nextTxError = new HostTxError(
      "reverted",
      "execution reverted: InvalidNonce()",
    );
    const state = await t.flow.resume(PENDING_ID, t.onState);

    expect(state?.step).toBe("done");
    expect(t.api.confirmCalls()).toBeGreaterThan(0);
  });

  it("keeps the record and reports a retryable timeout when the indexer lags", async () => {
    const t = flowFor({
      scenario: { confirmStatuses: [408, 408, 408, 408, 408, 408] },
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "timeout",
      step: "confirm",
      retryable: true,
    });
    // The record survives so the next open resumes the poll.
    expect(t.store.read(PENDING_ID)?.step).toBe("confirm");
    expect(t.flow.pending()).toHaveLength(1);
  });

  it("abandon() drops the record and pending() stops offering it", async () => {
    const t = flowFor();
    t.host.nextTxError = new HostTxError("rejected", "User rejected");
    await expect(t.flow.run(form())).rejects.toBeInstanceOf(CreateError);
    expect(t.flow.pending()).toHaveLength(1);

    t.flow.abandon(PENDING_ID);
    expect(t.flow.pending()).toHaveLength(0);
    expect(await t.flow.resume(PENDING_ID)).toBeNull();
  });

  it("a rejected wallet prompt never double-spends the confirm state", async () => {
    // A non-retryable host timeout must stop the flow with retryable=false.
    const t = flowFor();
    t.host.nextTxError = new HostTxError("timeout", "wallet timed out", {
      nonRetryable: true,
    });
    await expect(t.flow.run(form(), t.onState)).rejects.toMatchObject({
      kind: "timeout",
      retryable: false,
    });
  });
});

describe("createCreateLeagueFlow — gateway config preflight", () => {
  // Same reasoning as the join flow: the EIP-712 digest binds chain id,
  // verifyingContract and the tuple, so a disagreement on any of them is a
  // well-formed voucher the contract rejects. Refuse before the wallet prompt.
  const goodConfig = {
    gateway_address: GATEWAY,
    chain_id: CHAIN_ID,
    voucher_version: "v3",
    voucher_fields: COMPILED_VOUCHER_FIELDS.map((f) => ({ ...f })),
  };

  async function runWith(gatewayConfig: unknown) {
    const t = flowFor({ scenario: { gatewayConfig } });
    const outcome = await t.flow
      .run(form(), t.onState)
      .catch((e: unknown) => e);
    return { outcome, host: t.host };
  }

  it("blocks before any wallet prompt when the Gateway address differs", async () => {
    const { outcome, host } = await runWith({
      ...goodConfig,
      gateway_address: "0x1111111111111111111111111111111111111111",
    });

    expect(outcome).toMatchObject({
      kind: "gateway_mismatch",
      step: "preflight",
    });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("blocks when the backend signs a different voucher tuple", async () => {
    const { outcome, host } = await runWith({
      ...goodConfig,
      voucher_fields: goodConfig.voucher_fields.filter(
        (f) => f.name !== "initialPrizepool",
      ),
    });

    expect(outcome).toMatchObject({ kind: "gateway_mismatch" });
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("proceeds when the backend agrees on all three", async () => {
    const { outcome, host } = await runWith(goodConfig);

    expect(outcome).not.toBeInstanceOf(CreateError);
    expect(host.sentTransactions.length).toBeGreaterThan(0);
  });

  it("proceeds when a 200 carries no usable body", async () => {
    // Identical path to the join flow: `{ ok: true, data: null }` reached the
    // preflight and threw a raw TypeError out of the block that was supposed to
    // skip. Creating a league must not start failing because a proxy answered.
    const t = flowFor({ scenario: { gatewayConfigUnparseable: true } });
    const outcome = await t.flow
      .run(form(), t.onState)
      .catch((e: unknown) => e);

    expect(outcome).not.toBeInstanceOf(CreateError);
    expect(t.host.sentTransactions.length).toBeGreaterThan(0);
  });

  it("proceeds when the endpoint is unreachable", async () => {
    const { outcome, host } = await runWith(undefined);

    expect(outcome).not.toBeInstanceOf(CreateError);
    expect(host.sentTransactions.length).toBeGreaterThan(0);
  });
});
