import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  document.head.innerHTML = "";
  delete window.StripeOnramp;
  vi.resetModules();
});

/** Settles each script the loader appends, in order, as the browser would. */
function answer(outcome: "load" | "error", define = true) {
  const observer = new MutationObserver(() => {
    for (const script of document.head.querySelectorAll("script")) {
      if (script.dataset.answered) continue;
      script.dataset.answered = "1";
      if (outcome === "load" && define && script.src.includes("onramp"))
        window.StripeOnramp = vi.fn();
      queueMicrotask(() => script.dispatchEvent(new Event(outcome)));
    }
  });
  observer.observe(document.head, { childList: true });
  return observer;
}

describe("loading the card payment widget", () => {
  it("loads Stripe.js before the onramp script, once per page", async () => {
    const { CARD_WIDGET_SCRIPTS, loadCardWidget } = await import(
      "./cardWidget"
    );
    const observer = answer("load");
    const factory = await loadCardWidget();
    await loadCardWidget();
    observer.disconnect();
    expect(factory).toBe(window.StripeOnramp);
    expect(
      [...document.head.querySelectorAll("script")].map((s) => s.src),
    ).toEqual([...CARD_WIDGET_SCRIPTS]);
  });

  it("retries after a failed load and removes the dead script", async () => {
    const { loadCardWidget } = await import("./cardWidget");
    let observer = answer("error");
    await expect(loadCardWidget()).rejects.toThrow();
    observer.disconnect();
    expect(document.head.querySelectorAll("script")).toHaveLength(0);
    observer = answer("load");
    const factory = await loadCardWidget();
    observer.disconnect();
    expect(factory).toBe(window.StripeOnramp);
  });

  it("fails when the scripts load without defining the widget", async () => {
    const { loadCardWidget } = await import("./cardWidget");
    const observer = answer("load", false);
    await expect(loadCardWidget()).rejects.toThrow("card widget unavailable");
    observer.disconnect();
    expect(document.head.querySelectorAll("script")).toHaveLength(0);
  });
});
