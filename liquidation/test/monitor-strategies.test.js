// Monitor per-strategy aggregation (Phase 4/5) tests.
//
// The Monitor aggregates discoveries from all three engines into one
// per-strategy snapshot each: Aave candidates, DEX arb reports and
// Morpho market reports, plus strategy health, scanner freshness,
// error states, opportunity counts, risk warnings and qualifying
// counts — in the existing snapshot shape, extended, never replaced.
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

test("monitor deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof Agents.MonitorAgent, "function");
});

const BORROWER = "0x0000000000000000000000000000000000000001";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";
const MARKET_A = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";

function aaveCandidate(overrides = {}) {
  return {
    id: "liq-1", borrower: BORROWER, healthFactor: 0.98,
    debtUsd: 30000, collateralUsd: 32000, grossProfitUsd: 40, netProfitUsd: 8,
    sourceBlock: 999, debtAsset: DEBT_ASSET, debtSymbol: "USDC",
    collateralAsset: COLLATERAL_ASSET, collateralSymbol: "WETH",
    simulationStatus: "passed", updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function arbCandidate(overrides = {}) {
  return {
    id: "arb-1", strategyId: "dex_arbitrage", pair: "WETH/USDC",
    direction: "WETH->USDC->WETH", tokenIn: "WETH", tokenOut: "USDC",
    tokenInAddress: COLLATERAL_ASSET, tokenOutAddress: DEBT_ASSET,
    buyVenue: "uniswap_v3", sellVenue: "pancakeswap_v3",
    amountIn: "100000000000000000", amountInUsd: 1000,
    grossProfitUsd: 15, netProfitUsd: 5, gasUsd: 1, gasEth: 0.00003,
    flashloanAmount: "100000000000000000", flashloanPremiumWei: "50000000000000",
    minRepayWei: "100050000000000000", slippageBps: 50,
    simulationStatus: "passed", sourceBlock: 999, quoteBlock: 999,
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function morphoCandidate(overrides = {}) {
  return {
    id: `8453:${MARKET_A}`, strategyId: "morpho_lending", marketId: MARKET_A,
    selector: `8453:${MARKET_A}`,
    loanToken: DEBT_ASSET, collateralToken: COLLATERAL_ASSET,
    oracleAddress: "0x1111111111111111111111111111111111111111",
    irmAddress: "0x46415998764C29aB2a25CbeA6254146D50D22687",
    lltv: 0.86, score: 65, rank: 1,
    publishedSupplyApy: 0.0421, sustainableSupplyApy: 0.04,
    estimatedRealizedYieldApy: 0.038, estimatedNetYieldApy: 0.038,
    qualifies: true, riskClassification: "medium", confidence: 0.9,
    grossProfitUsd: 32.88, netProfitUsd: 31.23,
    sourceBlock: 999, updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function snapshot(overrides = {}) {
  return {
    chainId: 8453, cycleId: "cycle-2000", status: "connected",
    latestBlock: 1000, indexedBlock: 999,
    updatedAt: new Date().toISOString(),
    counters: {
      borrowersChecked: 100, simulationPassed: 1, simulationFailed: 0,
      eModeSkipped: 0, arbStatus: "ok", arbCandidates: 1, arbEvaluated: 4,
      arbRejected: 3, arbError: null,
      morphoStatus: "ok", morphoCandidates: 1, morphoMarketsMonitored: 1,
      morphoError: null
    },
    candidates: [aaveCandidate(), arbCandidate(), morphoCandidate()],
    ...overrides
  };
}

async function buildMonitor() {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = { ...bindings };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = structuredClone(monitor.initialState);
  stub.__stubRegistry.set(bindings.MonitorAgent, monitor);
  return { env, bindings, room, monitor };
}

test("Monitor aggregates all three strategies with counts, top net, qualifying, freshness and health", needs, async () => {
  const { monitor } = await buildMonitor();
  await monitor.ingestSnapshot(snapshot());
  const snapshots = await monitor.getStrategySnapshots();
  assert.deepEqual(Object.keys(snapshots).sort(), ["aave_liquidation", "dex_arbitrage", "morpho_lending"]);

  const aave = snapshots.aave_liquidation;
  assert.equal(aave.status, "connected");
  assert.equal(aave.candidateCount, 1);
  assert.equal(aave.qualifyingCount, 1);
  assert.equal(aave.topNetProfitUsd, 8);
  assert.equal(aave.topGrossProfitUsd, 40);
  assert.equal(aave.bestCandidateId, "liq-1");
  assert.equal(aave.confidence, 1);
  assert.equal(aave.lastError, null);
  assert.ok(Number.isFinite(aave.freshnessMs) && aave.freshnessMs >= 0);
  assert.deepEqual(aave.riskWarnings, []);

  const dex = snapshots.dex_arbitrage;
  assert.equal(dex.status, "connected");
  assert.equal(dex.candidateCount, 1);
  assert.equal(dex.qualifyingCount, 1);
  assert.equal(dex.topNetProfitUsd, 5);
  assert.equal(dex.topGrossProfitUsd, 15);
  assert.equal(dex.bestCandidateId, "arb-1");
  assert.equal(dex.confidence, 1);
  assert.equal(dex.lastError, null);

  const morpho = snapshots.morpho_lending;
  assert.equal(morpho.status, "connected");
  assert.equal(morpho.candidateCount, 1);
  assert.equal(morpho.qualifyingCount, 1);
  assert.equal(morpho.topNetProfitUsd, 31.23);
  assert.equal(morpho.estimatedNetYieldApy, 0.038);
  assert.equal(morpho.bestCandidateId, `8453:${MARKET_A}`);
  assert.equal(morpho.confidence, 1);
  assert.equal(morpho.lastError, null);
  assert.deepEqual(morpho.riskWarnings, []);
});

test("Monitor reports per-strategy error states and warnings, never inventing health", needs, async () => {
  const { monitor } = await buildMonitor();
  await monitor.ingestSnapshot(snapshot({
    counters: {
      borrowersChecked: 100, simulationPassed: 0, simulationFailed: 1,
      eModeSkipped: 2, arbStatus: "error", arbCandidates: 0, arbEvaluated: 0,
      arbRejected: 0, arbError: "quoter timeout",
      morphoStatus: "error", morphoCandidates: 0, morphoMarketsMonitored: 0,
      morphoError: "Morpho API 500"
    },
    candidates: [
      aaveCandidate({ simulationStatus: "failed", netProfitUsd: 0, grossProfitUsd: 0 }),
      morphoCandidate({ qualifies: false, riskClassification: "blocked", netProfitUsd: 0, grossProfitUsd: 0 })
    ]
  }));
  const snapshots = await monitor.getStrategySnapshots();
  assert.equal(snapshots.aave_liquidation.qualifyingCount, 0);
  assert.equal(snapshots.aave_liquidation.confidence, 0);
  assert.match(snapshots.aave_liquidation.riskWarnings.join(" "), /failed the monitor-stage gas estimate/);
  assert.match(snapshots.aave_liquidation.riskWarnings.join(" "), /skipped for eMode/);
  assert.match(snapshots.aave_liquidation.riskWarnings.join(" "), /no candidate clears/);
  assert.equal(snapshots.dex_arbitrage.status, "error");
  assert.equal(snapshots.dex_arbitrage.candidateCount, 0);
  assert.equal(snapshots.dex_arbitrage.lastError, "quoter timeout");
  assert.match(snapshots.dex_arbitrage.riskWarnings.join(" "), /arbitrage discovery error/);
  assert.equal(snapshots.morpho_lending.status, "error");
  assert.equal(snapshots.morpho_lending.lastError, "Morpho API 500");
  assert.match(snapshots.morpho_lending.riskWarnings.join(" "), /morpho discovery error/);
  assert.match(snapshots.morpho_lending.riskWarnings.join(" "), /no Morpho market qualifies/);
});

test("Monitor reports not_implemented for strategies whose discovery has never run", needs, async () => {
  const { monitor } = await buildMonitor();
  await monitor.ingestSnapshot(snapshot({
    counters: { borrowersChecked: 10, simulationPassed: 0, simulationFailed: 0, eModeSkipped: 0 },
    candidates: [aaveCandidate()]
  }));
  const snapshots = await monitor.getStrategySnapshots();
  assert.equal(snapshots.aave_liquidation.status, "connected");
  assert.equal(snapshots.dex_arbitrage.status, "not_implemented");
  assert.equal(snapshots.morpho_lending.status, "not_implemented");
  assert.equal(snapshots.morpho_lending.candidateCount, 0);
});

test("Morpho snapshot candidates validate: bad market id or selector is rejected, never ingested", needs, async () => {
  const { monitor } = await buildMonitor();
  await assert.rejects(
    () => monitor.ingestSnapshot(snapshot({ candidates: [morphoCandidate({ marketId: "0x1234" })] })),
    /marketId/
  );
  await assert.rejects(
    () => monitor.ingestSnapshot(snapshot({ candidates: [morphoCandidate({ selector: "1:0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836" })] })),
    /selector/
  );
});
