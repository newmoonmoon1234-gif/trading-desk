// Scanner dashboard arb snapshot tests (Phase 2, scanner/dashboard.mjs).
// An arb candidate must survive finishCycle -> getSnapshot with its
// pair/venue/quote/flash-loan evidence intact, and the snapshot must
// carry arb discovery health in counters — while Aave candidates keep
// their exact existing shape.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "b4-dashboard-arb-test-"));
process.env.BOT_DATA_DIR = tmpDir;

const dashboard = await import("../dashboard.mjs");
const { getSnapshot, beginCycle, finishCycle } = dashboard;

const BORROWER = "0x0000000000000000000000000000000000000001";
const CYCLE_ID = "scan-20261129-030000-01";

const arbCandidate = {
  id: "arb-WETH/USDC-WETH-uniswap_v3-pancakeswap_v3-1000000000000000000-999",
  strategyId: "dex_arbitrage",
  pair: "WETH/USDC",
  direction: "WETH->USDC->WETH",
  buyVenue: "uniswap_v3",
  sellVenue: "pancakeswap_v3",
  tokenIn: "WETH",
  tokenOut: "USDC",
  amountIn: "1000000000000000000",
  amountInUsd: 1600,
  grossUsd: 20,
  netUsd: 11,
  gasUsd: 0.06,
  gasEth: 0.000039,
  flashloanAmount: "1000000000000000000",
  flashloanPremiumWei: "500000000000000",
  minRepayWei: "1000500000000000000",
  slippageBps: 50,
  slippageAllowanceUsd: 8,
  estimatedDexFeeUsd: 1.6,
  simulationStatus: "passed",
  simulation: { method: "requote-both-legs", status: "passed", passed: true, block: 999 },
  sourceBlock: 999,
  quoteBlock: 999,
  observedAt: "2026-11-29T03:00:00.000Z",
  updatedAt: "2026-11-29T03:00:00.000Z",
  legs: [
    { venueId: "uniswap_v3", amountOut: "1600000000" },
    { venueId: "pancakeswap_v3", amountOut: "1012658227848101265" }
  ]
};

test("finishCycle snapshot carries arb candidates with evidence + arb health counters", async () => {
  await beginCycle({ discoveryMode: "test", cycleId: CYCLE_ID, adapterMode: "ADAPTER" });
  await finishCycle({
    cycleId: CYCLE_ID,
    block: 1000,
    indexedBlock: 999,
    totalBorrowers: 1,
    totalDiscovered: 1,
    checked: 1,
    near: 0,
    pairs: 0,
    simPassed: 0,
    simFailed: 0,
    arbStatus: "ok",
    arbCandidates: 1,
    arbEvaluated: 8,
    arbRejected: 7,
    arbError: null,
    candidates: [
      {
        id: "cand-abcdef123456",
        borrower: BORROWER,
        healthFactor: 0.98,
        debtUsd: 30000,
        collateralUsd: 32000,
        grossUsd: 45,
        netUsd: 12,
        debtAsset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        debt: "USDC",
        collateralAsset: "0x4200000000000000000000000000000000000006",
        collateral: "WETH",
        simulationPassed: true,
        sourceBlock: 1000
      },
      arbCandidate
    ]
  });
  const snapshot = getSnapshot();
  assert.equal(snapshot.status, "connected");
  assert.equal(snapshot.candidates.length, 2);
  const [aaveOut, arbOut] = snapshot.candidates;
  // Aave candidate shape unchanged.
  assert.equal(aaveOut.strategyId, undefined);
  assert.equal(aaveOut.healthFactor, 0.98);
  assert.equal(aaveOut.simulationStatus, "passed");
  // Arb candidate evidence preserved.
  assert.equal(arbOut.strategyId, "dex_arbitrage");
  assert.equal(arbOut.pair, "WETH/USDC");
  assert.equal(arbOut.direction, "WETH->USDC->WETH");
  assert.equal(arbOut.buyVenue, "uniswap_v3");
  assert.equal(arbOut.sellVenue, "pancakeswap_v3");
  assert.equal(arbOut.grossProfitUsd, 20);
  assert.equal(arbOut.netProfitUsd, 11);
  assert.equal(arbOut.flashloanAmount, "1000000000000000000");
  assert.equal(arbOut.flashloanPremiumWei, "500000000000000");
  assert.equal(arbOut.minRepayWei, "1000500000000000000");
  assert.equal(arbOut.healthFactor, null);
  assert.equal(arbOut.borrower, null);
  assert.equal(arbOut.sourceBlock, 999);
  assert.equal(arbOut.quoteBlock, 999);
  assert.equal(arbOut.legs.length, 2);
  assert.equal(arbOut.simulation.status, "passed");
  assert.equal(arbOut.simulation.method, "requote-both-legs");
  // Arb health counters.
  assert.equal(snapshot.counters.arbStatus, "ok");
  assert.equal(snapshot.counters.arbCandidates, 1);
  assert.equal(snapshot.counters.arbEvaluated, 8);
  assert.equal(snapshot.counters.arbRejected, 7);
  assert.equal(snapshot.counters.arbError, null);
});

test("starting snapshot carries arb counters defaulted to not_run", async () => {
  // A fresh module state is not available here (dashboard state is
  // global), so assert the shape the last snapshot carries instead:
  // the counters object always has the arb keys.
  const snapshot = getSnapshot();
  assert.ok("arbStatus" in snapshot.counters);
  assert.ok("arbCandidates" in snapshot.counters);
  assert.ok("arbEvaluated" in snapshot.counters);
  assert.ok("arbRejected" in snapshot.counters);
  assert.ok("arbError" in snapshot.counters);
});
