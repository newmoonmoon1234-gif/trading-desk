// Scanner dex_arbitrage strategy tests (Phase 2, scanner/strategies.mjs).
// Node built-ins only; no ethers, no Worker imports.
import test from "node:test";
import assert from "node:assert/strict";
import {
  STRATEGY_IDS,
  createDefaultRegistry,
  createDexArbitrageStrategy,
  getExecutionGates,
  validateStrategyModule
} from "../strategies.mjs";

const arbCandidate = {
  id: "arb-1",
  strategyId: "dex_arbitrage",
  pair: "WETH/USDC",
  direction: "WETH->USDC->WETH",
  buyVenue: "uniswap_v3",
  sellVenue: "pancakeswap_v3",
  tokenIn: "WETH",
  tokenOut: "USDC",
  amountIn: "1000000000000000000",
  amountInUsd: 1600,
  grossProfitUsd: 20,
  netProfitUsd: 11,
  gasUsd: 0.06,
  gasEth: 0.000039,
  flashloanAmount: "1000000000000000000",
  flashloanPremiumWei: "500000000000000",
  minRepayWei: "1000500000000000000",
  slippageBps: 50,
  simulationStatus: "passed",
  sourceBlock: 999,
  quoteBlock: 999
};

test("dex strategy implements the full ten-method interface", async () => {
  assert.equal(validateStrategyModule(createDexArbitrageStrategy()), true);
  assert.equal(createDexArbitrageStrategy().strategyId, "dex_arbitrage");
});

test("discoverOpportunities maps cycle arb candidates and delegates without them", async () => {
  const registry = createDefaultRegistry({ env: {} });
  const delegated = await registry.invoke("dex_arbitrage", "discoverOpportunities", {});
  assert.equal(delegated.status, "delegated");
  assert.equal(delegated.implemented, true);
  const mapped = await registry.invoke("dex_arbitrage", "discoverOpportunities", {
    candidates: [arbCandidate, { ...arbCandidate, id: "liq-1", strategyId: "aave_liquidation" }]
  });
  assert.equal(mapped.status, "ok");
  assert.equal(mapped.opportunities.length, 1);
  assert.equal(mapped.opportunities[0].buyVenue, "uniswap_v3");
});

test("evaluateOpportunity / assessRisk enforce floors, staleness and premium math", async () => {
  const registry = createDefaultRegistry({ env: {} });
  assert.deepEqual(await registry.invoke("dex_arbitrage", "evaluateOpportunity", arbCandidate, 1000), {
    strategyId: "dex_arbitrage",
    eligible: true,
    reasons: []
  });
  const stale = await registry.invoke("dex_arbitrage", "assessRisk", arbCandidate, 1001);
  assert.equal(stale.status, "blocked");
  assert.ok(stale.reasons.includes("candidate_data_stale"));
  const poor = await registry.invoke("dex_arbitrage", "evaluateOpportunity", { ...arbCandidate, netProfitUsd: 0.5 }, 1000);
  assert.ok(poor.reasons.includes("net_profit_below_floor"));
  const badPremium = await registry.invoke("dex_arbitrage", "evaluateOpportunity", { ...arbCandidate, flashloanPremiumWei: "1" }, 1000);
  assert.ok(badPremium.reasons.includes("flashloan_premium_mismatch"));
  const profit = await registry.invoke("dex_arbitrage", "calculateNetProfit", arbCandidate);
  assert.equal(profit.netProfitUsd, 11);
  assert.equal(profit.grossProfitUsd, 20);
});

test("prepareExecution and execute are blocked by the disabled gates; reconcile is not implemented", async () => {
  const registry = createDefaultRegistry({ env: {} });
  assert.deepEqual(getExecutionGates({}), {
    aave_liquidation: { prepareEnabled: false, executionEnabled: false },
    dex_arbitrage: { prepareEnabled: false, executionEnabled: false },
    morpho_lending: { prepareEnabled: false, executionEnabled: false }
  });
  assert.equal((await registry.invoke("dex_arbitrage", "prepareExecution", {})).status, "blocked");
  assert.equal((await registry.invoke("dex_arbitrage", "execute", {})).status, "blocked");
  const reconcile = await registry.invoke("dex_arbitrage", "reconcileExecution", {});
  assert.equal(reconcile.status, "not_implemented");
  assert.equal(reconcile.implemented, false);
  const sim = await registry.invoke("dex_arbitrage", "simulateExecution", { simulation: { passed: true, method: "requote-both-legs" } });
  assert.equal(sim.status, "passed");
});

test("dex status is active and implemented, with gates disabled", async () => {
  const registry = createDefaultRegistry({ env: {} });
  const status = registry.getStrategyStatus("dex_arbitrage");
  assert.equal(status.status, "active");
  assert.equal(status.implemented, true);
  assert.equal(status.enabled, true);
  assert.equal(status.prepareEnabled, false);
  assert.equal(status.executionEnabled, false);
  assert.ok(STRATEGY_IDS.includes("dex_arbitrage"));
});
