import { describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./api/client.ts";
import type { CardPurchaseResponse } from "./api/types.ts";
import {
  CARD_CALL_TIMEOUT_MS,
  CardError,
  type CardStore,
  cardAttemptKey,
  createCardFlow,
  hasSavedCardAttempt,
  isSavedCardSession,
} from "./card.ts";
import { StubHostAdapter } from "./host/HostAdapter.ts";
import { queryKeys } from "./queries.ts";

const WALLET = "0x2f8C1e4d6B3A9E0F7C5D2B1A8E6f4c3d0b9A7E51" as const;
const context = { did: "did:privy:player", wallet: WALLET, isTestnet: false };
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const LINK = `https://api.aureahub.com/v1/ramp/card/hosted#${"a".repeat(32)}`;
const WIDGET = {
  clientSecret: "cos_fixture_secret_fixture",
  publishableKey: "pk_live_fixture",
};

function session(status = "initialized", overrides = {}) {
  return {
    id: SESSION_ID,
    environment: "production",
    status,
    address: WALLET.toLowerCase(),
    amounts: {
      sourceCurrency: "usd",
      sourceAmount: "50.00",
      destinationAmount: status === "fulfillment_complete" ? "49.5" : null,
    },
    transactionId:
      status === "fulfillment_complete" ? `0x${"b".repeat(64)}` : null,
    failureCode: null,
    ...overrides,
  };
}

type Answer = ApiResult<CardPurchaseResponse>;
const ok = (value: CardPurchaseResponse): Answer => ({ ok: true, data: value });
const refused = (error: string, status: number): Answer => ({
  ok: false,
  error,
  code: null,
  status,
});

function setup() {
  const storage = new Map<string, string>();
  let held = Promise.resolve<unknown>(undefined);
  const store: CardStore = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => {
      storage.set(key, value);
    },
    removeItem: (key) => {
      storage.delete(key);
    },
    withLock: (_key, task) => {
      const result = held.then(task);
      held = result.catch(() => undefined);
      return result;
    },
  };
  const host = new StubHostAdapter({ did: context.did, walletAddress: WALLET });
  const state = {
    current: session(),
    url: LINK as unknown,
    widget: WIDGET as unknown,
  };
  const openCardPurchase = vi.fn(
    async (_body: { address: string; idempotencyKey: string }) =>
      ok({
        session: state.current,
        hostedUrl: state.url,
        widget: state.widget,
      }),
  );
  const getCardPurchase = vi.fn(async (_id: string) =>
    ok({ session: state.current }),
  );
  const options = {
    ...context,
    api: { openCardPurchase, getCardPurchase },
    host,
    store,
    randomId: vi.fn(() => "attempt-1"),
  };
  return {
    storage,
    store,
    host,
    state,
    openCardPurchase,
    getCardPurchase,
    options,
    flow: createCardFlow(options),
  };
}

const saved = (t: ReturnType<typeof setup>) =>
  JSON.parse(t.storage.get(cardAttemptKey(context)) ?? "null");

describe("card purchases through the League.fun API", () => {
  it("saves the key before the call, then opens the payment page", async () => {
    const t = setup();
    t.openCardPurchase.mockImplementationOnce(async (body) => {
      expect(saved(t)).toMatchObject({
        version: 2,
        idempotencyKey: "attempt-1",
      });
      expect(saved(t).sessionId).toBeUndefined();
      expect(body).toEqual({ address: WALLET, idempotencyKey: "attempt-1" });
      return ok({ session: t.state.current, hostedUrl: LINK });
    });
    const started = await t.flow.start();
    expect(started.hostedUrl).toBe(LINK);
    expect(started.result.kind).toBe("payable");
    expect(saved(t)).toEqual({
      ...context,
      version: 2,
      idempotencyKey: "attempt-1",
      sessionId: SESSION_ID,
    });
    expect(JSON.stringify([...t.storage.values()])).not.toContain("hosted");
  });

  it("replays a lost answer with the same key", async () => {
    const t = setup();
    t.openCardPurchase.mockResolvedValueOnce(refused("network error", 0));
    await expect(t.flow.start()).rejects.toMatchObject({ code: "network" });
    const reopened = createCardFlow(t.options);
    await reopened.start();
    expect(
      t.openCardPurchase.mock.calls.map(([body]) => body.idempotencyKey),
    ).toEqual(["attempt-1", "attempt-1"]);
    expect(t.options.randomId).toHaveBeenCalledTimes(1);
  });

  it("reads a known session and replays an unknown one", async () => {
    const t = setup();
    t.state.current = session("fulfillment_processing");
    expect((await t.flow.refresh()) ?? null).toBeNull();
    t.storage.set(
      cardAttemptKey(context),
      JSON.stringify({ ...context, version: 2, idempotencyKey: "attempt-1" }),
    );
    expect((await t.flow.refresh())?.kind).toBe("pending");
    expect(t.openCardPurchase).toHaveBeenCalledTimes(1);
    expect(saved(t).sessionId).toBe(SESSION_ID);
    t.state.current = session("fulfillment_complete");
    expect((await t.flow.refresh())?.kind).toBe("complete");
    expect(t.getCardPurchase).toHaveBeenCalledWith(SESSION_ID);
    expect(t.openCardPurchase).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["card_unavailable", 503, "unavailable"],
    ["card_off", 503, "unavailable"],
    ["card_signature", 503, "unavailable"],
    ["card_return_url", 503, "unavailable"],
    ["card_customer_ip", 503, "unavailable"],
    ["card_pair_unavailable", 403, "unavailable_pair"],
    ["card_customer_unsupported", 403, "unsupported_customer"],
    ["card_purchase_not_found", 404, "corrupt_attempt"],
    ["card_purchase_conflict", 409, "corrupt_attempt"],
    ["wallet_not_owned", 403, "account_changed"],
    ["Unauthorized", 401, "authentication"],
    ["card_provider", 502, "provider"],
    ["constructor", 500, "provider"],
  ])("maps %s to %s", async (error, status, code) => {
    const t = setup();
    t.openCardPurchase.mockResolvedValueOnce(refused(error, status));
    await expect(t.flow.start()).rejects.toMatchObject({ code, status });
  });

  it.each([
    [
      "another wallet",
      session("initialized", { address: `0x${"d".repeat(40)}` }),
    ],
    ["the sandbox", session("initialized", { environment: "sandbox" })],
    ["a malformed id", session("initialized", { id: "cos_1" })],
    [
      "a delivery without a hash",
      session("fulfillment_complete", { transactionId: null }),
    ],
  ])("refuses a session for %s", async (_name, value) => {
    const t = setup();
    t.state.current = value;
    await expect(t.flow.start()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it.each<unknown>(["0", "1.0000001", "-1", 12])(
    "refuses a delivered amount of %s",
    async (destinationAmount) => {
      const t = setup();
      t.state.current = {
        ...session("fulfillment_complete"),
        amounts: {
          sourceCurrency: "usd",
          sourceAmount: "50.00",
          destinationAmount: destinationAmount as string,
        },
      };
      await expect(t.flow.start()).rejects.toMatchObject({
        code: "invalid_response",
      });
    },
  );

  it("opens only an Aurea hosted link, and only while payable", async () => {
    const t = setup();
    t.state.url =
      "https://evil.example/v1/ramp/card/hosted#aaaaaaaaaaaaaaaaaaaaaaaa";
    await expect(t.flow.start()).rejects.toMatchObject({
      code: "invalid_response",
    });
    t.state.current = session("fulfillment_processing");
    const started = await t.flow.start();
    expect(started).toMatchObject({
      hostedUrl: null,
      result: { kind: "pending" },
    });
  });

  it("hands the widget over only while payable, and never stores it", async () => {
    const t = setup();
    const started = await t.flow.start();
    expect(started.widget).toEqual(WIDGET);
    expect(JSON.stringify([...t.storage.values()])).not.toContain("secret");
    expect(JSON.stringify(started.result)).not.toContain("secret");
    t.state.current = session("fulfillment_processing");
    expect((await t.flow.start()).widget).toBeNull();
  });

  it("opens the hosted page alone when the session has no widget", async () => {
    const t = setup();
    t.state.widget = null;
    expect(await t.flow.start()).toMatchObject({
      hostedUrl: LINK,
      widget: null,
    });
  });

  it.each([
    [
      "a sandbox key on production",
      { ...WIDGET, publishableKey: "pk_test_fixture" },
    ],
    ["a secret of another shape", { ...WIDGET, clientSecret: "cos_abc" }],
    ["half a widget", { clientSecret: WIDGET.clientSecret }],
  ])("refuses %s", async (_name, widget) => {
    const t = setup();
    t.state.widget = widget;
    await expect(t.flow.start()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("reads a saved session when Aurea holds its key for another request", async () => {
    const t = setup();
    await t.flow.start();
    t.openCardPurchase.mockResolvedValueOnce(
      refused("card_purchase_conflict", 409),
    );
    t.state.current = session("fulfillment_processing");
    const started = await t.flow.start();
    expect(started).toMatchObject({
      hostedUrl: null,
      result: { kind: "pending" },
    });
    expect(t.getCardPurchase).toHaveBeenCalledWith(SESSION_ID);
    expect(saved(t).idempotencyKey).toBe("attempt-1");
  });

  it("stops when the player or wallet changes during a call", async () => {
    const t = setup();
    t.openCardPurchase.mockImplementationOnce(async () => {
      t.host.walletAddress = `0x${"e".repeat(40)}`;
      return ok({ session: t.state.current, hostedUrl: LINK });
    });
    await expect(t.flow.start()).rejects.toMatchObject({
      code: "account_changed",
    });
  });

  it("resets only a final purchase unless forced", async () => {
    const t = setup();
    await t.flow.start();
    await expect(t.flow.reset()).rejects.toMatchObject({
      code: "purchase_open",
    });
    t.state.current = session("rejected");
    await t.flow.reset();
    expect(t.storage.size).toBe(0);
    t.storage.set(cardAttemptKey(context), "{not json");
    expect(() => t.flow.readAttempt()).toThrow(CardError);
    await t.flow.reset({ force: true });
    expect(t.storage.size).toBe(0);
  });

  it("gives up on a hung call and releases the lock", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      t.openCardPurchase.mockImplementationOnce(() => new Promise(() => {}));
      const hung = expect(t.flow.start()).rejects.toMatchObject({
        code: "network",
      });
      await vi.advanceTimersByTimeAsync(CARD_CALL_TIMEOUT_MS);
      await hung;
      await expect(t.flow.start()).resolves.toMatchObject({
        hostedUrl: LINK,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to call when the key cannot be saved", async () => {
    const t = setup();
    t.store.setItem = () => {};
    await expect(t.flow.start()).rejects.toMatchObject({
      code: "storage_unavailable",
    });
    expect(t.openCardPurchase).not.toHaveBeenCalled();
  });

  it("runs one tab's call at a time", async () => {
    const t = setup();
    const other = createCardFlow(t.options);
    await Promise.all([t.flow.start(), other.start()]);
    expect(
      t.openCardPurchase.mock.calls.map(([body]) => body.idempotencyKey),
    ).toEqual(["attempt-1", "attempt-1"]);
    expect(t.options.randomId).toHaveBeenCalledTimes(1);
  });

  it("treats an attempt from the signed-address flow as unreadable", () => {
    const t = setup();
    t.storage.set(
      cardAttemptKey(context),
      JSON.stringify({ ...context, version: 1, idempotencyKey: "attempt-1" }),
    );
    expect(() => t.flow.readAttempt()).toThrow(
      expect.objectContaining({ code: "corrupt_attempt" }),
    );
  });

  it("recognizes only a return for a session this browser saved", async () => {
    const t = setup();
    await t.flow.start();
    const player = { did: context.did, wallet: WALLET };
    expect(isSavedCardSession(t.store, player, SESSION_ID)).toBe(true);
    expect(
      isSavedCardSession(
        t.store,
        player,
        "99999999-2222-4222-8222-222222222222",
      ),
    ).toBe(false);
    expect(isSavedCardSession(t.store, player, "not-a-uuid")).toBe(false);
  });

  it("finds a saved attempt in either environment, and no other", () => {
    const player = { did: context.did, wallet: WALLET };
    const saved = new Map<string, string>();
    const store = { getItem: (key: string) => saved.get(key) ?? null };
    expect(hasSavedCardAttempt(store, player)).toBe(false);
    saved.set(cardAttemptKey({ ...player, isTestnet: true }), "{}");
    expect(hasSavedCardAttempt(store, player)).toBe(true);
    expect(
      hasSavedCardAttempt(store, { ...player, did: "did:privy:other" }),
    ).toBe(false);
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
    };
    expect(hasSavedCardAttempt(broken, player)).toBe(false);
  });
});

describe("card purchases for a Solana wallet", () => {
  const SOLANA = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
  const SIGNATURE = "5".repeat(88);
  const solanaContext = { ...context, wallet: SOLANA };

  function solanaSetup(status = "initialized", overrides = {}) {
    const t = setup();
    t.state.current = session(status, { address: SOLANA, ...overrides });
    const host = new StubHostAdapter({
      did: context.did,
      walletAddress: WALLET,
      solanaWalletAddress: SOLANA,
    });
    return {
      ...t,
      flow: createCardFlow({ ...t.options, wallet: SOLANA, host }),
    };
  }

  it("opens the purchase for the Solana wallet and keeps its case", async () => {
    const t = solanaSetup();
    await t.flow.start();
    expect(t.openCardPurchase.mock.calls[0]?.[0].address).toBe(SOLANA);
    expect(t.storage.has(cardAttemptKey(solanaContext))).toBe(true);
    expect(cardAttemptKey(solanaContext)).toContain(SOLANA);
  });

  it("keys two wallets that differ only in case apart", () => {
    const other = { ...solanaContext, wallet: SOLANA.toLowerCase() };
    expect(cardAttemptKey(other)).not.toBe(cardAttemptKey(solanaContext));
    expect(queryKeys.card.session(other, 0)).not.toEqual(
      queryKeys.card.session(solanaContext, 0),
    );
    expect(queryKeys.card.session(context, 0)).toEqual(
      queryKeys.card.session({ ...context, wallet: WALLET.toLowerCase() }, 0),
    );
  });

  it("treats an address in another case as another wallet", async () => {
    const t = solanaSetup("initialized", { address: SOLANA.toLowerCase() });
    await expect(t.flow.start()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("stops when the session's Solana wallet is another one", async () => {
    const t = setup();
    t.state.current = session("initialized", { address: SOLANA });
    const flow = createCardFlow({ ...t.options, wallet: SOLANA });
    await expect(flow.start()).rejects.toMatchObject({
      code: "account_changed",
    });
  });

  it("accepts a Solana signature as the delivery, and no EVM hash", async () => {
    const delivered = solanaSetup("fulfillment_complete", {
      transactionId: SIGNATURE,
    });
    await expect(delivered.flow.start()).resolves.toMatchObject({
      result: { kind: "complete" },
    });
    const wrong = solanaSetup("fulfillment_complete");
    await expect(wrong.flow.start()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("refuses a value that is no Solana public key before it saves a key", async () => {
    const t = setup();
    const host = new StubHostAdapter({
      did: context.did,
      solanaWalletAddress: "not-a-wallet",
    });
    const flow = createCardFlow({ ...t.options, wallet: "not-a-wallet", host });
    await expect(flow.start()).rejects.toMatchObject({
      code: "invalid_response",
    });
    expect(t.openCardPurchase).not.toHaveBeenCalled();
  });
});
