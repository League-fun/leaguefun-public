/**
 * Aurea requires the payment provider's scripts from the provider's own
 * domains, never bundled or self-hosted (guide "Card to Crypto", "Opening the
 * widget"). They load on first use so no other page pays for them.
 */
export const CARD_WIDGET_SCRIPTS = [
  "https://js.stripe.com/dahlia/stripe.js",
  "https://crypto-js.stripe.com/crypto-onramp-outer.js",
] as const;

export interface CardWidgetUpdate {
  payload: { session: { status: string } };
}
interface CardWidgetSession {
  addEventListener(
    type: "onramp_session_updated",
    listener: (event: CardWidgetUpdate) => void,
  ): CardWidgetSession;
  mount(target: HTMLElement): CardWidgetSession;
}
export type CardWidgetFactory = (publishableKey: string) => {
  createSession(options: {
    clientSecret: string;
    appearance: { theme: "dark" };
  }): CardWidgetSession;
};

declare global {
  interface Window {
    StripeOnramp?: CardWidgetFactory;
  }
}

let loading: Promise<CardWidgetFactory> | null = null;

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      reject(new Error("card widget script failed to load"));
    };
    document.head.append(script);
  });
}

/** One load per page; a failed load is retried on the next call. */
export function loadCardWidget(): Promise<CardWidgetFactory> {
  loading ??= (async () => {
    // The onramp script needs Stripe.js in place first.
    for (const src of CARD_WIDGET_SCRIPTS) {
      if (!document.querySelector(`script[src="${src}"]`))
        await loadScript(src);
    }
    if (!window.StripeOnramp) {
      // A tag that loaded but defined nothing would block every retry.
      for (const src of CARD_WIDGET_SCRIPTS)
        document.querySelector(`script[src="${src}"]`)?.remove();
      throw new Error("card widget unavailable");
    }
    return window.StripeOnramp;
  })().catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}
