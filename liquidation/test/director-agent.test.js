// ManagerAgent AI Strategy Director tests (Phase 4).
//
// The Director recommends ONE priority from the Monitor's
// per-strategy snapshots + recent realized performance, via Workers
// AI (fake object on env.AI) with a deterministic fallback. A
// decision is a recommendation only — never an execution
// authorization. History is persisted in Manager DO state and revised
// when new evidence (a new cycle) arrives.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);

let Agents = null;
let loadError = null;
try {
  Agents = await import("../src/agents.js");
} catch (error) {
  loadError = error;
}
const loaded = Agents !== null;
const needs = { skip: !loaded };

test("director deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof Agents.ManagerAgent, "function");
});

const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const OPERATOR = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";

function strategySnapshot(strategyId, overrides = {}) {
  return {
    strategyId,
    status: "connected",
    cycleId: "cycle-3000",
    candidateCount: 2,
    qualifyingCount: 1,
    topNetProfitUsd: 8,
    topGrossProfitUsd: 40,
    bestCandidateId: `${strategyId}-best`,
    estimatedNetYieldApy: null,
    confidence: 1,
    freshnessMs: 10000,
    lastError: null,
    riskWarnings: [],
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function snapshots(overrides = {}) {
  return {
    aave_liquidation: strategySnapshot("aave_liquidation", overrides.aave_liquidation || {}),
    dex_arbitrage: strategySnapshot("dex_arbitrage", overrides.dex_arbitrage || {}),
    morpho_lending: strategySnapshot("morpho_lending", {
      topNetProfitUsd: 4.11, topGrossProfitUsd: 4.11, estimatedNetYieldApy: 0.005,
      ...(overrides.morpho_lending || {})
    })
  };
}

async function buildWorld({ ai = undefined, snaps = null, cycleId = "cycle-3000" } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: "true",
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    AI_MODEL: "@cf/zai-org/glm-4.7-flash",
    AI_REASONING_MODEL: "@cf/openai/gpt-oss-120b",
    ...(ai !== undefined ? { AI: ai } : {}),
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) }
  };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = {
    agent: "monitor", status: "connected", chainId: 8453,
    cycleId, latestBlock: 1000, indexedBlock: 999,
    updatedAt: new Date().toISOString(), lastRefreshAt: new Date().toISOString(),
    lastError: null, scanRequestedAt: null,
    counters: {}, candidates: [],
    strategySnapshots: snaps || snapshots(),
    lastDiscussionCycleId: null, consecutiveRefreshFailures: 0
  };
  stub.__stubRegistry.set(bindings.MonitorAgent, monitor);
  const executor = new Agents.ExecutorAgent(null, env);
  executor.state = structuredClone(executor.initialState);
  stub.__stubRegistry.set(bindings.ExecutorAgent, executor);
  const manager = new Agents.ManagerAgent(null, env);
  manager.state = structuredClone(manager.initialState);
  stub.__stubRegistry.set(bindings.ManagerAgent, manager);
  return { env, bindings, room, monitor, executor, manager };
}

function fakeAi(responseText) {
  return {
    run: async () => ({ response: responseText })
  };
}

test("no AI: deterministic fallback recommends the best clearing strategy and records history", needs, async () => {
  const { manager } = await buildWorld();
  const result = await manager.decideStrategyPriority();
  assert.equal(result.decided, true);
  assert.equal(result.decision.recommendation, "aave_liquidation");
  assert.equal(result.decision.source, "deterministic_fallback");
  assert.match(result.decision.reason, /\$8\.00/);
  const stored = await manager.getDirectorDecision();
  assert.equal(stored.decision.recommendation, "aave_liquidation");
  assert.equal(stored.history.length, 1);
  assert.equal(stored.history[0].cycleId, "cycle-3000");
  assert.ok(Array.isArray(stored.history[0].evidence) && stored.history[0].evidence.length === 3);
});

test("no AI: no_action when nothing clears its floors", needs, async () => {
  const { manager } = await buildWorld({
    snaps: snapshots({
      aave_liquidation: { topNetProfitUsd: 0.5, topGrossProfitUsd: 10, qualifyingCount: 0 },
      dex_arbitrage: { topNetProfitUsd: 1, topGrossProfitUsd: 5, qualifyingCount: 0 },
      morpho_lending: { estimatedNetYieldApy: 0.002, qualifyingCount: 0, topNetProfitUsd: 1.64, topGrossProfitUsd: 1.64 }
    })
  });
  const result = await manager.decideStrategyPriority();
  assert.equal(result.decided, true);
  assert.equal(result.decision.recommendation, "no_action");
  assert.match(result.decision.reason, /No strategy clears its floors/);
});

test("one decision per cycle: a second call for the same cycle decides nothing", needs, async () => {
  const { manager } = await buildWorld();
  const first = await manager.decideStrategyPriority();
  assert.equal(first.decided, true);
  const second = await manager.decideStrategyPriority();
  assert.equal(second.decided, false);
  assert.equal(second.reason, "already decided for this cycle");
  const stored = await manager.getDirectorDecision();
  assert.equal(stored.history.length, 1);
});

test("a new snapshot batch revises the recommendation and history keeps both decisions", needs, async () => {
  const { manager, monitor } = await buildWorld();
  const first = await manager.decideStrategyPriority();
  assert.equal(first.decision.recommendation, "aave_liquidation");

  // New evidence: dex now has the best net, aave has nothing.
  monitor.state = {
    ...monitor.state,
    cycleId: "cycle-3001",
    strategySnapshots: snapshots({
      aave_liquidation: { topNetProfitUsd: 0.5, topGrossProfitUsd: 10, qualifyingCount: 0, candidateCount: 1 },
      dex_arbitrage: { topNetProfitUsd: 40, topGrossProfitUsd: 80 }
    })
  };
  // strategySnapshots carry their own cycleId in the fixture; refresh it.
  for (const entry of Object.values(monitor.state.strategySnapshots)) entry.cycleId = "cycle-3001";
  const second = await manager.decideStrategyPriority();
  assert.equal(second.decided, true);
  assert.equal(second.decision.recommendation, "dex_arbitrage");
  assert.match(second.decision.reason, /\$40\.00/);
  const stored = await manager.getDirectorDecision();
  assert.equal(stored.history.length, 2);
  assert.equal(stored.history[0].recommendation, "dex_arbitrage");
  assert.equal(stored.history[0].cycleId, "cycle-3001");
  assert.equal(stored.history[1].recommendation, "aave_liquidation");
  assert.equal(stored.history[1].cycleId, "cycle-3000");
});

test("valid AI output is used; the AI may only cite snapshot numbers", needs, async () => {
  const ai = fakeAi(JSON.stringify({
    recommendation: "dex_arbitrage",
    reason: "dex_arbitrage leads with top net $99.00 vs aave $8.00.",
    evidence: ["dex_arbitrage: top net $99.00"]
  }));
  // The AI's numbers must be in the snapshot facts: dex top net is
  // $5.00 here, not $99.00, so this output is rejected and the
  // deterministic fallback wins instead.
  const { manager } = await buildWorld({
    ai,
    snaps: snapshots({
      aave_liquidation: { topNetProfitUsd: 8, topGrossProfitUsd: 40 },
      dex_arbitrage: { topNetProfitUsd: 5, topGrossProfitUsd: 15 }
    })
  });
  const result = await manager.decideStrategyPriority();
  assert.equal(result.decision.source, "deterministic_fallback");
  assert.equal(result.decision.recommendation, "aave_liquidation");

  // A fully grounded AI output is accepted.
  const aiGrounded = fakeAi(JSON.stringify({
    recommendation: "aave_liquidation",
    reason: "aave_liquidation leads with top net $8.00 vs dex $5.00.",
    evidence: ["aave_liquidation: top net $8.00"]
  }));
  const world2 = await buildWorld({
    ai: aiGrounded,
    snaps: snapshots({
      aave_liquidation: { topNetProfitUsd: 8, topGrossProfitUsd: 40 },
      dex_arbitrage: { topNetProfitUsd: 5, topGrossProfitUsd: 15 }
    })
  });
  const result2 = await world2.manager.decideStrategyPriority();
  assert.equal(result2.decision.source, "ai");
  assert.equal(result2.decision.recommendation, "aave_liquidation");
  assert.match(result2.decision.reason, /\$8\.00/);
});

test("invalid AI output falls back to the deterministic ranking", needs, async () => {
  const { manager } = await buildWorld({
    ai: fakeAi(JSON.stringify({ recommendation: "moon_base", reason: "To the moon." }))
  });
  const result = await manager.decideStrategyPriority();
  assert.equal(result.decision.source, "deterministic_fallback");
  assert.equal(result.decision.recommendation, "aave_liquidation");
  assert.match(result.decision.aiRejected, /invalid_recommendation/);

  const world2 = await buildWorld({ ai: fakeAi("this is not json at all") });
  const result2 = await world2.manager.decideStrategyPriority();
  assert.equal(result2.decision.source, "deterministic_fallback");
  assert.equal(result2.decision.recommendation, "aave_liquidation");
});

test("AI timeout falls back to the deterministic ranking", needs, async () => {
  const slowAi = { run: async () => new Promise(() => {}) };
  const { manager } = await buildWorld({ ai: slowAi });
  const result = await manager.decideStrategyPriority();
  assert.equal(result.decided, true);
  assert.equal(result.decision.source, "deterministic_fallback");
  assert.equal(result.decision.recommendation, "aave_liquidation");
});

test("no snapshot yet: the Director decides nothing", needs, async () => {
  const { manager, monitor } = await buildWorld();
  monitor.state = { ...monitor.state, cycleId: null };
  const result = await manager.decideStrategyPriority();
  assert.equal(result.decided, false);
  assert.equal(result.reason, "no snapshot yet");
  const stored = await manager.getDirectorDecision();
  assert.equal(stored.decision, null);
  assert.deepEqual(stored.history, []);
});

test("terminal Executor proposals fold into performance history once each", needs, async () => {
  const { manager, monitor, executor } = await buildWorld();
  executor.state = {
    ...executor.state,
    proposals: [
      { id: "prop-1", strategyId: "aave_liquidation", status: "VERIFIED_SUCCESS", netProfitUsd: 12, realizedProfitUsd: null },
      { id: "prop-2", strategyId: "dex_arbitrage", status: "VERIFIED_FAILED", netProfitUsd: 5, realizedProfitUsd: null }
    ]
  };
  await manager.decideStrategyPriority();
  assert.equal(manager.state.directorPerformance.length, 2);
  assert.equal(manager.state.directorPerformance[0].proposalId, "prop-1");
  // A second cycle with the same terminal proposals does not
  // duplicate them in performance history.
  monitor.state = { ...monitor.state, cycleId: "cycle-3001" };
  for (const entry of Object.values(monitor.state.strategySnapshots)) entry.cycleId = "cycle-3001";
  await manager.decideStrategyPriority();
  assert.equal(manager.state.directorPerformance.length, 2);
  const stored = await manager.getDirectorDecision();
  assert.equal(stored.history.length, 2);
});
