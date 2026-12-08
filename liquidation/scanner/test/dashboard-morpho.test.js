// Scanner dashboard Morpho snapshot mapping (Phase 4/5).
// Node built-ins only; BOT_DATA_DIR points at a fresh tmp dir BEFORE
// importing dashboard.mjs. Dashboard state is module-global, so these
// tests run in file order within this file.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "b4-dashboard-morpho-test-"));
process.env.BOT_DATA_DIR = tmpDir;

const dashboard = await import("../dashboard.mjs");
const { getSnapshot, beginCycle, finishCycle } = dashboard;

const MARKET_A = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const CYCLE_ID = "scan-20261129-000000-01";

function morphoCandidate(overrides = {}) {
  return {
    strategyId: "morpho_lending",
    id: `8453:${MARKET_A}`,
    selector: `8453:${MARKET_A}`,
    marketId: MARKET_A,
    loanToken: USDC,
    collateralToken: WETH,
    oracleAddress: "0x1111111111111111111111111111111111111111",
    irmAddress: "0x46415998764C29aB2a25CbeA6254146D50D22687",
    lltv: 0.86, score: 65, rank: 1,
    publishedSupplyApy: 0.0421, sustainableSupplyApy: 0.04,
    estimatedRealizedYieldApy: 0.038, estimatedNetYieldApy: 0.038,
    qualifies: true, riskClassification: "medium", confidence: 0.9,
    grossProfitUsd: 32.88, netProfitUsd: 31.23,
    holdingPeriodDays: 30,
    sourceBlock: 63667700,
    updatedAt: "2026-11-29T00:00:05.000Z",
    ...overrides
  };
}

test("getSnapshot before the first cycle carries empty Morpho counters", () => {
  const snapshot = getSnapshot();
  assert.equal(snapshot.counters.morphoStatus, "not_run");
  assert.equal(snapshot.counters.morphoCandidates, 0);
  assert.equal(snapshot.counters.morphoMarketsMonitored, 0);
  assert.equal(snapshot.counters.morphoError, null);
});

test("finishCycle maps Morpho opportunities into snapshot candidates and counters", async () => {
  await beginCycle({ discoveryMode: "test", cycleId: CYCLE_ID, adapterMode: "test" });
  await finishCycle({
    cycleId: CYCLE_ID,
    block: 63667700,
    indexedBlock: 63667697,
    totalBorrowers: 1,
    totalDiscovered: 1,
    checked: 1,
    near: 0,
    pairs: 0,
    simPassed: 0,
    simFailed: 0,
    cycleCompletedAt: "2026-11-29T00:00:05.000Z",
    morphoStatus: "ok",
    morphoCandidates: 1,
    morphoMarketsMonitored: 5,
    morphoError: null,
    candidates: [morphoCandidate()]
  });
  const snapshot = getSnapshot();
  assert.equal(snapshot.counters.morphoStatus, "ok");
  assert.equal(snapshot.counters.morphoCandidates, 1);
  assert.equal(snapshot.counters.morphoMarketsMonitored, 5);
  assert.equal(snapshot.counters.morphoError, null);
  assert.equal(snapshot.candidates.length, 1);
  const mapped = snapshot.candidates[0];
  assert.equal(mapped.strategyId, "morpho_lending");
  assert.equal(mapped.marketId, MARKET_A);
  assert.equal(mapped.selector, `8453:${MARKET_A}`);
  assert.equal(mapped.loanToken, USDC);
  assert.equal(mapped.score, 65);
  assert.equal(mapped.publishedSupplyApy, 0.0421);
  assert.equal(mapped.sustainableSupplyApy, 0.04);
  assert.equal(mapped.estimatedRealizedYieldApy, 0.038);
  assert.equal(mapped.qualifies, true);
  assert.equal(mapped.riskClassification, "medium");
  assert.equal(mapped.confidence, 0.9);
  assert.equal(mapped.grossProfitUsd, 32.88);
  assert.equal(mapped.netProfitUsd, 31.23);
  assert.equal(mapped.simulationStatus, "not_run");
  assert.equal(mapped.sourceBlock, 63667700);
  // No borrower / health factor is ever invented for a Morpho row.
  assert.equal(mapped.borrower, null);
  assert.equal(mapped.healthFactor, null);
});

test("finishCycle surfaces a Morpho discovery error in the counters", async () => {
  await beginCycle({ discoveryMode: "test", cycleId: "scan-20261129-000001-02", adapterMode: "test" });
  await finishCycle({
    cycleId: "scan-20261129-000001-02",
    block: 63667701,
    indexedBlock: 63667698,
    totalBorrowers: 1,
    totalDiscovered: 1,
    checked: 1,
    near: 0,
    pairs: 0,
    simPassed: 0,
    simFailed: 0,
    cycleCompletedAt: "2026-11-29T00:01:05.000Z",
    morphoStatus: "error",
    morphoCandidates: 0,
    morphoMarketsMonitored: 0,
    morphoError: "Morpho API 500",
    candidates: []
  });
  const snapshot = getSnapshot();
  assert.equal(snapshot.counters.morphoStatus, "error");
  assert.equal(snapshot.counters.morphoError, "Morpho API 500");
  assert.equal(snapshot.candidates.length, 0);
});
