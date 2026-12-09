// Live Base token prices for the Arbitrage page: the top trending
// tokens on Base, and the same tokens priced at each venue we track.
//
// Sources (both free, no key, unauthenticated):
//   - GeckoTerminal trending pools picks the tokens
//     (GET /api/v2/networks/base/trending_pools?include=base_token,quote_token,dex).
//   - DexScreener token pairs prices them per venue in one call
//     (GET /latest/dex/tokens/{comma-separated addresses}).
//
// DexScreener dexId -> our venue:
//   uniswap -> Uniswap V3, pancakeswap -> PancakeSwap V3,
//   aero -> Aerodrome Slipstream (verified: pair 0x4A7af46b... is a
//   GeckoTerminal aero-slipstream-base pool), aerodrome -> Aerodrome V2.
// DexScreener priceUsd is the BASE token's price. When a watched
// token is the quote token, its USD price is derived from priceNative.
// Pool-version labels are used to avoid mixing untracked pool types.
//
// A 30s server-side cache keeps the panel responsive and comfortably
// inside upstream free-tier request limits.

export const TRENDING_TOKEN_COUNT = 5;
export const PRICE_CACHE_TTL_MS = 30_000;
const FETCH_TIMEOUT_MS = 5000;

export const PRICE_VENUES = [
  { id: "uniswap", label: "Uniswap V3", dexIds: ["uniswap"] },
  { id: "pancakeswap", label: "PancakeSwap V3", dexIds: ["pancakeswap"] },
  { id: "aerodrome_slipstream", label: "Aerodrome Slipstream", dexIds: ["aero"] },
  { id: "aerodrome_v2", label: "Aerodrome V2", dexIds: ["aerodrome"] },
];

// GeckoTerminal dex id -> our venue id (only used for the trending
// table's "top venue" column).
const GECKO_VENUE_BY_DEX_ID = {
  "uniswap-v3-base": "uniswap",
  "pancakeswap-v3-base": "pancakeswap",
  "aero-slipstream-base": "aerodrome_slipstream",
  "aerodrome-base": "aerodrome_v2",
};

// Fallback token list when GeckoTerminal does not answer: major Base
// tokens only (public addresses, not secrets). Prices still come from
// DexScreener; a token with no pairs renders as "—".
// Fixed board of popular Base mainnet tokens shown on every DEX table
// (same set per venue). Addresses are public Base contracts.
export const FALLBACK_TOKENS = [
  { address: "0x4200000000000000000000000000000000000006", symbol: "WETH", name: "Wrapped Ether" },
  { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC", name: "USD Coin" },
  { address: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA", symbol: "USDbC", name: "Bridged USDC" },
  { address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", symbol: "cbBTC", name: "Coinbase Wrapped BTC" },
  { address: "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22", symbol: "cbETH", name: "Coinbase Wrapped ETH" },
  { address: "0x940181a94A35A4569E4529A3CDfB74e38FD98631", symbol: "AERO", name: "Aerodrome Finance" },
  { address: "0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b", symbol: "VIRTUAL", name: "Virtuals Protocol" },
  { address: "0x532f27101965dd16442e59d40670faf5ebb142e4", symbol: "BRETT", name: "Brett" },
  { address: "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", symbol: "DEGEN", name: "Degen" },
  { address: "0xAC1Bd2486aAf3B5C0fc3Fd868558b082a531B2B4", symbol: "TOSHI", name: "Toshi" },
];

/** Alias used by the arbitrage board UI — always the fixed popular set. */
export const POPULAR_BASE_TOKENS = FALLBACK_TOKENS;

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Trending pools payload -> top tokens, in trending order, deduped by address. */
export function parseTrendingTokens(payload) {
  const pools = Array.isArray(payload?.data) ? payload.data : [];
  const included = {};
  for (const item of Array.isArray(payload?.included) ? payload.included : []) {
    if (item?.type === "token" && typeof item?.id === "string") {
      included[item.id] = item.attributes || {};
    }
  }
  const seen = new Set();
  const tokens = [];
  for (const pool of pools) {
    const baseId = pool?.relationships?.base_token?.data?.id;
    if (typeof baseId !== "string" || !baseId.startsWith("base_")) continue;
    const address = baseId.slice("base_".length);
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const attrs = pool?.attributes || {};
    const tokenAttrs = included[baseId] || {};
    const dexId = pool?.relationships?.dex?.data?.id;
    tokens.push({
      address,
      symbol: tokenAttrs.symbol || attrs.name?.split(" / ")?.[0] || "—",
      name: tokenAttrs.name || attrs.name?.split(" / ")?.[0] || "—",
      priceUsd: num(attrs.base_token_price_usd),
      change24h: num(attrs.price_change_percentage?.h24),
      volume24h: num(attrs.volume_usd?.h24),
      topVenue: GECKO_VENUE_BY_DEX_ID[dexId] || null,
    });
    if (tokens.length >= TRENDING_TOKEN_COUNT) break;
  }
  return tokens;
}

function venueIdForPair(pair) {
  const dexId = String(pair?.dexId || "").toLowerCase();
  const labels = Array.isArray(pair?.labels) ? pair.labels.map((label) => String(label).toLowerCase()) : [];
  const isV3 = labels.some((label) => label === "v3" || label.includes("v3"));
  if (dexId === "uniswap") return isV3 ? "uniswap" : null;
  if (dexId === "pancakeswap") return isV3 ? "pancakeswap" : null;
  if (dexId === "aero") return "aerodrome_slipstream";
  if (dexId === "aerodrome") return isV3 ? null : "aerodrome_v2";
  return null;
}

/**
 * DexScreener pairs -> one row per (venue, token), aligned to the
 * exact trending token contract list. The highest-liquidity pool
 * wins for each venue. A token may be either side of a pair: when it
 * is the quote token, derive its USD price as base USD / priceNative.
 *
 * Uniswap and PancakeSwap require V3 labels to avoid mixing pool
 * versions. Aerodrome's "aero" dexId is Slipstream; "aerodrome" is V2.
 * Missing pools remain null, never fabricated as zero.
 */
export function groupPairsByVenue(pairs, tokens) {
  const byAddress = new Map(tokens.map((t) => [String(t.address).toLowerCase(), t]));
  const best = new Map();
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    if (String(pair?.chainId || "").toLowerCase() !== "base") continue;
    const venueId = venueIdForPair(pair);
    if (!venueId) continue;
    const baseAddress = String(pair?.baseToken?.address || "").toLowerCase();
    const quoteAddress = String(pair?.quoteToken?.address || "").toLowerCase();
    const baseToken = byAddress.get(baseAddress);
    const quoteToken = byAddress.get(quoteAddress);
    const token = baseToken || quoteToken;
    if (!token) continue;

    let priceUsd = num(pair?.priceUsd);
    if (!baseToken && quoteToken) {
      const basePriceUsd = num(pair?.priceUsd);
      const basePerQuote = num(pair?.priceNative);
      priceUsd = basePriceUsd != null && basePriceUsd > 0 && basePerQuote != null && basePerQuote > 0
        ? basePriceUsd / basePerQuote
        : null;
    }
    if (!(priceUsd > 0)) continue;

    const liquidityUsd = num(pair?.liquidity?.usd);
    const key = `${venueId}|${String(token.address).toLowerCase()}`;
    const prev = best.get(key);
    if (prev && prev.liquidityUsd != null && (liquidityUsd == null || liquidityUsd <= prev.liquidityUsd)) continue;
    best.set(key, {
      address: token.address,
      symbol: token.symbol,
      priceUsd,
      pairAddress: String(pair?.pairAddress || ""),
      liquidityUsd,
      volume24h: num(pair?.volume?.h24),
      pairOrientation: baseToken ? "base" : "quote",
      quoteSymbol: String(pair?.quoteToken?.symbol || ""),
      labels: Array.isArray(pair?.labels) ? pair.labels : []
    });
  }
  const venues = {};
  for (const venue of PRICE_VENUES) {
    venues[venue.id] = tokens.map((token) => {
      const row = best.get(`${venue.id}|${String(token.address).toLowerCase()}`);
      return row || { address: token.address, symbol: token.symbol, priceUsd: null, pairAddress: "", liquidityUsd: null, volume24h: null, pairOrientation: null, quoteSymbol: null, labels: [] };
    });
  }
  return venues;
}

/** Assemble the /api/prices payload from the two upstream responses. */
export function buildPricePayload({ trending, pairs, updatedAt = new Date().toISOString() }) {
  const tokens = Array.isArray(trending) ? trending : [];
  return {
    updatedAt,
    tokens,
    venues: groupPairsByVenue(pairs, tokens),
  };
}

async function fetchJson(url, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

let cache = { at: 0, payload: null };

/** Test-only reset for the module-level cache. */
export function __resetPriceCache() {
  cache = { at: 0, payload: null };
}

/**
 * Fetch the live price payload, cached for PRICE_CACHE_TTL_MS.
 * Never throws: an upstream failure falls back (trending -> the
 * major-token list; pairs -> empty, so venue rows show "—") and a
 * stale cached payload is served when one exists.
 */
export async function fetchLivePrices({ fetchImpl = fetch, nowMs = Date.now() } = {}) {
  if (cache.payload && nowMs - cache.at < PRICE_CACHE_TTL_MS) {
    return { ...cache.payload, cached: true };
  }
  let tokens = null;
  try {
    const trending = await fetchJson(
      "https://api.geckoterminal.com/api/v2/networks/base/trending_pools?include=base_token,quote_token,dex",
      fetchImpl
    );
    tokens = parseTrendingTokens(trending);
  } catch {
    tokens = null;
  }
  // Production board: always the fixed popular Base set so every DEX
  // table shows the same ~10 tokens. Trending is attached as metadata only.
  const boardTokens = FALLBACK_TOKENS.map((t) => ({ ...t, priceUsd: null, change24h: null, volume24h: null, topVenue: null }));
  if (tokens && tokens.length) {
    const byAddr = new Map(tokens.map((t) => [String(t.address || "").toLowerCase(), t]));
    for (const row of boardTokens) {
      const hit = byAddr.get(String(row.address).toLowerCase());
      if (hit) {
        row.change24h = hit.change24h ?? null;
        row.volume24h = hit.volume24h ?? null;
        row.topVenue = hit.topVenue ?? null;
        if (hit.priceUsd != null) row.priceUsd = hit.priceUsd;
      }
    }
  }
  tokens = boardTokens;
  let pairs = [];
  try {
    const addresses = tokens.map((t) => t.address).join(",");
    const data = await fetchJson(`https://api.dexscreener.com/latest/dex/tokens/${addresses}`, fetchImpl);
    pairs = Array.isArray(data?.pairs) ? data.pairs : [];
  } catch {
    pairs = [];
  }
  const payload = buildPricePayload({ trending: tokens, pairs, updatedAt: new Date(nowMs).toISOString() });
  cache = { at: nowMs, payload };
  return { ...payload, cached: false };
}
