// DEX venue quote adapters (Phase 2).
//
// Every address here is verified against current official Base
// deployments AND on-chain (getCode, factory()/WETH9(), live eth_call
// quotes at block ~63,667,700 on 2026-11-29). Sources per address:
// docs/DEX-VENUES.md. Never add an address from memory — verify it
// first and record the source there.
//
// Quoting only: these adapters call quoters (eth_call, no transactions,
// no signing). Execution routing is a Phase 6 concern; a venue must
// have a verified router before anything may route a trade through it.
// A previously quotes-only venue was removed from this strategy
// entirely on 2026-11-29 (operator decision) — it does not quote here
// and has no venue entry.
//
// Common interface: quoteVenue(venue, provider, tokenIn, tokenOut,
// amountIn) -> quote record, or null when the venue cannot quote
// (no pool, reverted quoter, zero output). A null is never a zero —
// callers must treat it as "no quote", never as a price of 0.
import { Contract } from "ethers";

// --- Tokens (verified: docs/DEX-VENUES.md) --------------------------
export const TOKENS = Object.freeze({
  WETH: Object.freeze({
    symbol: "WETH",
    address: "0x4200000000000000000000000000000000000006",
    decimals: 18
  }),
  USDC: Object.freeze({
    symbol: "USDC",
    address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    decimals: 6
  }),
  USDbC: Object.freeze({
    symbol: "USDbC",
    address: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA",
    decimals: 6
  })
});

export function tokenByAddress(address) {
  const lower = String(address || "").toLowerCase();
  return Object.values(TOKENS).find((t) => t.address.toLowerCase() === lower) || null;
}

// --- Venue table ------------------------------------------------------
// kind:
//   "cl-quoter"   — concentrated-liquidity quoter, path-based
//                   quoteExactInput. `pathSegments` are fee tiers
//                   (Uniswap/Pancake) or tick spacings
//                   (Aerodrome Slipstream — NOT fees).
//   "v2-router"   — constant-product router, getAmountsOut with a
//                   per-hop { from, to, stable, factory } route.
//   "curve-pool"  — per-pool get_dy pricing; no venue quoter. Pools
//                   are allowlisted individually; an empty allowlist
//                   means the venue contributes no quotes.
// status: "quoting" (live) or "excluded" (verified but not quotable
// for the current pairs — see docs/DEX-VENUES.md).
export const VENUES = Object.freeze([
  Object.freeze({
    id: "uniswap_v3",
    label: "Uniswap V3",
    kind: "cl-quoter",
    status: "quoting",
    quoter: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
    factory: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
    router: "0x2626664c2603336E57B271c5C0b26F421741e481",
    pathKind: "fee",
    pathSegments: [100, 500, 3000, 10000]
  }),
  Object.freeze({
    id: "pancakeswap_v3",
    label: "PancakeSwap V3",
    kind: "cl-quoter",
    status: "quoting",
    quoter: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
    factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865",
    // SmartRouter (code present). Its exactInputSingle struct differs
    // from Uniswap's SwapRouter — Phase 6 must use the SmartRouter
    // struct for this address.
    router: "0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86",
    pathKind: "fee",
    pathSegments: [100, 500, 2500, 10000]
  }),
  Object.freeze({
    id: "aerodrome_slipstream",
    label: "Aerodrome Slipstream",
    kind: "cl-quoter",
    status: "quoting",
    quoter: "0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0",
    factory: "0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A",
    router: "0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5",
    // Slipstream paths carry TICK SPACING, not fee. A fee-encoded
    // path reverts. Verified live: tickSpacing 1 quotes WETH/USDC.
    pathKind: "tickSpacing",
    pathSegments: [1, 10, 60, 200]
  }),
  Object.freeze({
    id: "aerodrome_v2",
    label: "Aerodrome V2",
    kind: "v2-router",
    status: "quoting",
    quoter: null,
    factory: "0x420DD381b31aEf6683db6B902084cB0FFECe40Da",
    router: "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43",
    // Both pool types are quoted; the better one wins per direction.
    stableFlags: [false, true]
  }),
  Object.freeze({
    id: "curve",
    label: "Curve",
    kind: "curve-pool",
    status: "excluded",
    quoter: null,
    factory: "0x6A8cbed756804B16E05E741eDaBd5cB544AE21bf",
    router: null,
    // Per-pool allowlist. EMPTY: the only Base Curve pools touching
    // the allowlisted pairs are effectively empty (USDC/USDbC pool
    // TVL ~$2; see docs/DEX-VENUES.md). Add a pool here only after
    // verifying its address, type, coins, decimals and real liquidity.
    pools: Object.freeze([])
  })
]);

export function getVenue(id) {
  return VENUES.find((v) => v.id === id) || null;
}

export function listQuotingVenues() {
  return VENUES.filter((v) => v.status === "quoting");
}

// --- ABIs (minimal fragments actually used) ---------------------------
export const CL_QUOTER_ABI = Object.freeze([
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
  "function factory() view returns (address)",
  "function WETH9() view returns (address)"
]);

export const CL_FACTORY_ABI = Object.freeze([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)"
]);

export const CL_FACTORY_TICK_ABI = Object.freeze([
  "function getPool(address tokenA, address tokenB, int24 tickSpacing) view returns (address)"
]);

export const V2_ROUTER_ABI = Object.freeze([
  "function getAmountsOut(uint256 amountIn, tuple(address from, address to, bool stable, address factory)[] routes) view returns (uint256[] amounts)"
]);

export const V2_FACTORY_ABI = Object.freeze([
  "function getPool(address tokenA, address tokenB, bool stable) view returns (address)"
]);

export const CURVE_POOL_ABI = Object.freeze([
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
  "function coins(uint256 i) view returns (address)",
  "function fee() view returns (uint256)",
  "function balances(uint256 i) view returns (uint256)"
]);

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function defaultMakeContract(address, abi, provider) {
  return new Contract(address, abi, provider);
}

/**
 * Encode a concentrated-liquidity quoter path:
 * token0 | segment | token1 (| segment | token2 ...), where each
 * segment is a 3-byte big-endian integer (fee in hundredths of a bp
 * for Uniswap/Pancake, tick spacing for Slipstream).
 */
export function encodeClPath(tokens, segments) {
  if (!Array.isArray(tokens) || tokens.length < 2) throw new Error("encodeClPath needs at least two tokens");
  if (!Array.isArray(segments) || segments.length !== tokens.length - 1) throw new Error("encodeClPath needs one segment per hop");
  let path = "0x" + String(tokens[0]).slice(2).toLowerCase();
  for (let i = 0; i < segments.length; i++) {
    const segment = Number(segments[i]);
    if (!Number.isSafeInteger(segment) || segment < 0 || segment > 0xffffff) throw new Error(`Invalid path segment: ${segments[i]}`);
    path += segment.toString(16).padStart(6, "0");
    path += String(tokens[i + 1]).slice(2).toLowerCase();
  }
  return path;
}

function toBigInt(value) {
  if (typeof value === "bigint") return value;
  return BigInt(String(value));
}

/**
 * Quote one concentrated-liquidity venue across all its path segments
 * (fee tiers / tick spacings). Returns the best quote or null when no
 * segment quotes (no pool, quoter revert, zero output). A reverted
 * segment is skipped, never treated as a zero quote.
 */
export async function quoteClVenue(venue, provider, tokenIn, tokenOut, amountIn, deps = {}) {
  const makeContract = deps.makeContract || defaultMakeContract;
  const quoter = makeContract(venue.quoter, CL_QUOTER_ABI, provider);
  const amount = toBigInt(amountIn);
  if (amount <= 0n) return null;
  let best = null;
  for (const segment of venue.pathSegments) {
    const path = encodeClPath([tokenIn, tokenOut], [segment]);
    let response;
    try {
      response = await quoter.quoteExactInput.staticCall(path, amount, { gasLimit: 2500000 });
    } catch {
      continue; // No pool at this tier/spacing, or quoter unavailable.
    }
    let amountOut;
    let gasEstimate = null;
    try {
      amountOut = toBigInt(response[0]);
      gasEstimate = response[3] !== undefined && response[3] !== null ? toBigInt(response[3]) : null;
    } catch {
      continue;
    }
    if (amountOut <= 0n) continue;
    if (!best || amountOut > best.amountOut) {
      best = {
        venueId: venue.id,
        venueLabel: venue.label,
        quoter: venue.quoter,
        tokenIn: String(tokenIn),
        tokenOut: String(tokenOut),
        amountIn: amount,
        amountOut,
        gasEstimate,
        path,
        segment,
        segmentKind: venue.pathKind
      };
    }
  }
  return best;
}

/**
 * Quote one Aerodrome V2 (constant-product) venue across its stable /
 * volatile pools. Returns the best quote or null. The pool address is
 * resolved from the factory so the quote carries its evidence.
 */
export async function quoteV2Venue(venue, provider, tokenIn, tokenOut, amountIn, deps = {}) {
  const makeContract = deps.makeContract || defaultMakeContract;
  const router = makeContract(venue.router, V2_ROUTER_ABI, provider);
  const factory = makeContract(venue.factory, V2_FACTORY_ABI, provider);
  const amount = toBigInt(amountIn);
  if (amount <= 0n) return null;
  let best = null;
  for (const stable of venue.stableFlags || [false, true]) {
    let pool = null;
    try {
      pool = await factory.getPool(tokenIn, tokenOut, stable);
    } catch {
      pool = null;
    }
    if (!pool || String(pool).toLowerCase() === ZERO_ADDRESS) continue;
    let amounts;
    try {
      amounts = await router.getAmountsOut.staticCall(amount, [[tokenIn, tokenOut, stable, venue.factory]]);
    } catch {
      continue;
    }
    let amountOut;
    try {
      amountOut = toBigInt(amounts[amounts.length - 1]);
    } catch {
      continue;
    }
    if (amountOut <= 0n) continue;
    if (!best || amountOut > best.amountOut) {
      best = {
        venueId: venue.id,
        venueLabel: venue.label,
        router: venue.router,
        pool: String(pool),
        stable,
        tokenIn: String(tokenIn),
        tokenOut: String(tokenOut),
        amountIn: amount,
        amountOut,
        gasEstimate: null,
        path: null,
        segment: null,
        segmentKind: "v2-stable-flag"
      };
    }
  }
  return best;
}

/**
 * Quote one Curve stableswap-ng pool (pool-scoped pricing — never
 * venue-global). Resolves the coin indices from the pool's own
 * `coins()` getter. Returns null when the pool does not hold both
 * tokens or the quote fails / is zero.
 */
export async function quoteCurvePool(pool, provider, tokenIn, tokenOut, amountIn, deps = {}) {
  const makeContract = deps.makeContract || defaultMakeContract;
  const contract = makeContract(pool.address, CURVE_POOL_ABI, provider);
  const amount = toBigInt(amountIn);
  if (amount <= 0n) return null;
  const inLower = String(tokenIn).toLowerCase();
  const outLower = String(tokenOut).toLowerCase();
  let i = -1;
  let j = -1;
  for (let idx = 0; idx < 8; idx++) {
    let coin;
    try {
      coin = await contract.coins(idx);
    } catch {
      break;
    }
    const lower = String(coin || "").toLowerCase();
    if (lower === inLower) i = idx;
    if (lower === outLower) j = idx;
    if (lower === ZERO_ADDRESS) break;
  }
  if (i < 0 || j < 0 || i === j) return null;
  let amountOut;
  try {
    amountOut = toBigInt(await contract.get_dy(i, j, amount));
  } catch {
    return null;
  }
  if (amountOut <= 0n) return null;
  let fee = null;
  try { fee = toBigInt(await contract.fee()); } catch { fee = null; }
  return {
    venueId: "curve",
    venueLabel: "Curve",
    pool: String(pool.address),
    poolName: String(pool.name || ""),
    poolType: String(pool.type || "stableswap-ng"),
    tokenIn: String(tokenIn),
    tokenOut: String(tokenOut),
    amountIn: amount,
    amountOut,
    gasEstimate: null,
    path: null,
    segment: null,
    segmentKind: "curve-get_dy",
    curveFee: fee
  };
}

/**
 * Quote one venue (any kind) for an exact input amount. Returns a
 * quote record or null. Never throws for a venue-level failure — a
 * venue that cannot quote returns null so the caller can skip it.
 * Throws only on programmer errors (unknown venue kind, bad amount).
 */
export async function quoteVenue(venue, provider, tokenIn, tokenOut, amountIn, deps = {}) {
  if (!venue || typeof venue !== "object") throw new Error("quoteVenue requires a venue descriptor");
  const amount = toBigInt(amountIn);
  if (amount <= 0n) throw new Error("quoteVenue requires a positive amountIn");
  if (venue.kind === "cl-quoter") return quoteClVenue(venue, provider, tokenIn, tokenOut, amount, deps);
  if (venue.kind === "v2-router") return quoteV2Venue(venue, provider, tokenIn, tokenOut, amount, deps);
  if (venue.kind === "curve-pool") {
    let best = null;
    for (const pool of venue.pools || []) {
      const quote = await quoteCurvePool(pool, provider, tokenIn, tokenOut, amount, deps);
      if (quote && (!best || quote.amountOut > best.amountOut)) best = quote;
    }
    return best;
  }
  throw new Error(`Unknown venue kind: ${venue.kind}`);
}

/**
 * Best quote for one direction across ALL quoting venues. Returns
 * { best, quotes, failures }: `best` is the winning quote (or null),
 * `quotes` every successful quote, `failures` per-venue reasons for
 * venues that returned no quote. A venue failing never stops the
 * others (failure isolation).
 */
export async function bestQuoteAcrossVenues(provider, tokenIn, tokenOut, amountIn, deps = {}) {
  const venues = deps.venues || listQuotingVenues();
  const quotes = [];
  const failures = [];
  for (const venue of venues) {
    let quote = null;
    try {
      quote = await quoteVenue(venue, provider, tokenIn, tokenOut, amountIn, deps);
    } catch (error) {
      failures.push({ venueId: venue.id, reason: String(error?.message || error).slice(0, 200) });
      continue;
    }
    if (quote) quotes.push(quote);
    else failures.push({ venueId: venue.id, reason: "no_quote" });
  }
  quotes.sort((a, b) => (b.amountOut > a.amountOut ? 1 : b.amountOut < a.amountOut ? -1 : 0));
  return { best: quotes[0] || null, quotes, failures };
}

// --- Liveness -------------------------------------------------------------
// Addresses that must have code for a venue to quote. Mirrors the
// existing Uniswap router/quoter getCode check in scanner/index.mjs.
export function venueLivenessAddresses(venue) {
  const out = [];
  if (venue.quoter) out.push({ role: "quoter", address: venue.quoter });
  if (venue.factory) out.push({ role: "factory", address: venue.factory });
  if (venue.router) out.push({ role: "router", address: venue.router });
  for (const pool of venue.pools || []) out.push({ role: "pool", address: pool.address });
  return out;
}

/**
 * getCode-check every quoting-critical address for every venue.
 * Returns { ok, venues: { [venueId]: { ok, checked, missing } } }.
 * A venue with any missing address must be skipped that cycle.
 */
export async function verifyVenueDeployments(provider, deps = {}) {
  const getCode = deps.getCode || ((address) => provider.getCode(address));
  const result = { ok: true, venues: {} };
  for (const venue of VENUES) {
    const checked = [];
    const missing = [];
    for (const entry of venueLivenessAddresses(venue)) {
      let code;
      try {
        code = await getCode(entry.address);
      } catch (error) {
        missing.push({ ...entry, reason: String(error?.message || error).slice(0, 120) });
        continue;
      }
      const hasCode = typeof code === "string" && code !== "0x" && code.length > 2;
      checked.push({ ...entry, hasCode, codeLength: typeof code === "string" ? code.length : 0 });
      if (!hasCode) missing.push({ ...entry, reason: "no_code" });
    }
    const ok = missing.length === 0;
    if (!ok) result.ok = false;
    result.venues[venue.id] = { ok, checked, missing };
  }
  return result;
}
