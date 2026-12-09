// js-sha3 is CJS: Node's ESM->CJS named-export detection cannot see
// `keccak256`, so the named import throws at load time (SyntaxError).
// The default import binds the CJS module.exports object (the same
// functions); this also works under wrangler/esbuild, which interops
// CJS default imports.
import sha3 from "js-sha3";
const { keccak256 } = sha3;

export const SNIPER_ADDRESS = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
export const SNIPE_EXECUTED_TOPIC0 =
  "0xd7ef262d77cd9f1778edb5c4ad79257dbf2267cd6a999712bcf788c87842e094";
// Aave V3 flash-loan premium at time of writing: FLASHLOAN_PREMIUM_TOTAL() = 5 (0.05%).
// Receipt verification re-checks premium as repay * 5 / 10000 (±1 wei); if Aave
// governance ever changes the premium, update this constant (or read it live).
export const FLASHLOAN_PREMIUM_TOTAL_BPS = 5;

export const DEFAULT_RISK_POLICY = Object.freeze({
  chainId: 8453,
  // Owner direction 2026-12-01 (revised from any-positive-net):
  // a $0.01 minimum net profit after fees qualifies — no gross
  // minimum, and the net floor is inclusive (net >= $0.01; exactly
  // $0.01 after fees qualifies). Fee caps, reserve, TTL, and the
  // 1-tx-per-cycle limit are unchanged: a $0.01 trade still has to
  // pass simulation, fresh-state checks, and the fee caps.
  minGrossProfitUsd: 0,
  minNetProfitUsd: 0.01,
  maxTransactionsPerCycle: 1,
  maxSingleFeeEth: 0.00008,
  maxAggregateFeeEth: 0.00012,
  minRetainedEth: 0.00015,
  maxCandidateAgeBlocks: 3,
  maxProposalTtlMs: 180000
});

// --- Per-strategy risk policies (Phase 1) ---
// aave_liquidation keeps the DEFAULT_RISK_POLICY values EXACTLY (same
// numbers; do not change them here — change DEFAULT_RISK_POLICY if a
// value ever needs to move, and the Aave policy moves with it).
// dex_arbitrage / morpho_lending get their own floors/caps/TTL: sensible
// conservative defaults, documented as defaults. Their execution gates
// start DISABLED (wrangler.jsonc), so these policies gate nothing live
// until their phases land and the gates are explicitly enabled.
export const STRATEGY_RISK_POLICIES = Object.freeze({
  aave_liquidation: Object.freeze({ ...DEFAULT_RISK_POLICY }),
  dex_arbitrage: Object.freeze({
    chainId: 8453,
    minGrossProfitUsd: 0,
    minNetProfitUsd: 0.01,
    maxTransactionsPerCycle: 1,
    maxSingleFeeEth: 0.00008,
    maxAggregateFeeEth: 0.00012,
    minRetainedEth: 0.00015,
    maxCandidateAgeBlocks: 1,
    maxProposalTtlMs: 60000,
    maxSlippageBps: 50,
    maxTradeUsd: 5000
  }),
  morpho_lending: Object.freeze({
    chainId: 8453,
    minGrossProfitUsd: 0,
    minNetProfitUsd: 0.5,
    maxTransactionsPerCycle: 1,
    maxSingleFeeEth: 0.00008,
    maxAggregateFeeEth: 0.00012,
    minRetainedEth: 0.00015,
    maxCandidateAgeBlocks: 300,
    maxProposalTtlMs: 300000,
    // 7 bps: the smallest whole-bps yield that earns at least $0.50
    // on the $10,000 / 30-day reference position (see director.js).
    minNetApyBps: 7,
    maxSupplyUsd: 10000,
    // Phase 7 hard limits (enforced in src/domain/morpho-execution.js
    // and scanner/morpho-execution.mjs; see docs/PHASE-7.md).
    maxTotalCapitalUsd: 50000,
    maxOperationalExposureUsd: 50000,
    maxTxGasUnits: 500000
  })
});

export const STRATEGY_IDS = Object.freeze(["aave_liquidation", "dex_arbitrage", "morpho_lending"]);

// Allowlisted tokens for DEX arbitrage (verified: docs/DEX-VENUES.md).
// Only these token addresses may appear in an arbitrage candidate.
export const ARB_TOKEN_ADDRESSES = Object.freeze({
  WETH: "0x4200000000000000000000000000000000000006",
  USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  USDbC: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA"
});
export const ARB_PAIRS = Object.freeze(["WETH/USDC", "WETH/USDbC"]);

// Verified token symbols the arb strategy may trade (same set as
// ARB_TOKEN_ADDRESSES). In open mode (ARB_ALLOW_ANY_PAIR) any pair
// of two DIFFERENT symbols from this set is valid — the token set
// itself stays fixed: a new token is an operator/code action
// (verify address + decimals, add to ARB_TOKEN_ADDRESSES and the
// scanner's TOKENS, approve it on-chain, set its loan cap,
// register its routes), never an agent choice.
export const ARB_TOKEN_SYMBOLS = Object.freeze(["WETH", "USDC", "USDbC"]);

/**
 * Pair validity for the arb strategy. Closed mode: the pair must be
 * in ARB_PAIRS. Open mode: any "A/B" of two different verified
 * token symbols is valid (e.g. USDC/USDbC). Anything else — unknown
 * symbols, same token twice, malformed text — is invalid in both
 * modes. Never throws.
 */
export function isValidArbPair(pair, allowAnyPair = false) {
  const text = String(pair || "");
  if (allowAnyPair === true) {
    const [a, b] = text.split("/");
    return !!a && !!b && a !== b && ARB_TOKEN_SYMBOLS.includes(a) && ARB_TOKEN_SYMBOLS.includes(b);
  }
  return ARB_PAIRS.includes(text);
}

/**
 * Validate an arbitrage candidate against the dex_arbitrage policy.
 * Mirrors the scanner-side evaluateArbitrageCandidate in
 * scanner/arbitrage.mjs (same floors, same staleness rule, same
 * flash-loan premium math). Returns { eligible, reasons }. Never
 * throws.
 */
export function validateArbitrageCandidate(candidate, snapshot, policy = STRATEGY_RISK_POLICIES.dex_arbitrage, options = {}) {
  const reasons = [];
  if (!candidate || typeof candidate !== "object") return { eligible: false, reasons: ["candidate_missing"] };
  if (!snapshot || Number(snapshot.chainId) !== policy.chainId) reasons.push("snapshot_not_base");
  if (String(candidate.strategyId || "") !== "dex_arbitrage") reasons.push("wrong_strategy_id");
  if (!isValidArbPair(String(candidate.pair || ""), options.allowAnyPair === true)) reasons.push("arbitrage_pair_not_allowlisted");
  const gross = Number(candidate.grossProfitUsd);
  if (!Number.isFinite(gross) || gross < policy.minGrossProfitUsd) reasons.push("gross_profit_below_floor");
  const net = Number(candidate.netProfitUsd);
  // The net floor is inclusive: net of exactly $0.50 qualifies.
  if (!Number.isFinite(net) || net < policy.minNetProfitUsd) reasons.push("net_profit_below_floor");
  const tradeUsd = Number(candidate.amountInUsd);
  if (!Number.isFinite(tradeUsd) || tradeUsd <= 0) reasons.push("trade_amount_missing_or_not_positive");
  else if (tradeUsd > policy.maxTradeUsd) reasons.push("trade_above_max_trade_usd");
  if (Number(candidate.slippageBps) > policy.maxSlippageBps) reasons.push("slippage_above_cap");
  if (candidate.simulationStatus !== "passed") reasons.push("simulation_not_passed");
  const sourceBlock = Number(candidate.sourceBlock);
  if (!Number.isSafeInteger(sourceBlock) || sourceBlock < 1) reasons.push("candidate_source_block_invalid");
  else if (snapshot && Number.isSafeInteger(Number(snapshot.latestBlock))) {
    if (sourceBlock > Number(snapshot.latestBlock)) reasons.push("candidate_from_future_block");
    else if (Number(snapshot.latestBlock) - sourceBlock > policy.maxCandidateAgeBlocks) reasons.push("candidate_data_stale");
  }
  // Flash-loan premium must be amount * 5 / 10000 (±1 wei), same as
  // the liquidation path; min repay is amount + premium.
  try {
    const amount = parseWei(candidate.flashloanAmount ?? 0);
    const premium = parseWei(candidate.flashloanPremiumWei ?? candidate.premium ?? 0);
    if (amount <= 0n) reasons.push("flashloan_amount_missing_or_not_positive");
    const expectedPremium = (amount * BigInt(FLASHLOAN_PREMIUM_TOTAL_BPS)) / 10000n;
    const premiumDiff = premium >= expectedPremium ? premium - expectedPremium : expectedPremium - premium;
    if (premiumDiff > 1n) reasons.push("flashloan_premium_mismatch");
    const minRepay = parseWei(candidate.minRepayWei ?? candidate.minRepay ?? 0);
    if (minRepay !== amount + premium && minRepay !== amount + expectedPremium) reasons.push("flashloan_min_repay_mismatch");
  } catch {
    reasons.push("flashloan_amount_invalid");
  }
  return { eligible: reasons.length === 0, reasons };
}

/**
 * Validate a per-strategy risk policy. Returns { eligible, reasons }.
 * Common fields must be finite and sane (chain 8453, positive TTL, fee
 * caps within the Aave caps); dex_arbitrage additionally requires a
 * slippage cap and a max trade size; morpho_lending additionally
 * requires a max supply size. Never throws.
 */
export function validateStrategyRiskPolicy(policy, strategyId) {
  const reasons = [];
  if (!policy || typeof policy !== "object") return { eligible: false, reasons: ["risk_policy_missing"] };
  if (!STRATEGY_IDS.includes(strategyId)) reasons.push("unknown_strategy_id");
  if (Number(policy.chainId) !== 8453) reasons.push("risk_policy_wrong_chain");
  for (const key of ["minGrossProfitUsd", "minNetProfitUsd", "maxSingleFeeEth", "maxAggregateFeeEth", "minRetainedEth"]) {
    if (!Number.isFinite(Number(policy[key])) || Number(policy[key]) < 0) reasons.push(`risk_policy_${key}_invalid`);
  }
  if (!Number.isSafeInteger(Number(policy.maxTransactionsPerCycle)) || Number(policy.maxTransactionsPerCycle) < 1) reasons.push("risk_policy_max_transactions_invalid");
  if (!Number.isSafeInteger(Number(policy.maxProposalTtlMs)) || Number(policy.maxProposalTtlMs) <= 0) reasons.push("risk_policy_ttl_invalid");
  if (Number(policy.maxSingleFeeEth) > DEFAULT_RISK_POLICY.maxSingleFeeEth) reasons.push("risk_policy_single_fee_above_cap");
  if (Number(policy.maxAggregateFeeEth) > DEFAULT_RISK_POLICY.maxAggregateFeeEth) reasons.push("risk_policy_aggregate_fee_above_cap");
  if (strategyId === "dex_arbitrage") {
    if (!Number.isFinite(Number(policy.maxSlippageBps)) || Number(policy.maxSlippageBps) <= 0 || Number(policy.maxSlippageBps) > 100) reasons.push("risk_policy_max_slippage_invalid");
    if (!Number.isFinite(Number(policy.maxTradeUsd)) || Number(policy.maxTradeUsd) <= 0) reasons.push("risk_policy_max_trade_invalid");
  }
  if (strategyId === "morpho_lending") {
    if (!Number.isFinite(Number(policy.maxSupplyUsd)) || Number(policy.maxSupplyUsd) <= 0) reasons.push("risk_policy_max_supply_invalid");
    if (!Number.isFinite(Number(policy.minNetApyBps)) || Number(policy.minNetApyBps) < 0) reasons.push("risk_policy_min_apy_invalid");
    for (const key of ["maxTotalCapitalUsd", "maxOperationalExposureUsd"]) {
      if (policy[key] !== undefined && (!Number.isFinite(Number(policy[key])) || Number(policy[key]) <= 0)) reasons.push(`risk_policy_${key}_invalid`);
    }
    if (policy.maxTxGasUnits !== undefined && (!Number.isSafeInteger(Number(policy.maxTxGasUnits)) || Number(policy.maxTxGasUnits) <= 0)) reasons.push("risk_policy_max_tx_gas_invalid");
  }
  return { eligible: reasons.length === 0, reasons };
}


// --- Manager live control plane: runtime tuning (operational only) ---
// The Manager may adjust ONLY these allow-listed operational parameters
// at runtime. Safeguards, addresses, chain ID, execution gating and
// LIVE_EXECUTION_ENABLED are code-level constants and can NEVER be
// changed through tuning — any attempt is rejected and logged.
export const DEFAULT_TUNING = Object.freeze({
  scanBatchSize: 1,            // borrowers evaluated in parallel per cycle
  cycleIntervalMs: 30000,      // wait between successful cycles
  prioritizeSegments: "all",   // "all" | "near-first" | "largest-debt-first"
  watchHfBand: Object.freeze({ min: 1.0, max: 1.15 }),
  retryBackoffMs: 30000,       // wait after a failed cycle before retrying
  // Per-strategy operational tuning (Phase 1; same bounds/clamp pattern
  // as the Aave keys above). These are operational only — they never
  // touch safeguards, floors, caps, addresses, or execution gating.
  dexArbitrageMaxPairsPerCycle: 5,  // DEX pairs evaluated per cycle
  dexArbitrageQuoteTimeoutMs: 3000, // per-venue quote timeout
  morphoMaxMarketsPerCycle: 5,      // Morpho markets evaluated per cycle
  morphoMarketRefreshMs: 300000     // Morpho market data refresh interval
});

export const TUNING_KEYS = Object.freeze([
  "scanBatchSize", "cycleIntervalMs", "prioritizeSegments", "watchHfBand", "retryBackoffMs",
  "dexArbitrageMaxPairsPerCycle", "dexArbitrageQuoteTimeoutMs",
  "morphoMaxMarketsPerCycle", "morphoMarketRefreshMs"
]);

// Hard boundary: these keys are NEVER tunable. validateTuningPatch
// rejects any patch that mentions one, and the Manager logs the attempt.
export const SAFEGUARD_KEYS = Object.freeze([
  "minGrossProfitUsd", "minNetProfitUsd", "maxSingleFeeEth", "maxAggregateFeeEth",
  "minRetainedEth", "maxTransactionsPerCycle", "maxProposalTtlMs",
  "sniperAddress", "poolAddress", "operatorAddress", "chainId",
  "liveExecutionEnabled", "LIVE_EXECUTION_ENABLED", "mode", "autoEnabled",
  "autoCaps", "maxAutoExecutionsPerDay"
]);

export const TUNING_BOUNDS = Object.freeze({
  scanBatchSize: { min: 1, max: 10 },
  cycleIntervalMs: { min: 10000, max: 600000 },
  prioritizeSegments: Object.freeze(["all", "near-first", "largest-debt-first"]),
  watchHfBand: Object.freeze({
    min: { min: 1.0, max: 1.1 },
    max: { min: 1.01, max: 2.0 }
  }),
  retryBackoffMs: { min: 5000, max: 300000 },
  dexArbitrageMaxPairsPerCycle: { min: 1, max: 20 },
  dexArbitrageQuoteTimeoutMs: { min: 1000, max: 10000 },
  morphoMaxMarketsPerCycle: { min: 1, max: 20 },
  morphoMarketRefreshMs: { min: 60000, max: 600000 }
});

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(Math.max(Math.trunc(number), min), max);
}

/**
 * Clamp a tuning object into bounds (defense in depth — the Worker
 * validates first, the scanner clamps again before applying). Unknown
 * keys are dropped; the watch band min is floored at 1.0 so it can
 * never blur the HF < 1.0 liquidation line.
 */
export function clampTuning(tuning) {
  const source = (tuning && typeof tuning === "object") ? tuning : {};
  const out = { ...DEFAULT_TUNING };
  if (source.scanBatchSize !== undefined) out.scanBatchSize = clampInt(source.scanBatchSize, TUNING_BOUNDS.scanBatchSize.min, TUNING_BOUNDS.scanBatchSize.max, DEFAULT_TUNING.scanBatchSize);
  if (source.cycleIntervalMs !== undefined) out.cycleIntervalMs = clampInt(source.cycleIntervalMs, TUNING_BOUNDS.cycleIntervalMs.min, TUNING_BOUNDS.cycleIntervalMs.max, DEFAULT_TUNING.cycleIntervalMs);
  if (source.retryBackoffMs !== undefined) out.retryBackoffMs = clampInt(source.retryBackoffMs, TUNING_BOUNDS.retryBackoffMs.min, TUNING_BOUNDS.retryBackoffMs.max, DEFAULT_TUNING.retryBackoffMs);
  if (source.dexArbitrageMaxPairsPerCycle !== undefined) out.dexArbitrageMaxPairsPerCycle = clampInt(source.dexArbitrageMaxPairsPerCycle, TUNING_BOUNDS.dexArbitrageMaxPairsPerCycle.min, TUNING_BOUNDS.dexArbitrageMaxPairsPerCycle.max, DEFAULT_TUNING.dexArbitrageMaxPairsPerCycle);
  if (source.dexArbitrageQuoteTimeoutMs !== undefined) out.dexArbitrageQuoteTimeoutMs = clampInt(source.dexArbitrageQuoteTimeoutMs, TUNING_BOUNDS.dexArbitrageQuoteTimeoutMs.min, TUNING_BOUNDS.dexArbitrageQuoteTimeoutMs.max, DEFAULT_TUNING.dexArbitrageQuoteTimeoutMs);
  if (source.morphoMaxMarketsPerCycle !== undefined) out.morphoMaxMarketsPerCycle = clampInt(source.morphoMaxMarketsPerCycle, TUNING_BOUNDS.morphoMaxMarketsPerCycle.min, TUNING_BOUNDS.morphoMaxMarketsPerCycle.max, DEFAULT_TUNING.morphoMaxMarketsPerCycle);
  if (source.morphoMarketRefreshMs !== undefined) out.morphoMarketRefreshMs = clampInt(source.morphoMarketRefreshMs, TUNING_BOUNDS.morphoMarketRefreshMs.min, TUNING_BOUNDS.morphoMarketRefreshMs.max, DEFAULT_TUNING.morphoMarketRefreshMs);
  if (typeof source.prioritizeSegments === "string" && TUNING_BOUNDS.prioritizeSegments.includes(source.prioritizeSegments)) out.prioritizeSegments = source.prioritizeSegments;
  const band = (source.watchHfBand && typeof source.watchHfBand === "object") ? source.watchHfBand : null;
  if (band) {
    let min = Number(band.min);
    let max = Number(band.max);
    if (!Number.isFinite(min)) min = DEFAULT_TUNING.watchHfBand.min;
    if (!Number.isFinite(max)) max = DEFAULT_TUNING.watchHfBand.max;
    min = Math.min(Math.max(min, TUNING_BOUNDS.watchHfBand.min.min), TUNING_BOUNDS.watchHfBand.min.max);
    max = Math.min(Math.max(max, min + 0.01), TUNING_BOUNDS.watchHfBand.max.max);
    out.watchHfBand = { min, max };
  }
  return out;
}

/**
 * Validate a Manager tuning patch against the allow-list. Returns the
 * new full tuning (current merged with the patch, clamped into bounds).
 * THROWS on: a non-object patch, an unknown key, any SAFEGUARD_KEYS
 * entry (the hard boundary — rejected, never clamped or applied), a
 * wrong-typed value, an invalid prioritizeSegments enum value, or a
 * watch band whose min is below 1.0 or whose max is not above min.
 */
export function validateTuningPatch(current, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Tuning patch must be an object");
  const base = clampTuning(current);
  for (const key of Object.keys(patch)) {
    if (SAFEGUARD_KEYS.includes(key)) throw new Error(`Tuning key "${key}" is a safeguard and can never be changed at runtime`);
    if (!TUNING_KEYS.includes(key)) throw new Error(`Unknown tuning key "${key}"`);
  }
  if (patch.scanBatchSize !== undefined && !Number.isFinite(Number(patch.scanBatchSize))) throw new Error("scanBatchSize must be a number");
  if (patch.cycleIntervalMs !== undefined && !Number.isFinite(Number(patch.cycleIntervalMs))) throw new Error("cycleIntervalMs must be a number");
  if (patch.retryBackoffMs !== undefined && !Number.isFinite(Number(patch.retryBackoffMs))) throw new Error("retryBackoffMs must be a number");
  for (const key of ["dexArbitrageMaxPairsPerCycle", "dexArbitrageQuoteTimeoutMs", "morphoMaxMarketsPerCycle", "morphoMarketRefreshMs"]) {
    if (patch[key] !== undefined && !Number.isFinite(Number(patch[key]))) throw new Error(`${key} must be a number`);
  }
  if (patch.prioritizeSegments !== undefined && !TUNING_BOUNDS.prioritizeSegments.includes(patch.prioritizeSegments)) throw new Error(`prioritizeSegments must be one of ${TUNING_BOUNDS.prioritizeSegments.join(", ")}`);
  if (patch.watchHfBand !== undefined) {
    const band = patch.watchHfBand;
    if (!band || typeof band !== "object") throw new Error("watchHfBand must be an object { min, max }");
    const min = Number(band.min);
    const max = Number(band.max);
    if (!Number.isFinite(min) || !Number.isFinite(max)) throw new Error("watchHfBand min and max must be numbers");
    if (min < 1.0) throw new Error("watchHfBand min can never go below 1.0 (it would blur the HF < 1.0 liquidation line)");
    if (max <= min) throw new Error("watchHfBand max must be above min");
  }
  return clampTuning({ ...base, ...patch, watchHfBand: patch.watchHfBand !== undefined ? patch.watchHfBand : base.watchHfBand });
}

/** An operator private key is exactly 0x + 64 hex chars (32 bytes), never all-zero. */
const PRIVATE_KEY_RE = /^0x[a-fA-F0-9]{64}$/;
export function isValidOperatorPrivateKey(value) {
  const text = String(value || "").trim();
  if (!PRIVATE_KEY_RE.test(text)) return false;
  return text.slice(2).replace(/0/g, "").length > 0;
}

export function finiteNumber(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} must be a finite number`);
  return number;
}

const ADDRESS_RE = /^0x[a-f0-9]{40}$/;
const HASH_RE = /^0x[a-fA-F0-9]{64}$/;

function isAddress(value) {
  return ADDRESS_RE.test(String(value || "").toLowerCase());
}

function isHexData(value) {
  return /^0x([0-9a-fA-F]{2})+$/.test(String(value || ""));
}

/** Parse an ETH decimal string/number into wei as a BigInt (up to 18 decimals). */
export function ethToWei(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`Invalid ETH amount: ${String(value).slice(0, 64)}`);
  const [whole, frac = ""] = text.split(".");
  const padded = (frac + "000000000000000000").slice(0, 18);
  return BigInt(whole || "0") * 10n ** 18n + BigInt(padded || "0");
}

/** Parse a wei amount (decimal string, 0x hex string, safe integer, or BigInt) to BigInt. */
export function parseWei(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid wei amount");
    return BigInt(value);
  }
  const text = String(value ?? "").trim();
  if (/^0x[0-9a-fA-F]+$/.test(text)) return BigInt(text);
  if (/^\d+$/.test(text)) return BigInt(text);
  throw new Error("Invalid wei amount");
}

/** Parse a value that is either a wei integer or an ETH decimal into wei BigInt. */
function parseWeiOrEth(value) {
  const text = String(value ?? "").trim();
  if (/^\d+\.\d+$/.test(text)) return ethToWei(text);
  return parseWei(value);
}

function hexToBytes(hex) {
  const clean = String(hex).slice(2);
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/**
 * keccak256 of raw calldata bytes. `data` is a 0x-prefixed hex string.
 * The hash is always computed server-side from the actual calldata — never
 * trusted from a scanner/adapter-supplied dataHash.
 */
export function computeCalldataHash(data) {
  if (!isHexData(data)) throw new Error("Calldata must be a 0x-prefixed hex string");
  return `0x${keccak256(hexToBytes(String(data)))}`;
}

/**
 * Shape validation for an arbitrage candidate inside a monitor
 * snapshot (Phase 2). Enforces shape + sanity only — the policy
 * floors live in validateArbitrageCandidate, not here, so a snapshot
 * carrying a below-floor candidate is still ingested (and then
 * judged ineligible), never dropped silently. Throws on malformed
 * records, exactly like the Aave branch.
 */
function validateArbitrageSnapshotCandidate(candidate, input) {
  const id = String(candidate.id || "").trim();
  if (!id || id.length > 200) throw new Error("Arbitrage candidate id is required and must be at most 200 characters");
  if (!ARB_PAIRS.includes(String(candidate.pair || ""))) throw new Error("Arbitrage candidate pair is not allowlisted");
  const direction = String(candidate.direction || "");
  if (!direction || direction.length > 120) throw new Error("Arbitrage candidate direction is required");
  const tokenIn = String(candidate.tokenInAddress || candidate.tokenIn || "").toLowerCase();
  const tokenOut = String(candidate.tokenOutAddress || candidate.tokenOut || "").toLowerCase();
  const knownTokens = Object.values(ARB_TOKEN_ADDRESSES).map((a) => a.toLowerCase());
  if (!knownTokens.includes(tokenIn)) throw new Error("Arbitrage candidate tokenIn is not an allowlisted token");
  if (!knownTokens.includes(tokenOut)) throw new Error("Arbitrage candidate tokenOut is not an allowlisted token");
  if (tokenIn === tokenOut) throw new Error("Arbitrage candidate tokenIn must differ from tokenOut");
  const buyVenue = String(candidate.buyVenue || "");
  const sellVenue = String(candidate.sellVenue || "");
  if (!buyVenue || !sellVenue) throw new Error("Arbitrage candidate venues are required");
  if (buyVenue === sellVenue) throw new Error("Arbitrage candidate buy and sell venues must differ");
  const grossProfitUsd = finiteNumber(candidate.grossProfitUsd ?? 0, "grossProfitUsd");
  const netProfitUsd = finiteNumber(candidate.netProfitUsd ?? 0, "netProfitUsd");
  const amountInUsd = finiteNumber(candidate.amountInUsd ?? 0, "amountInUsd");
  const sourceBlock = Number(candidate.sourceBlock);
  if (!Number.isSafeInteger(sourceBlock) || sourceBlock < 1) throw new Error("Candidate sourceBlock is invalid");
  const quoteBlock = Number(candidate.quoteBlock ?? sourceBlock);
  if (!Number.isSafeInteger(quoteBlock) || quoteBlock < 1) throw new Error("Arbitrage candidate quoteBlock is invalid");
  // Flash-loan amounts are wei strings; they must parse as BigInt.
  try {
    if (parseWei(candidate.flashloanAmount ?? 0) < 0n) throw new Error("negative");
  } catch {
    throw new Error("Arbitrage candidate flashloanAmount is invalid");
  }
  const legs = Array.isArray(candidate.legs) ? candidate.legs : [candidate.leg1, candidate.leg2].filter(Boolean);
  return {
    id,
    strategyId: "dex_arbitrage",
    borrower: "",
    healthFactor: null,
    debtUsd: 0,
    collateralUsd: 0,
    grossProfitUsd,
    netProfitUsd,
    sourceBlock,
    debtAsset: "",
    debtSymbol: "UNKNOWN",
    collateralAsset: "",
    collateralSymbol: "UNKNOWN",
    simulationStatus: String(candidate.simulationStatus || "not_run"),
    updatedAt: String(candidate.updatedAt || input.updatedAt || ""),
    pair: String(candidate.pair),
    direction,
    tokenIn: String(candidate.tokenIn || ""),
    tokenOut: String(candidate.tokenOut || ""),
    tokenInAddress: tokenIn,
    tokenOutAddress: tokenOut,
    buyVenue,
    sellVenue,
    amountIn: String(candidate.amountIn ?? candidate.flashloanAmount ?? ""),
    amountInUsd,
    flashloanAmount: String(candidate.flashloanAmount ?? ""),
    flashloanPremiumWei: String(candidate.flashloanPremiumWei ?? candidate.premium ?? ""),
    minRepayWei: String(candidate.minRepayWei ?? candidate.minRepay ?? ""),
    slippageBps: Number(candidate.slippageBps ?? 0),
    slippageAllowanceUsd: finiteNumber(candidate.slippageAllowanceUsd ?? 0, "slippageAllowanceUsd"),
    gasUsd: finiteNumber(candidate.gasUsd ?? 0, "gasUsd"),
    gasEth: finiteNumber(candidate.gasEth ?? 0, "gasEth"),
    estimatedDexFeeUsd: candidate.estimatedDexFeeUsd === null || candidate.estimatedDexFeeUsd === undefined ? null : finiteNumber(candidate.estimatedDexFeeUsd, "estimatedDexFeeUsd"),
    quoteBlock,
    observedAt: String(candidate.observedAt || candidate.updatedAt || input.updatedAt || ""),
    legs,
    simulation: candidate.simulation && typeof candidate.simulation === "object" ? candidate.simulation : null
  };
}

/**
 * Shape validation for a Morpho lending candidate inside a monitor
 * snapshot (Phase 4/5). Morpho opportunities carry no borrower or
 * health factor; they carry a market id, ranking score, published /
 * sustainable / estimated-realized APY, and a qualifies flag. The
 * gross/net USD figures are the scanner's reference-size estimates
 * (sustainable / realized APY applied to the max-supply reference
 * principal over the holding period) — estimates, never realized
 * profit. Enforces shape + sanity only; the policy floors live in
 * the Morpho evaluation (src/domain/morpho.js), not here.
 */
function validateMorphoSnapshotCandidate(candidate, input) {
  const id = String(candidate.id || "").trim();
  if (!id || id.length > 200) throw new Error("Morpho candidate id is required and must be at most 200 characters");
  const marketId = String(candidate.marketId || "").toLowerCase();
  if (!/^0x[a-f0-9]{64}$/.test(marketId)) throw new Error("Morpho candidate marketId must be a 32-byte market id");
  const selector = String(candidate.selector || "");
  if (selector !== `8453:${marketId}`) throw new Error("Morpho candidate selector must be 8453:<marketId>");
  for (const key of ["loanToken", "collateralToken", "oracleAddress", "irmAddress"]) {
    if (!isAddress(candidate[key])) throw new Error(`Morpho candidate ${key} is not a valid address`);
  }
  const lltv = finiteNumber(candidate.lltv ?? 0, "lltv");
  if (lltv < 0 || lltv > 1) throw new Error("Morpho candidate lltv must be between 0 and 1");
  const score = finiteNumber(candidate.score ?? 0, "score");
  if (score < 0 || score > 100) throw new Error("Morpho candidate score must be between 0 and 100");
  const apyOrNull = (value, name) => {
    if (value === null || value === undefined) return null;
    return finiteNumber(value, name);
  };
  const riskClassification = String(candidate.riskClassification || "");
  if (!["low", "medium", "high", "blocked"].includes(riskClassification)) throw new Error("Morpho candidate riskClassification is invalid");
  const confidence = finiteNumber(candidate.confidence ?? 0, "confidence");
  if (confidence < 0 || confidence > 1) throw new Error("Morpho candidate confidence must be between 0 and 1");
  const sourceBlock = Number(candidate.sourceBlock);
  if (!Number.isSafeInteger(sourceBlock) || sourceBlock < 1) throw new Error("Candidate sourceBlock is invalid");
  // Phase 8/9 gaps, filled from values the Morpho module actually
  // computes (src/domain/morpho.js buildOpportunity): historical APY
  // averages, liquidity, and exit readiness. All are optional on the
  // wire (an older scanner omits them) and are null when absent —
  // never invented. liquidityStatus / exitReadiness are validated
  // against their closed vocabularies when present.
  const apyAvgOrNull = (value, name) => {
    if (value === null || value === undefined) return null;
    return finiteNumber(value, name);
  };
  const supplyApyAverages = candidate.supplyApyAverages && typeof candidate.supplyApyAverages === "object"
    ? {
      avg7d: apyAvgOrNull(candidate.supplyApyAverages.avg7d ?? candidate.supplyApy?.avg7d, "supplyApyAverages.avg7d"),
      avg30d: apyAvgOrNull(candidate.supplyApyAverages.avg30d ?? candidate.supplyApy?.avg30d, "supplyApyAverages.avg30d")
    }
    : (candidate.supplyApy && typeof candidate.supplyApy === "object"
      ? {
        avg7d: apyAvgOrNull(candidate.supplyApy.avg7d, "supplyApy.avg7d"),
        avg30d: apyAvgOrNull(candidate.supplyApy.avg30d, "supplyApy.avg30d")
      }
      : null);
  const utilization = candidate.utilization === null || candidate.utilization === undefined
    ? null
    : finiteNumber(candidate.utilization, "utilization");
  if (utilization !== null && (utilization < 0 || utilization > 1)) throw new Error("Morpho candidate utilization must be between 0 and 1");
  const liquidityStatus = candidate.liquidityStatus === null || candidate.liquidityStatus === undefined
    ? null
    : String(candidate.liquidityStatus);
  if (liquidityStatus !== null && !["liquid", "tight", "illiquid", "unknown"].includes(liquidityStatus)) {
    throw new Error("Morpho candidate liquidityStatus is invalid");
  }
  const exitReadiness = candidate.exitReadiness === null || candidate.exitReadiness === undefined
    ? null
    : String(candidate.exitReadiness);
  if (exitReadiness !== null && !["ready", "constrained", "unavailable", "unknown"].includes(exitReadiness)) {
    throw new Error("Morpho candidate exitReadiness is invalid");
  }
  const liquidityRaw = candidate.liquidity && typeof candidate.liquidity === "object" ? candidate.liquidity : null;
  const liquidity = liquidityRaw
    ? {
      availableAssets: liquidityRaw.availableAssets === null || liquidityRaw.availableAssets === undefined ? null : String(liquidityRaw.availableAssets),
      totalSupplyAssets: liquidityRaw.totalSupplyAssets === null || liquidityRaw.totalSupplyAssets === undefined ? null : String(liquidityRaw.totalSupplyAssets),
      totalBorrowAssets: liquidityRaw.totalBorrowAssets === null || liquidityRaw.totalBorrowAssets === undefined ? null : String(liquidityRaw.totalBorrowAssets),
      marketLiquidityAssets: liquidityRaw.marketLiquidityAssets === null || liquidityRaw.marketLiquidityAssets === undefined ? null : String(liquidityRaw.marketLiquidityAssets),
      reallocatableLiquidityAssets: liquidityRaw.reallocatableLiquidityAssets === null || liquidityRaw.reallocatableLiquidityAssets === undefined ? null : String(liquidityRaw.reallocatableLiquidityAssets)
    }
    : null;
  return {
    id,
    strategyId: "morpho_lending",
    borrower: "",
    healthFactor: null,
    debtUsd: 0,
    collateralUsd: 0,
    grossProfitUsd: finiteNumber(candidate.grossProfitUsd ?? 0, "grossProfitUsd"),
    netProfitUsd: finiteNumber(candidate.netProfitUsd ?? 0, "netProfitUsd"),
    sourceBlock,
    debtAsset: String(candidate.loanToken).toLowerCase(),
    debtSymbol: "UNKNOWN",
    collateralAsset: String(candidate.collateralToken).toLowerCase(),
    collateralSymbol: "UNKNOWN",
    simulationStatus: "not_run",
    updatedAt: String(candidate.updatedAt || input.updatedAt || ""),
    marketId,
    selector,
    loanToken: String(candidate.loanToken).toLowerCase(),
    collateralToken: String(candidate.collateralToken).toLowerCase(),
    oracleAddress: String(candidate.oracleAddress).toLowerCase(),
    irmAddress: String(candidate.irmAddress).toLowerCase(),
    lltv,
    score,
    publishedSupplyApy: apyOrNull(candidate.publishedSupplyApy, "publishedSupplyApy"),
    sustainableSupplyApy: apyOrNull(candidate.sustainableSupplyApy, "sustainableSupplyApy"),
    estimatedRealizedYieldApy: apyOrNull(candidate.estimatedRealizedYieldApy, "estimatedRealizedYieldApy"),
    estimatedNetYieldApy: apyOrNull(candidate.estimatedNetYieldApy ?? candidate.estimatedRealizedYieldApy, "estimatedNetYieldApy"),
    supplyApyAverages,
    utilization,
    liquidity,
    liquidityStatus,
    exitReadiness,
    qualifies: candidate.qualifies === true,
    riskClassification,
    confidence,
    rank: Number.isSafeInteger(Number(candidate.rank)) ? Number(candidate.rank) : null
  };
}

export function validateMonitorSnapshot(input) {
  if (!input || typeof input !== "object") throw new Error("Snapshot must be an object");
  if (Number(input.chainId) !== DEFAULT_RISK_POLICY.chainId) {
    throw new Error("Monitor adapter returned an unexpected chain ID; expected Base (8453)");
  }
  const latestBlock = Number(input.latestBlock);
  const indexedBlock = Number(input.indexedBlock);
  if (!Number.isSafeInteger(latestBlock) || latestBlock <= 0) throw new Error("Invalid latestBlock");
  if (!Number.isSafeInteger(indexedBlock) || indexedBlock <= 0) throw new Error("Invalid indexedBlock");
  if (!Array.isArray(input.candidates)) throw new Error("Snapshot candidates must be an array");
  const cycleId = String(input.cycleId || "").trim();
  if (!cycleId || cycleId.length > 120) throw new Error("Snapshot cycleId is required and must be at most 120 characters");

  const candidates = input.candidates.slice(0, 250).map((candidate) => validateSnapshotCandidate(candidate, input));

  // Scanner note: a short factual note the scanner sends when it changes
  // strategy (e.g. widening coverage). Surfaced verbatim in the workers'
  // discussion by MonitorAgent.ingestSnapshot. Capped at 500 chars;
  // the scanner must never put secrets in it.
  const scannerNote = typeof input.scannerNote === "string" && input.scannerNote.trim()
    ? input.scannerNote.trim().slice(0, 500)
    : null;

  return {
    chainId: 8453,
    cycleId,
    status: String(input.status || "connected"),
    latestBlock,
    indexedBlock,
    updatedAt: String(input.updatedAt || new Date().toISOString()),
    counters: input.counters && typeof input.counters === "object" ? input.counters : {},
    candidates,
    scannerNote
  };
}

/**
 * One candidate inside a monitor snapshot, dispatched by shape to
 * the per-strategy validator (arb / Morpho) or the Aave branch.
 * Shared by validateMonitorSnapshot (full snapshot) and
 * validateStrategySnapshot (one strategy's batch) so a candidate is
 * judged identically on both paths. Throws on a malformed record.
 */
export function validateSnapshotCandidate(candidate, input) {
  if (!candidate || typeof candidate !== "object") throw new Error("Invalid candidate record");
  // Arbitrage-shaped candidates (strategyId dex_arbitrage + pair)
  // validate against the arb fields, not the Aave fields — an arb
  // candidate has no borrower or health factor. Aave-shaped
  // candidates (even ones stamped dex_arbitrage by an older scanner)
  // keep the exact Aave path below, unchanged.
  if (String(candidate.strategyId || "") === "dex_arbitrage" && typeof candidate.pair === "string") {
    return validateArbitrageSnapshotCandidate(candidate, input);
  }
  // Morpho-shaped candidates (strategyId morpho_lending + marketId)
  // validate against the Morpho fields — a Morpho opportunity has
  // no borrower or health factor either.
  if (String(candidate.strategyId || "") === "morpho_lending" && typeof candidate.marketId === "string") {
    return validateMorphoSnapshotCandidate(candidate, input);
  }
  const borrower = String(candidate.borrower || "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(borrower)) throw new Error("Candidate borrower must be an EVM address");
  const id = String(candidate.id || borrower);
  const healthFactor = finiteNumber(candidate.healthFactor, "healthFactor");
  const debtUsd = finiteNumber(candidate.debtUsd, "debtUsd");
  const collateralUsd = finiteNumber(candidate.collateralUsd, "collateralUsd");
  const grossProfitUsd = finiteNumber(candidate.grossProfitUsd ?? 0, "grossProfitUsd");
  const netProfitUsd = finiteNumber(candidate.netProfitUsd ?? 0, "netProfitUsd");
  const sourceBlock = Number(candidate.sourceBlock);
  if (!Number.isSafeInteger(sourceBlock) || sourceBlock < 1) throw new Error("Candidate sourceBlock is invalid");
  // Phase 8: gas ETH cost where computable — the scanner prices the
  // monitor-stage gas estimate in ETH (gasEstimate x live gas price)
  // and sends it as gasEth; null when it could not be computed.
  const gasEth = candidate.gasEth === null || candidate.gasEth === undefined
    ? null
    : finiteNumber(candidate.gasEth, "gasEth");
  return {
    id,
    strategyId: String(candidate.strategyId || "aave_liquidation"),
    borrower,
    healthFactor,
    debtUsd,
    collateralUsd,
    grossProfitUsd,
    netProfitUsd,
    sourceBlock,
    debtAsset: String(candidate.debtAsset || ""),
    debtSymbol: String(candidate.debtSymbol || "UNKNOWN"),
    collateralAsset: String(candidate.collateralAsset || ""),
    collateralSymbol: String(candidate.collateralSymbol || "UNKNOWN"),
    simulationStatus: String(candidate.simulationStatus || "not_run"),
    gasEth,
    gasUsd: candidate.gasUsd === null || candidate.gasUsd === undefined ? null : finiteNumber(candidate.gasUsd, "gasUsd"),
    updatedAt: String(candidate.updatedAt || input.updatedAt || "")
  };
}

/**
 * Validate a per-strategy snapshot batch (POST
 * /api/scanner/strategy-snapshot, Phase 8/10): one strategy's
 * discovery output, on that strategy's own cadence, without
 * replacing the other strategies' candidates. Every candidate must
 * belong to the declared strategyId (a batch naming another
 * strategy's candidate is rejected, not silently re-stamped), the
 * chain must be Base, and candidates are validated by the same
 * per-strategy validators as a full snapshot. The counters object
 * is passed through (bounded keys only — unknown keys are dropped
 * so a scanner cannot smuggle arbitrary state into the Monitor).
 */
const STRATEGY_SNAPSHOT_COUNTER_KEYS = Object.freeze([
  "borrowersChecked", "simulationPassed", "simulationFailed",
  "eModeSkipped", "arbStatus", "arbCandidates", "arbEvaluated",
  "arbRejected", "arbError", "arbVenuesChecked", "arbRoutesChecked",
  "morphoStatus", "morphoCandidates", "morphoMarketsMonitored",
  "morphoError"
]);

export function validateStrategySnapshot(input) {
  if (!input || typeof input !== "object") throw new Error("Strategy snapshot must be an object");
  const strategyId = String(input.strategyId || "");
  if (!STRATEGY_IDS.includes(strategyId)) throw new Error(`Unknown strategy "${strategyId}"`);
  if (Number(input.chainId) !== DEFAULT_RISK_POLICY.chainId) {
    throw new Error("Monitor adapter returned an unexpected chain ID; expected Base (8453)");
  }
  const cycleId = String(input.cycleId || "").trim();
  if (!cycleId || cycleId.length > 120) throw new Error("Strategy snapshot cycleId is required and must be at most 120 characters");
  const latestBlock = Number(input.latestBlock);
  const indexedBlock = Number(input.indexedBlock ?? input.latestBlock);
  if (!Number.isSafeInteger(latestBlock) || latestBlock <= 0) throw new Error("Invalid latestBlock");
  if (!Number.isSafeInteger(indexedBlock) || indexedBlock <= 0) throw new Error("Invalid indexedBlock");
  if (!Array.isArray(input.candidates)) throw new Error("Strategy snapshot candidates must be an array");
  const candidates = input.candidates.slice(0, 250).map((candidate) => {
    const validated = validateSnapshotCandidate(candidate, input);
    if (String(validated.strategyId || "") !== strategyId) {
      throw new Error(`Strategy snapshot for "${strategyId}" contains a candidate for "${String(validated.strategyId || "")}"`);
    }
    return validated;
  });
  const counters = {};
  if (input.counters && typeof input.counters === "object") {
    for (const key of STRATEGY_SNAPSHOT_COUNTER_KEYS) {
      if (input.counters[key] !== undefined) counters[key] = input.counters[key];
    }
  }
  return {
    chainId: 8453,
    strategyId,
    cycleId,
    status: String(input.status || "connected"),
    latestBlock,
    indexedBlock,
    updatedAt: String(input.updatedAt || new Date().toISOString()),
    counters,
    candidates
  };
}

export function evaluateCandidate(candidate, snapshot, policy = DEFAULT_RISK_POLICY) {
  const reasons = [];
  if (!candidate || typeof candidate !== "object") reasons.push("candidate_missing");
  if (!snapshot || Number(snapshot.chainId) !== policy.chainId) reasons.push("snapshot_not_base");
  if (Number(candidate?.healthFactor) >= 1 || Number(candidate?.healthFactor) <= 0) reasons.push("borrower_not_liquidatable");
  if (Number(candidate?.grossProfitUsd) < policy.minGrossProfitUsd) reasons.push("gross_profit_below_floor");
  if (Number(candidate?.netProfitUsd) < policy.minNetProfitUsd) reasons.push("net_profit_below_floor");
  if (Number(candidate?.sourceBlock) > Number(snapshot?.latestBlock)) reasons.push("candidate_from_future_block");
  if (Number(snapshot?.latestBlock) - Number(candidate?.sourceBlock) > policy.maxCandidateAgeBlocks) reasons.push("candidate_data_stale");
  if (candidate?.simulationStatus !== "passed") reasons.push("monitor_simulation_not_passed");
  return { eligible: reasons.length === 0, reasons };
}

/**
 * Validate a scanner-pushed preparation request against the current monitor
 * snapshot and the risk policy. `body` is the scanner's POST /api/scanner/prepare
 * payload; `candidate` is the matching candidate from the snapshot (or null);
 * `snapshot` is the current validated monitor snapshot.
 * Returns { eligible, reasons }. Never trusts a scanner-supplied dataHash:
 * when one is present it must equal the server-side keccak256 of tx.data.
 */
export function validatePreparationRequest(body, candidate, snapshot, policy = DEFAULT_RISK_POLICY) {
  const reasons = [];
  if (!body || typeof body !== "object") return { eligible: false, reasons: ["prepare_request_missing"] };
  if (!candidate || typeof candidate !== "object") reasons.push("candidate_missing");
  if (!snapshot || typeof snapshot !== "object") reasons.push("snapshot_missing");

  const simulationOk =
    body.status === "simulation_passed" || body.simulationStatus === "passed";
  if (!simulationOk) reasons.push("exact_simulation_not_passed");
  if (Number(body.chainId) !== policy.chainId) reasons.push("wrong_chain");
  if (candidate && String(body.candidateId || "") !== String(candidate.id)) reasons.push("candidate_id_mismatch");
  if (!candidate && !body.candidateId) reasons.push("candidate_id_mismatch");
  if (candidate && String(body.borrower || "").toLowerCase() !== String(candidate.borrower).toLowerCase()) reasons.push("borrower_mismatch");
  if (!snapshot || String(body.cycleId || "") !== String(snapshot.cycleId || "")) reasons.push("cycle_id_mismatch");
  if (!body.cycleId) reasons.push("cycle_id_missing");

  const preparedBlock = Number(body.preparedBlock);
  if (!Number.isSafeInteger(preparedBlock) || preparedBlock <= 0) {
    reasons.push("prepared_block_missing");
  } else if (snapshot && Number.isSafeInteger(Number(snapshot.latestBlock)) && Math.abs(preparedBlock - Number(snapshot.latestBlock)) > 5) {
    reasons.push("prepared_state_is_not_near_monitor_snapshot_block");
  }

  const healthFactor = Number(body.healthFactor ?? candidate?.healthFactor);
  if (!Number.isFinite(healthFactor) || healthFactor >= 1 || healthFactor <= 0) reasons.push("borrower_no_longer_liquidatable");

  const debtUsd = Number(body.debtUsd ?? candidate?.debtUsd);
  if (!Number.isFinite(debtUsd) || debtUsd <= 0) reasons.push("debt_missing_or_not_positive");

  const gross = Number(body.grossProfitUsd);
  if (!Number.isFinite(gross) || gross < policy.minGrossProfitUsd) reasons.push("gross_profit_below_floor");
  const net = Number(body.netProfitUsd);
  if (!Number.isFinite(net) || net < policy.minNetProfitUsd) reasons.push("net_profit_below_floor");

  // Fee breakdown: l2 + l1 must equal aggregate (within rounding), and both
  // the aggregate cap (0.00012 ETH) and the L2 single-fee cap apply.
  const fee = body.feeEth && typeof body.feeEth === "object" ? body.feeEth : null;
  let feeL2Wei = null;
  let feeL1Wei = null;
  let feeAggWei = null;
  if (!fee) {
    reasons.push("fee_breakdown_missing");
  } else {
    try {
      feeL2Wei = ethToWei(fee.l2);
      feeL1Wei = ethToWei(fee.l1);
      feeAggWei = ethToWei(fee.aggregate);
    } catch {
      reasons.push("fee_breakdown_invalid");
    }
    if (feeL2Wei !== null && feeL1Wei !== null && feeAggWei !== null) {
      const sum = feeL2Wei + feeL1Wei;
      const diff = sum >= feeAggWei ? sum - feeAggWei : feeAggWei - sum;
      // Rounding tolerance: 1e-12 ETH (1,000,000 wei) covers decimal rounding
      // in the scanner's ETH figures without hiding a real mismatch.
      if (diff > 1_000_000n) reasons.push("fee_breakdown_mismatch");
      const maxAggWei = ethToWei(policy.maxAggregateFeeEth);
      const maxSingleWei = ethToWei(policy.maxSingleFeeEth);
      if (feeAggWei > maxAggWei) reasons.push("aggregate_fee_cap_exceeded");
      if (feeL2Wei > maxSingleWei) reasons.push("fee_cap_exceeded_or_missing");
      if (feeAggWei <= 0n) reasons.push("fee_cap_exceeded_or_missing");
    }
  }
  // Back-compat: a lone estimatedFeeEth must agree with the aggregate fee.
  if (body.estimatedFeeEth !== undefined && body.estimatedFeeEth !== null && feeAggWei !== null) {
    try {
      const estWei = ethToWei(body.estimatedFeeEth);
      const diff = estWei >= feeAggWei ? estWei - feeAggWei : feeAggWei - estWei;
      if (diff > 1_000_000n) reasons.push("estimated_fee_mismatch");
    } catch {
      reasons.push("estimated_fee_invalid");
    }
  }

  const operatorBalanceEth = Number(body.operatorBalanceEth);
  if (!Number.isFinite(operatorBalanceEth)) {
    reasons.push("wallet_reserve_would_be_breached_or_missing");
  } else if (feeAggWei !== null) {
    try {
      if (ethToWei(operatorBalanceEth) < feeAggWei + ethToWei(policy.minRetainedEth)) {
        reasons.push("wallet_reserve_would_be_breached_or_missing");
      }
    } catch {
      reasons.push("wallet_reserve_would_be_breached_or_missing");
    }
  }

  // Flash-loan economics (amounts are wei integers; use BigInt, they exceed
  // Number safe-integer range for large liquidations).
  try {
    if (parseWei(body.flashloanAmount ?? body.liquidateAmount) <= 0n) reasons.push("flashloan_amount_missing_or_not_positive");
  } catch {
    reasons.push("flashloan_amount_missing_or_not_positive");
  }
  try {
    if (parseWei(body.premium ?? 0) < 0n) reasons.push("flashloan_premium_invalid");
  } catch {
    reasons.push("flashloan_premium_invalid");
  }
  try {
    const minOut = parseWei(body.minAmountOut ?? body.minDebtOut);
    if (minOut <= 0n) reasons.push("min_amount_out_missing_or_not_positive");
  } catch {
    reasons.push("min_amount_out_missing_or_not_positive");
  }
  try {
    if (body.minProfit !== undefined && body.minProfit !== null && parseWei(body.minProfit) < 0n) reasons.push("min_profit_invalid");
  } catch {
    reasons.push("min_profit_invalid");
  }
  if (body.debtAsset !== undefined && body.debtAsset !== null && body.debtAsset !== "" && !isAddress(body.debtAsset)) reasons.push("debt_asset_invalid");
  if (body.collateralAsset !== undefined && body.collateralAsset !== null && body.collateralAsset !== "" && !isAddress(body.collateralAsset)) reasons.push("collateral_asset_invalid");

  // Exact transaction.
  const tx = body.transaction && typeof body.transaction === "object" ? body.transaction : null;
  if (!tx) {
    reasons.push("transaction_summary_missing");
  } else {
    if (!isAddress(tx.to)) reasons.push("transaction_target_invalid");
    else if (String(tx.to).toLowerCase() !== SNIPER_ADDRESS.toLowerCase()) reasons.push("transaction_target_not_sniper_contract");
    if (!isHexData(tx.data) || String(tx.data).length < 10) reasons.push("transaction_data_invalid");
    const value = tx.value;
    let valueOk = false;
    try { valueOk = parseWeiOrEth(value ?? 0) === 0n; } catch { valueOk = false; }
    if (value === undefined || value === null) reasons.push("transaction_value_missing");
    else if (!valueOk) reasons.push("transaction_value_must_be_zero");
    if (!Number.isSafeInteger(Number(tx.gasLimit)) || Number(tx.gasLimit) <= 0) reasons.push("transaction_gas_limit_invalid");
    let maxFeeWei = null;
    let maxPriorityWei = null;
    try { maxFeeWei = parseWei(tx.maxFeePerGas); } catch { reasons.push("max_fee_per_gas_missing_or_invalid"); }
    try { maxPriorityWei = parseWei(tx.maxPriorityFeePerGas); } catch { reasons.push("max_priority_fee_missing_or_invalid"); }
    if (maxFeeWei !== null && maxFeeWei <= 0n) reasons.push("max_fee_per_gas_missing_or_invalid");
    if (maxPriorityWei !== null && maxPriorityWei < 0n) reasons.push("max_priority_fee_missing_or_invalid");
    if (maxFeeWei !== null && maxPriorityWei !== null && maxPriorityWei > maxFeeWei) reasons.push("priority_fee_exceeds_max_fee");
    // gasLimit * maxFeePerGas (L2 execution cost) + L1 data fee must fit the
    // aggregate cap. maxFeePerGas is wei; L1 fee is ETH -> wei.
    if (maxFeeWei !== null && feeL1Wei !== null && feeAggWei !== null && Number.isSafeInteger(Number(tx.gasLimit))) {
      const l2CostWei = BigInt(Number(tx.gasLimit)) * maxFeeWei;
      const totalWei = l2CostWei + feeL1Wei;
      if (totalWei > ethToWei(policy.maxAggregateFeeEth)) reasons.push("max_fee_exceeds_aggregate_cap");
    }
    if (Number(tx.chainId ?? body.chainId) !== policy.chainId) reasons.push("wrong_chain");
    if (body.dataHash) {
      if (!HASH_RE.test(String(body.dataHash))) reasons.push("transaction_data_hash_invalid");
      else if (isHexData(tx.data)) {
        try {
          if (computeCalldataHash(tx.data).toLowerCase() !== String(body.dataHash).toLowerCase()) reasons.push("calldata_hash_mismatch");
        } catch {
          reasons.push("transaction_data_invalid");
        }
      }
    }
  }

  const idempotencyKey = String(body.idempotencyKey || "").trim();
  if (!idempotencyKey || idempotencyKey.length > 120) reasons.push("idempotency_key_missing_or_invalid");

  return { eligible: reasons.length === 0, reasons };
}

/**
 * Exact field-by-field match of a transaction against a stored proposal.
 * Used before returning the tx to the wallet (approve) and at verify time.
 * Returns { eligible, valid, reasons }.
 */
export function validateWalletTransaction(tx, proposal) {
  const reasons = [];
  if (!tx || typeof tx !== "object") return { eligible: false, valid: false, reasons: ["transaction_missing"] };
  if (!proposal || typeof proposal !== "object" || !proposal.transaction) return { eligible: false, valid: false, reasons: ["proposal_missing"] };
  const expected = proposal.transaction;
  if (String(tx.to || "").toLowerCase() !== String(expected.to || "").toLowerCase()) reasons.push("transaction_to_mismatch");
  if (String(tx.value ?? "0") !== String(expected.value ?? "0")) {
    try {
      if (parseWeiOrEth(tx.value ?? 0) !== parseWeiOrEth(expected.value ?? 0)) reasons.push("transaction_value_mismatch");
    } catch {
      reasons.push("transaction_value_mismatch");
    }
  }
  if (String(tx.gasLimit ?? "") !== String(expected.gasLimit ?? "")) reasons.push("transaction_gas_limit_mismatch");
  if (tx.maxFeePerGas !== undefined && expected.maxFeePerGas !== undefined && String(tx.maxFeePerGas) !== String(expected.maxFeePerGas)) reasons.push("transaction_max_fee_mismatch");
  if (tx.maxPriorityFeePerGas !== undefined && expected.maxPriorityFeePerGas !== undefined && String(tx.maxPriorityFeePerGas) !== String(expected.maxPriorityFeePerGas)) reasons.push("transaction_priority_fee_mismatch");
  if (Number(tx.chainId ?? proposal.chainId) !== 8453) reasons.push("transaction_chain_mismatch");
  if (!isHexData(tx.data)) {
    reasons.push("transaction_data_invalid");
  } else {
    try {
      const hash = computeCalldataHash(tx.data);
      if (hash.toLowerCase() !== String(expected.dataHash || proposal.calldataHash || "").toLowerCase()) reasons.push("calldata_hash_mismatch");
      if (expected.data && String(tx.data).toLowerCase() !== String(expected.data).toLowerCase()) reasons.push("transaction_data_mismatch");
    } catch {
      reasons.push("transaction_data_invalid");
    }
  }
  const eligible = reasons.length === 0;
  return { eligible, valid: eligible, reasons };
}

/**
 * Verify an on-chain receipt against the submitted tx and the stored proposal
 * (A3 §3). Returns { eligible, valid, reasons, snipeExecuted, actualFeeEth }.
 * `tx` is the eth_getTransactionByHash result (needed for input + from).
 * snipeExecuted fields are strings (BigInt-safe) or null when absent.
 */
export function validateReceipt(receipt, tx, proposal) {
  const reasons = [];
  if (!receipt || typeof receipt !== "object") return { eligible: false, valid: false, reasons: ["receipt_missing"], snipeExecuted: null, actualFeeEth: null };
  if (!proposal || typeof proposal !== "object") return { eligible: false, valid: false, reasons: ["proposal_missing"], snipeExecuted: null, actualFeeEth: null };

  const status = receipt.status;
  const statusOk = status === 1 || status === "0x1" || status === "1";
  if (!statusOk) reasons.push("receipt_status_not_success");

  if (String(receipt.to || "").toLowerCase() !== SNIPER_ADDRESS.toLowerCase()) reasons.push("receipt_to_not_sniper_contract");
  const operatorWallet = String(proposal.operatorWallet || proposal.transaction?.operatorWallet || "").toLowerCase();
  if (!operatorWallet) reasons.push("proposal_operator_wallet_missing");
  else if (String(receipt.from || "").toLowerCase() !== operatorWallet) reasons.push("receipt_from_not_operator_wallet");
  if (tx && String(tx.from || "").toLowerCase() !== operatorWallet && operatorWallet) reasons.push("transaction_from_not_operator_wallet");

  // The mined transaction's input must hash to the stored calldata hash.
  const input = tx?.input ?? tx?.data;
  if (!input || !isHexData(input)) {
    reasons.push("transaction_input_missing");
  } else {
    try {
      if (computeCalldataHash(input).toLowerCase() !== String(proposal.calldataHash || proposal.transaction?.dataHash || "").toLowerCase()) reasons.push("calldata_hash_mismatch");
    } catch {
      reasons.push("transaction_input_invalid");
    }
  }
  if (tx && tx.to && String(tx.to).toLowerCase() !== SNIPER_ADDRESS.toLowerCase()) reasons.push("transaction_to_not_sniper_contract");
  if (tx && tx.hash && proposal.txHash && String(tx.hash).toLowerCase() !== String(proposal.txHash).toLowerCase()) reasons.push("transaction_hash_mismatch");

  // Exactly one SnipeExecuted log from the sniper, borrower matching proposal.
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  const snipeLogs = logs.filter((log) =>
    String(log?.address || "").toLowerCase() === SNIPER_ADDRESS.toLowerCase() &&
    String(log?.topics?.[0] || "").toLowerCase() === SNIPE_EXECUTED_TOPIC0.toLowerCase()
  );
  if (snipeLogs.length !== 1) {
    reasons.push(snipeLogs.length === 0 ? "snipe_executed_event_missing" : "snipe_executed_event_not_unique");
  }

  let snipeExecuted = null;
  if (snipeLogs.length === 1) {
    const log = snipeLogs[0];
    const topics = Array.isArray(log.topics) ? log.topics : [];
    const dataHex = String(log.data || "");
    if (topics.length !== 4 || !/^0x[0-9a-fA-F]{320}$/.test(dataHex)) {
      reasons.push("snipe_executed_event_malformed");
    } else {
      const topicAddress = (topic) => `0x${String(topic).slice(-40)}`.toLowerCase();
      const words = [];
      for (let i = 0; i < 5; i++) words.push(BigInt(`0x${dataHex.slice(2 + i * 64, 2 + (i + 1) * 64)}`));
      snipeExecuted = {
        borrower: topicAddress(topics[1]),
        debtAsset: topicAddress(topics[2]),
        collateralAsset: topicAddress(topics[3]),
        flashLoanAmount: words[0].toString(),
        premium: words[1].toString(),
        collateralSeized: words[2].toString(),
        debtReceived: words[3].toString(),
        netProfit: words[4].toString()
      };
      if (snipeExecuted.borrower !== String(proposal.borrower || "").toLowerCase()) reasons.push("snipe_executed_borrower_mismatch");
      if (proposal.debtAsset && snipeExecuted.debtAsset !== String(proposal.debtAsset).toLowerCase()) reasons.push("snipe_executed_debt_asset_mismatch");
      if (proposal.collateralAsset && snipeExecuted.collateralAsset !== String(proposal.collateralAsset).toLowerCase()) reasons.push("snipe_executed_collateral_asset_mismatch");
      const repay = (() => { try { return parseWei(proposal.flashloanAmount ?? proposal.liquidateAmount ?? 0); } catch { return null; } })();
      if (repay === null) {
        reasons.push("proposal_flashloan_amount_missing");
      } else {
        if (words[0] !== repay) reasons.push("snipe_executed_flashloan_amount_mismatch");
        const expectedPremium = (repay * BigInt(FLASHLOAN_PREMIUM_TOTAL_BPS)) / 10000n;
        const premiumDiff = words[1] >= expectedPremium ? words[1] - expectedPremium : expectedPremium - words[1];
        if (premiumDiff > 1n) reasons.push("snipe_executed_premium_mismatch");
      }
      const minDebtOut = (() => { try { return parseWei(proposal.minDebtOut ?? proposal.minAmountOut ?? 0); } catch { return null; } })();
      if (minDebtOut !== null && words[3] < minDebtOut) reasons.push("snipe_executed_debt_received_below_minimum");
      const minProfit = (() => { try { return parseWei(proposal.minProfit ?? 0); } catch { return null; } })();
      if (words[4] <= 0n) reasons.push("snipe_executed_no_net_profit");
      else if (minProfit !== null && words[4] < minProfit) reasons.push("snipe_executed_net_profit_below_minimum");
    }
  }

  // Actual fee paid, informational: gasUsed * effectiveGasPrice (+ L1 fee when
  // the RPC reports it). Flagged, not a failure — a successful liquidation
  // whose wallet-edited gas exceeded the cap is still a liquidation, but the
  // breach must be visible, never silently recorded as within policy.
  let actualFeeEth = null;
  let feeCapBreached = false;
  try {
    const gasUsed = parseWei(receipt.gasUsed ?? 0);
    const gasPrice = parseWei(receipt.effectiveGasPrice ?? receipt.gasPrice ?? 0);
    let totalWei = gasUsed * gasPrice;
    if (receipt.l1Fee) totalWei += parseWei(receipt.l1Fee);
    actualFeeEth = (Number(totalWei) / 1e18).toString();
    if (totalWei > ethToWei(DEFAULT_RISK_POLICY.maxAggregateFeeEth)) feeCapBreached = true;
  } catch {
    actualFeeEth = null;
  }

  const eligible = reasons.length === 0;
  return { eligible, valid: eligible, reasons, snipeExecuted, actualFeeEth, feeCapBreached };
}

/**
 * Fresh RPC-derived operator readiness: balance must cover the fee plus the
 * retained reserve, the fee must fit the aggregate cap, and any pending
 * transaction from the operator blocks a new approval (nonce/ordering risk).
 */
export function validateOperatorReadiness(input, policy = DEFAULT_RISK_POLICY) {
  const reasons = [];
  if (!input || typeof input !== "object") return { eligible: false, reasons: ["operator_readiness_missing"] };
  const balanceEth = Number(input.balanceEth);
  const feeEth = Number(input.feeEth ?? 0);
  const pendingTxCount = Number(input.pendingTxCount ?? 0);
  if (!Number.isFinite(balanceEth) || balanceEth < 0) reasons.push("operator_balance_missing");
  if (!Number.isFinite(feeEth) || feeEth < 0) reasons.push("operator_fee_missing");
  if (Number.isFinite(balanceEth) && Number.isFinite(feeEth)) {
    if (balanceEth < feeEth + policy.minRetainedEth) reasons.push("wallet_reserve_would_be_breached_or_missing");
    if (feeEth > policy.maxAggregateFeeEth) reasons.push("aggregate_fee_cap_exceeded");
  }
  if (!Number.isSafeInteger(pendingTxCount) || pendingTxCount < 0) reasons.push("pending_tx_count_invalid");
  else if (pendingTxCount > 0) reasons.push("operator_has_pending_transaction");
  return { eligible: reasons.length === 0, reasons };
}

export function validateExecutionPreparation(result, candidate, policy = DEFAULT_RISK_POLICY) {
  // Deprecated: the adapter-shaped preparation path is retired (scanner push
  // replaces it). Kept for now for backward compatibility; do not use for
  // new proposals — use validatePreparationRequest instead.
  const reasons = [];
  if (!result || typeof result !== "object") return { eligible: false, reasons: ["prepare_response_missing"] };
  if (result.status !== "simulation_passed") reasons.push("exact_simulation_not_passed");
  if (Number(result.chainId) !== policy.chainId) reasons.push("wrong_chain");
  if (String(result.candidateId || "") !== String(candidate.id)) reasons.push("candidate_id_mismatch");
  if (!result.cycleId) reasons.push("cycle_id_missing");
  if (String(result.borrower || "").toLowerCase() !== candidate.borrower) reasons.push("borrower_mismatch");
  if (!Number.isFinite(Number(result.healthFactor)) || Number(result.healthFactor) >= 1 || Number(result.healthFactor) <= 0) reasons.push("borrower_no_longer_liquidatable");
  if (!Number.isFinite(Number(result.grossProfitUsd)) || Number(result.grossProfitUsd) < policy.minGrossProfitUsd) reasons.push("gross_profit_below_floor");
  if (!Number.isFinite(Number(result.netProfitUsd)) || Number(result.netProfitUsd) < policy.minNetProfitUsd) reasons.push("net_profit_below_floor");
  if (!Number.isFinite(Number(result.estimatedFeeEth)) || Number(result.estimatedFeeEth) <= 0 || Number(result.estimatedFeeEth) > policy.maxSingleFeeEth) reasons.push("fee_cap_exceeded_or_missing");
  if (!Number.isFinite(Number(result.operatorBalanceEth)) || Number(result.operatorBalanceEth) < Number(result.estimatedFeeEth) + policy.minRetainedEth) reasons.push("wallet_reserve_would_be_breached_or_missing");
  if (!Number.isSafeInteger(Number(result.preparedBlock)) || Number(result.preparedBlock) <= 0) reasons.push("prepared_block_missing");
  if (!result.transaction || typeof result.transaction !== "object") reasons.push("transaction_summary_missing");
  if (result.transaction && !/^0x[a-fA-F0-9]{40}$/.test(String(result.transaction.to || ""))) reasons.push("transaction_target_invalid");
  if (result.transaction && !/^0x[a-fA-F0-9]{64}$/.test(String(result.transaction.dataHash || ""))) reasons.push("transaction_data_hash_invalid");
  if (result.transaction && (!Number.isSafeInteger(Number(result.transaction.gasLimit)) || Number(result.transaction.gasLimit) <= 0)) reasons.push("transaction_gas_limit_invalid");
  if (result.transaction && (!Number.isSafeInteger(Number(result.transaction.nonce)) || Number(result.transaction.nonce) < 0)) reasons.push("transaction_nonce_invalid");
  return { eligible: reasons.length === 0, reasons };
}

function finiteOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}
