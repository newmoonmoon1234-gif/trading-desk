// Morpho Blue lending strategy — scanner-side discovery module (Phase 3).
//
// Discovery + evaluation only. NO execution: supply/withdraw execution
// lands in Phase 7 behind the MORPHO_PREPARE_ENABLED /
// MORPHO_EXECUTION_ENABLED gates (both default false). prepareExecution /
// simulateExecution / execute below return honest disabled states and
// never build, sign, or send a transaction.
//
// Data source: the public Morpho Blue Read API (https://api.morpho.org,
// no API key). This module is the ONLY place that fetches it: its
// async discoverOpportunities() lists markets (cursor pagination),
// fetches per-market state + APY averages, ranks them, and returns
// opportunity records. The Worker-side twin (src/domain/morpho.js)
// ranks supplied market data but never fetches.
//
// PURE CORE MIRROR: the pure functions in this file (config, parsers,
// normalizeMarket, scoreMarket, rankMarkets, assessRisk, estimateCosts,
// calculateNetProfit, evaluateOpportunity, buildOpportunity) mirror
// src/domain/morpho.js verbatim. The scanner registry is intentionally
// dependency-free (no Worker imports), so the core is duplicated rather
// than shared. If you change scoring or risk logic here, change it in
// src/domain/morpho.js too and keep the cross-suite ranking fixtures
// in test/morpho.test.js and scanner/test/morpho.test.js identical.
//
// Published APY vs estimated realized yield — the distinction matters:
//   - "published" APY = a realized average straight from the Read API
//     (supply_apy_averages["30d"], falling back to "7d", then "24h").
//     It excludes Merkl rewards. It is a backward-looking average, not
//     a promise of future yield.
//   - "spot" APY = a DERIVED estimate from the market's current
//     rate-at-target (state.rate_at_target_per_second_wad). The v0 Read
//     API has no instant/spot APY field, so this is computed, labelled
//     derived, and never presented as a published rate.
//   - "sustainable" APY = min(7d, 30d) realized averages when both
//     exist — the conservative yield the ranking and net-yield math use.
//   - "estimated realized yield" = sustainable APY minus the annualized
//     cost rate (entry+exit gas amortized over the holding period).
//     It is an estimate, and it is always reported next to the
//     published APY so the two can never be confused.

export const STRATEGY_ID = "morpho_lending";
export const CHAIN_ID = 8453;
export const MORPHO_READ_API_BASE = "https://api.morpho.org";
export const SECONDS_PER_YEAR = 31536000;
export const WAD = 10n ** 18n;

// --- Verified Morpho contract addresses on Base (chain 8453) ---
// Verified 2026-11-29 against the sources listed in docs/MORPHO.md.
// No address here comes from memory: each was corroborated by at
// least two independent sources (Morpho docs / Basescan verified
// contract names / Morpho forum deployment posts). Bundler3 is listed
// only to mark it DEPRECATED — new code must not use it; Phase 7 uses
// BlueBundlesV1 (or direct Morpho calls).
export const MORPHO_ADDRESSES = Object.freeze({
  morphoBlue: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  adaptiveCurveIrm: "0x46415998764C29aB2a25CbeA6254146D50D22687",
  blueBundlesV1: "0x4D28D900e381eCE4B351302f1Abe588496793A2b",
  vaultV2Factory: "0x4501125508079A99ebBebCE205DeC9593C2b5857",
  metaMorphoFactoryV11: "0xFf62A7c278C62eD665133147129245053Bbf5918",
  bluePublicAllocator: "0xAED282B8aD9257BB1272e93aE63A32A53621e412",
  morphoToken: "0xBAa5CC21fd487B8Fcc2F632f3F4E8D37262a0842",
  // DEPRECATED — do not use in new code. Listed so nobody re-adds it.
  bundler3Deprecated: "0x6BFd8137e702540E7A42B74178A4a49Ba43920C4"
});

// Known IRM addresses: markets using one of these get no "unknown IRM"
// risk penalty. Anything else is not blocked, just penalised — an
// unknown IRM needs a human review before the market can qualify.
export const KNOWN_IRM_ADDRESSES = Object.freeze([
  MORPHO_ADDRESSES.adaptiveCurveIrm.toLowerCase()
]);

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// Gas planning estimates for cost math (NOT measured on-chain).
// Labelled as configured estimates everywhere they surface; Phase 7
// must replace them with measured gas from the supply/withdraw
// executor's exact simulation before any real execution.
export const ESTIMATED_SUPPLY_GAS_UNITS = 200000;
export const ESTIMATED_WITHDRAW_GAS_UNITS = 180000;

// --- Config ---
// Defaults mirror the Phase 1 policy/tuning values where they exist:
// minNetApyBps 50 == STRATEGY_RISK_POLICIES.morpho_lending.minNetApyBps,
// maxSupplyUsd 10000 == its maxSupplyUsd, maxMarketsPerCycle 5 and
// refreshIntervalMs 300000 == DEFAULT_TUNING morpho* values.
// marketAllowlist starts EMPTY and the strategy is allowlist-only:
// with an empty allowlist no market qualifies (discovery still ranks
// and reports markets for monitoring). Add a market id only after a
// human has reviewed its oracle, IRM, LLTV and collateral.
// OPEN MODE (operator decision, 2026-11-29): setting
// allowAnyMarket to true replaces the allowlist with risk checks —
// any market may qualify, but only if it passes the full validation
// in assessRisk (oracle present, known-good IRM, LLTV ≤ 0.98,
// live liquidity/utilization, sustainable APY) and the adapter's
// entry checks (approved loan/collateral tokens, on-chain market
// verification, caps). The flag is an explicit opt-in
// (MORPHO_ALLOW_ANY_MARKET env var); an empty allowlist with the
// flag off still blocks everything, so open mode can never happen
// by accident. Mirror of src/domain/morpho.js — keep in sync.
export const DEFAULT_MORPHO_CONFIG = Object.freeze({
  chainId: CHAIN_ID,
  apiBaseUrl: MORPHO_READ_API_BASE,
  marketAllowlist: Object.freeze([]),
  allowAnyMarket: false,
  maxMarketsPerCycle: 5,
  refreshIntervalMs: 300000,
  minNetYieldBps: 50,
  maxSupplyUsd: 10000,
  minScore: 50,
  holdingPeriodDays: 30,
  requestTimeoutMs: 10000,
  maxRetries: 2,
  maxListPages: 20,
  listLimit: 100,
  // Phase 7 execution limits (src/domain/morpho-execution.js).
  // approvedAssets defaults EMPTY: no loan token may be supplied
  // until the operator explicitly approves it.
  maxTotalCapitalUsd: 50000,
  maxCapitalPerMarketUsd: 10000,
  maxOperationalExposureUsd: 50000,
  approvedAssets: Object.freeze([]),
  maxTxGasUnits: 500000,
  minRetainedEth: 0.00015,
  minRateStability: 0.5,
  priceMaxAgeMs: 300000,
  reconciliationToleranceBps: 100
});

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function isMarketId(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function isAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function toFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseBigIntString(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/**
 * Validate/normalize Morpho config overrides. Unknown keys are dropped;
 * allowlist entries must be 32-byte market ids; numeric bounds are
 * clamped. Never throws.
 */
export function createMorphoConfig(overrides = {}) {
  const source = (overrides && typeof overrides === "object") ? overrides : {};
  const config = { ...DEFAULT_MORPHO_CONFIG, marketAllowlist: [], approvedAssets: [] };
  if (typeof source.apiBaseUrl === "string" && source.apiBaseUrl.length > 0) {
    config.apiBaseUrl = source.apiBaseUrl.replace(/\/+$/, "");
  }
  if (Array.isArray(source.marketAllowlist)) {
    config.marketAllowlist = [...new Set(
      source.marketAllowlist.filter((id) => isMarketId(id)).map((id) => id.toLowerCase())
    )];
  }
  // Open mode is an explicit opt-in only: a boolean true, or the
  // string "true" (as it arrives from env vars). Anything else —
  // including an empty allowlist on its own — leaves it off.
  config.allowAnyMarket = source.allowAnyMarket === true
    || String(source.allowAnyMarket || "").toLowerCase() === "true";
  config.maxMarketsPerCycle = clampInt(source.maxMarketsPerCycle, 1, 20, DEFAULT_MORPHO_CONFIG.maxMarketsPerCycle);
  config.refreshIntervalMs = clampInt(source.refreshIntervalMs, 60000, 600000, DEFAULT_MORPHO_CONFIG.refreshIntervalMs);
  config.minNetYieldBps = clampInt(source.minNetYieldBps, 0, 10000, DEFAULT_MORPHO_CONFIG.minNetYieldBps);
  config.maxSupplyUsd = clampInt(source.maxSupplyUsd, 1, 100000000, DEFAULT_MORPHO_CONFIG.maxSupplyUsd);
  config.minScore = clampInt(source.minScore, 0, 100, DEFAULT_MORPHO_CONFIG.minScore);
  config.holdingPeriodDays = clampInt(source.holdingPeriodDays, 1, 365, DEFAULT_MORPHO_CONFIG.holdingPeriodDays);
  config.requestTimeoutMs = clampInt(source.requestTimeoutMs, 1000, 60000, DEFAULT_MORPHO_CONFIG.requestTimeoutMs);
  if (Array.isArray(source.approvedAssets)) {
    config.approvedAssets = [...new Set(
      source.approvedAssets.filter((a) => isAddress(a)).map((a) => a.toLowerCase())
    )];
  }
  config.maxTotalCapitalUsd = clampInt(source.maxTotalCapitalUsd, 0, 1000000000, DEFAULT_MORPHO_CONFIG.maxTotalCapitalUsd);
  config.maxCapitalPerMarketUsd = clampInt(source.maxCapitalPerMarketUsd, 0, 1000000000, DEFAULT_MORPHO_CONFIG.maxCapitalPerMarketUsd);
  config.maxOperationalExposureUsd = clampInt(source.maxOperationalExposureUsd, 0, 1000000000, DEFAULT_MORPHO_CONFIG.maxOperationalExposureUsd);
  config.maxTxGasUnits = clampInt(source.maxTxGasUnits, 50000, 2000000, DEFAULT_MORPHO_CONFIG.maxTxGasUnits);
  const minRetained = Number(source.minRetainedEth);
  config.minRetainedEth = Number.isFinite(minRetained) ? Math.min(Math.max(minRetained, 0), 1) : DEFAULT_MORPHO_CONFIG.minRetainedEth;
  const minStability = Number(source.minRateStability);
  config.minRateStability = Number.isFinite(minStability) ? Math.min(Math.max(minStability, 0), 1) : DEFAULT_MORPHO_CONFIG.minRateStability;
  config.priceMaxAgeMs = clampInt(source.priceMaxAgeMs, 1000, 3600000, DEFAULT_MORPHO_CONFIG.priceMaxAgeMs);
  config.reconciliationToleranceBps = clampInt(source.reconciliationToleranceBps, 0, 10000, DEFAULT_MORPHO_CONFIG.reconciliationToleranceBps);
  config.maxRetries = clampInt(source.maxRetries, 0, 5, DEFAULT_MORPHO_CONFIG.maxRetries);
  config.maxListPages = clampInt(source.maxListPages, 1, 100, DEFAULT_MORPHO_CONFIG.maxListPages);
  config.listLimit = clampInt(source.listLimit, 1, 1000, DEFAULT_MORPHO_CONFIG.listLimit);
  return Object.freeze({ ...config, marketAllowlist: Object.freeze(config.marketAllowlist), approvedAssets: Object.freeze(config.approvedAssets) });
}

/**
 * Build Morpho config overrides from scanner env vars (docs/MORPHO.md
 * section 6). Only set keys are returned — createMorphoConfig applies
 * defaults and clamps for the rest. Unknown/invalid values are dropped
 * by createMorphoConfig (bad allowlist entries are filtered there).
 * MORPHO_ENABLED is the discovery kill-switch and is read by the
 * scanner cycle in index.mjs, not here.
 */
export function morphoConfigFromEnv(env = {}) {
  const overrides = {};
  if (env.MORPHO_API_BASE_URL) overrides.apiBaseUrl = String(env.MORPHO_API_BASE_URL);
  if (env.MORPHO_MARKET_ALLOWLIST) {
    overrides.marketAllowlist = String(env.MORPHO_MARKET_ALLOWLIST)
      .split(",").map((s) => s.trim()).filter(Boolean);
  }
  // Open mode (operator decision): any market may qualify, subject
  // to the full risk checks — never the accidental result of an
  // empty allowlist. Only the exact string "true" opts in.
  if (env.MORPHO_ALLOW_ANY_MARKET !== undefined) {
    overrides.allowAnyMarket = String(env.MORPHO_ALLOW_ANY_MARKET).toLowerCase() === "true";
  }
  if (env.MORPHO_MAX_MARKETS_PER_CYCLE !== undefined) overrides.maxMarketsPerCycle = Number(env.MORPHO_MAX_MARKETS_PER_CYCLE);
  if (env.MORPHO_MARKET_REFRESH_MS !== undefined) overrides.refreshIntervalMs = Number(env.MORPHO_MARKET_REFRESH_MS);
  if (env.MORPHO_MIN_NET_YIELD_BPS !== undefined) overrides.minNetYieldBps = Number(env.MORPHO_MIN_NET_YIELD_BPS);
  if (env.MORPHO_MAX_SUPPLY_USD !== undefined) overrides.maxSupplyUsd = Number(env.MORPHO_MAX_SUPPLY_USD);
  // Phase 7 execution limits. Approved assets default empty: no loan
  // token may be supplied until the operator explicitly approves it.
  if (env.MORPHO_MAX_TOTAL_CAPITAL_USD !== undefined) overrides.maxTotalCapitalUsd = Number(env.MORPHO_MAX_TOTAL_CAPITAL_USD);
  if (env.MORPHO_MAX_CAPITAL_PER_MARKET_USD !== undefined) overrides.maxCapitalPerMarketUsd = Number(env.MORPHO_MAX_CAPITAL_PER_MARKET_USD);
  if (env.MORPHO_APPROVED_ASSETS) {
    overrides.approvedAssets = String(env.MORPHO_APPROVED_ASSETS)
      .split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (env.MORPHO_MAX_TX_GAS_UNITS !== undefined) overrides.maxTxGasUnits = Number(env.MORPHO_MAX_TX_GAS_UNITS);
  return overrides;
}

// --- Read API response parsers ---
// Each returns a normalized object or null (with the reason recorded by
// the caller). They never throw on malformed input: a bad row is
// skipped and counted, never fatal to the whole cycle.

/** GET /v0/blue/markets row: immutable market configuration. */
export function parseMarketRow(row) {
  if (!row || typeof row !== "object") return null;
  if (Number(row.chain_id) !== CHAIN_ID) return null;
  if (!isMarketId(row.market_id)) return null;
  if (!isAddress(row.loan_token) || !isAddress(row.collateral_token)) return null;
  if (!isAddress(row.oracle_address) || !isAddress(row.irm_address)) return null;
  const lltv = parseBigIntString(row.lltv_wad);
  if (lltv === null) return null;
  return {
    chainId: CHAIN_ID,
    marketId: String(row.market_id).toLowerCase(),
    loanToken: String(row.loan_token).toLowerCase(),
    collateralToken: String(row.collateral_token).toLowerCase(),
    oracleAddress: String(row.oracle_address).toLowerCase(),
    irmAddress: String(row.irm_address).toLowerCase(),
    lltvWad: String(row.lltv_wad),
    lltv: Number(lltv) / 1e18,
    creationBlockNumber: row.creation_block_number != null ? String(row.creation_block_number) : null,
    creationTimestamp: toFiniteNumber(row.creation_timestamp)
  };
}

/** GET /v0/blue/markets/{selector}/state: live totals, fee, rate-at-target. */
export function parseMarketState(data) {
  if (!data || typeof data !== "object") return null;
  if (Number(data.chain_id) !== CHAIN_ID) return null;
  if (!isMarketId(data.market_id)) return null;
  const totalSupply = parseBigIntString(data.total_supply_assets);
  const totalBorrow = parseBigIntString(data.total_borrow_assets);
  const fee = parseBigIntString(data.fee_wad);
  const rateAtTarget = parseBigIntString(data.rate_at_target_per_second_wad);
  if (totalSupply === null || totalBorrow === null || fee === null || rateAtTarget === null) return null;
  return {
    chainId: CHAIN_ID,
    marketId: String(data.market_id).toLowerCase(),
    totalSupplyAssets: String(data.total_supply_assets),
    totalBorrowAssets: String(data.total_borrow_assets),
    totalSupplyShares: data.total_supply_shares != null ? String(data.total_supply_shares) : null,
    totalBorrowShares: data.total_borrow_shares != null ? String(data.total_borrow_shares) : null,
    feeWad: String(data.fee_wad),
    fee: Number(fee) / 1e18,
    rateAtTargetPerSecondWad: String(data.rate_at_target_per_second_wad),
    rateAtTargetPerSecond: Number(rateAtTarget) / 1e18,
    lastAccrualTimestamp: toFiniteNumber(data.last_accrual_timestamp)
  };
}

/** GET /v0/blue/markets/{selector}/apy-averages: realized APY averages. */
export function parseApyAverages(data) {
  if (!data || typeof data !== "object") return null;
  if (Number(data.chain_id) !== CHAIN_ID) return null;
  if (!isMarketId(data.market_id)) return null;
  const pick = (obj) => {
    if (!obj || typeof obj !== "object") return {};
    const out = {};
    for (const window of ["6h", "24h", "7d", "30d", "90d", "1y"]) {
      const value = toFiniteNumber(obj[window]);
      if (value !== null) out[window] = value;
    }
    return out;
  };
  return {
    chainId: CHAIN_ID,
    marketId: String(data.market_id).toLowerCase(),
    supplyApyAverages: pick(data.supply_apy_averages),
    borrowApyAverages: pick(data.borrow_apy_averages)
  };
}

/** GET /v0/blue/markets/{selector}/liquidity: best-effort, may be null. */
export function parseMarketLiquidity(data) {
  if (!data || typeof data !== "object") return null;
  if (Number(data.chain_id) !== CHAIN_ID) return null;
  if (!isMarketId(data.market_id)) return null;
  const marketLiquidity = parseBigIntString(data.market_liquidity);
  if (marketLiquidity === null) return null;
  return {
    chainId: CHAIN_ID,
    marketId: String(data.market_id).toLowerCase(),
    marketLiquidity: String(data.market_liquidity),
    reallocatableLiquidity: data.reallocatable_liquidity != null ? String(data.reallocatable_liquidity) : null,
    borrowAmountToTargetUtilization: data.borrow_amount_to_target_utilization != null
      ? String(data.borrow_amount_to_target_utilization)
      : null
  };
}

// --- Normalization ---

/**
 * Merge one market's config + state + APY averages (+ optional
 * liquidity) into a single normalized market record. Every value traces
 * to an API response or a deterministic calculation from one; nothing
 * is invented. Returns null when config or state is missing/invalid
 * (APY averages may be absent — the market is then ranked with
 * sustainable APY null and blocked from qualifying).
 */
export function normalizeMarket(bundle = {}) {
  const config = parseMarketRow(bundle.config);
  const state = parseMarketState(bundle.state);
  if (!config || !state) return null;
  if (config.marketId !== state.marketId) return null;
  const apy = bundle.apy ? parseApyAverages(bundle.apy) : null;
  const liquidity = bundle.liquidity ? parseMarketLiquidity(bundle.liquidity) : null;

  const totalSupply = BigInt(state.totalSupplyAssets);
  const totalBorrow = BigInt(state.totalBorrowAssets);
  const availableLiquidity = totalSupply >= totalBorrow ? totalSupply - totalBorrow : 0n;
  // Utilization via integer math (1e6 precision), then a float.
  const utilization = totalSupply > 0n
    ? Number((totalBorrow * 1000000n) / totalSupply) / 1e6
    : 0;

  const supplyAvg = apy ? apy.supplyApyAverages : {};
  const borrowAvg = apy ? apy.borrowApyAverages : {};
  const avg7d = supplyAvg["7d"] ?? null;
  const avg30d = supplyAvg["30d"] ?? null;
  const borrowAvg7d = borrowAvg["7d"] ?? null;
  const borrowAvg30d = borrowAvg["30d"] ?? null;

  // Published APY: the longest realized average the API returned.
  // (30d preferred; 7d, then 24h.) Excludes rewards by API design.
  let publishedSupplyApy = null;
  let publishedApyWindow = null;
  for (const window of ["30d", "7d", "24h"]) {
    if (supplyAvg[window] !== undefined) {
      publishedSupplyApy = supplyAvg[window];
      publishedApyWindow = window;
      break;
    }
  }
  // Sustainable APY: the conservative min of the 7d/30d realized
  // averages. A market that only spiked in the last week does not get
  // to rank on the spike.
  const windows = [avg7d, avg30d].filter((v) => v !== null);
  const sustainableSupplyApy = windows.length > 0 ? Math.min(...windows) : null;

  // Spot APY, DERIVED (the v0 Read API has no instant APY field):
  // borrow APY from the IRM rate-at-target, then supply APY as
  // borrow x utilization x (1 - fee). Labelled derived everywhere.
  const borrowApySpotDerived = Math.expm1(state.rateAtTargetPerSecond * SECONDS_PER_YEAR);
  const supplyApySpotDerived = borrowApySpotDerived * utilization * (1 - state.fee);

  // Rate stability from 7d vs 30d divergence. One window only -> 0.5
  // (unknown, neutral). No windows -> 0 (no evidence of stability).
  let rateStability = 0;
  if (avg7d !== null && avg30d !== null) {
    const denom = Math.max(Math.abs(avg30d), 1e-9);
    rateStability = Math.min(Math.max(1 - Math.abs(avg7d - avg30d) / denom, 0), 1);
  } else if (avg7d !== null || avg30d !== null) {
    rateStability = 0.5;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const ageDays = config.creationTimestamp !== null
    ? Math.max(0, (nowSeconds - config.creationTimestamp) / 86400)
    : null;

  return {
    strategyId: STRATEGY_ID,
    chainId: CHAIN_ID,
    marketId: config.marketId,
    selector: `${CHAIN_ID}:${config.marketId}`,
    loanToken: config.loanToken,
    collateralToken: config.collateralToken,
    oracleAddress: config.oracleAddress,
    irmAddress: config.irmAddress,
    lltv: config.lltv,
    lltvWad: config.lltvWad,
    creationTimestamp: config.creationTimestamp,
    ageDays,
    totalSupplyAssets: state.totalSupplyAssets,
    totalBorrowAssets: state.totalBorrowAssets,
    totalSupplyShares: state.totalSupplyShares,
    totalBorrowShares: state.totalBorrowShares,
    availableLiquidityAssets: availableLiquidity.toString(),
    marketLiquidityAssets: liquidity ? liquidity.marketLiquidity : null,
    reallocatableLiquidityAssets: liquidity ? liquidity.reallocatableLiquidity : null,
    utilization,
    fee: state.fee,
    rateAtTargetPerSecond: state.rateAtTargetPerSecond,
    lastAccrualTimestamp: state.lastAccrualTimestamp,
    supplyApy: {
      spotDerived: supplyApySpotDerived,
      spotDerivedBasis: "derived from rate_at_target_per_second_wad; not a published rate",
      published: publishedSupplyApy,
      publishedWindow: publishedApyWindow,
      avg7d,
      avg30d,
      sustainable: sustainableSupplyApy
    },
    borrowApy: {
      spotDerived: borrowApySpotDerived,
      avg7d: borrowAvg7d,
      avg30d: borrowAvg30d
    },
    rateStability,
    fetchedAt: bundle.fetchedAt || new Date().toISOString()
  };
}

// --- Scoring (deterministic) ---
//
// Weights (documented here and in docs/MORPHO.md):
//   sustainable yield ....... 35   (sustainable APY, 0 at 0%, full at >=10%)
//   rate stability .......... 20   (1 - |7d-30d| divergence, see normalizeMarket)
//   withdrawal liquidity .... 15   (1 - utilization: what fraction is withdrawable)
//   utilization band ........ 10   (1.0 inside 40-80%, linear falloff to 0 at 5% / 95%)
//   market size .............  5   (log-scaled total supply vs the largest market evaluated)
//   risk posture ............ 15   (1 - penalties: LLTV, unknown IRM, fee)
// Total 100. Ranking sorts by (score desc, sustainable APY desc,
// marketId asc) — the same inputs always produce the same order.

export const RANKING_WEIGHTS = Object.freeze({
  sustainableYield: 35,
  rateStability: 20,
  withdrawalLiquidity: 15,
  utilizationBand: 10,
  marketSize: 5,
  riskPosture: 15
});

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
}

export function scoreMarket(market, context = {}) {
  if (!market || typeof market !== "object") return null;
  const sustainable = market.supplyApy?.sustainable;
  const yieldScore = clamp01((sustainable ?? 0) / 0.10);
  const stabilityScore = clamp01(market.rateStability ?? 0);
  const liquidityScore = clamp01(1 - (market.utilization ?? 1));
  const utilization = market.utilization ?? 0;
  let bandScore;
  if (utilization >= 0.4 && utilization <= 0.8) bandScore = 1;
  else if (utilization < 0.4) bandScore = clamp01((utilization - 0.05) / 0.35);
  else bandScore = clamp01((0.95 - utilization) / 0.15);
  let sizeScore = 0;
  const maxSupply = context.maxTotalSupplyAssets != null ? BigInt(context.maxTotalSupplyAssets) : null;
  if (maxSupply !== null && maxSupply > 0n && market.totalSupplyAssets != null) {
    const supply = BigInt(market.totalSupplyAssets);
    if (supply > 0n) {
      sizeScore = Math.log10(1 + Number(supply)) / Math.log10(1 + Number(maxSupply));
      sizeScore = clamp01(sizeScore);
    }
  }
  let penalty = 0;
  if (market.lltv >= 0.915) penalty += 0.5;
  else if (market.lltv >= 0.86) penalty += 0.25;
  else if (market.lltv >= 0.8) penalty += 0.1;
  if (!KNOWN_IRM_ADDRESSES.includes(String(market.irmAddress || "").toLowerCase())) penalty += 0.2;
  if (market.fee >= 0.25) penalty += 0.3;
  else if (market.fee >= 0.1) penalty += 0.1;
  const riskScore = clamp01(1 - penalty);

  const components = {
    sustainableYield: yieldScore,
    rateStability: stabilityScore,
    withdrawalLiquidity: liquidityScore,
    utilizationBand: bandScore,
    marketSize: sizeScore,
    riskPosture: riskScore
  };
  let score = 0;
  for (const [key, weight] of Object.entries(RANKING_WEIGHTS)) {
    score += components[key] * weight;
  }
  return { score: Math.round(score * 100) / 100, components };
}

/** Deterministic ranking: score desc, sustainable APY desc, marketId asc. */
export function rankMarkets(markets = []) {
  const list = (Array.isArray(markets) ? markets : []).filter(Boolean);
  let maxSupply = 0n;
  for (const market of list) {
    try {
      const supply = BigInt(market.totalSupplyAssets || "0");
      if (supply > maxSupply) maxSupply = supply;
    } catch { /* ignore unparseable supply; size scores 0 */ }
  }
  const scored = list.map((market) => {
    const scoredResult = scoreMarket(market, { maxTotalSupplyAssets: maxSupply.toString() });
    return { ...market, score: scoredResult ? scoredResult.score : 0, scoreComponents: scoredResult ? scoredResult.components : null };
  });
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aSus = a.supplyApy?.sustainable ?? -1;
    const bSus = b.supplyApy?.sustainable ?? -1;
    if (bSus !== aSus) return bSus - aSus;
    return a.marketId < b.marketId ? -1 : a.marketId > b.marketId ? 1 : 0;
  });
  return scored.map((market, index) => ({ ...market, rank: index + 1 }));
}

// --- Risk ---

/**
 * Per-market risk classification. "blocked" means the market can never
 * qualify in this phase; "high"/"medium"/"low" grade the ones that
 * pass the blocks. Reasons are machine-readable strings.
 */
export function assessRisk(market, configOverrides = {}) {
  const strategyId = STRATEGY_ID;
  const config = createMorphoConfig(configOverrides);
  if (!market || typeof market !== "object" || market.chainId !== CHAIN_ID) {
    return { strategyId, status: "blocked", implemented: true, classification: "blocked", eligible: false, reasons: ["market_missing_or_wrong_chain"] };
  }
  const reasons = [];
  const blockers = [];
  if (!market.oracleAddress || market.oracleAddress === ZERO_ADDRESS) blockers.push("oracle_missing");
  if (market.utilization >= 0.95) blockers.push("utilization_too_high");
  if (market.lltv > 0.98) blockers.push("lltv_too_high");
  if (market.supplyApy?.sustainable === null || market.supplyApy?.sustainable === undefined) blockers.push("no_sustainable_apy");
  if (BigInt(market.availableLiquidityAssets || "0") <= 0n) blockers.push("no_available_liquidity");
  if (config.allowAnyMarket) {
    // Open mode replaces the allowlist with risk checks — it does
    // not remove them. With no human allowlist review per market,
    // an unknown IRM becomes a hard blocker here (in closed mode it
    // is only a high-risk reason, because the allowlist review
    // covered it). Oracle presence, LLTV, utilization, sustainable
    // APY and liquidity are already blockers above in both modes.
    if (!KNOWN_IRM_ADDRESSES.includes(String(market.irmAddress || "").toLowerCase())) blockers.push("unknown_irm");
  } else if (config.marketAllowlist.length === 0) blockers.push("allowlist_empty");
  else if (!config.marketAllowlist.includes(market.marketId)) blockers.push("not_allowlisted");
  if (blockers.length > 0) {
    return { strategyId, status: "blocked", implemented: true, classification: "blocked", eligible: false, reasons: blockers };
  }
  if (market.lltv >= 0.915) reasons.push("lltv_high");
  else if (market.lltv >= 0.8) reasons.push("lltv_elevated");
  if (!KNOWN_IRM_ADDRESSES.includes(String(market.irmAddress || "").toLowerCase())) reasons.push("unknown_irm");
  if (market.fee >= 0.25) reasons.push("fee_high");
  else if (market.fee >= 0.1) reasons.push("fee_elevated");
  if (market.utilization >= 0.9) reasons.push("utilization_high");
  else if (market.utilization >= 0.8) reasons.push("utilization_elevated");
  if ((market.rateStability ?? 0) < 0.5) reasons.push("rate_unstable");
  else if ((market.rateStability ?? 0) < 0.8) reasons.push("rate_somewhat_unstable");
  if (market.ageDays !== null && market.ageDays < 30) reasons.push("market_young");
  const highSignals = ["lltv_high", "unknown_irm", "fee_high", "utilization_high", "rate_unstable", "market_young"];
  const classification = reasons.some((r) => highSignals.includes(r))
    ? "high"
    : reasons.length > 0 ? "medium" : "low";
  return {
    strategyId,
    status: "ok",
    implemented: true,
    classification,
    eligible: true,
    reasons
  };
}

// --- Costs / net yield ---

/**
 * Entry+exit cost estimate for a supply (and later withdraw) in one
 * market. Gas units are documented planning estimates (see constants);
 * gas price / ETH price / planned size come from the caller, and any
 * leg that cannot be computed is null with the reason recorded — never
 * guessed. Costs are for a plain supply/withdraw, never for borrowing
 * (this strategy never borrows).
 */
export function estimateCosts(opportunity, inputs = {}, configOverrides = {}) {
  const strategyId = STRATEGY_ID;
  const gasPriceGwei = toFiniteNumber(inputs.gasPriceGwei);
  const ethPriceUsd = toFiniteNumber(inputs.ethPriceUsd);
  const entryGasUnits = ESTIMATED_SUPPLY_GAS_UNITS;
  const exitGasUnits = ESTIMATED_WITHDRAW_GAS_UNITS;
  const totalGasUnits = entryGasUnits + exitGasUnits;
  const feeEth = gasPriceGwei !== null ? (totalGasUnits * gasPriceGwei) / 1e9 : null;
  const feeUsd = feeEth !== null && ethPriceUsd !== null ? feeEth * ethPriceUsd : null;
  const assumptions = [
    "entry_gas_units_planning_estimate",
    "exit_gas_units_planning_estimate",
    "gas_price_from_caller_or_null",
    "no_borrow_costs_because_strategy_never_borrows"
  ];
  const costs = {
    entryGasUnits,
    exitGasUnits,
    totalGasUnits,
    gasPriceGwei,
    feeEth,
    feeUsd,
    basis: "configured-estimate",
    assumptions
  };
  if (feeEth === null) {
    return {
      strategyId,
      status: "insufficient_data",
      implemented: true,
      reason: "No gas price supplied, so the fee cannot be priced; gas units are planning estimates only.",
      costs
    };
  }
  return { strategyId, status: "ok", implemented: true, costs };
}

/**
 * Net-yield math. Gross yield uses the SUSTAINABLE APY (min of 7d/30d
 * realized averages) — never the spot derived APY and never the
 * published 30d average alone. Net yield subtracts the annualized
 * cost rate when the caller supplies enough data to price costs in
 * the same units as the principal; otherwise the net figure is null
 * and the published/sustainable APYs are still reported separately.
 * Principal may be in loan-token units (gross/net in token units) or
 * USD (gross/net in USD) — the `unit` field says which.
 */
export function calculateNetProfit(opportunity, inputs = {}, configOverrides = {}) {
  const strategyId = STRATEGY_ID;
  const config = createMorphoConfig(configOverrides);
  const market = opportunity && typeof opportunity === "object" ? opportunity : {};
  const sustainable = market.supplyApy?.sustainable;
  const published = market.supplyApy?.published ?? null;
  const holdingDays = clampInt(inputs.holdingPeriodDays, 1, 365, config.holdingPeriodDays);
  const principal = toFiniteNumber(inputs.plannedSupply);
  const principalUnit = inputs.principalUnit === "USD" ? "USD" : "loan-token";
  const base = {
    strategyId,
    status: "ok",
    implemented: true,
    publishedSupplyApy: published,
    publishedApyWindow: market.supplyApy?.publishedWindow ?? null,
    sustainableSupplyApy: sustainable ?? null,
    spotSupplyApyDerived: market.supplyApy?.spotDerived ?? null,
    holdingPeriodDays: holdingDays
  };
  if (sustainable === null || sustainable === undefined) {
    return {
      ...base,
      status: "insufficient_data",
      reason: "No sustainable APY (no 7d/30d realized averages); net yield cannot be estimated.",
      grossYield: null,
      costs: null,
      estimatedNetYield: null,
      estimatedNetYieldApy: null,
      estimatedRealizedYieldApy: null
    };
  }
  const costResult = estimateCosts(opportunity, inputs, configOverrides);
  const costs = costResult.costs;
  let annualizedCostRate = null;
  let costAmount = null;
  if (principal !== null && principal > 0) {
    if (principalUnit === "USD" && costs.feeUsd !== null) {
      costAmount = costs.feeUsd;
      annualizedCostRate = (costs.feeUsd / principal) / (holdingDays / 365);
    } else if (principalUnit === "loan-token" && costs.feeEth !== null && toFiniteNumber(inputs.loanTokenPriceUsd) !== null && toFiniteNumber(inputs.ethPriceUsd) !== null) {
      // Convert the ETH fee into loan-token units via USD prices.
      const feeUsd = costs.feeEth * inputs.ethPriceUsd;
      costAmount = feeUsd / inputs.loanTokenPriceUsd;
      annualizedCostRate = (costAmount / principal) / (holdingDays / 365);
    }
  }
  const grossYield = principal !== null && principal > 0
    ? principal * sustainable * (holdingDays / 365)
    : null;
  const estimatedNetYield = grossYield !== null && costAmount !== null
    ? grossYield - costAmount
    : null;
  const estimatedNetYieldApy = annualizedCostRate !== null
    ? sustainable - annualizedCostRate
    : sustainable;
  return {
    ...base,
    grossYield,
    grossYieldUnit: principal !== null ? principalUnit : null,
    costs,
    costAmount,
    costAmountUnit: costAmount !== null ? principalUnit : null,
    annualizedCostRate,
    estimatedNetYield,
    estimatedNetYieldApy,
    // Estimated realized yield == net APY after costs where costs are
    // priced, else the sustainable APY itself (costs unknown, not zero).
    estimatedRealizedYieldApy: estimatedNetYieldApy,
    costsPriced: costAmount !== null
  };
}

// --- Full evaluation + opportunity record ---

export function evaluateOpportunity(opportunity, inputs = {}, configOverrides = {}) {
  const strategyId = STRATEGY_ID;
  const config = createMorphoConfig(configOverrides);
  if (!opportunity || typeof opportunity !== "object" || opportunity.chainId !== CHAIN_ID) {
    return { strategyId, status: "insufficient_data", implemented: true, eligible: false, reasons: ["opportunity_missing_or_wrong_chain"] };
  }
  const risk = assessRisk(opportunity, configOverrides);
  const net = calculateNetProfit(opportunity, inputs, configOverrides);
  // Standalone score: no comparison set, so the market-size component
  // (5 points) scores 0. Ranked scores (via rankMarkets) include it.
  const scored = scoreMarket(opportunity);
  const reasons = [...risk.reasons];
  const minNetYield = config.minNetYieldBps / 10000;
  if (net.estimatedRealizedYieldApy !== null && net.estimatedRealizedYieldApy < minNetYield) {
    reasons.push("net_yield_below_minimum");
  }
  if (scored !== null && scored.score < config.minScore) reasons.push("score_below_minimum");
  const eligible = risk.eligible
    && !reasons.includes("net_yield_below_minimum")
    && !reasons.includes("score_below_minimum");
  return {
    strategyId,
    status: eligible ? "ok" : "blocked",
    implemented: true,
    eligible,
    reasons,
    score: scored ? scored.score : null,
    scoreComponents: scored ? scored.components : null,
    riskClassification: risk.classification,
    publishedSupplyApy: net.publishedSupplyApy,
    sustainableSupplyApy: net.sustainableSupplyApy,
    estimatedRealizedYieldApy: net.estimatedRealizedYieldApy,
    estimatedNetYield: net.estimatedNetYield,
    costs: net.costs
  };
}

/**
 * Build the canonical opportunity record for one ranked market. Every
 * field traces to an API response or a deterministic calculation from
 * one. Published APY and estimated realized yield are separate fields
 * in every record and in the ranking output.
 */

/**
 * Market-level liquidity signals (Phase 8/9), derived only from
 * numbers the Read API actually returned — utilization and available
 * liquidity. They describe the MARKET, not any one position: a
 * "ready" market still cannot guarantee a specific position's exit
 * size, and "constrained" never triggers an exit on its own.
 *   liquidityStatus: "liquid" (utilization < 0.8, liquidity > 0),
 *     "tight" (< 0.95, liquidity > 0), "illiquid" (>= 0.95 or no
 *     liquidity), "unknown" (data missing).
 *   exitReadiness: "ready" (liquidity > 0 and utilization < 0.95),
 *     "constrained" (liquidity > 0 but utilization >= 0.95),
 *     "unavailable" (no available liquidity), "unknown".
 */
export function deriveLiquiditySignals(market) {
  const utilization = market?.utilization;
  const available = market?.availableLiquidityAssets;
  let availableBig = null;
  try {
    availableBig = available === null || available === undefined ? null : BigInt(String(available));
  } catch {
    availableBig = null;
  }
  if (typeof utilization !== "number" || !Number.isFinite(utilization) || availableBig === null) {
    return { liquidityStatus: "unknown", exitReadiness: "unknown" };
  }
  if (availableBig <= 0n) return { liquidityStatus: "illiquid", exitReadiness: "unavailable" };
  if (utilization >= 0.95) return { liquidityStatus: "illiquid", exitReadiness: "constrained" };
  if (utilization >= 0.8) return { liquidityStatus: "tight", exitReadiness: "ready" };
  return { liquidityStatus: "liquid", exitReadiness: "ready" };
}

export function buildOpportunity(market, evaluation = null, inputs = {}, configOverrides = {}) {
  const config = createMorphoConfig(configOverrides);
  const evaluated = evaluation || evaluateOpportunity(market, inputs, configOverrides);
  const risk = assessRisk(market, configOverrides);
  const net = calculateNetProfit(market, inputs, configOverrides);
  const hasState = market.totalSupplyAssets !== undefined;
  const hasApy = market.supplyApy && (market.supplyApy.avg7d != null || market.supplyApy.avg30d != null);
  const hasLiquidity = market.marketLiquidityAssets !== null && market.marketLiquidityAssets !== undefined;
  let confidence = 0.4;
  if (hasState) confidence += 0.2;
  if (hasApy) confidence += 0.2;
  if (market.supplyApy?.avg7d != null && market.supplyApy?.avg30d != null) confidence += 0.1;
  if (hasLiquidity) confidence += 0.1;
  return {
    strategyId: STRATEGY_ID,
    id: market.selector || `${CHAIN_ID}:${market.marketId}`,
    marketId: market.marketId,
    selector: market.selector || `${CHAIN_ID}:${market.marketId}`,
    chainId: CHAIN_ID,
    loanToken: market.loanToken,
    collateralToken: market.collateralToken,
    oracleAddress: market.oracleAddress,
    irmAddress: market.irmAddress,
    lltv: market.lltv,
    discoveredAt: market.fetchedAt || new Date().toISOString(),
    fetchedAt: market.fetchedAt || new Date().toISOString(),
    supplyApy: {
      spotDerived: market.supplyApy?.spotDerived ?? null,
      spotDerivedBasis: "derived from rate_at_target_per_second_wad; not a published rate",
      published: market.supplyApy?.published ?? null,
      publishedWindow: market.supplyApy?.publishedWindow ?? null,
      avg7d: market.supplyApy?.avg7d ?? null,
      avg30d: market.supplyApy?.avg30d ?? null,
      sustainable: market.supplyApy?.sustainable ?? null
    },
    borrowApy: {
      spotDerived: market.borrowApy?.spotDerived ?? null,
      avg7d: market.borrowApy?.avg7d ?? null,
      avg30d: market.borrowApy?.avg30d ?? null
    },
    utilization: market.utilization ?? null,
    supplyApyAverages: {
      avg7d: market.supplyApy?.avg7d ?? null,
      avg30d: market.supplyApy?.avg30d ?? null
    },
    liquidityStatus: deriveLiquiditySignals(market).liquidityStatus,
    exitReadiness: deriveLiquiditySignals(market).exitReadiness,
    liquidity: {
      availableAssets: market.availableLiquidityAssets ?? null,
      totalSupplyAssets: market.totalSupplyAssets ?? null,
      totalBorrowAssets: market.totalBorrowAssets ?? null,
      marketLiquidityAssets: market.marketLiquidityAssets ?? null,
      reallocatableLiquidityAssets: market.reallocatableLiquidityAssets ?? null
    },
    size: {
      totalSupplyAssets: market.totalSupplyAssets ?? null,
      totalBorrowAssets: market.totalBorrowAssets ?? null
    },
    fee: market.fee ?? null,
    rateStability: market.rateStability ?? null,
    ageDays: market.ageDays ?? null,
    score: market.score ?? evaluated.score ?? null,
    scoreComponents: market.scoreComponents ?? evaluated.scoreComponents ?? null,
    rank: market.rank ?? null,
    costs: net.costs ?? null,
    estimatedNetYieldApy: net.estimatedRealizedYieldApy ?? null,
    estimatedRealizedYieldApy: net.estimatedRealizedYieldApy ?? null,
    estimatedNetYield: net.estimatedNetYield ?? null,
    publishedSupplyApy: market.supplyApy?.published ?? null,
    sustainableSupplyApy: market.supplyApy?.sustainable ?? null,
    confidence: Math.round(confidence * 100) / 100,
    riskClassification: risk.classification,
    qualifies: evaluated.eligible === true,
    reasons: evaluated.reasons || [],
    holdingPeriodDays: net.holdingPeriodDays ?? config.holdingPeriodDays
  };
}

// --- Morpho Read API client (scanner only; public API, no key) ---
//
// Endpoints (verified 2026-11-29 against docs.morpho.org — see
// docs/MORPHO.md):
//   GET {base}/v0/blue/markets?chain_id=8453&listed=true&limit=100
//       -> { data: [...], cursor: "<opaque>" | null } (max limit 1000)
//   GET {base}/v0/blue/markets/{chain_id}:{market_id}/state
//   GET {base}/v0/blue/markets/{chain_id}:{market_id}/apy-averages
//   GET {base}/v0/blue/markets/{chain_id}:{market_id}/liquidity
// The legacy GraphQL API (https://api.morpho.org/graphql) is NOT used:
// it shuts down 2027-01-29. Only the public base URL is used; the
// private API (private.api.morpho.org, x-api-key) is not configured.

export class MorphoApiError extends Error {
  constructor(message, status = null, retryable = false) {
    super(message);
    this.name = "MorphoApiError";
    this.status = status;
    this.retryable = retryable;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(response) {
  const raw = response?.headers?.get?.("retry-after");
  if (raw === undefined || raw === null) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 120) * 1000;
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, Math.min(date - Date.now(), 120000));
  return null;
}

/**
 * One GET with timeout + retries. Retries network errors, HTTP 429 and
 * 5xx (honouring Retry-After on 429); 4xx other than 429 is fatal.
 * `fetchImpl` is injectable so tests can pass a mock fetch.
 */
export async function fetchJson(fetchImpl, url, { timeoutMs = 10000, maxRetries = 2 } = {}) {
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new MorphoApiError("No fetch implementation available", null, false);
  }
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchFn(url, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: controller.signal
      });
      if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
        const body = await response.text().catch(() => "");
        lastError = new MorphoApiError(
          `Morpho Read API HTTP ${response.status} for ${url}: ${body.slice(0, 200)}`,
          response.status,
          true
        );
        if (attempt < maxRetries) {
          const waitMs = response.status === 429
            ? (parseRetryAfterMs(response) ?? 500 * 2 ** attempt)
            : 500 * 2 ** attempt;
          await sleep(waitMs);
          continue;
        }
        throw lastError;
      }
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new MorphoApiError(
          `Morpho Read API HTTP ${response.status} for ${url}: ${body.slice(0, 200)}`,
          response.status,
          false
        );
      }
      const json = await response.json();
      if (!json || typeof json !== "object") {
        throw new MorphoApiError(`Morpho Read API returned a non-object body for ${url}`, response.status, false);
      }
      return json;
    } catch (error) {
      if (error instanceof MorphoApiError) throw error;
      lastError = new MorphoApiError(
        `Morpho Read API request failed for ${url}: ${error?.name === "AbortError" ? "timeout" : String(error?.message || error).slice(0, 200)}`,
        null,
        true
      );
      if (attempt < maxRetries) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

/**
 * List listed Base markets with cursor pagination. Follows `cursor`
 * until null or maxListPages; invalid rows are skipped and counted,
 * never fatal. Returns { markets: [raw rows], pages, invalidRows }.
 */
export async function listMarkets(fetchImpl, configOverrides = {}) {
  const config = createMorphoConfig(configOverrides);
  const markets = [];
  let invalidRows = 0;
  let pages = 0;
  let cursor = null;
  do {
    const url = new URL(`${config.apiBaseUrl}/v0/blue/markets`);
    url.searchParams.set("chain_id", String(CHAIN_ID));
    url.searchParams.set("listed", "true");
    url.searchParams.set("limit", String(config.listLimit));
    if (cursor) url.searchParams.set("cursor", cursor);
    const json = await fetchJson(fetchImpl, url.toString(), {
      timeoutMs: config.requestTimeoutMs,
      maxRetries: config.maxRetries
    });
    if (!Array.isArray(json.data)) {
      throw new MorphoApiError("Morpho Read API list-markets response has no data array", null, false);
    }
    for (const row of json.data) {
      if (parseMarketRow(row)) markets.push(row);
      else invalidRows += 1;
    }
    pages += 1;
    cursor = typeof json.cursor === "string" && json.cursor.length > 0 ? json.cursor : null;
  } while (cursor !== null && pages < config.maxListPages);
  return { markets, pages, invalidRows };
}

/**
 * Fetch one market's detail bundle: state + APY averages (both
 * required) and liquidity (best-effort: a liquidity failure leaves
 * liquidity null and is recorded, it never fails the market).
 * Throws MorphoApiError when state or APY averages cannot be read.
 */
export async function fetchMarketBundle(fetchImpl, configOverrides = {}, marketRow, fetchedAt = new Date().toISOString()) {
  const config = createMorphoConfig(configOverrides);
  const parsed = parseMarketRow(marketRow);
  if (!parsed) throw new MorphoApiError("Cannot fetch a market bundle for an invalid market row", null, false);
  const selector = `${CHAIN_ID}:${parsed.marketId}`;
  const [stateResult, apyResult, liquidityResult] = await Promise.allSettled([
    fetchJson(fetchImpl, `${config.apiBaseUrl}/v0/blue/markets/${selector}/state`, {
      timeoutMs: config.requestTimeoutMs,
      maxRetries: config.maxRetries
    }),
    fetchJson(fetchImpl, `${config.apiBaseUrl}/v0/blue/markets/${selector}/apy-averages`, {
      timeoutMs: config.requestTimeoutMs,
      maxRetries: config.maxRetries
    }),
    fetchJson(fetchImpl, `${config.apiBaseUrl}/v0/blue/markets/${selector}/liquidity`, {
      timeoutMs: config.requestTimeoutMs,
      maxRetries: config.maxRetries
    })
  ]);
  if (stateResult.status === "rejected") throw stateResult.reason;
  if (apyResult.status === "rejected") throw apyResult.reason;
  const bundle = {
    config: marketRow,
    state: stateResult.value?.data ?? stateResult.value,
    apy: apyResult.value?.data ?? apyResult.value,
    liquidity: null,
    fetchedAt
  };
  if (liquidityResult.status === "fulfilled") {
    bundle.liquidity = liquidityResult.value?.data ?? liquidityResult.value;
  } else {
    bundle.liquidityError = String(liquidityResult.reason?.message || liquidityResult.reason).slice(0, 200);
  }
  if (!parseMarketState(bundle.state) || !parseApyAverages(bundle.apy)) {
    throw new MorphoApiError(`Morpho Read API returned an unparseable state/APY bundle for ${selector}`, null, false);
  }
  return bundle;
}

/**
 * Full discovery cycle: list markets, then fetch detail bundles for
 * up to maxMarketsPerCycle markets — allowlisted markets first (in
 * allowlist order), then the rest in list order (deterministic). In
 * open mode (allowAnyMarket) every listed market is selectable, in
 * list order — the allowlist is not consulted. Fetches are
 * sequential to stay friendly to the public API's rate limits. A
 * per-market failure skips that market and is recorded; a list
 * failure fails the whole cycle with status "error" (never a throw
 * — the registry's invokeAll must keep the other strategies
 * running). Returns the same shape as the Worker discoverOpportunities.
 */
export async function runMorphoDiscovery(fetchImpl, configOverrides = {}, inputs = {}) {
  const config = createMorphoConfig(configOverrides);
  const fetchedAt = new Date().toISOString();
  try {
    const { markets, pages, invalidRows } = await listMarkets(fetchImpl, configOverrides);
    const allowlisted = [];
    const rest = [];
    for (const row of markets) {
      const parsed = parseMarketRow(row);
      if (parsed && (config.allowAnyMarket || config.marketAllowlist.includes(parsed.marketId))) allowlisted.push(row);
      else rest.push(row);
    }
    // Open mode: every parsed row is selectable, in list order.
    // Closed mode: allowlist order first, then list order — both
    // deterministic.
    const ordered = config.allowAnyMarket
      ? allowlisted
      : [
          ...config.marketAllowlist.flatMap((id) => allowlisted.filter((row) => parseMarketRow(row)?.marketId === id)),
          ...rest
        ];
    const budget = ordered.slice(0, config.maxMarketsPerCycle);
    const bundles = [];
    const errors = [];
    for (const row of budget) {
      try {
        bundles.push(await fetchMarketBundle(fetchImpl, configOverrides, row, fetchedAt));
      } catch (error) {
        errors.push({ marketId: parseMarketRow(row)?.marketId ?? null, message: String(error?.message || error).slice(0, 400) });
      }
    }
    const normalized = [];
    let invalidBundles = 0;
    for (const bundle of bundles) {
      const market = normalizeMarket(bundle);
      if (market) normalized.push(market);
      else invalidBundles += 1;
    }
    const ranked = rankMarkets(normalized);
    const opportunities = ranked.map((market) => buildOpportunity(market, null, inputs, configOverrides));
    return {
      status: "ok",
      marketsListed: markets.length,
      listPages: pages,
      invalidRowsSkipped: invalidRows,
      marketsFetched: bundles.length,
      marketsMonitored: ranked.length,
      invalidBundlesSkipped: invalidBundles,
      errors,
      opportunities,
      fetchedAt
    };
  } catch (error) {
    return {
      status: "error",
      error: String(error?.message || error).slice(0, 400),
      errorStatus: error instanceof MorphoApiError ? error.status : null,
      marketsListed: 0,
      marketsFetched: 0,
      marketsMonitored: 0,
      errors: [{ marketId: null, message: String(error?.message || error).slice(0, 400) }],
      opportunities: [],
      fetchedAt
    };
  }
}

// --- Strategy factory (10-method interface) ---

// Execution (Phase 7) lives in ./morpho-execution.mjs and is wired
// into the factory below: prepareExecution / simulateExecution /
// execute / reconcileExecution delegate to the adapter, still gated
// by MORPHO_PREPARE_ENABLED / MORPHO_EXECUTION_ENABLED (both
// default false). Nothing here signs or sends a transaction. The
// scanner-only helpers in that module (readMorphoMarket,
// fetchLoanTokenPriceUsd, simulateMorphoCall) gather the on-chain
// inputs preparation needs; this factory stays synchronous and
// input-driven so the registry can invoke it like every other
// strategy method.
import {
  createMorphoExecutionState,
  getMorphoExecutionStatus,
  pauseMorphoExecution,
  positionTotals,
  prepareMorphoSupplyProposal,
  prepareMorphoWithdrawProposal,
  reconcileMorphoExecution,
  resumeMorphoExecution,
  validateSupplyEntry,
  validateWithdrawal
} from "./morpho-execution.mjs";

export function createMorphoLendingStrategy(configOverrides = {}, deps = {}) {
  const strategyId = STRATEGY_ID;
  const config = createMorphoConfig(configOverrides);
  // Execution gates for this instance. The registry passes the live
  // gates (createDefaultRegistry); direct construction defaults to
  // both gates off, so prepare/execute refuse until explicitly
  // enabled — exactly the Phase 3 stub behaviour, preserved.
  const gates = deps.gates || { prepareEnabled: false, executionEnabled: false };
  // Phase 7 execution state: position store, pause flag, pending
  // exposure. One store per factory instance.
  const executionState = createMorphoExecutionState({}, config);
  // fetch is injectable (tests pass a mock); defaults to global fetch.
  const fetchImpl = deps.fetch || globalThis.fetch;
  const state = {
    lastRefreshAt: null,
    lastRefreshStatus: "never",
    marketsMonitored: 0,
    marketsFetched: 0,
    ranked: [],
    errors: []
  };
  const description = "Morpho Blue lending — supply/withdraw only, no leverage, no looping, no borrowing (Phase 7: validated execution via the Morpho Blue singleton, gated by MORPHO_PREPARE_ENABLED / MORPHO_EXECUTION_ENABLED, both default false).";

  function recordError(message) {
    state.errors = [{ message: String(message).slice(0, 400), at: new Date().toISOString() }, ...state.errors].slice(0, 100);
  }

  const definition = {
    strategyId,
    description,
    config,

    /**
     * Scanner-side discovery: fetches listed Base markets from the
     * public Morpho Read API (cursor pagination), fetches state + APY
     * averages for up to maxMarketsPerCycle markets (allowlisted
     * first), ranks them, and returns opportunity records. Async —
     * callers (including the registry) must await it. API failures
     * return { status: "error", opportunities: [] } instead of
     * throwing, so a Morpho outage never breaks other strategies.
     * Pass { markets: [...] } to rank pre-fetched bundles instead
     * (same path the Worker module uses; handy for tests).
     */
    async discoverOpportunities(input = {}) {
      const fetchedAt = new Date().toISOString();
      try {
        if (Array.isArray(input?.markets)) {
        const normalized = [];
        let invalid = 0;
        for (const bundle of input.markets) {
          const market = normalizeMarket({ ...bundle, fetchedAt: bundle.fetchedAt || fetchedAt });
          if (market) normalized.push(market);
          else invalid += 1;
        }
        const ranked = rankMarkets(normalized);
        const opportunities = ranked.map((market) => buildOpportunity(market, null, input.inputs || {}, configOverrides));
        state.lastRefreshAt = fetchedAt;
        state.lastRefreshStatus = "ok";
        state.marketsMonitored = ranked.length;
        state.marketsFetched = input.markets.length;
        state.ranked = ranked;
        state.rankedOpportunities = opportunities;
        if (invalid > 0) recordError(`${invalid} market bundle(s) failed validation and were skipped`);
        return {
          strategyId,
          status: "ok",
          implemented: true,
          marketsMonitored: ranked.length,
          marketsFetched: input.markets.length,
          invalidMarketsSkipped: invalid,
          opportunities
        };
      }
      const result = await runMorphoDiscovery(fetchImpl, configOverrides, input.inputs || {});
      state.lastRefreshAt = result.fetchedAt;
      state.lastRefreshStatus = result.status === "ok" ? "ok" : "error";
      state.marketsMonitored = result.marketsMonitored;
      state.marketsFetched = result.marketsFetched;
      state.ranked = result.opportunities
        .map((opp) => ({ marketId: opp.marketId, score: opp.score, rank: opp.rank }));
      for (const error of result.errors || []) recordError(error.message);
      if (result.status !== "ok") {
        return {
          strategyId,
          status: "error",
          implemented: true,
          reason: result.error,
          errorStatus: result.errorStatus ?? null,
          marketsMonitored: 0,
          opportunities: []
        };
      }
      // Keep the full opportunity records so getStrategyStatus can
      // report the best qualifying markets without re-fetching.
      state.rankedOpportunities = result.opportunities;
      return {
        strategyId,
        status: "ok",
        implemented: true,
        marketsMonitored: result.marketsMonitored,
        marketsFetched: result.marketsFetched,
        marketsListed: result.marketsListed,
        listPages: result.listPages,
        invalidRowsSkipped: result.invalidRowsSkipped,
        invalidBundlesSkipped: result.invalidBundlesSkipped,
        perMarketErrors: result.errors,
        opportunities: result.opportunities
      };
      } catch (error) {
        // Defensive: discovery must never reject — the registry's
        // async invoke() isolates rejections too (Phase 4/5 fix), but
        // reporting here keeps the failure visible in strategy state.
        recordError(String(error?.message || error));
        state.lastRefreshAt = fetchedAt;
        state.lastRefreshStatus = "error";
        return {
          strategyId,
          status: "error",
          implemented: true,
          reason: String(error?.message || error).slice(0, 400),
          marketsMonitored: 0,
          opportunities: []
        };
      }
    },

    evaluateOpportunity(opportunity, inputs = {}) {
      return evaluateOpportunity(opportunity, inputs, configOverrides);
    },

    estimateCosts(opportunity, inputs = {}) {
      return estimateCosts(opportunity, inputs, configOverrides);
    },

    calculateNetProfit(opportunity, inputs = {}) {
      return calculateNetProfit(opportunity, inputs, configOverrides);
    },

    assessRisk(opportunity) {
      return assessRisk(opportunity, configOverrides);
    },

    /**
     * Prepare one supply (default) or withdrawal (input.kind ===
     * "withdraw") via the Phase 7 adapter. Still gated: with
     * MORPHO_PREPARE_ENABLED false this returns "disabled" and
     * builds nothing. With the gate on it validates the full entry
     * check set (or the withdrawal checks), requires a passed exact
     * eth_call simulation, and returns the Executor-ready proposal
     * (strategyId morpho_lending, Morpho Blue calldata). On-chain
     * inputs (onChainMarket, price, wallet, gas) are supplied by
     * the caller — gather them with readMorphoMarket /
     * fetchLoanTokenPriceUsd / simulateMorphoCall from
     * ./morpho-execution.mjs. It never signs or sends anything.
     */
    prepareExecution(input = {}) {
      const base = {
        ...(input || {}),
        gates,
        config: configOverrides,
        paused: executionState.paused,
        limits: executionState.limits,
        positions: { ...positionTotals(executionState.positions), pendingUsd: executionState.pendingUsd }
      };
      return String(input?.kind || "supply") === "withdraw"
        ? prepareMorphoWithdrawProposal(base)
        : prepareMorphoSupplyProposal(base);
    },

    /**
     * Simulation result passthrough (like dex_arbitrage): the exact
     * simulation runs via simulateMorphoCall (eth_call, see
     * ./morpho-execution.mjs) and its passed result is supplied as
     * { simulation }. With no simulation and the prepare gate off
     * this stays "not_ready" and unimplemented, as in Phase 3.
     */
    simulateExecution(input = {}) {
      const simulation = input?.simulation || input?.candidate?.simulation || null;
      if (simulation && typeof simulation === "object") {
        return { strategyId, status: simulation.passed ? "passed" : "failed", implemented: true, simulation, gates };
      }
      if (!gates.prepareEnabled) {
        return {
          strategyId,
          status: "not_ready",
          implemented: false,
          reason: "No Morpho supply/withdraw simulation exists while the MORPHO_PREPARE_ENABLED gate is disabled. Exact simulation (read-only eth_call against the Morpho Blue call) runs via simulateMorphoCall in ./morpho-execution.mjs; pass its result as { simulation }.",
          gates
        };
      }
      return {
        strategyId,
        status: "not_ready",
        implemented: true,
        reason: "Exact simulation runs via simulateMorphoCall in ./morpho-execution.mjs (read-only eth_call); pass its passed result as { simulation }.",
        gates
      };
    },

    /**
     * Execution is gated twice: the MORPHO gates must both be on,
     * and the proposed execution must pass the adapter's full
     * validation. Even then this only returns
     * "requires_operator_approval" — the transaction itself goes
     * through the Phase 5 Executor validation and the operator
     * approval flow. The scanner never signs or broadcasts here.
     */
    execute(input = {}) {
      if (!gates.prepareEnabled || !gates.executionEnabled) {
        return {
          strategyId,
          status: "disabled",
          implemented: false,
          reason: "Morpho execution gate is disabled. No transaction is built, signed, or sent; no market receives funds.",
          gates
        };
      }
      const base = {
        ...(input || {}),
        gates,
        config: configOverrides,
        paused: executionState.paused,
        limits: executionState.limits,
        positions: { ...positionTotals(executionState.positions), pendingUsd: executionState.pendingUsd }
      };
      const kind = String(input?.kind || input?.proposal?.kind || "supply");
      if (kind === "withdraw") {
        const validation = validateWithdrawal(base);
        if (!validation.eligible) {
          return { strategyId, status: "blocked", implemented: true, reasons: validation.reasons, checks: validation.checks, gates };
        }
      } else {
        const validation = validateSupplyEntry(base);
        if (!validation.eligible) {
          return { strategyId, status: "blocked", implemented: true, reasons: validation.reasons, checks: validation.checks, gates };
        }
      }
      return {
        strategyId,
        status: "requires_operator_approval",
        implemented: true,
        reason: "Execution requires the operator approval phrase plus a per-transaction browser-wallet signature (manual mode) or the gated auto-mode path; the registry never executes on its own. Route the prepared proposal through validateStrategyExecutionProposal first.",
        proposal: input?.proposal || null,
        transaction: input?.proposal?.transaction || null,
        gates
      };
    },

    /**
     * Receipt reconciliation: validates a Morpho receipt (status 1,
     * target is the Morpho Blue singleton, calldata is a supply or
     * withdraw call matching the proposal) and records the position
     * (supply) or updates it (withdrawal). With no receipt this is
     * "not_applicable", as in Phase 3.
     */
    reconcileExecution(receiptOrInput = {}, tx = null, proposal = null) {
      const input = receiptOrInput && typeof receiptOrInput === "object"
        && (receiptOrInput.receipt || receiptOrInput.transaction || receiptOrInput.proposal)
        ? receiptOrInput
        : { receipt: receiptOrInput, transaction: tx, proposal };
      return reconcileMorphoExecution(input, executionState.positions);
    },

    /** Emergency pause: stops new supplies immediately. Withdrawals keep working. */
    pauseExecution(reason = "operator_pause") {
      return pauseMorphoExecution(executionState, reason);
    },

    /** Recovery: only after fresh market revalidation + clean reconciliation. */
    resumeExecution(revalidation = {}) {
      return resumeMorphoExecution(executionState, revalidation);
    },

    /** Current execution state: pause flag, positions, totals, limits. */
    getExecutionState() {
      return getMorphoExecutionStatus(executionState);
    },

    getStrategyStatus(passedState = {}) {
      // Live discovery stores full opportunity records in
      // state.rankedOpportunities; the supplied-markets path stores
      // full ranked markets in state.ranked (rebuilt below).
      const qualifying = (state.rankedOpportunities || state.ranked
        .map((market) => buildOpportunity(market, null, {}, configOverrides)))
        .filter((opp) => opp.qualifies)
        .slice(0, 3)
        .map((opp) => ({
          marketId: opp.marketId,
          selector: opp.selector,
          score: opp.score,
          rank: opp.rank,
          publishedSupplyApy: opp.publishedSupplyApy,
          estimatedRealizedYieldApy: opp.estimatedRealizedYieldApy,
          riskClassification: opp.riskClassification
        }));
      return {
        strategyId,
        description,
        status: state.lastRefreshStatus === "error" ? "error" : "active",
        implemented: true,
        enabled: passedState.enabled === true,
        prepareEnabled: passedState.prepareEnabled === true,
        executionEnabled: passedState.executionEnabled === true,
        execution: getMorphoExecutionStatus(executionState),
        marketsMonitored: state.marketsMonitored,
        marketsFetched: state.marketsFetched,
        bestQualifyingMarkets: qualifying,
        scannerHealth: {
          lastRefreshAt: state.lastRefreshAt,
          lastRefreshStatus: state.lastRefreshStatus,
          marketsFetched: state.marketsFetched,
          errorCount: state.errors.length
        },
        lastRefresh: state.lastRefreshAt,
        // Errors recorded against the strategy in the registry (passed
        // in) count alongside the factory's own discovery errors.
        lastError: state.errors[0]
          ? state.errors[0].message
          : (Array.isArray(passedState.errors) && passedState.errors[0]
            ? passedState.errors[0].message
            : null),
        errorCount: state.errors.length + (Array.isArray(passedState.errors) ? passedState.errors.length : 0),
        opportunityCount: state.ranked.length + (Array.isArray(passedState.opportunities) ? passedState.opportunities.length : 0),
        config: {
          marketAllowlistSize: config.marketAllowlist.length,
          marketAllowlist: [...config.marketAllowlist],
          allowAnyMarket: config.allowAnyMarket === true,
          maxMarketsPerCycle: config.maxMarketsPerCycle,
          refreshIntervalMs: config.refreshIntervalMs,
          minNetYieldBps: config.minNetYieldBps,
          maxSupplyUsd: config.maxSupplyUsd
        }
      };
    }
  };
  return definition;
}
