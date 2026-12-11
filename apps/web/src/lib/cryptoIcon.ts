import cryptoIcons from "../assets/crypto-icons.json";

/**
 * Resolves a coin to a logo path in the curated icon set
 * (`public/crypto-icons/`, `public/new_crypto/`), through
 * `src/assets/crypto-icons.json`'s symbol→file map. There is no `@web3icons`
 * catalog behind it (see `CoinAvatar.tsx`), so this is the whole lookup: a
 * coin the set does not cover resolves to `null` and the caller falls back to
 * the tinted ticker circle.
 */

interface CryptoIconRecord {
  id: string;
  image: string;
}

const CRYPTO_ICONS = cryptoIcons as Record<string, CryptoIconRecord>;

/** Ids the backend sends that differ from the id the curated JSON is keyed under. */
const COINGECKO_ID_ALIASES: Readonly<Record<string, string>> = {
  "reservoir-srusd": "re-protocol-reusd",
  edge: "definitive",
  "tradable-na-rent-financing-platform-sstn": "pc0000031",
};

let byCoinId: Map<string, string> | null = null;

/** Lazily built id→image index over `CRYPTO_ICONS`, keyed by CoinGecko id. */
function coinIdIndex(): Map<string, string> {
  if (byCoinId) return byCoinId;
  byCoinId = new Map();
  for (const record of Object.values(CRYPTO_ICONS)) {
    if (record?.id && record.image && !byCoinId.has(record.id)) {
      byCoinId.set(record.id, record.image);
    }
  }
  return byCoinId;
}

let bySymbolLower: Map<string, string> | null = null;

/**
 * Case-insensitive symbol→image index: the JSON's keys are almost all
 * uppercase tickers, but a few (e.g. "BUILDon") are not, and a direct
 * uppercase lookup misses those.
 */
function symbolIndex(): Map<string, string> {
  if (bySymbolLower) return bySymbolLower;
  bySymbolLower = new Map();
  for (const [key, record] of Object.entries(CRYPTO_ICONS)) {
    const lower = key.toLowerCase();
    if (record?.image && !bySymbolLower.has(lower)) {
      bySymbolLower.set(lower, record.image);
    }
  }
  return bySymbolLower;
}

/**
 * Charset the last-resort filename guess is restricted to. `coinId` comes from
 * the backend and lands in a same-origin path, so `../x` or `a/b` must never
 * be interpolated into it.
 */
const SAFE_COIN_ID = /^[a-z0-9-]{1,64}$/;

/**
 * Resolve a coin's logo path, in order: CoinGecko id after alias correction →
 * ticker symbol as a direct JSON key → ticker symbol case-insensitively → the
 * `public/crypto-icons/<id>.webp` naming convention, so a coin added after the
 * last JSON sync still resolves. The last guess is not verified to exist, so
 * callers must handle a failed image load (see `CoinAvatar`'s `onError`), and
 * it is only attempted for a `SAFE_COIN_ID`.
 */
export function resolveCoinLogoUrl(opts: {
  coinId?: string | null;
  symbol?: string | null;
}): string | null {
  const rawId = opts.coinId?.trim().toLowerCase();
  const id = rawId ? (COINGECKO_ID_ALIASES[rawId] ?? rawId) : "";

  if (id) {
    const byId = coinIdIndex().get(id);
    if (byId) return byId;
  }

  const symbol = opts.symbol?.trim().toUpperCase();
  if (symbol) {
    const bySymbol = CRYPTO_ICONS[symbol]?.image;
    if (bySymbol) return bySymbol;

    const byLowerSymbol = symbolIndex().get(symbol.toLowerCase());
    if (byLowerSymbol) return byLowerSymbol;
  }

  if (id && SAFE_COIN_ID.test(id)) return `/crypto-icons/${id}.webp`;

  return null;
}
