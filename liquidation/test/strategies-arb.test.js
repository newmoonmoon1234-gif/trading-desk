// Worker dex_arbitrage strategy tests (Phase 2). The strategy is
// implemented for discovery/evaluation; preparation and execution stay
// blocked by the disabled gates, and reconciliation has no arb
// receipt shape yet.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createDefaultRegistry,
  createDexArbitrageStrategy,
  getExecutionGates,
  validateStrategyModule
} from "../src/domain/strategies.js";
import { STRATEGY_RISK_POLICIES } from "../src/domain/risk.js";

const snapshot = {
  chainId: 8453,
  latestBlock: 1000,
  indexedBlock: 999,
  cycleId: "cycle-1000",
  candidates: []
};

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
  const strategy = createDexArbitrageStrategy();
  assert.equal(validateStrategyModule(strategy), true);
  assert.equal(strategy.strategyId, "dex_arbitrage");
});

test("discoverOpportunities maps snapshot arb candidates and delegates without one", async () => {
  const registry = createDefaultRegistry({ env: {} });
  const delegated = await registry.invoke("dex_arbitrage", "discoverOpportunities", {});
  assert.equal(delegated.status, "delegated");
  assert.equal(delegated.implemented, true);
  const mapped = await registry.invoke("dex_arbitrage", "discoverOpportunities", {
    snapshot: { ...snapshot, candidates: [arbCandidate, { ...arbCandidate, id: "liq-1", strategyId: "aave_liquidation" }] }
  });
  assert.equal(mapped.status, "ok");
  assert.equal(mapped.opportunities.length, 1);
  assert.equal(mapped.opportunities[0].id, "arb-1");
  assert.equal(mapped.opportunities[0].buyVenue, "uniswap_v3");
});

test("evaluateOpportunity / assessRisk enforce the dex policy floors", async () => {
  const registry = createDefaultRegistry({ env: {} });
  const ok = await registry.invoke("dex_arbitrage", "evaluateOpportunity", arbCandidate, snapshot);
  assert.equal(ok.eligible, true);
  assert.deepEqual(ok.reasons, []);
  const blocked = await registry.invoke("dex_arbitrage", "assessRisk", { ...arbCandidate, netProfitUsd: 0 }, snapshot);
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.eligible, false);
  assert.ok(blocked.reasons.includes("net_profit_below_floor"));
  const profit = await registry.invoke("dex_arbitrage", "calculateNetProfit", arbCandidate);
  assert.equal(profit.netProfitUsd, 11);
  assert.equal(profit.grossProfitUsd, 20);
  const costs = await registry.invoke("dex_arbitrage", "estimateCosts", arbCandidate);
  assert.equal(costs.status, "ok");
  assert.equal(costs.gasUsd, 0.06);
});

test("prepareExecution and execute are blocked by the disabled gates; reconcile is not implemented", async () => {
  const registry = createDefaultRegistry({ env: {} });
  assert.deepEqual(getExecutionGates({}), { aave_liquidation: { prepareEnabled: true, executionEnabled: false }, dex_arbitrage: { prepareEnabled: false, executionEnabled: false }, morpho_lending: { prepareEnabled: false, executionEnabled: false } });
  assert.equal(((await registry.invoke("dex_arbitrage", "prepareExecution", {}))).status, "blocked");
  assert.equal(((await registry.invoke("dex_arbitrage", "execute", {}))).status, "blocked");
  const reconcile = await registry.invoke("dex_arbitrage", "reconcileExecution", {}, {}, {});
  assert.equal(reconcile.status, "not_implemented");
  assert.equal(reconcile.implemented, false);
  const sim = await registry.invoke("dex_arbitrage", "simulateExecution", { simulation: { passed: true, method: "requote-both-legs" } });
  assert.equal(sim.status, "passed");
  assert.equal(((await registry.invoke("dex_arbitrage", "simulateExecution", {}))).status, "delegated");
});

test("dex status is active and implemented, with gates disabled", async () => {
  const registry = createDefaultRegistry({ env: {} });
  const status = registry.getStrategyStatus("dex_arbitrage");
  assert.equal(status.status, "active");
  assert.equal(status.implemented, true);
  assert.equal(status.enabled, true);
  assert.equal(status.prepareEnabled, false);
  assert.equal(status.executionEnabled, false);
  assert.equal(STRATEGY_RISK_POLICIES.dex_arbitrage.minNetProfitUsd, 0.01);
  assert.equal(STRATEGY_RISK_POLICIES.dex_arbitrage.maxSlippageBps, 50);
});
