// Phase 8 scanner history tests (scanner/history.mjs): mirror of
// the Worker history core — lifecycle, estimated-vs-realized
// separation, performance math, and per-cycle recording.
import test from "node:test";
import assert from "node:assert/strict";

import {
  normalizeOpportunity,
  transitionOpportunity,
  lifecyclePath,
  upsertOpportunity,
  summarizePerformance,
  parsePeriod,
  gasEthCost,
  recordCycleHistory
} from "../history.mjs";

const AAVE_CANDIDATE = {
  id: "cand-aave-1",
  strategyId: "aave_liquidation",
  borrower: "0x0000000000000000000000000000000000000001",
  healthFactor: 0.98,
  debtUsd: 30000,
  collateralUsd: 32000,
  grossProfitUsd: 40,
  netProfitUsd: 8,
  sourceBlock: 999,
  debtSymbol: "USDC",
  collateralSymbol: "WETH",
  simulationStatus: "passed",
  updatedAt: "2026-11-29T00:00:00.000Z"
};

function walk(states, overrides = {}) {
  let entry = normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" });
  for (const state of states) entry = transitionOpportunity(entry, state, { at: "2026-11-29T01:00:00.000Z" });
  return { ...entry, ...overrides };
}

test("normalizeOpportunity leaves realized figures null; estimates stay estimates", () => {
  const record = normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" });
  assert.equal(record.lifecycle, "discovered");
  assert.equal(record.estimatedNetReturnUsd, 8);
  assert.equal(record.actualRealizedProfitLossUsd, null);
  assert.equal(record.actualGasPaid.eth, null);
  assert.throws(() => normalizeOpportunity({ ...AAVE_CANDIDATE, strategyId: "nope" }), /Unknown strategy/);
});

test("illegal lifecycle jumps are rejected; realized P/L cannot attach early", () => {
  const record = normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" });
  assert.throws(() => transitionOpportunity(record, "confirmed"), /Illegal history transition/);
  assert.throws(
    () => transitionOpportunity(record, "evaluated", { actualRealizedProfitLossUsd: 5 }),
    /Realized profit\/loss can only be recorded/
  );
  assert.deepEqual(lifecyclePath("discovered", "prepared"), ["discovered", "evaluated", "recommended", "simulated", "prepared"]);
  assert.equal(lifecyclePath("confirmed", "discovered"), null);
});

test("summarizePerformance: an unexecuted estimate never appears as realized P/L", () => {
  const entries = [
    walk(["evaluated", "recommended", "simulated", "prepared", "approved", "submitted", "confirmed"],
      { actualRealizedProfitLossUsd: 12.5, actualGasPaid: { units: "450000", eth: 0.00009 } }),
    walk(["evaluated", "recommended", "simulated", "prepared", "approved", "submitted", "confirmed"],
      { actualRealizedProfitLossUsd: null, actualGasPaid: { units: "400000", eth: 0.00008 } }),
    walk(["evaluated", "recommended", "simulated", "prepared", "approved", "submitted", "failed"],
      { failureReason: "receipt_mismatch" }),
    walk(["evaluated", "rejected"]),
    normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" })
  ];
  entries.forEach((entry, i) => { entry.id = `opp-${i}`; entry.opportunityId = `opp-${i}`; });
  const summary = summarizePerformance(entries, { strategyId: "aave_liquidation" });
  assert.equal(summary.opportunitiesDiscovered, 5);
  assert.equal(summary.transactionsConfirmed, 2);
  assert.equal(summary.transactionsFailed, 1);
  assert.equal(summary.realizedNetPlUsd, 12.5);
  assert.equal(summary.realizedUnknownCount, 1);
  assert.equal(summary.winRate, 2 / 3);
  assert.equal(summary.averageRealizedReturnUsd, 12.5);
  assert.equal(summary.estimatedNetReturnUsdTotal, 8 * 5);
  // Null gas / null estimates are unknown, never $0.00.
  const noUsd = summarizePerformance([walk(["evaluated", "recommended", "simulated", "prepared", "approved", "submitted", "confirmed"], { actualRealizedProfitLossUsd: null, actualGasPaid: { units: "1", eth: null } })], { strategyId: "aave_liquidation" });
  assert.equal(noUsd.realizedNetPlUsd, null);
  assert.equal(noUsd.gasPaidEth, null);
});

test("parsePeriod and gasEthCost behave like the Worker mirror", () => {
  const now = Date.parse("2026-11-29T12:00:00.000Z");
  assert.equal(parsePeriod("7d", now).fromMs, now - 86400_000 * 7);
  assert.throws(() => parsePeriod("1y"), /Unknown period/);
  assert.equal(gasEthCost("450000", "200000000"), "0.00009");
  assert.equal(gasEthCost("0x6ddd0", "0xbebc200"), "0.00009");
  assert.equal(gasEthCost(null, "200000000"), null);
});

test("recordCycleHistory records passed candidates as evaluated, dedupes replays, skips bad records", () => {
  const snapshot = { cycleId: "cycle-1", updatedAt: "2026-11-29T00:00:00.000Z" };
  const candidates = [
    AAVE_CANDIDATE,
    { ...AAVE_CANDIDATE, id: "cand-watch-1", simulationStatus: "watch" },
    { strategyId: "aave_liquidation" }, // un-normalizable: no id
    {
      id: "arb-1", strategyId: "dex_arbitrage", pair: "WETH/USDC",
      tokenIn: "WETH", tokenOut: "USDC", grossProfitUsd: 12, netProfitUsd: 5,
      sourceBlock: 999, simulationStatus: "passed", updatedAt: "2026-11-29T00:00:00.000Z"
    }
  ];
  const first = recordCycleHistory([], candidates, snapshot);
  assert.equal(first.recorded, 3);
  assert.equal(first.list.length, 3);
  assert.equal(first.lines.length, 3);
  const aave = first.list.find((e) => e.id === "cand-aave-1");
  assert.equal(aave.lifecycle, "evaluated");
  const watch = first.list.find((e) => e.id === "cand-watch-1");
  assert.equal(watch.lifecycle, "discovered");
  const arb = first.list.find((e) => e.id === "arb-1");
  assert.equal(arb.strategyId, "dex_arbitrage");
  assert.equal(arb.lifecycle, "evaluated");
  // Replay of the same cycle: nothing new is recorded.
  const second = recordCycleHistory(first.list, candidates, snapshot);
  assert.equal(second.recorded, 0);
  assert.equal(second.list.length, 3);
  assert.equal(second.lines.length, 0);
  // A new cycle re-records the same ids (different cycleId).
  const third = recordCycleHistory(first.list, candidates, { cycleId: "cycle-2", updatedAt: "2026-11-29T00:01:00.000Z" });
  assert.equal(third.recorded, 3);
});

test("upsertOpportunity caps the list at 500", () => {
  let list = [];
  for (let i = 0; i < 510; i++) {
    const record = normalizeOpportunity({ ...AAVE_CANDIDATE, id: `cand-${i}` }, { cycleId: `cycle-${i}` });
    list = upsertOpportunity(list, record).list;
  }
  assert.equal(list.length, 500);
});
