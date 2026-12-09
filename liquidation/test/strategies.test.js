// Phase 1 multi-strategy registry tests (Worker side).
// Node built-ins + src/domain/strategies.js + src/domain/risk.js only;
// no Durable Object / agents SDK needed.
import test from "node:test";
import assert from "node:assert/strict";
import {
  STRATEGY_IDS,
  STRATEGY_INTERFACE_METHODS,
  createAaveLiquidationStrategy,
  createDefaultRegistry,
  createStrategyRegistry,
  createStubStrategy,
  getExecutionGates,
  parseArbAllowAnyPair,
  parseMorphoAllowAnyMarket,
  parseMorphoMarketAllowlist,
  validateStrategyModule
} from "../src/domain/strategies.js";
import {
  DEFAULT_RISK_POLICY,
  DEFAULT_TUNING,
  STRATEGY_RISK_POLICIES,
  clampTuning,
  validateMonitorSnapshot,
  validateStrategyRiskPolicy,
  validateTuningPatch
} from "../src/domain/risk.js";

const BORROWER = "0x0000000000000000000000000000000000000001";

function validSnapshot() {
  return {
    chainId: 8453,
    cycleId: "scan-20261128-000000-01",
    latestBlock: 62700010,
    indexedBlock: 62700007,
    updatedAt: "2026-11-28T22:00:05.000Z",
    counters: {},
    candidates: [{
      id: "cand-1",
      borrower: BORROWER,
      healthFactor: 0.98,
      debtUsd: 30000,
      collateralUsd: 32000,
      grossProfitUsd: 100,
      netProfitUsd: 50,
      sourceBlock: 62700009,
      debtAsset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bd029029",
      debtSymbol: "USDC",
      collateralAsset: "0x4200000000000000000000000000000000000042",
      collateralSymbol: "WETH",
      simulationStatus: "passed"
    }]
  };
}

test("default registry registers all three strategies", async () => {
  const registry = createDefaultRegistry({ env: {} });
  assert.deepEqual(registry.listIds(), ["aave_liquidation", "dex_arbitrage", "morpho_lending"]);
  assert.deepEqual(STRATEGY_IDS, ["aave_liquidation", "dex_arbitrage", "morpho_lending"]);
  for (const id of STRATEGY_IDS) assert.equal(registry.has(id), true);
});

test("every registered strategy conforms to the ten-method interface", async () => {
  const registry = createDefaultRegistry({ env: {} });
  for (const id of STRATEGY_IDS) {
    assert.equal(validateStrategyModule(registry.get(id)), true);
    for (const method of STRATEGY_INTERFACE_METHODS) {
      assert.equal(typeof registry.get(id)[method], "function", `${id}.${method}`);
    }
  }
});

test("validateStrategyModule rejects a definition missing interface methods", async () => {
  assert.throws(
    () => validateStrategyModule({ strategyId: "dex_arbitrage", discoverOpportunities() {} }),
    /missing interface methods/
  );
  assert.throws(() => validateStrategyModule({ strategyId: "nope" }), /Unknown strategyId/);
  assert.throws(() => createDefaultRegistry({ env: {} }).register(createStubStrategy("dex_arbitrage", "dup")), /already registered/);
});

test("enable/disable state is per strategy; morpho discovery is enabled, dex discovery starts enabled", async () => {
  const registry = createDefaultRegistry({ env: {} });
  assert.equal(registry.isEnabled("aave_liquidation"), true);
  assert.equal(registry.isEnabled("dex_arbitrage"), true);
  // Phase 4/5: the real Morpho module is wired in, so morpho is
  // enabled for discovery — but its prepare/execution gates stay
  // disabled, so enabling it can never cause a preparation or an
  // execution.
  assert.equal(registry.isEnabled("morpho_lending"), true);
  assert.deepEqual(registry.getExecutionGates("morpho_lending"), { prepareEnabled: false, executionEnabled: false });
  registry.disable("dex_arbitrage");
  assert.equal(registry.isEnabled("dex_arbitrage"), false);
  assert.equal(registry.isEnabled("morpho_lending"), true);
  registry.disable("aave_liquidation");
  assert.equal(registry.isEnabled("aave_liquidation"), false);
  assert.throws(() => registry.enable("unknown_strategy"), /Unknown strategy/);
});

test("scaffold strategies return honest not_implemented states, never fake opportunities", async () => {
  // Morpho is no longer a scaffold (Phase 4/5 wires the real module),
  // so the scaffold behaviour is checked on a standalone stub.
  const registry = createStrategyRegistry({ env: {} });
  registry.register(createStubStrategy("dex_arbitrage", "stub for test"));
  registry.enable("dex_arbitrage");
  for (const method of ["discoverOpportunities", "evaluateOpportunity", "estimateCosts", "calculateNetProfit", "assessRisk", "prepareExecution", "simulateExecution", "execute", "reconcileExecution"]) {
    const result = await registry.invoke("dex_arbitrage", method, {});
    assert.equal(result.status, "not_implemented", `dex_arbitrage.${method}`);
    assert.equal(result.implemented, false);
    assert.deepEqual(result.opportunities, []);
  }
  const status = registry.getStrategyStatus("dex_arbitrage");
  assert.equal(status.status, "not_implemented");
  assert.equal(status.implemented, false);
  assert.equal(status.executionEnabled, false);
  assert.equal(status.prepareEnabled, false);
});

test("aave adapter delegates to existing infra and stamps strategyId", async () => {
  const registry = createDefaultRegistry({ env: {} });
  const discovered = await registry.invoke("aave_liquidation", "discoverOpportunities", { snapshot: validSnapshot() });
  assert.equal(discovered.status, "ok");
  assert.equal(discovered.opportunities.length, 1);
  assert.equal(discovered.opportunities[0].strategyId, "aave_liquidation");
  const opportunity = discovered.opportunities[0];
  const evaluated = await registry.invoke("aave_liquidation", "evaluateOpportunity", opportunity, validSnapshot());
  assert.equal(evaluated.eligible, true);
  assert.deepEqual(evaluated.reasons, []);
  const profit = await registry.invoke("aave_liquidation", "calculateNetProfit", opportunity);
  assert.equal(profit.netProfitUsd, 50);
  const executed = await registry.invoke("aave_liquidation", "execute", opportunity);
  assert.equal(executed.status, "requires_operator_approval");
  // With no snapshot, discovery reports "delegated" — it does not invent candidates.
  const noSnapshot = await registry.invoke("aave_liquidation", "discoverOpportunities", {});
  assert.equal(noSnapshot.status, "delegated");
  assert.deepEqual(noSnapshot.opportunities, []);
});

test("failure isolation: one strategy throwing must not break the others", async () => {
  const registry = createStrategyRegistry({ env: {} });
  const throwing = createAaveLiquidationStrategy();
  throwing.discoverOpportunities = () => { throw new Error("boom in aave discovery"); };
  registry.register(throwing);
  registry.register(createStubStrategy("dex_arbitrage", "scaffold"));
  registry.register(createStubStrategy("morpho_lending", "scaffold"));
  registry.enable("dex_arbitrage");
  const result = await registry.invoke("aave_liquidation", "discoverOpportunities", {});
  assert.equal(result.status, "error");
  assert.match(result.error, /boom in aave discovery/);
  // The error is recorded against aave only.
  assert.equal(registry.getErrors("aave_liquidation").length, 1);
  assert.equal(registry.getErrors("dex_arbitrage").length, 0);
  // The other strategies still answer.
  const all = await registry.invokeAll("discoverOpportunities", {});
  assert.equal(all.aave_liquidation.status, "error");
  assert.equal(all.dex_arbitrage.status, "not_implemented");
  assert.equal(all.morpho_lending.status, "disabled");
  // Aave still works for its other methods after the failure.
  assert.equal(((await registry.invoke("aave_liquidation", "execute", {}))).status, "requires_operator_approval");
});

test("async failure isolation: an async strategy that rejects returns an isolated error, never a rejected promise", async () => {
  // The Phase 3 registry gap: invoke() did not await async methods,
  // so a rejecting async strategy returned a rejected promise instead
  // of an isolated error result. The async invoke() awaits and
  // isolates rejections exactly like synchronous throws.
  const registry = createStrategyRegistry({ env: {} });
  const rejecting = createAaveLiquidationStrategy();
  rejecting.discoverOpportunities = async () => { throw new Error("async boom in aave discovery"); };
  registry.register(rejecting);
  registry.register(createStubStrategy("dex_arbitrage", "scaffold"));
  registry.register(createStubStrategy("morpho_lending", "scaffold"));
  registry.enable("dex_arbitrage");
  const result = await registry.invoke("aave_liquidation", "discoverOpportunities", {});
  assert.equal(result.status, "error");
  assert.match(result.error, /async boom in aave discovery/);
  assert.equal(registry.getErrors("aave_liquidation").length, 1);
  const all = await registry.invokeAll("discoverOpportunities", {});
  assert.equal(all.aave_liquidation.status, "error");
  assert.equal(all.dex_arbitrage.status, "not_implemented");
  assert.equal(all.morpho_lending.status, "disabled");
  // A resolving async strategy still returns its value through invoke.
  const resolving = createAaveLiquidationStrategy();
  resolving.discoverOpportunities = async () => ({ strategyId: "aave_liquidation", status: "ok", opportunities: [] });
  const registry2 = createStrategyRegistry({ env: {} });
  registry2.register(resolving);
  const ok = await registry2.invoke("aave_liquidation", "discoverOpportunities", {});
  assert.equal(ok.status, "ok");
});

test("per-strategy state is independent: config, opportunities, performance, errors", async () => {
  const registry = createDefaultRegistry({ env: {} });
  registry.setConfig("dex_arbitrage", { maxPairs: 3 });
  assert.deepEqual(registry.getConfig("dex_arbitrage"), { maxPairs: 3 });
  assert.deepEqual(registry.getConfig("aave_liquidation"), {});
  registry.recordOpportunity("dex_arbitrage", { id: "arb-1" });
  registry.recordOpportunity("aave_liquidation", { id: "liq-1" });
  assert.deepEqual(registry.getOpportunities("dex_arbitrage").map((o) => o.id), ["arb-1"]);
  assert.deepEqual(registry.getOpportunities("aave_liquidation").map((o) => o.id), ["liq-1"]);
  registry.recordPerformance("morpho_lending", { realizedUsd: 0 });
  assert.equal(registry.getPerformance("morpho_lending").length, 1);
  assert.equal(registry.getPerformance("aave_liquidation").length, 0);
  registry.recordError("morpho_lending", new Error("market fetch failed"));
  assert.equal(registry.getErrors("morpho_lending").length, 1);
  assert.equal(registry.getErrors("aave_liquidation").length, 0);
  const statuses = registry.getAllStatuses();
  assert.equal(statuses.length, 3);
  assert.equal(statuses.find((s) => s.strategyId === "dex_arbitrage").opportunityCount, 1);
  assert.equal(statuses.find((s) => s.strategyId === "morpho_lending").errorCount, 1);
});

test("execution gates: new strategies start disabled; aave follows LIVE_EXECUTION_ENABLED", async () => {
  const off = getExecutionGates({});
  assert.deepEqual(off.dex_arbitrage, { prepareEnabled: false, executionEnabled: false });
  assert.deepEqual(off.morpho_lending, { prepareEnabled: false, executionEnabled: false });
  assert.equal(off.aave_liquidation.executionEnabled, false);
  const live = getExecutionGates({ LIVE_EXECUTION_ENABLED: "true" });
  assert.equal(live.aave_liquidation.executionEnabled, true);
  assert.equal(live.dex_arbitrage.executionEnabled, false);
  const registry = createDefaultRegistry({ env: { LIVE_EXECUTION_ENABLED: "true" } });
  assert.equal(registry.getStrategyStatus("aave_liquidation").executionEnabled, true);
  assert.equal(registry.getStrategyStatus("dex_arbitrage").executionEnabled, false);
  assert.equal(registry.getExecutionGates("morpho_lending").prepareEnabled, false);
});

test("open-mode env parsers: only the exact string \"true\" opts in", async () => {
  assert.deepEqual(parseMorphoMarketAllowlist({ MORPHO_MARKET_ALLOWLIST: " 0xAA, , 0xBB " }), ["0xaa", "0xbb"]);
  assert.deepEqual(parseMorphoMarketAllowlist({}), []);
  assert.deepEqual(parseMorphoMarketAllowlist({ MORPHO_MARKET_ALLOWLIST: undefined }), []);
  for (const parse of [parseMorphoAllowAnyMarket, parseArbAllowAnyPair]) {
    assert.equal(parse({}), false);
    assert.equal(parse({ MORPHO_ALLOW_ANY_MARKET: "true", ARB_ALLOW_ANY_PAIR: "true" }), true);
    assert.equal(parse({ MORPHO_ALLOW_ANY_MARKET: "TRUE", ARB_ALLOW_ANY_PAIR: "TRUE" }), true);
    assert.equal(parse({ MORPHO_ALLOW_ANY_MARKET: "false", ARB_ALLOW_ANY_PAIR: "false" }), false);
    assert.equal(parse({ MORPHO_ALLOW_ANY_MARKET: "yes", ARB_ALLOW_ANY_PAIR: "yes" }), false);
    assert.equal(parse({ MORPHO_ALLOW_ANY_MARKET: "1", ARB_ALLOW_ANY_PAIR: "1" }), false);
  }
  // Each parser reads only its own var.
  assert.equal(parseMorphoAllowAnyMarket({ ARB_ALLOW_ANY_PAIR: "true" }), false);
  assert.equal(parseArbAllowAnyPair({ MORPHO_ALLOW_ANY_MARKET: "true" }), false);
});

test("createDefaultRegistry threads the open-mode flags from env, default off", async () => {
  const closed = createDefaultRegistry({ env: {} });
  assert.equal(closed.getStrategyStatus("morpho_lending").config.allowAnyMarket, false);
  const openMorpho = createDefaultRegistry({ env: { MORPHO_ALLOW_ANY_MARKET: "true" } });
  assert.equal(openMorpho.getStrategyStatus("morpho_lending").config.allowAnyMarket, true);
  // An explicit morphoConfig wins over env.
  const explicit = createDefaultRegistry({ env: { MORPHO_ALLOW_ANY_MARKET: "true" }, morphoConfig: { allowAnyMarket: false } });
  assert.equal(explicit.getStrategyStatus("morpho_lending").config.allowAnyMarket, false);

  // Dex: a USDC/USDbC candidate is rejected by default and accepted
  // in open mode (same floors, same premium math, only the pair
  // rule changes).
  const snapshot = { chainId: 8453, latestBlock: 1000 };
  const candidate = {
    strategyId: "dex_arbitrage",
    pair: "USDC/USDbC",
    tokenIn: "USDC",
    tokenOut: "USDbC",
    tokenInAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    tokenOutAddress: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA",
    amountInUsd: 1000,
    grossProfitUsd: 20,
    netProfitUsd: 11,
    flashloanAmount: "1000000000",
    flashloanPremiumWei: "500000",
    minRepayWei: "1000500000",
    slippageBps: 50,
    simulationStatus: "passed",
    sourceBlock: 999
  };
  const closedEval = await closed.invoke("dex_arbitrage", "evaluateOpportunity", candidate, snapshot);
  assert.equal(closedEval.eligible, false);
  assert.ok(closedEval.reasons.includes("arbitrage_pair_not_allowlisted"));
  const open = createDefaultRegistry({ env: { ARB_ALLOW_ANY_PAIR: "true" } });
  const openEval = await open.invoke("dex_arbitrage", "evaluateOpportunity", candidate, snapshot);
  assert.deepEqual(openEval, { strategyId: "dex_arbitrage", eligible: true, reasons: [] });
});

test("aave risk policy keeps DEFAULT_RISK_POLICY values exactly", async () => {
  assert.deepEqual(STRATEGY_RISK_POLICIES.aave_liquidation, DEFAULT_RISK_POLICY);
  // Owner direction 2026-12-07: $0.01 minimum net after fees.
  assert.equal(STRATEGY_RISK_POLICIES.aave_liquidation.minGrossProfitUsd, 0);
  assert.equal(STRATEGY_RISK_POLICIES.aave_liquidation.minNetProfitUsd, 0.01);
  assert.equal(STRATEGY_RISK_POLICIES.aave_liquidation.maxAggregateFeeEth, 0.00012);
  assert.equal(STRATEGY_RISK_POLICIES.aave_liquidation.maxProposalTtlMs, 180000);
});

test("per-strategy policy validation accepts all three defaults and rejects bad policies", async () => {
  for (const id of STRATEGY_IDS) {
    const result = validateStrategyRiskPolicy(STRATEGY_RISK_POLICIES[id], id);
    assert.deepEqual(result, { eligible: true, reasons: [] }, id);
  }
  assert.deepEqual(validateStrategyRiskPolicy({ ...STRATEGY_RISK_POLICIES.dex_arbitrage, chainId: 1 }, "dex_arbitrage").eligible, false);
  assert.deepEqual(validateStrategyRiskPolicy({ ...STRATEGY_RISK_POLICIES.dex_arbitrage, maxAggregateFeeEth: 1 }, "dex_arbitrage").reasons, ["risk_policy_aggregate_fee_above_cap"]);
  assert.deepEqual(validateStrategyRiskPolicy({ ...STRATEGY_RISK_POLICIES.dex_arbitrage, maxSlippageBps: 500 }, "dex_arbitrage").eligible, false);
  assert.deepEqual(validateStrategyRiskPolicy({ ...STRATEGY_RISK_POLICIES.morpho_lending, maxSupplyUsd: 0 }, "morpho_lending").eligible, false);
  assert.deepEqual(validateStrategyRiskPolicy(null, "aave_liquidation"), { eligible: false, reasons: ["risk_policy_missing"] });
  assert.deepEqual(validateStrategyRiskPolicy(STRATEGY_RISK_POLICIES.aave_liquidation, "unknown"), { eligible: false, reasons: ["unknown_strategy_id"] });
});

test("per-strategy tuning keys validate and clamp with the existing pattern", async () => {
  assert.equal(DEFAULT_TUNING.dexArbitrageMaxPairsPerCycle, 5);
  assert.equal(DEFAULT_TUNING.dexArbitrageQuoteTimeoutMs, 3000);
  assert.equal(DEFAULT_TUNING.morphoMaxMarketsPerCycle, 5);
  assert.equal(DEFAULT_TUNING.morphoMarketRefreshMs, 300000);
  const next = validateTuningPatch(clampTuning(null), { dexArbitrageMaxPairsPerCycle: 12, morphoMarketRefreshMs: 120000 });
  assert.equal(next.dexArbitrageMaxPairsPerCycle, 12);
  assert.equal(next.morphoMarketRefreshMs, 120000);
  // Out-of-bounds values clamp, Aave keys untouched.
  const clamped = clampTuning({ dexArbitrageMaxPairsPerCycle: 99, dexArbitrageQuoteTimeoutMs: 1, scanBatchSize: 99 });
  assert.equal(clamped.dexArbitrageMaxPairsPerCycle, 20);
  assert.equal(clamped.dexArbitrageQuoteTimeoutMs, 1000);
  assert.equal(clamped.scanBatchSize, 10);
  assert.throws(() => validateTuningPatch(clampTuning(null), { dexArbitrageQuoteTimeoutMs: "fast" }), /must be a number/);
  assert.throws(() => validateTuningPatch(clampTuning(null), { minGrossProfitUsd: 1 }), /safeguard/);
});

test("validateMonitorSnapshot stamps strategyId on candidates", async () => {
  const snapshot = validateMonitorSnapshot(validSnapshot());
  assert.equal(snapshot.candidates[0].strategyId, "aave_liquidation");
  const explicit = validSnapshot();
  explicit.candidates[0].strategyId = "dex_arbitrage";
  assert.equal(validateMonitorSnapshot(explicit).candidates[0].strategyId, "dex_arbitrage");
});
