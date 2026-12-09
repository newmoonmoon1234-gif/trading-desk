// Phase 1 scanner-side strategy registry tests (scanner/strategies.mjs).
// Node built-ins only; no ethers, no Worker imports.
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
  validateStrategyModule
} from "../strategies.mjs";

const BORROWER = "0x0000000000000000000000000000000000000001";

test("default registry registers all three strategies", async () => {
  const registry = createDefaultRegistry({ env: {} });
  assert.deepEqual(registry.listIds(), ["aave_liquidation", "dex_arbitrage", "morpho_lending"]);
  assert.deepEqual(STRATEGY_IDS, ["aave_liquidation", "dex_arbitrage", "morpho_lending"]);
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
  assert.throws(() => registry.disable("unknown_strategy"), /Unknown strategy/);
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
  assert.equal(status.executionEnabled, false);
});

test("aave adapter maps candidates to opportunities stamped with strategyId", async () => {
  const registry = createDefaultRegistry({ env: {} });
  const discovered = await registry.invoke("aave_liquidation", "discoverOpportunities", {
    candidates: [{ id: "cand-1", borrower: BORROWER, healthFactor: 0.9, grossProfitUsd: 30, netProfitUsd: 5 }]
  });
  assert.equal(discovered.status, "ok");
  assert.equal(discovered.opportunities[0].strategyId, "aave_liquidation");
  const evaluated = await registry.invoke("aave_liquidation", "evaluateOpportunity", discovered.opportunities[0]);
  assert.equal(evaluated.eligible, true);
  const assessed = await registry.invoke("aave_liquidation", "assessRisk", discovered.opportunities[0]);
  assert.equal(assessed.status, "ok");
  assert.equal(assessed.eligible, true);
  // With no candidates, discovery reports "delegated" — it does not invent any.
  const noCandidates = await registry.invoke("aave_liquidation", "discoverOpportunities", {});
  assert.equal(noCandidates.status, "delegated");
  assert.deepEqual(noCandidates.opportunities, []);
});

test("failure isolation: one strategy throwing must not break the others", async () => {
  const registry = createStrategyRegistry({ env: {} });
  const throwing = createAaveLiquidationStrategy();
  throwing.discoverOpportunities = () => { throw new Error("boom in scanner aave discovery"); };
  registry.register(throwing);
  registry.register(createStubStrategy("dex_arbitrage", "scaffold"));
  registry.register(createStubStrategy("morpho_lending", "scaffold"));
  registry.enable("dex_arbitrage");
  const result = await registry.invoke("aave_liquidation", "discoverOpportunities", {});
  assert.equal(result.status, "error");
  assert.match(result.error, /boom in scanner aave discovery/);
  assert.equal(registry.getErrors("aave_liquidation").length, 1);
  assert.equal(registry.getErrors("dex_arbitrage").length, 0);
  const all = await registry.invokeAll("discoverOpportunities", {});
  assert.equal(all.aave_liquidation.status, "error");
  assert.equal(all.dex_arbitrage.status, "not_implemented");
  assert.equal(all.morpho_lending.status, "disabled");
  assert.equal((await registry.invoke("aave_liquidation", "execute", {})).status, "requires_operator_approval");
});

test("async failure isolation: an async strategy that rejects returns an isolated error, never a rejected promise", async () => {
  // The Phase 3 registry gap: invoke() did not await async methods,
  // so a rejecting async strategy returned a rejected promise instead
  // of an isolated error result. The async invoke() awaits and
  // isolates rejections exactly like synchronous throws.
  const registry = createStrategyRegistry({ env: {} });
  const rejecting = createAaveLiquidationStrategy();
  rejecting.discoverOpportunities = async () => { throw new Error("async boom in scanner aave discovery"); };
  registry.register(rejecting);
  registry.register(createStubStrategy("dex_arbitrage", "scaffold"));
  registry.register(createStubStrategy("morpho_lending", "scaffold"));
  registry.enable("dex_arbitrage");
  const result = await registry.invoke("aave_liquidation", "discoverOpportunities", {});
  assert.equal(result.status, "error");
  assert.match(result.error, /async boom in scanner aave discovery/);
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
  assert.deepEqual(registry.getOpportunities("dex_arbitrage").map((o) => o.id), ["arb-1"]);
  assert.deepEqual(registry.getOpportunities("aave_liquidation"), []);
  registry.recordPerformance("morpho_lending", { realizedUsd: 0 });
  assert.equal(registry.getPerformance("morpho_lending").length, 1);
  assert.equal(registry.getPerformance("aave_liquidation").length, 0);
  registry.recordError("morpho_lending", new Error("market fetch failed"));
  assert.equal(registry.getErrors("morpho_lending").length, 1);
  assert.equal(registry.getErrors("aave_liquidation").length, 0);
  assert.equal(registry.getAllStatuses().length, 3);
});

test("execution gates: new strategies start disabled in the scanner too", async () => {
  const off = getExecutionGates({});
  assert.deepEqual(off.dex_arbitrage, { prepareEnabled: false, executionEnabled: false });
  assert.deepEqual(off.morpho_lending, { prepareEnabled: false, executionEnabled: false });
  assert.equal(off.aave_liquidation.prepareEnabled, false);
  const on = getExecutionGates({ PREPARE_ENABLED: "true", LIVE_EXECUTION_ENABLED: "true" });
  assert.equal(on.aave_liquidation.prepareEnabled, true);
  assert.equal(on.aave_liquidation.executionEnabled, true);
  assert.equal(on.dex_arbitrage.executionEnabled, false);
  const registry = createDefaultRegistry({ env: { PREPARE_ENABLED: "true" } });
  assert.equal(registry.getExecutionGates("aave_liquidation").prepareEnabled, true);
  assert.equal(registry.getExecutionGates("dex_arbitrage").prepareEnabled, false);
});
