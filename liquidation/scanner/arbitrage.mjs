// DEX arbitrage discovery engine (Phase 2).
//
// Real blockchain data only: every price comes from a live quoter
// eth_call (scanner/venues.mjs). No fabricated prices, no static
// example opportunities, no AI-generated guesses.
//
// Round trip: flash-borrow tokenIn (Aave, 5 bps premium) -> swap
// tokenIn -> tokenOut on the best venue (leg 1) -> swap tokenOut ->
// tokenIn on the best DIFFERENT venue (leg 2) -> repay + premium
// atomically. Both directions of every allowlisted pair are evaluated,
// at multiple input sizes. Gross spread is NEVER reported as net
// profit: net = gross (already net of pool fees inside the quotes)
//   - estimated gas (from live fee data)
//   - flash-loan premium (5 bps, same as the liquidation path)
//   - slippage allowance (policy maxSlippageBps)
//   - other execution costs (0 today; the executor contract lands in
//     Phase 6, so there is no executor fee to model yet)
//
// Simulation (Phase 2 honesty note): the arb executor contract lands
// in Phase 6, so there is no executor to static-call yet. What IS
// simulated here: both legs are re-quoted fresh at a later block and
// the round trip must still clear the policy floors at the new
// quotes — a pair of attractive independent quotes is NOT proof the
// round trip executes profitably, and this re-quote is recorded as
// the simulation, with its block and result, on every candidate.
// The full atomic simulation against the executor path is Phase 6
// work (`simulateArbExecutorCall` below, targeting
// contracts/src/DexArbitrageExecutor.sol via eth_call) — it is
// SKIPPED, never claimed, until the executor is deployed (Phase 13).
// It never broadcasts and never signs: it is a read-only eth_call.
//
// Failure isolation: one venue failing, one pair failing, or the
// whole discovery failing never throws into the Aave scan loop —
// discoverArbitrage always returns a result object (status "ok" /
// "error") and the caller decides what to do with it.
import { formatUnits, Interface } from "ethers";
import {
  TOKENS,
  getVenue,
  listQuotingVenues,
  bestQuoteAcrossVenues,
  verifyVenueDeployments
} from "./venues.mjs";

export const FLASHLOAN_PREMIUM_BPS = 5n; // Aave FLASHLOAN_PREMIUM_TOTAL
export const FLASHLOAN_PREMIUM_TOTAL_BPS = 5n;

// --- Config (allowlist lives here + env, never hardcoded in logic) ---
// Open mode (operator decision, 2026-11-29): ARB_ALLOW_ANY_PAIR=true
// replaces the pair allowlist with every pair of two different
// verified tokens in TOKENS (currently WETH/USDC, WETH/USDbC and
// USDC/USDbC). The token set itself stays fixed — a new token is an
// operator/code action (verify address + decimals, add to TOKENS and
// the Worker's ARB_TOKEN_ADDRESSES, approve it on-chain, set its
// loan cap, register its routes), never an agent choice. All other
// checks (per-leg minOut, deadline, per-token loan caps, min net
// profit, different-router legs, risk limits) are unchanged.
export const DEFAULT_ARB_CONFIG = Object.freeze({
  pairs: Object.freeze([
    Object.freeze({ tokenA: "WETH", tokenB: "USDC" }),
    Object.freeze({ tokenA: "WETH", tokenB: "USDbC" })
  ]),
  allowAnyPair: false,
  tradeSizesUsd: Object.freeze([250, 500, 1000, 2500]),
  maxTradeUsd: 5000,
  minGrossProfitUsd: 0.01,
  minNetProfitUsd: 0.01,
  maxSlippageBps: 50,
  maxQuoteAgeBlocks: 1,
  maxPairsPerCycle: 5,
  quoteTimeoutMs: 3000,
  // Executor gas overhead estimate (flash-loan + 2 swaps + repay)
  // on top of the quoters' per-leg gas estimates. An estimate, not
  // a measured executor cost — the executor lands in Phase 6.
  executorGasOverhead: 250000n,
  maxAggregateFeeEth: 0.00012
});

/**
 * Parse an env pair allowlist ("WETH/USDC,WETH/USDbC"). Unknown
 * tokens are rejected, never silently skipped into a default.
 */
export function parseArbPairs(value) {
  const text = String(value || "").trim();
  if (!text) return [...DEFAULT_ARB_CONFIG.pairs];
  const pairs = [];
  for (const part of text.split(",")) {
    const [a, b] = part.trim().split("/").map((s) => s.trim());
    if (!TOKENS[a] || !TOKENS[b] || a === b) throw new Error(`Invalid arbitrage pair: "${part.trim()}"`);
    pairs.push({ tokenA: a, tokenB: b });
  }
  if (!pairs.length) throw new Error("Arbitrage pair allowlist is empty");
  return pairs;
}

/**
 * Every unordered pair of two different verified tokens, in TOKENS
 * order. The open-mode pair set: with the current three tokens this
 * is WETH/USDC, WETH/USDbC, USDC/USDbC (both directions of each are
 * evaluated by discoverPair).
 */
export function allArbPairs() {
  const symbols = Object.keys(TOKENS);
  const pairs = [];
  for (let i = 0; i < symbols.length; i++) {
    for (let j = i + 1; j < symbols.length; j++) {
      pairs.push({ tokenA: symbols[i], tokenB: symbols[j] });
    }
  }
  return pairs;
}

export function arbConfigFromEnv(env = {}) {
  const config = { ...DEFAULT_ARB_CONFIG };
  // Open mode is an explicit opt-in only (exact string "true"). It
  // wins over ARB_PAIRS: when it is on, the pair list is every pair
  // of verified tokens, not the env list.
  if (String(env.ARB_ALLOW_ANY_PAIR || "").toLowerCase() === "true") {
    config.allowAnyPair = true;
    config.pairs = allArbPairs();
  } else if (env.ARB_PAIRS) config.pairs = parseArbPairs(env.ARB_PAIRS);
  if (env.ARB_TRADE_SIZES_USD) {
    const sizes = String(env.ARB_TRADE_SIZES_USD).split(",").map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
    if (!sizes.length) throw new Error("ARB_TRADE_SIZES_USD has no valid sizes");
    config.tradeSizesUsd = sizes;
  }
  if (env.ARB_MAX_TRADE_USD) config.maxTradeUsd = Number(env.ARB_MAX_TRADE_USD);
  return config;
}

// --- Pure math (no RPC; unit-tested directly) -------------------------

/** Aave flash-loan premium: amount * 5 / 10000, integer wei. */
export function flashloanPremium(amountWei) {
  const amount = BigInt(amountWei);
  if (amount < 0n) throw new Error("flashloanPremium requires a non-negative amount");
  return (amount * FLASHLOAN_PREMIUM_BPS) / 10000n;
}

/** Minimum repay for a flash loan: borrowed amount + premium. */
export function minFlashloanRepay(amountWei) {
  const amount = BigInt(amountWei);
  return amount + flashloanPremium(amount);
}

/** Convert a token amount (wei) to USD at a USD price per whole token. */
export function toUsd(amountWei, decimals, priceUsd) {
  const price = Number(priceUsd);
  if (!Number.isFinite(price) || price < 0) throw new Error("toUsd requires a finite non-negative price");
  return Number(formatUnits(BigInt(amountWei), Number(decimals))) * price;
}

/**
 * USD price of tokenIn implied by a leg-1 quote into a USD stablecoin
 * (USDC/USDbC, both ~$1). Returns null when the quote cannot imply a
 * price (wrong tokens, zero amounts). Never falls back to a guessed
 * or external price — a null price aborts that direction.
 */
export function priceFromQuote(quote) {
  if (!quote || !quote.amountIn || !quote.amountOut) return null;
  const tokenIn = TOKENS[Object.keys(TOKENS).find((k) => TOKENS[k].address.toLowerCase() === String(quote.tokenIn).toLowerCase())];
  const tokenOut = TOKENS[Object.keys(TOKENS).find((k) => TOKENS[k].address.toLowerCase() === String(quote.tokenOut).toLowerCase())];
  if (!tokenIn || !tokenOut) return null;
  if (tokenOut.symbol !== "USDC" && tokenOut.symbol !== "USDbC") return null;
  const amountIn = Number(formatUnits(BigInt(quote.amountIn), tokenIn.decimals));
  const amountOut = Number(formatUnits(BigInt(quote.amountOut), tokenOut.decimals));
  if (!(amountIn > 0) || !(amountOut > 0)) return null;
  return amountOut / amountIn;
}

/** Quote freshness: observed at quoteBlock, still valid at latestBlock. */
export function isQuoteFresh(quoteBlock, latestBlock, maxAgeBlocks = DEFAULT_ARB_CONFIG.maxQuoteAgeBlocks) {
  const q = Number(quoteBlock);
  const latest = Number(latestBlock);
  if (!Number.isSafeInteger(q) || !Number.isSafeInteger(latest)) return false;
  if (q > latest) return false;
  return latest - q <= Number(maxAgeBlocks);
}

/**
 * Evaluate one round trip from two executed quotes. Pure function.
 * `leg1`/`leg2` are venue quote records; `gasPriceWei` is live fee
 * data; `ethPriceUsd` prices gas; `tokenInPriceUsd` prices tokenIn.
 * Returns the full cost breakdown — gross, DEX fees (estimated from
 * the winning fee tier where the venue reports one; otherwise null
 * with a note — pool fees are already inside the quotes, so the
 * estimate is informational and is NEVER subtracted twice), gas,
 * flash-loan premium, slippage allowance, net, and eligibility.
 */
export function evaluateRoundTrip(input) {
  const {
    pair,
    direction,
    tokenIn,
    tokenOut,
    tokenInAddress,
    tokenOutAddress,
    amountIn,
    amountInUsd,
    leg1,
    leg2,
    gasPriceWei,
    ethPriceUsd,
    tokenInPriceUsd,
    slippageBps = DEFAULT_ARB_CONFIG.maxSlippageBps,
    policy = DEFAULT_ARB_CONFIG,
    quoteBlock,
    observedAt
  } = input || {};
  if (!leg1 || !leg2) throw new Error("evaluateRoundTrip requires both legs");
  if (String(leg1.venueId) === String(leg2.venueId)) throw new Error("evaluateRoundTrip requires two different venues");
  const inAmount = BigInt(amountIn);
  const leg1Out = BigInt(leg1.amountOut);
  const leg2Out = BigInt(leg2.amountOut);
  if (inAmount <= 0n || leg1Out <= 0n || leg2Out <= 0n) throw new Error("evaluateRoundTrip requires positive amounts");

  const tokenInMeta = TOKENS[tokenIn];
  const tokenOutMeta = TOKENS[tokenOut];
  if (!tokenInMeta || !tokenOutMeta) throw new Error("evaluateRoundTrip requires allowlisted tokens");

  // Gross: what the round trip returns in tokenIn, minus what went in.
  // Pool fees are already inside the quoter outputs, so gross is net
  // of DEX pool fees by construction. It can be negative (a losing
  // round trip) — the sign is preserved, never clamped to zero.
  const grossTokenIn = leg2Out - inAmount;
  const grossUsdSigned = Number(formatUnits(grossTokenIn, tokenInMeta.decimals)) * Number(tokenInPriceUsd);

  // Estimated DEX fee component (informational only — already in gross).
  let estimatedDexFeeUsd = null;
  let dexFeeNote = "DEX pool fees are embedded in quoter outputs; venue does not report a fee tier for this leg.";
  const feeBpsOf = (leg) => (leg.segmentKind === "fee" && Number.isFinite(Number(leg.segment)) ? Number(leg.segment) / 100 : null);
  const leg1FeeBps = feeBpsOf(leg1);
  const leg2FeeBps = feeBpsOf(leg2);
  if (leg1FeeBps !== null || leg2FeeBps !== null) {
    const leg1OutUsd = toUsd(leg1Out, tokenOutMeta.decimals, 1);
    const leg1Fee = leg1FeeBps !== null ? (Number(amountInUsd) * leg1FeeBps) / 10000 : 0;
    const leg2Fee = leg2FeeBps !== null ? (leg1OutUsd * leg2FeeBps) / 10000 : 0;
    estimatedDexFeeUsd = leg1Fee + leg2Fee;
    dexFeeNote = "Estimated from the winning fee tiers; already included in gross profit, not subtracted again.";
  }

  // Gas: quoter estimates + executor overhead, at live gas price.
  const leg1Gas = leg1.gasEstimate !== null && leg1.gasEstimate !== undefined ? BigInt(leg1.gasEstimate) : 0n;
  const leg2Gas = leg2.gasEstimate !== null && leg2.gasEstimate !== undefined ? BigInt(leg2.gasEstimate) : 0n;
  const totalGas = leg1Gas + leg2Gas + BigInt(policy.executorGasOverhead ?? DEFAULT_ARB_CONFIG.executorGasOverhead);
  const gasWei = totalGas * BigInt(gasPriceWei);
  const gasEth = Number(formatUnits(gasWei, 18));
  const gasUsd = gasEth * Number(ethPriceUsd);

  // Flash loan: borrow amountIn, repay amountIn + 5 bps premium.
  const premiumWei = flashloanPremium(inAmount);
  const premiumUsd = toUsd(premiumWei, tokenInMeta.decimals, tokenInPriceUsd);
  const minRepayWei = inAmount + premiumWei;

  // Slippage allowance on the input notional.
  const slippageAllowanceUsd = (Number(amountInUsd) * Number(slippageBps)) / 10000;

  const otherCostsUsd = 0;
  const netProfitUsd = grossUsdSigned - gasUsd - premiumUsd - slippageAllowanceUsd - otherCostsUsd;

  const reasons = [];
  if (!(grossUsdSigned >= Number(policy.minGrossProfitUsd))) reasons.push("gross_profit_below_floor");
  if (!(netProfitUsd >= Number(policy.minNetProfitUsd))) reasons.push("net_profit_below_floor");
  if (gasEth > Number(policy.maxAggregateFeeEth)) reasons.push("gas_above_aggregate_fee_cap");
  if (Number(amountInUsd) > Number(policy.maxTradeUsd)) reasons.push("trade_above_max_trade_usd");
  if (Number(slippageBps) > Number(policy.maxSlippageBps)) reasons.push("slippage_above_cap");

  return {
    pair,
    direction,
    tokenIn,
    tokenOut,
    tokenInAddress: tokenInAddress || TOKENS[tokenIn]?.address || null,
    tokenOutAddress: tokenOutAddress || TOKENS[tokenOut]?.address || null,
    amountIn: inAmount.toString(),
    amountInUsd: Number(amountInUsd),
    leg1: serializeLeg(leg1),
    leg2: serializeLeg(leg2),
    grossProfitUsd: grossUsdSigned,
    grossTokenIn: grossTokenIn.toString(),
    estimatedDexFeeUsd,
    dexFeeNote,
    gasUsd,
    gasEth,
    gasUnits: totalGas.toString(),
    flashloanAmount: inAmount.toString(),
    flashloanPremiumWei: premiumWei.toString(),
    flashloanPremiumUsd: premiumUsd,
    minRepayWei: minRepayWei.toString(),
    slippageBps: Number(slippageBps),
    slippageAllowanceUsd,
    otherCostsUsd,
    netProfitUsd,
    eligible: reasons.length === 0,
    reasons,
    quoteBlock: Number(quoteBlock),
    observedAt: observedAt || new Date().toISOString()
  };
}

function serializeLeg(leg) {
  return {
    venueId: leg.venueId,
    venueLabel: leg.venueLabel,
    quoter: leg.quoter || null,
    router: leg.router || null,
    pool: leg.pool || null,
    stable: leg.stable ?? null,
    path: leg.path || null,
    segment: leg.segment ?? null,
    segmentKind: leg.segmentKind || null,
    tokenIn: String(leg.tokenIn),
    tokenOut: String(leg.tokenOut),
    amountIn: BigInt(leg.amountIn).toString(),
    amountOut: BigInt(leg.amountOut).toString(),
    gasEstimate: leg.gasEstimate !== null && leg.gasEstimate !== undefined ? BigInt(leg.gasEstimate).toString() : null
  };
}

/**
 * Policy check for a finished candidate (scanner side). Mirrors the
 * Worker-side validateArbitrageCandidate in src/domain/risk.js: same
 * floors, same staleness rule, same premium math. Returns
 * { eligible, reasons } and never throws.
 */
export function evaluateArbitrageCandidate(candidate, latestBlock, policy = DEFAULT_ARB_CONFIG) {
  const reasons = [];
  try {
    if (!candidate || typeof candidate !== "object") return { eligible: false, reasons: ["candidate_missing"] };
    if (String(candidate.strategyId || "") !== "dex_arbitrage") reasons.push("wrong_strategy_id");
    if (!Number.isFinite(Number(candidate.grossProfitUsd)) || Number(candidate.grossProfitUsd) < Number(policy.minGrossProfitUsd)) reasons.push("gross_profit_below_floor");
    if (!Number.isFinite(Number(candidate.netProfitUsd)) || Number(candidate.netProfitUsd) < Number(policy.minNetProfitUsd)) reasons.push("net_profit_below_floor");
    if (!Number.isFinite(Number(candidate.amountInUsd)) || Number(candidate.amountInUsd) <= 0) reasons.push("trade_amount_missing_or_not_positive");
    else if (Number(candidate.amountInUsd) > Number(policy.maxTradeUsd)) reasons.push("trade_above_max_trade_usd");
    if (Number(candidate.slippageBps) > Number(policy.maxSlippageBps)) reasons.push("slippage_above_cap");
    if (candidate.simulationStatus !== "passed") reasons.push("simulation_not_passed");
    const sourceBlock = Number(candidate.sourceBlock ?? candidate.quoteBlock);
    const latest = Number(latestBlock);
    if (!Number.isSafeInteger(sourceBlock) || sourceBlock < 1) reasons.push("source_block_invalid");
    else if (Number.isSafeInteger(latest) && (latest - sourceBlock > Number(policy.maxQuoteAgeBlocks ?? DEFAULT_ARB_CONFIG.maxQuoteAgeBlocks))) reasons.push("candidate_data_stale");
    else if (Number.isSafeInteger(latest) && sourceBlock > latest) reasons.push("candidate_from_future_block");
    // Flash-loan premium must be exactly amount * 5 / 10000 (±1 wei).
    try {
      const amount = BigInt(candidate.flashloanAmount ?? 0);
      const premium = BigInt(candidate.flashloanPremiumWei ?? candidate.premium ?? 0);
      if (amount <= 0n) reasons.push("flashloan_amount_missing_or_not_positive");
      const expected = (amount * FLASHLOAN_PREMIUM_BPS) / 10000n;
      const diff = premium >= expected ? premium - expected : expected - premium;
      if (diff > 1n) reasons.push("flashloan_premium_mismatch");
      const minRepay = BigInt(candidate.minRepayWei ?? candidate.minRepay ?? 0);
      if (minRepay !== amount + premium && minRepay !== amount + expected) reasons.push("flashloan_min_repay_mismatch");
    } catch {
      reasons.push("flashloan_amount_invalid");
    }
  } catch (error) {
    reasons.push(`candidate_check_error:${String(error?.message || error).slice(0, 80)}`);
  }
  return { eligible: reasons.length === 0, reasons };
}

/**
 * Re-quote simulation of a round trip: fresh quotes for both legs at
 * the current block. Passes only when the re-quoted round trip still
 * clears the policy floors. This is the Phase 2 simulation — it
 * proves the quotes still hold a moment later, not that an executor
 * transaction would succeed (no executor exists until Phase 6).
 */
export async function simulateRoundTrip(roundTrip, quoteBest, latestBlock, policy = DEFAULT_ARB_CONFIG) {
  const result = {
    method: "requote-both-legs",
    status: "failed",
    block: Number(latestBlock),
    passed: false,
    reasons: []
  };
  try {
    const inAddress = roundTrip.tokenInAddress || roundTrip.tokenIn;
    const outAddress = roundTrip.tokenOutAddress || roundTrip.tokenOut;
    const leg1 = await quoteBest(inAddress, outAddress, BigInt(roundTrip.amountIn));
    if (!leg1?.best) {
      result.reasons.push("simulation_leg1_no_quote");
      return result;
    }
    const leg2 = await quoteBest(outAddress, inAddress, BigInt(leg1.best.amountOut));
    if (!leg2?.best) {
      result.reasons.push("simulation_leg2_no_quote");
      return result;
    }
    if (String(leg1.best.venueId) === String(leg2.best.venueId)) {
      result.reasons.push("simulation_same_venue_both_legs");
      return result;
    }
    const reQuoted = evaluateRoundTrip({
      ...roundTrip,
      leg1: leg1.best,
      leg2: leg2.best,
      quoteBlock: Number(latestBlock)
    });
    result.reQuotedNetProfitUsd = reQuoted.netProfitUsd;
    result.reQuotedGrossProfitUsd = reQuoted.grossProfitUsd;
    if (!reQuoted.eligible) {
      result.reasons.push(...reQuoted.reasons.map((r) => `simulation_${r}`));
      return result;
    }
    result.status = "passed";
    result.passed = true;
    return result;
  } catch (error) {
    result.reasons.push(`simulation_error:${String(error?.message || error).slice(0, 120)}`);
    return result;
  }
}

// --- Executor simulation (Phase 6; simulation ONLY) -----------------
//
// The DexArbitrageExecutor (contracts/src/DexArbitrageExecutor.sol)
// is DEPLOYED at 0xd98c528da54284c47c5df4b23879c9516b1945aa on Base
// (CREATE tx 0x1fac9f2e2363d3819e46cd145d77d8a622eb222d7f9c54101ae2dbae694bedbd,
// block 63743447). These helpers target its `executeArbitrage`
// interface so the prepare flow can simulate the full atomic round
// trip (flash loan + both legs + repay) with a read-only eth_call.
// They NEVER broadcast and NEVER sign: `simulateArbExecutorCall`
// only ever calls `provider.call`. While the executor address is
// unconfigured (empty/zero) it returns status "skipped" with reason
// `executor_not_deployed` — never a pass. While no routes are
// registered on the executor, a live simulation reverts with
// "Route not approved" — the honest pre-registration signal.
//
// Router kinds must match the contract's RouterKind enum exactly:
//   1 = CL_NO_DEADLINE (Uniswap V3 SwapRouter02, PancakeSwap V3
//       SmartRouter — both take exactInput without a deadline field)
//   2 = CL_DEADLINE    (Aerodrome Slipstream SwapRouter — exactInput
//       WITH a deadline field; paths carry tickSpacing, not fee)
//   3 = AERO_V2        (Aerodrome V2 Router swapExactTokensForTokens)
// Curve has no liquid pool — it does not appear here, and a leg naming
// it throws.

export const DEX_ARBITRAGE_EXECUTOR_ADDRESS_PLACEHOLDER = "0x0000000000000000000000000000000000000000";

export function arbExecutorAddressFromEnv(env = {}) {
  const address = String(env.DEX_ARBITRAGE_EXECUTOR_ADDRESS || "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(address)) return null;
  if (address === DEX_ARBITRAGE_EXECUTOR_ADDRESS_PLACEHOLDER) return null;
  return address;
}

export const ARB_EXECUTOR_ROUTER_KINDS = Object.freeze({
  uniswap_v3: 1,
  pancakeswap_v3: 1,
  aerodrome_slipstream: 2,
  aerodrome_v2: 3
});

export const ARB_EXECUTOR_ABI = Object.freeze([
  "function executeArbitrage(address tokenIn, uint256 amount, (address router, uint8 kind, address tokenIn, address tokenOut, bytes path, bool stable, address factory, uint256 minOut) leg1, (address router, uint8 kind, address tokenIn, address tokenOut, bytes path, bool stable, address factory, uint256 minOut) leg2, uint256 minFinalOut, uint256 minProfit, uint256 deadline)"
]);

const arbExecutorInterface = new Interface(ARB_EXECUTOR_ABI);

/** Build one executor SwapLeg from a serialized quote leg. Throws on any venue without an executor router. */
export function buildArbExecutorLeg(leg, slippageBps = DEFAULT_ARB_CONFIG.maxSlippageBps) {
  if (!leg || typeof leg !== "object") throw new Error("buildArbExecutorLeg requires a quote leg");
  const kind = ARB_EXECUTOR_ROUTER_KINDS[String(leg.venueId || "")];
  if (kind === undefined) throw new Error(`Venue ${String(leg.venueId || "")} has no executor router (quotes only or excluded)`);
  const venue = getVenue(String(leg.venueId));
  const router = venue?.router || null;
  if (!router) throw new Error(`Venue ${String(leg.venueId || "")} has no executor router`);
  const amountOut = BigInt(leg.amountOut ?? 0);
  if (amountOut <= 0n) throw new Error("buildArbExecutorLeg requires a positive leg amountOut");
  const slippage = BigInt(slippageBps);
  if (slippage < 0n || slippage > 10000n) throw new Error("buildArbExecutorLeg requires slippageBps in [0, 10000]");
  const minOut = (amountOut * (10000n - slippage)) / 10000n;
  if (minOut <= 0n) throw new Error("buildArbExecutorLeg computed a zero minimum output");
  const tokenIn = String(leg.tokenIn);
  const tokenOut = String(leg.tokenOut);
  if (kind === 3) {
    return {
      router,
      kind,
      tokenIn,
      tokenOut,
      path: "0x",
      stable: leg.stable === true,
      factory: venue.factory,
      minOut
    };
  }
  if (!leg.path || String(leg.path).length < 10) throw new Error(`CL leg for venue ${String(leg.venueId)} is missing its encoded path`);
  return {
    router,
    kind,
    tokenIn,
    tokenOut,
    path: String(leg.path),
    stable: false,
    factory: "0x0000000000000000000000000000000000000000",
    minOut
  };
}

/**
 * Encode `executeArbitrage` calldata for a candidate's two legs.
 * Pure (no RPC): the prepare flow feeds this to
 * `simulateArbExecutorCall` (eth_call) and, after deployment, to the
 * Worker proposal. `minProfitWei` defaults to 1 wei — the simulation
 * floor; the policy profit floor is enforced by evaluateRoundTrip /
 * the Worker validator, not by this encoding. `deadline` defaults to
 * now + 60 s (unix seconds).
 */
export function buildArbExecutorCalldata(candidate, options = {}) {
  if (!candidate || typeof candidate !== "object") throw new Error("buildArbExecutorCalldata requires a candidate");
  const tokenIn = String(candidate.tokenInAddress || candidate.tokenIn || "");
  if (!/^0x[a-f0-9]{40}$/i.test(tokenIn)) throw new Error("buildArbExecutorCalldata requires a tokenIn address");
  const amount = BigInt(candidate.flashloanAmount ?? candidate.amountIn ?? 0);
  if (amount <= 0n) throw new Error("buildArbExecutorCalldata requires a positive flash-loan amount");
  const slippageBps = Number(candidate.slippageBps ?? DEFAULT_ARB_CONFIG.maxSlippageBps);
  const leg1 = buildArbExecutorLeg(candidate.leg1, slippageBps);
  const leg2 = buildArbExecutorLeg(candidate.leg2, slippageBps);
  if (leg1.router.toLowerCase() === leg2.router.toLowerCase()) throw new Error("buildArbExecutorCalldata requires two different routers");
  const minProfitWei = BigInt(options.minProfitWei ?? 1n);
  const deadline = Number(options.deadline ?? Math.floor(Date.now() / 1000) + 60);
  return arbExecutorInterface.encodeFunctionData("executeArbitrage", [
    tokenIn,
    amount,
    leg1,
    leg2,
    leg2.minOut,
    minProfitWei,
    deadline
  ]);
}

/**
 * Simulate the full atomic executor round trip with a read-only
 * eth_call. NEVER broadcasts, NEVER signs.
 * Returns { method: "executor-eth_call", status, passed, reasons }.
 * While the executor is undeployed (address null/zero) the result is
 * status "skipped", passed false, reason `executor_not_deployed` —
 * and the provider is never called.
 *
 * `from` MUST be the executor owner for a faithful simulation:
 * executeArbitrage is onlyOwner, so an eth_call without from reverts
 * with OwnableUnauthorizedAccount on a live node. Pass
 * options.from (the operator address) — the prepare flow supplies it
 * from the scanner env (OPERATOR_ADDRESS). A call without from is
 * still attempted (mock providers in tests rely on it) but the
 * result carries the note `simulation_from_missing` so the gap is
 * visible instead of silent.
 */
export async function simulateArbExecutorCall({ provider, candidate, executorAddress, options = {} } = {}) {
  const result = {
    method: "executor-eth_call",
    status: "skipped",
    passed: false,
    executorAddress: executorAddress || null,
    reasons: []
  };
  try {
    const address = String(executorAddress || "").toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(address) || address === DEX_ARBITRAGE_EXECUTOR_ADDRESS_PLACEHOLDER) {
      result.reasons.push("executor_not_deployed");
      result.note = "No deployed executor address is configured (DEX_ARBITRAGE_EXECUTOR_ADDRESS is empty or the zero address); atomic executor simulation waits for the address to be set.";
      return result;
    }
    if (!provider || typeof provider.call !== "function") {
      result.reasons.push("simulation_provider_missing");
      return result;
    }
    const data = buildArbExecutorCalldata(candidate, options);
    const from = typeof options.from === "string" && /^0x[a-fA-F0-9]{40}$/.test(options.from)
      ? options.from.toLowerCase()
      : null;
    if (!from) {
      // No owner supplied: the live node will run the call from the
      // zero address and executeArbitrage (onlyOwner) will revert.
      // Attempt it anyway — the revert reason is the honest signal —
      // but flag the gap so nobody mistakes it for a trade failure.
      result.note = "simulation_from_missing: no owner address supplied, so the live call runs from the zero address and onlyOwner reverts; pass options.from (OPERATOR_ADDRESS) for a faithful simulation.";
    }
    await provider.call({ to: address, data, ...(from ? { from } : {}) });
    result.status = "passed";
    result.passed = true;
    return result;
  } catch (error) {
    result.status = "failed";
    result.passed = false;
    result.reasons.push(`executor_simulation_reverted:${String(error?.message || error).slice(0, 200)}`);
    return result;
  }
}

// --- Live discovery -------------------------------------------------------

/**
 * Run one arbitrage discovery pass over the allowlisted pairs.
 *
 * deps (all optional; defaults hit the real venues):
 *   quoteBest(tokenIn, tokenOut, amountIn) -> { best, quotes, failures }
 *   getBlockNumber() -> block number
 *   getFeeData() -> { gasPrice } (wei bigint)
 *   verifyDeployments() -> liveness result (venues with missing code
 *     are skipped for this pass)
 *   venues -> venue list override
 *
 * Returns { status, block, candidates, rejected, venueFailures,
 * errors, observedAt, liveness }. Never throws: a failed pass returns
 * status "error" with zero candidates so the Aave loop can continue.
 */
export async function discoverArbitrage({ provider, config = {}, deps = {} } = {}) {
  const cfg = { ...DEFAULT_ARB_CONFIG, ...config };
  const observedAt = new Date().toISOString();
  const out = {
    status: "ok",
    strategyId: "dex_arbitrage",
    block: null,
    ethPriceUsd: null,
    candidates: [],
    rejected: 0,
    evaluated: 0,
    // Phase 8/9: per-cycle venue/route counts (what the desk asked
    // for — arbEvaluated alone is opportunities evaluated, not
    // venues/routes). venuesChecked = venues whose deployment was
    // verified live and whose quoter was queried this pass;
    // routesChecked = round-trip route evaluations attempted (one
    // (pair, direction, size) with both legs quoted and evaluated).
    venuesChecked: 0,
    routesChecked: 0,
    venueFailures: [],
    errors: [],
    observedAt,
    liveness: null
  };
  try {
    if (!provider && !deps.quoteBest) throw new Error("discoverArbitrage requires a provider or an injected quoteBest");
    const getBlockNumber = deps.getBlockNumber || (() => provider.getBlockNumber());
    const getFeeData = deps.getFeeData || (() => provider.getFeeData());
    const quoteBest = deps.quoteBest || ((tokenIn, tokenOut, amountIn) =>
      bestQuoteAcrossVenues(provider, tokenIn, tokenOut, amountIn, { venues: deps.venues || listQuotingVenues() }));
    const verifyDeployments = deps.verifyDeployments || (() => verifyVenueDeployments(provider));

    const block = Number(await getBlockNumber());
    out.block = block;
    const feeData = await getFeeData();
    const gasPriceWei = BigInt(feeData?.gasPrice ?? feeData?.maxFeePerGas ?? 0n);
    if (gasPriceWei <= 0n) throw new Error("no live gas price from fee data");

    out.liveness = await verifyDeployments();
    const liveVenueIds = new Set(
      (deps.venues || listQuotingVenues())
        .filter((v) => out.liveness?.venues?.[v.id]?.ok !== false)
        .map((v) => v.id)
    );
    const liveVenues = (deps.venues || listQuotingVenues()).filter((v) => liveVenueIds.has(v.id));
    if (!liveVenues.length) {
      out.status = "error";
      out.errors.push("no_live_venues");
      return out;
    }
    out.venuesChecked = liveVenueIds.size;
    // ETH price comes from ONE real quoter call (0.01 WETH -> USDC),
    // never from a guessed or external price. Without it, gas cannot
    // be priced in USD and no candidate can be evaluated honestly.
    let ethPriceUsd = null;
    try {
      const ethProbe = await quoteBest(TOKENS.WETH.address, TOKENS.USDC.address, 10n ** 16n);
      ethPriceUsd = ethProbe?.best ? priceFromQuote(ethProbe.best) : null;
    } catch {
      ethPriceUsd = null;
    }
    if (!(ethPriceUsd > 0)) {
      out.status = "error";
      out.errors.push("eth_price_probe_failed");
      return out;
    }
    out.ethPriceUsd = ethPriceUsd;
    const liveQuoteBest = async (tokenIn, tokenOut, amountIn) => {
      const res = await quoteBest(tokenIn, tokenOut, amountIn);
      // Restrict to live venues only.
      const quotes = (res.quotes || []).filter((q) => liveVenueIds.has(q.venueId));
      quotes.sort((a, b) => (b.amountOut > a.amountOut ? 1 : b.amountOut < a.amountOut ? -1 : 0));
      return { best: quotes[0] || null, quotes, failures: res.failures || [] };
    };

    const pairs = cfg.pairs.slice(0, Number(cfg.maxPairsPerCycle) || 5);
    for (const pair of pairs) {
      try {
        await discoverPair({ pair, cfg, block, gasPriceWei, ethPriceUsd, quoteBest: liveQuoteBest, getBlockNumber, out, observedAt });
      } catch (error) {
        // One pair failing never stops the other pairs.
        out.errors.push(`pair_${pair.tokenA}/${pair.tokenB}:${String(error?.message || error).slice(0, 160)}`);
      }
    }
    return out;
  } catch (error) {
    out.status = "error";
    out.errors.push(String(error?.message || error).slice(0, 300));
    out.candidates = [];
    return out;
  }
}

async function discoverPair({ pair, cfg, block, gasPriceWei, ethPriceUsd, quoteBest, getBlockNumber, out, observedAt }) {
  const { tokenA, tokenB } = pair;
  const pairLabel = `${tokenA}/${tokenB}`;
  // Both directions: buy B with A and sell back, and the reverse.
  const directions = [
    { tokenIn: tokenA, tokenOut: tokenB },
    { tokenIn: tokenB, tokenOut: tokenA }
  ];
  for (const { tokenIn, tokenOut } of directions) {
    const inMeta = TOKENS[tokenIn];
    const outMeta = TOKENS[tokenOut];
    // Probe quote for the tokenIn USD price (small size; the probe is
    // a real quoter call, never a guessed price). Stablecoin tokenIn
    // is $1 by definition of the allowlist (USDC/USDbC are USD stables).
    const probeAmount = tokenIn === "WETH" ? 10n ** 16n : 10n * 10n ** BigInt(inMeta.decimals);
    let probe;
    try {
      probe = await quoteBest(inMeta.address, outMeta.address, probeAmount);
    } catch (error) {
      out.venueFailures.push({ pair: pairLabel, direction: `${tokenIn}->${tokenOut}`, reason: `probe_failed:${String(error?.message || error).slice(0, 120)}` });
      continue;
    }
    if (!probe?.best) {
      out.venueFailures.push({ pair: pairLabel, direction: `${tokenIn}->${tokenOut}`, reason: "probe_no_quote" });
      continue;
    }
    const tokenInPriceUsd = tokenIn === "WETH" ? priceFromQuote(probe.best) : 1;
    if (!(tokenInPriceUsd > 0)) {
      out.venueFailures.push({ pair: pairLabel, direction: `${tokenIn}->${tokenOut}`, reason: "probe_price_unavailable" });
      continue;
    }

    for (const sizeUsd of cfg.tradeSizesUsd) {
      if (sizeUsd > Number(cfg.maxTradeUsd)) continue;
      out.evaluated += 1;
      const amountIn = BigInt(Math.floor((Number(sizeUsd) / Number(tokenInPriceUsd)) * 10 ** inMeta.decimals));
      if (amountIn <= 0n) {
        out.rejected += 1;
        continue;
      }
      let leg1Res;
      try {
        leg1Res = await quoteBest(inMeta.address, outMeta.address, amountIn);
      } catch {
        out.rejected += 1;
        continue;
      }
      if (!leg1Res?.best) {
        out.rejected += 1;
        continue;
      }
      let leg2Res;
      try {
        leg2Res = await quoteBest(outMeta.address, inMeta.address, BigInt(leg1Res.best.amountOut));
      } catch {
        out.rejected += 1;
        continue;
      }
      if (!leg2Res?.best) {
        out.rejected += 1;
        continue;
      }
      // Leg 2 must be a DIFFERENT venue than leg 1; take the best
      // leg-2 quote from another venue when the top quote is the same.
      let leg2 = leg2Res.best;
      if (String(leg2.venueId) === String(leg1Res.best.venueId)) {
        leg2 = (leg2Res.quotes || []).find((q) => String(q.venueId) !== String(leg1Res.best.venueId)) || null;
      }
      if (!leg2) {
        out.rejected += 1;
        continue;
      }
      let roundTrip;
      try {
        // One route evaluation: this (pair, direction, size) was
        // quoted on both legs and is now being evaluated as a
        // round trip. Counted whether or not it clears the floors.
        out.routesChecked += 1;
        roundTrip = evaluateRoundTrip({
          pair: pairLabel,
          direction: `${tokenIn}->${tokenOut}->${tokenIn}`,
          tokenIn,
          tokenOut,
          tokenInAddress: inMeta.address,
          tokenOutAddress: outMeta.address,
          amountIn,
          amountInUsd: sizeUsd,
          leg1: leg1Res.best,
          leg2,
          gasPriceWei,
          ethPriceUsd,
          tokenInPriceUsd,
          slippageBps: cfg.maxSlippageBps,
          policy: cfg,
          quoteBlock: block,
          observedAt
        });
      } catch {
        out.rejected += 1;
        continue;
      }
      if (!roundTrip.eligible) {
        out.rejected += 1;
        continue;
      }
      // Simulation: re-quote both legs fresh at the CURRENT block;
      // the candidate only becomes a proposal-grade record if the
      // re-quote still clears the floors.
      let simBlock = block;
      try {
        simBlock = Number(await getBlockNumber());
      } catch {
        simBlock = block;
      }
      const simulation = await simulateRoundTrip(
        { ...roundTrip, gasPriceWei, ethPriceUsd, tokenInPriceUsd, slippageBps: cfg.maxSlippageBps, policy: cfg },
        async (a, b, amt) => quoteBest(a, b, amt),
        simBlock,
        cfg
      );
      const candidate = {
        id: `arb-${pairLabel}-${tokenIn}-${leg1Res.best.venueId}-${leg2.venueId}-${amountIn.toString()}-${block}`,
        strategyId: "dex_arbitrage",
        pair: pairLabel,
        direction: `${tokenIn}->${tokenOut}->${tokenIn}`,
        tokenIn,
        tokenOut,
        tokenInAddress: inMeta.address,
        tokenOutAddress: outMeta.address,
        buyVenue: leg1Res.best.venueId,
        sellVenue: leg2.venueId,
        ...roundTrip,
        grossProfitUsd: roundTrip.grossProfitUsd,
        netProfitUsd: roundTrip.netProfitUsd,
        grossUsd: roundTrip.grossProfitUsd,
        netUsd: roundTrip.netProfitUsd,
        gasUsd: roundTrip.gasUsd,
        simulationStatus: simulation.passed ? "passed" : "failed",
        simulation,
        sourceBlock: block,
        quoteBlock: block,
        observedAt,
        // Snapshot-compat fields (the Worker validator needs these
        // present; arb candidates carry no borrower or health factor).
        borrower: null,
        healthFactor: null,
        debtUsd: 0,
        collateralUsd: 0,
        updatedAt: observedAt
      };
      const check = evaluateArbitrageCandidate(candidate, block, cfg);
      if (!check.eligible) {
        out.rejected += 1;
        continue;
      }
      out.candidates.push(candidate);
    }
  }
}
