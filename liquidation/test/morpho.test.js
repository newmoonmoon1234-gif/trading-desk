// Phase 3 Morpho Blue lending tests (Worker side).
// Node built-ins + src/domain/morpho.js (+ the registry shape from
// src/domain/strategies.js) only. Every market value comes from MOCK
// Morpho Read API responses below — mocked results prove the math,
// never live yield.
import test from "node:test";
import assert from "node:assert/strict";
import {
  CHAIN_ID,
  MORPHO_ADDRESSES,
  RANKING_WEIGHTS,
  assessRisk,
  buildOpportunity,
  calculateNetProfit,
  createMorphoConfig,
  createMorphoLendingStrategy,
  estimateCosts,
  evaluateOpportunity,
  normalizeMarket,
  parseApyAverages,
  parseMarketRow,
  parseMarketState,
  rankMarkets,
  scoreMarket
} from "../src/domain/morpho.js";
import {
  STRATEGY_INTERFACE_METHODS,
  createAaveLiquidationStrategy,
  createDefaultRegistry,
  createStrategyRegistry,
  validateStrategyModule
} from "../src/domain/strategies.js";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const ORACLE = "0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9";
const IRM = "0x46415998764C29aB2a25CbeA6254146D50D22687";

const MARKET_A = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";
const MARKET_B = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MARKET_C = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MARKET_D = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const MARKET_E = "0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";

function marketRow(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    loan_token: USDC,
    collateral_token: CBBTC,
    oracle_address: ORACLE,
    irm_address: IRM,
    lltv_wad: "860000000000000000",
    creation_block_number: "10000000",
    creation_timestamp: 1704067200,
    ...overrides
  };
}

function marketState(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    total_supply_assets: "20000000000000",
    total_borrow_assets: "12000000000000",
    total_supply_shares: "20000000000000",
    total_borrow_shares: "12000000000000",
    fee_wad: "0",
    rate_at_target_per_second_wad: "2440400000", // ≈8% borrow APY: expm1(2.4404e-9 * 31536000)
    last_accrual_timestamp: 1790000000,
    ...overrides
  };
}

function marketApy(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    supply_apy_averages: { "6h": 0.05, "24h": 0.05, "7d": 0.045, "30d": 0.042, "90d": 0.04, "1y": 0.038 },
    borrow_apy_averages: { "6h": 0.08, "24h": 0.08, "7d": 0.075, "30d": 0.07, "90d": 0.065, "1y": 0.06 },
    ...overrides
  };
}

function marketLiquidity(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    market_liquidity: "8000000000000",
    reallocatable_liquidity: "1000000000000",
    borrow_amount_to_target_utilization: "500000000000",
    ...overrides
  };
}

// A: healthy market — 60% utilization, sustainable 4.2%, stable rates.
function bundleA() {
  return {
    config: marketRow(MARKET_A),
    state: marketState(MARKET_A),
    apy: marketApy(MARKET_A),
    liquidity: marketLiquidity(MARKET_A)
  };
}

// B: risky market — 92% utilization, LLTV 94.5%, 7d/30d diverge hard.
function bundleB() {
  return {
    config: marketRow(MARKET_B, { lltv_wad: "945000000000000000" }),
    state: marketState(MARKET_B, {
      total_supply_assets: "10000000000000",
      total_borrow_assets: "9200000000000",
      total_supply_shares: "10000000000000",
      total_borrow_shares: "9200000000000"
    }),
    apy: marketApy(MARKET_B, {
      supply_apy_averages: { "7d": 0.09, "30d": 0.03 },
      borrow_apy_averages: { "7d": 0.12, "30d": 0.05 }
    }),
    liquidity: marketLiquidity(MARKET_B, { market_liquidity: "800000000000" })
  };
}

// C: no APY averages at all — cannot produce a sustainable yield.
function bundleC() {
  return {
    config: marketRow(MARKET_C),
    state: marketState(MARKET_C, {
      total_supply_assets: "5000000000000",
      total_borrow_assets: "1000000000000",
      total_supply_shares: "5000000000000",
      total_borrow_shares: "1000000000000"
    }),
    apy: { chain_id: 8453, market_id: MARKET_C, supply_apy_averages: {}, borrow_apy_averages: {} },
    liquidity: marketLiquidity(MARKET_C, { market_liquidity: "4000000000000" })
  };
}

// D: like A but a slightly lower sustainable APY (3.8% vs 4.2%).
function bundleD() {
  return {
    config: marketRow(MARKET_D),
    state: marketState(MARKET_D),
    apy: marketApy(MARKET_D, {
      supply_apy_averages: { "7d": 0.04, "30d": 0.038 },
      borrow_apy_averages: { "7d": 0.07, "30d": 0.065 }
    }),
    liquidity: marketLiquidity(MARKET_D)
  };
}

// E: low-risk shape — LLTV 75%, otherwise like A.
function bundleE() {
  return {
    config: marketRow(MARKET_E, { lltv_wad: "750000000000000000" }),
    state: marketState(MARKET_E),
    apy: marketApy(MARKET_E),
    liquidity: marketLiquidity(MARKET_E)
  };
}

function closeTo(actual, expected, tolerance, message) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message || "value"}: expected ${expected} ± ${tolerance}, got ${actual}`
  );
}

test("morpho strategy conforms to the ten-method interface", async () => {
  const strategy = createMorphoLendingStrategy();
  assert.equal(validateStrategyModule(strategy), true);
  assert.equal(strategy.strategyId, "morpho_lending");
  for (const method of STRATEGY_INTERFACE_METHODS) {
    assert.equal(typeof strategy[method], "function", `morpho_lending.${method}`);
  }
});

test("verified Morpho addresses are the Base deployments from docs/MORPHO.md", async () => {
  assert.equal(MORPHO_ADDRESSES.morphoBlue, "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb");
  assert.equal(MORPHO_ADDRESSES.adaptiveCurveIrm, "0x46415998764C29aB2a25CbeA6254146D50D22687");
  assert.equal(MORPHO_ADDRESSES.blueBundlesV1, "0x4D28D900e381eCE4B351302f1Abe588496793A2b");
  assert.equal(CHAIN_ID, 8453);
});

test("config defaults are allowlist-only with the Phase 1 policy values", async () => {
  const config = createMorphoConfig();
  assert.deepEqual(config.marketAllowlist, []);
  assert.equal(config.allowAnyMarket, false);
  assert.equal(config.maxMarketsPerCycle, 5);
  assert.equal(config.refreshIntervalMs, 300000);
  assert.equal(config.minNetYieldBps, 7);
  assert.equal(config.maxSupplyUsd, 10000);
  const clamped = createMorphoConfig({
    marketAllowlist: [MARKET_A, "not-a-market-id", MARKET_A.toUpperCase()],
    maxMarketsPerCycle: 99,
    minNetYieldBps: -5
  });
  assert.deepEqual(clamped.marketAllowlist, [MARKET_A]);
  assert.equal(clamped.maxMarketsPerCycle, 20);
  assert.equal(clamped.minNetYieldBps, 0);
});

test("config parses the open-mode opt-in only from true / \"true\"", async () => {
  assert.equal(createMorphoConfig({ allowAnyMarket: true }).allowAnyMarket, true);
  assert.equal(createMorphoConfig({ allowAnyMarket: "true" }).allowAnyMarket, true);
  assert.equal(createMorphoConfig({ allowAnyMarket: "TRUE" }).allowAnyMarket, true);
  assert.equal(createMorphoConfig({ allowAnyMarket: false }).allowAnyMarket, false);
  assert.equal(createMorphoConfig({ allowAnyMarket: "false" }).allowAnyMarket, false);
  assert.equal(createMorphoConfig({ allowAnyMarket: "yes" }).allowAnyMarket, false);
  assert.equal(createMorphoConfig({ allowAnyMarket: 1 }).allowAnyMarket, false);
  assert.equal(createMorphoConfig({}).allowAnyMarket, false);
});

test("parseMarketRow rejects wrong chain, bad ids and bad addresses", async () => {
  assert.ok(parseMarketRow(marketRow(MARKET_A)));
  assert.equal(parseMarketRow(marketRow(MARKET_A, { chain_id: 1 })), null);
  assert.equal(parseMarketRow(marketRow(MARKET_A, { market_id: "0x1234" })), null);
  assert.equal(parseMarketRow(marketRow(MARKET_A, { loan_token: "USDC" })), null);
  assert.equal(parseMarketRow(marketRow(MARKET_A, { lltv_wad: "not-a-number" })), null);
  assert.equal(parseMarketRow(null), null);
});

test("parseMarketState and parseApyAverages validate their shapes", async () => {
  assert.ok(parseMarketState(marketState(MARKET_A)));
  assert.equal(parseMarketState(marketState(MARKET_A, { total_supply_assets: "12.5" })), null);
  const apy = parseApyAverages(marketApy(MARKET_A));
  assert.equal(apy.supplyApyAverages["30d"], 0.042);
  assert.equal(apy.borrowApyAverages["7d"], 0.075);
  assert.equal(parseApyAverages({ chain_id: 1, market_id: MARKET_A }), null);
});

test("normalizeMarket derives utilization, liquidity, published and sustainable APY", async () => {
  const market = normalizeMarket(bundleA());
  assert.ok(market);
  assert.equal(market.chainId, 8453);
  assert.equal(market.selector, `8453:${MARKET_A}`);
  assert.equal(market.utilization, 0.6);
  assert.equal(market.availableLiquidityAssets, "8000000000000");
  assert.equal(market.supplyApy.published, 0.042);
  assert.equal(market.supplyApy.publishedWindow, "30d");
  assert.equal(market.supplyApy.avg7d, 0.045);
  assert.equal(market.supplyApy.avg30d, 0.042);
  assert.equal(market.supplyApy.sustainable, 0.042);
  // Spot APY is DERIVED from rate-at-target (~8% borrow x 60% util).
  closeTo(market.borrowApy.spotDerived, 0.08, 0.002, "derived spot borrow APY");
  closeTo(market.supplyApy.spotDerived, 0.048, 0.002, "derived spot supply APY");
  assert.match(market.supplyApy.spotDerivedBasis, /derived/);
  closeTo(market.rateStability, 1 - 0.003 / 0.042, 0.001, "rate stability");
  assert.equal(market.lltv, 0.86);
  assert.equal(normalizeMarket({ config: marketRow(MARKET_A), state: marketState(MARKET_B) }), null);
  assert.equal(normalizeMarket({ config: marketRow(MARKET_A) }), null);
});

test("ranking is deterministic and orders A above D above C above B", async () => {
  const bundles = [bundleB(), bundleD(), bundleA(), bundleC()];
  const first = rankMarkets(bundles.map((b) => normalizeMarket(b)));
  const second = rankMarkets(bundles.map((b) => normalizeMarket(b)));
  assert.deepEqual(first.map((m) => m.marketId), second.map((m) => m.marketId));
  // C (no yield, but liquid and low-risk) outscores B (high utilization,
  // 94.5% LLTV, 7d/30d diverge hard) — yield is only 35 of 100 points.
  assert.deepEqual(
    first.map((m) => m.marketId),
    [MARKET_A, MARKET_D, MARKET_C, MARKET_B]
  );
  assert.deepEqual(first.map((m) => m.rank), [1, 2, 3, 4]);
  // Exact scores on the full set (max supply = A's 20M): see docs/MORPHO.md §3.
  closeTo(first[0].score, 65.52, 0.05, "market A score");
  closeTo(first[1].score, 64.5, 0.05, "market D score");
  closeTo(first[2].score, 32.31, 0.05, "market C score");
  closeTo(first[3].score, 26.09, 0.15, "market B score");
  // Shuffling the input order does not change the output order.
  const shuffled = rankMarkets([bundleC(), bundleA(), bundleB(), bundleD()].map((b) => normalizeMarket(b)));
  assert.deepEqual(shuffled.map((m) => m.marketId), [MARKET_A, MARKET_D, MARKET_C, MARKET_B]);
});

test("ranking weights sum to 100", async () => {
  const total = Object.values(RANKING_WEIGHTS).reduce((sum, w) => sum + w, 0);
  assert.equal(total, 100);
});

test("assessRisk: empty allowlist blocks everything; allowlisted A is medium, B is high, C is blocked", async () => {
  const a = normalizeMarket(bundleA());
  const blocked = assessRisk(a, {});
  assert.equal(blocked.classification, "blocked");
  assert.ok(blocked.reasons.includes("allowlist_empty"));
  assert.equal(blocked.eligible, false);

  const allowA = { marketAllowlist: [MARKET_A, MARKET_B, MARKET_C, MARKET_E] };
  const aRisk = assessRisk(a, allowA);
  assert.equal(aRisk.classification, "medium");
  assert.ok(aRisk.reasons.includes("lltv_elevated"));
  assert.equal(aRisk.eligible, true);

  const bRisk = assessRisk(normalizeMarket(bundleB()), allowA);
  assert.equal(bRisk.classification, "high");
  assert.ok(bRisk.reasons.includes("lltv_high"));
  assert.ok(bRisk.reasons.includes("utilization_high"));
  assert.ok(bRisk.reasons.includes("rate_unstable"));

  const cRisk = assessRisk(normalizeMarket(bundleC()), allowA);
  assert.equal(cRisk.classification, "blocked");
  assert.ok(cRisk.reasons.includes("no_sustainable_apy"));

  const eRisk = assessRisk(normalizeMarket(bundleE()), allowA);
  assert.equal(eRisk.classification, "low");
  assert.equal(eRisk.eligible, true);

  const zeroOracle = normalizeMarket({
    ...bundleA(),
    config: marketRow(MARKET_A, { oracle_address: "0x0000000000000000000000000000000000000000" })
  });
  assert.ok(assessRisk(zeroOracle, allowA).reasons.includes("oracle_missing"));
});

test("assessRisk: open mode replaces the allowlist with risk checks, never with no checks", async () => {
  const a = normalizeMarket(bundleA());
  const open = { allowAnyMarket: true };
  // A healthy market qualifies with an empty allowlist in open mode.
  const aRisk = assessRisk(a, open);
  assert.equal(aRisk.eligible, true);
  assert.equal(aRisk.classification, "medium");
  assert.ok(!aRisk.reasons.includes("allowlist_empty"));
  assert.ok(!aRisk.reasons.includes("not_allowlisted"));
  // An allowlist entry is irrelevant in open mode (neither required
  // nor consulted).
  assert.equal(assessRisk(a, { ...open, marketAllowlist: [MARKET_B] }).eligible, true);
  // Other hard blockers still apply in open mode: no sustainable APY.
  const cRisk = assessRisk(normalizeMarket(bundleC()), open);
  assert.equal(cRisk.classification, "blocked");
  assert.ok(cRisk.reasons.includes("no_sustainable_apy"));
  // Missing oracle still blocks in open mode.
  const zeroOracle = normalizeMarket({
    ...bundleA(),
    config: marketRow(MARKET_A, { oracle_address: "0x0000000000000000000000000000000000000000" })
  });
  assert.ok(assessRisk(zeroOracle, open).reasons.includes("oracle_missing"));
  // Unknown IRM is only a high-risk reason in closed mode (the
  // allowlist review covered it) but a hard blocker in open mode —
  // nothing else reviews the IRM there.
  const unknownIrm = normalizeMarket({
    ...bundleA(),
    config: marketRow(MARKET_A, { irm_address: "0x1111111111111111111111111111111111111111" })
  });
  const closedIrm = assessRisk(unknownIrm, { marketAllowlist: [MARKET_A] });
  assert.equal(closedIrm.eligible, true);
  assert.ok(closedIrm.reasons.includes("unknown_irm"));
  const openIrm = assessRisk(unknownIrm, open);
  assert.equal(openIrm.classification, "blocked");
  assert.ok(openIrm.reasons.includes("unknown_irm"));
  assert.equal(openIrm.eligible, false);
});

test("estimateCosts is honest about unpriced legs and uses planning gas units", async () => {
  const market = normalizeMarket(bundleA());
  const unpriced = estimateCosts(market, {});
  assert.equal(unpriced.status, "insufficient_data");
  assert.equal(unpriced.costs.feeEth, null);
  assert.equal(unpriced.costs.entryGasUnits, 200000);
  assert.equal(unpriced.costs.exitGasUnits, 180000);
  assert.equal(unpriced.costs.basis, "configured-estimate");
  const priced = estimateCosts(market, { gasPriceGwei: 1, ethPriceUsd: 3000 });
  assert.equal(priced.status, "ok");
  closeTo(priced.costs.feeEth, 0.00038, 1e-9, "380k gas units at 1 gwei");
  closeTo(priced.costs.feeUsd, 1.14, 1e-9, "fee in USD");
});

test("calculateNetProfit uses the sustainable APY and separates published from realized yield", async () => {
  const market = normalizeMarket(bundleA());
  const inputs = {
    plannedSupply: 10000,
    principalUnit: "USD",
    holdingPeriodDays: 30,
    gasPriceGwei: 2,
    ethPriceUsd: 3000
  };
  const net = calculateNetProfit(market, inputs);
  assert.equal(net.publishedSupplyApy, 0.042);
  assert.equal(net.sustainableSupplyApy, 0.042);
  // Gross uses the sustainable APY: 10000 * 4.2% * 30/365.
  closeTo(net.grossYield, 34.52, 0.01, "gross yield");
  // Costs: 380k gas * 2 gwei = 0.00076 ETH = $2.28; net is smaller.
  closeTo(net.estimatedNetYield, 32.24, 0.01, "net yield");
  assert.ok(net.estimatedRealizedYieldApy < net.publishedSupplyApy);
  closeTo(net.estimatedRealizedYieldApy, 0.03923, 0.0001, "realized yield after costs");
  assert.equal(net.costsPriced, true);

  const unpriced = calculateNetProfit(market, {});
  assert.equal(unpriced.grossYield, null);
  assert.equal(unpriced.estimatedRealizedYieldApy, 0.042);
  assert.equal(unpriced.costsPriced, false);

  const noApy = calculateNetProfit(normalizeMarket(bundleC()), inputs);
  assert.equal(noApy.status, "insufficient_data");
  assert.equal(noApy.estimatedRealizedYieldApy, null);
});

test("discoverOpportunities ranks supplied bundles and separates published from realized yield", async () => {
  const strategy = createMorphoLendingStrategy({ marketAllowlist: [MARKET_A, MARKET_B, MARKET_C, MARKET_D] });
  const inputs = { plannedSupply: 10000, principalUnit: "USD", holdingPeriodDays: 30, gasPriceGwei: 2, ethPriceUsd: 3000 };
  const result = strategy.discoverOpportunities({
    markets: [bundleB(), bundleD(), bundleA(), bundleC()],
    inputs
  });
  assert.equal(result.status, "ok");
  assert.equal(result.marketsMonitored, 4);
  assert.deepEqual(
    result.opportunities.map((o) => o.marketId),
    [MARKET_A, MARKET_D, MARKET_C, MARKET_B]
  );
  const top = result.opportunities[0];
  assert.equal(top.strategyId, "morpho_lending");
  assert.equal(top.chainId, 8453);
  assert.equal(top.loanToken, USDC.toLowerCase());
  assert.equal(top.collateralToken, CBBTC.toLowerCase());
  assert.equal(top.supplyApy.published, 0.042);
  assert.equal(top.supplyApy.avg7d, 0.045);
  assert.equal(top.supplyApy.avg30d, 0.042);
  assert.equal(top.supplyApy.sustainable, 0.042);
  assert.equal(top.utilization, 0.6);
  assert.equal(top.liquidity.availableAssets, "8000000000000");
  assert.equal(top.liquidity.totalSupplyAssets, "20000000000000");
  assert.equal(top.riskClassification, "medium");
  assert.equal(top.qualifies, true);
  assert.ok(top.confidence >= 0.9);
  assert.ok(top.estimatedRealizedYieldApy < top.publishedSupplyApy);
  // Nothing qualifies with an empty allowlist.
  const empty = createMorphoLendingStrategy();
  const emptyResult = empty.discoverOpportunities({ markets: [bundleA()] });
  assert.equal(emptyResult.opportunities[0].qualifies, false);
  assert.ok(emptyResult.opportunities[0].reasons.includes("allowlist_empty"));
});

test("discoverOpportunities in open mode qualifies any market that passes the risk checks", async () => {
  const strategy = createMorphoLendingStrategy({ allowAnyMarket: true });
  const result = strategy.discoverOpportunities({ markets: [bundleA(), bundleC()] });
  assert.equal(result.status, "ok");
  const byId = Object.fromEntries(result.opportunities.map((o) => [o.marketId, o]));
  assert.equal(byId[MARKET_A].qualifies, true);
  assert.ok(!byId[MARKET_A].reasons.includes("allowlist_empty"));
  // Market C still fails on its own risk (no sustainable APY).
  assert.equal(byId[MARKET_C].qualifies, false);
  assert.ok(byId[MARKET_C].reasons.includes("no_sustainable_apy"));
  const status = strategy.getStrategyStatus({ enabled: true });
  assert.equal(status.config.allowAnyMarket, true);
  assert.equal(status.bestQualifyingMarkets.length, 1);
  assert.equal(status.bestQualifyingMarkets[0].marketId, MARKET_A);
});

test("discoverOpportunities with no supplied data is honestly delegated", async () => {
  const strategy = createMorphoLendingStrategy();
  const result = strategy.discoverOpportunities();
  assert.equal(result.status, "delegated");
  assert.deepEqual(result.opportunities, []);
});

test("evaluateOpportunity gates on score and minimum net yield", async () => {
  const config = { marketAllowlist: [MARKET_A, MARKET_B] };
  const a = normalizeMarket(bundleA());
  const evaluated = evaluateOpportunity(a, {}, config);
  assert.equal(evaluated.eligible, true);
  assert.equal(evaluated.riskClassification, "medium");
  // Standalone evaluation has no comparison set, so the market-size
  // component (5 points) scores 0: 65.52 ranked minus 5 = 60.52.
  closeTo(evaluated.score, 60.52, 0.05, "evaluation score");
  const tooStrict = evaluateOpportunity(a, {}, { ...config, minScore: 99 });
  assert.equal(tooStrict.eligible, false);
  assert.ok(tooStrict.reasons.includes("score_below_minimum"));
  const b = normalizeMarket(bundleB());
  const bEval = evaluateOpportunity(b, {}, config);
  assert.equal(bEval.eligible, false);
  assert.ok(bEval.reasons.includes("score_below_minimum"));
});

test("prepare/simulate/execute are honestly disabled; reconcile is not applicable", async () => {
  const strategy = createMorphoLendingStrategy();
  for (const method of ["prepareExecution", "execute"]) {
    const result = strategy[method]({});
    assert.equal(result.status, "disabled");
    assert.equal(result.implemented, false);
    assert.equal(result.gates.executionEnabled, false);
  }
  const simulated = strategy.simulateExecution({});
  assert.equal(simulated.status, "not_ready");
  assert.equal(simulated.implemented, false);
  const reconciled = strategy.reconcileExecution({});
  assert.equal(reconciled.status, "not_applicable");
});

test("getStrategyStatus reports markets, best qualifying, health and freshness", async () => {
  const strategy = createMorphoLendingStrategy({ marketAllowlist: [MARKET_A, MARKET_D] });
  const before = strategy.getStrategyStatus({ enabled: true });
  assert.equal(before.marketsMonitored, 0);
  assert.equal(before.scannerHealth.lastRefreshStatus, "never");
  assert.equal(before.prepareEnabled, false);
  assert.equal(before.executionEnabled, false);
  assert.deepEqual(before.bestQualifyingMarkets, []);

  strategy.discoverOpportunities({ markets: [bundleB(), bundleD(), bundleA(), bundleC()] });
  const after = strategy.getStrategyStatus({ enabled: true });
  assert.equal(after.marketsMonitored, 4);
  assert.equal(after.scannerHealth.lastRefreshStatus, "ok");
  assert.ok(after.lastRefresh);
  assert.equal(after.bestQualifyingMarkets.length, 2);
  assert.equal(after.bestQualifyingMarkets[0].marketId, MARKET_A);
  assert.equal(after.bestQualifyingMarkets[0].publishedSupplyApy, 0.042);
  assert.equal(after.config.marketAllowlistSize, 2);
});

test("default registry wires the real Morpho module, not the scaffold", async () => {
  // Phase 4/5 integration: createDefaultRegistry registers
  // createMorphoLendingStrategy from src/domain/morpho.js, enabled
  // for discovery, with prepare/execution gates disabled.
  const registry = createDefaultRegistry({ env: {} });
  assert.equal(registry.isEnabled("morpho_lending"), true);
  const status = registry.getStrategyStatus("morpho_lending");
  assert.equal(status.implemented, true);
  assert.equal(status.status, "active");
  assert.equal(status.prepareEnabled, false);
  assert.equal(status.executionEnabled, false);
  const result = await registry.invoke("morpho_lending", "discoverOpportunities", { markets: [bundleA()] });
  assert.equal(result.status, "ok");
  assert.equal(result.opportunities.length, 1);
  assert.equal(result.opportunities[0].marketId, MARKET_A);
  assert.equal(result.opportunities[0].strategyId, "morpho_lending");
});

test("registry failure isolation: a throwing strategy cannot break morpho", async () => {
  const registry = createStrategyRegistry({ env: {} });
  registry.register(createAaveLiquidationStrategy());
  registry.register(createMorphoLendingStrategy());
  const throwing = {
    strategyId: "dex_arbitrage",
    description: "throwing test strategy",
    discoverOpportunities() { throw new Error("boom"); },
    evaluateOpportunity() { throw new Error("boom"); },
    estimateCosts() { throw new Error("boom"); },
    calculateNetProfit() { throw new Error("boom"); },
    assessRisk() { throw new Error("boom"); },
    prepareExecution() { throw new Error("boom"); },
    simulateExecution() { throw new Error("boom"); },
    execute() { throw new Error("boom"); },
    reconcileExecution() { throw new Error("boom"); },
    getStrategyStatus() { return { strategyId: "dex_arbitrage", status: "error" }; }
  };
  registry.register(throwing);
  registry.enable("morpho_lending");
  registry.enable("dex_arbitrage");
  const results = await registry.invokeAll("discoverOpportunities", {});
  assert.equal(results.dex_arbitrage.status, "error");
  assert.equal(results.morpho_lending.status, "delegated");
  assert.equal(results.aave_liquidation.status, "delegated");
  assert.equal(registry.getErrors("dex_arbitrage").length, 1);
  assert.equal(registry.getErrors("morpho_lending").length, 0);
});

test("buildOpportunity carries every required field", async () => {
  const market = rankMarkets([normalizeMarket(bundleA())])[0];
  const opp = buildOpportunity(market, null, {}, { marketAllowlist: [MARKET_A] });
  for (const field of [
    "marketId", "selector", "chainId", "loanToken", "collateralToken",
    "discoveredAt", "supplyApy", "borrowApy", "utilization", "liquidity",
    "size", "costs", "estimatedNetYieldApy", "confidence", "riskClassification"
  ]) {
    assert.ok(opp[field] !== undefined, `missing field ${field}`);
  }
  assert.equal(opp.supplyApy.avg7d, 0.045);
  assert.equal(opp.supplyApy.avg30d, 0.042);
  assert.equal(opp.chainId, 8453);
});
