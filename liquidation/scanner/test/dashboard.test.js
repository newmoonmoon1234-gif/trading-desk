// Scanner dashboard / snapshot tests (scanner/dashboard.mjs).
// Node built-ins only: no ethers needed. BOT_DATA_DIR is pointed at
// a fresh tmp dir BEFORE importing dashboard.mjs (history writes go
// there). NOTE: dashboard state is module-global, so these tests run
// in file order: starting snapshot -> one completed cycle -> failure.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "b4-dashboard-test-"));
process.env.BOT_DATA_DIR = tmpDir;

const dashboard = await import("../dashboard.mjs");
const { getSnapshot, getCycleId, beginCycle, finishCycle, failCycle, formatCycleId } = dashboard;

const BORROWER = "0x0000000000000000000000000000000000000001";
const CYCLE_ID = "scan-20261126-220000-01";

test("formatCycleId renders scan-YYYYMMDD-HHMMSS-seq in UTC", () => {
  assert.equal(formatCycleId(new Date("2026-11-26T22:00:00Z"), 3), "scan-20261126-220000-03");
});

test("getSnapshot before the first cycle is a starting snapshot with empty counters", () => {
  const snapshot = getSnapshot();
  assert.equal(snapshot.chainId, 8453);
  assert.equal(snapshot.status, "starting");
  assert.equal(snapshot.cycleId, null);
  assert.equal(snapshot.latestBlock, null);
  assert.equal(snapshot.indexedBlock, null);
  assert.equal(snapshot.indexerLagBlocks, null);
  assert.deepEqual(snapshot.candidates, []);
  assert.equal(snapshot.bestCandidate, null);
  assert.equal(snapshot.counters.borrowersChecked, 0);
  assert.equal(snapshot.counters.liquidatable, 0);
  assert.equal(getCycleId(), null);
});

test("beginCycle + finishCycle produce a connected snapshot with counters, numeric HF, sourceBlock and updatedAt", async () => {
  await beginCycle({ discoveryMode: "test", cycleId: CYCLE_ID, adapterMode: "ADAPTER / BROWSER-WALLET APPROVAL" });
  assert.equal(getCycleId(), CYCLE_ID);
  await finishCycle({
    cycleId: CYCLE_ID,
    block: 62700010,
    indexedBlock: 62700007,
    totalBorrowers: 42,
    totalDiscovered: 40,
    checked: 42,
    near: 2,
    pairs: 1,
    simPassed: 1,
    simFailed: 0,
    cycleCompletedAt: "2026-11-26T22:00:05.000Z",
    candidates: [{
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
      simulationPassed: true
    },
    // Near-liquidation watch entry: HF 1.0–1.15, no profit, never
    // executable. It travels inside candidates with simulationStatus
    // "watch" so the dashboard can show it as a watchlist.
    {
      id: "0x0000000000000000000000000000000000000002",
      borrower: "0x0000000000000000000000000000000000000002",
      healthFactor: 1.08,
      debtUsd: 12000,
      collateralUsd: 13500,
      grossUsd: null,
      netUsd: null,
      debtAsset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      debt: "USDC",
      collateralAsset: "0x4200000000000000000000000000000000000006",
      collateral: "WETH",
      simulationPassed: false,
      simulationStatus: "watch"
    }]
  });
  const snapshot = getSnapshot();
  assert.equal(snapshot.status, "connected");
  assert.equal(snapshot.chainId, 8453);
  assert.equal(snapshot.cycleId, CYCLE_ID);
  assert.equal(snapshot.latestBlock, 62700010);
  assert.equal(snapshot.indexedBlock, 62700007);
  assert.equal(snapshot.indexerLagBlocks, 3);
  assert.equal(snapshot.counters.borrowersIndexed, 42);
  assert.equal(snapshot.counters.borrowersDiscovered, 40);
  assert.equal(snapshot.counters.borrowersChecked, 42);
  assert.equal(snapshot.counters.liquidatable, 1);
  assert.equal(snapshot.counters.nearLiquidation, 2);
  assert.equal(snapshot.counters.simulationPassed, 1);
  assert.equal(snapshot.counters.simulationFailed, 0);
  assert.equal(snapshot.cycleCompletedAt, "2026-11-26T22:00:05.000Z");
  assert.ok(snapshot.updatedAt);
  assert.equal(snapshot.candidates.length, 2);
  const best = snapshot.bestCandidate;
  assert.ok(best);
  assert.equal(typeof best.healthFactor, "number");
  assert.equal(best.healthFactor, 0.98);
  assert.equal(best.simulationStatus, "passed");
  assert.equal(best.sourceBlock, 62700010);
  assert.ok(best.updatedAt);
  assert.equal(best.debtSymbol, "USDC");
  assert.equal(best.collateralSymbol, "WETH");
  const watch = snapshot.candidates[1];
  assert.equal(watch.simulationStatus, "watch");
  assert.equal(watch.healthFactor, 1.08);
  assert.equal(watch.debtUsd, 12000);
  assert.equal(watch.collateralUsd, 13500);
});

test("failCycle marks the served snapshot degraded without dropping it", async () => {
  await failCycle(new Error("RPC dropped mid-cycle"));
  const snapshot = getSnapshot();
  assert.equal(snapshot.status, "degraded");
  assert.equal(snapshot.cycleId, CYCLE_ID);
  assert.equal(snapshot.candidates.length, 2, "the last completed cycle stays servable");
});

test("dashboard history is written under BOT_DATA_DIR", async () => {
  const history = await fs.readFile(path.join(tmpDir, "scanner-history.jsonl"), "utf8");
  const lines = history.trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(lines.some((e) => e.type === "cycle_started"));
  assert.ok(lines.some((e) => e.type === "cycle_complete"));
  assert.ok(lines.some((e) => e.type === "cycle_error"));
});

test("finishCycle carries eModeSkipped in the counters and setScannerNote rides the snapshot", async () => {
  const { setScannerNote } = dashboard;
  assert.equal(setScannerNote("Widening the scan to cover borrowers indexed in the last 24h."), "Widening the scan to cover borrowers indexed in the last 24h.");
  await beginCycle({ discoveryMode: "test", cycleId: "scan-20261127-050000-02", adapterMode: "ADAPTER / BROWSER-WALLET APPROVAL" });
  await finishCycle({
    cycleId: "scan-20261127-050000-02",
    block: 62830000,
    indexedBlock: 62829997,
    totalBorrowers: 100,
    totalDiscovered: 95,
    checked: 100,
    near: 3,
    pairs: 0,
    simPassed: 0,
    simFailed: 0,
    eModeSkipped: 2,
    cycleCompletedAt: "2026-11-27T05:00:05.000Z",
    candidates: []
  });
  const snapshot = getSnapshot();
  assert.equal(snapshot.status, "connected");
  assert.equal(snapshot.counters.eModeSkipped, 2);
  assert.equal(snapshot.scannerNote, "Widening the scan to cover borrowers indexed in the last 24h.");
  // Clearing the note clears it from the next snapshot too.
  assert.equal(setScannerNote(null), null);
  await beginCycle({ discoveryMode: "test", cycleId: "scan-20261127-050100-03", adapterMode: "ADAPTER / BROWSER-WALLET APPROVAL" });
  await finishCycle({
    cycleId: "scan-20261127-050100-03",
    block: 62830100,
    indexedBlock: 62830097,
    totalBorrowers: 100,
    totalDiscovered: 95,
    checked: 100,
    near: 0,
    pairs: 0,
    simPassed: 0,
    simFailed: 0,
    eModeSkipped: 0,
    cycleCompletedAt: "2026-11-27T05:01:05.000Z",
    candidates: []
  });
  assert.equal(getSnapshot().scannerNote, null);
  assert.equal(getSnapshot().counters.eModeSkipped, 0);
});
