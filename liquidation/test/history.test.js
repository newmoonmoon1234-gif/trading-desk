// Phase 8 history + accounting tests (pure module src/domain/history.js).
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
  HISTORY_LIFECYCLE
} from "../src/domain/history.js";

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
  debtAsset: "0x833589fcD6eDb6E08f4c7C32D4f71b54bdA02913",
  debtSymbol: "USDC",
  collateralAsset: "0x4200000000000000000000000000000000000006",
  collateralSymbol: "WETH",
  simulationStatus: "passed",
  updatedAt: "2026-11-29T00:00:00.000Z"
};

const ARB_CANDIDATE = {
  id: "arb-WETH/USDC-1",
  strategyId: "dex_arbitrage",
  pair: "WETH/USDC",
  direction: "WETH->USDC->WETH",
  tokenIn: "WETH",
  tokenOut: "USDC",
  amountIn: "100000000000000000",
  amountInUsd: 300,
  grossProfitUsd: 12,
  netProfitUsd: 5,
  gasEth: 0.00005,
  gasUsd: 0.15,
  sourceBlock: 999,
  simulationStatus: "passed",
  updatedAt: "2026-11-29T00:00:00.000Z"
};

function entryWithHistory(states, overrides = {}) {
  // Build an entry by walking the legal path from a normalized record.
  let entry = normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" });
  const at = "2026-11-29T01:00:00.000Z";
  for (const state of states) {
    entry = transitionOpportunity(entry, state, { at });
  }
  return { ...entry, ...overrides };
}

test("normalizeOpportunity stamps the required fields and leaves realized figures null", () => {
  const record = normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" });
  assert.equal(record.id, "cand-aave-1");
  assert.equal(record.strategyId, "aave_liquidation");
  assert.equal(record.chainId, 8453);
  assert.equal(record.lifecycle, "discovered");
  assert.equal(record.observationBlock, 999);
  assert.equal(record.estimatedGrossReturnUsd, 40);
  assert.equal(record.estimatedNetReturnUsd, 8);
  assert.equal(record.actualRealizedProfitLossUsd, null);
  assert.equal(record.actualGasPaid.eth, null);
  assert.equal(record.txHash, null);
  assert.equal(record.pair, "WETH/USDC");
  assert.deepEqual(record.history, [{ state: "discovered", at: "2026-11-29T00:00:00.000Z" }]);
});

test("normalizeOpportunity maps arb and morpho shapes without inventing values", () => {
  const arb = normalizeOpportunity(ARB_CANDIDATE, { cycleId: "cycle-1" });
  assert.equal(arb.pair, "WETH/USDC");
  assert.equal(arb.inputAmount, "100000000000000000");
  assert.equal(arb.estimatedCosts.feeEth, 0.00005);
  assert.equal(arb.marketId, null);
  const morpho = normalizeOpportunity({
    id: "8453:0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
    strategyId: "morpho_lending",
    marketId: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
    loanToken: "0x833589fcD6eDb6E08f4c7C32D4f71b54bdA02913",
    collateralToken: "0x4200000000000000000000000000000000000006",
    grossProfitUsd: 32.88,
    netProfitUsd: 31.23,
    estimatedRealizedYieldApy: 0.038,
    sourceBlock: 999,
    confidence: 0.9,
    riskClassification: "medium",
    updatedAt: "2026-11-29T00:00:00.000Z"
  }, { cycleId: "cycle-1" });
  assert.equal(morpho.marketId, "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836");
  assert.equal(morpho.estimatedNetYieldApy, 0.038);
  assert.equal(morpho.actualRealizedProfitLossUsd, null);
});

test("normalizeOpportunity rejects unknown strategies and missing ids", () => {
  assert.throws(() => normalizeOpportunity({ ...AAVE_CANDIDATE, strategyId: "nope" }), /Unknown strategy/);
  assert.throws(() => normalizeOpportunity({ strategyId: "aave_liquidation" }), /id is required/);
  assert.throws(() => normalizeOpportunity(null), /must be an object/);
});

test("lifecycle transitions follow the legal path and reject jumps", () => {
  const record = normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" });
  // discovered -> confirmed is a jump: an estimate must never become
  // a realized trade by skipping the execution states.
  assert.throws(() => transitionOpportunity(record, "confirmed"), /Illegal history transition "discovered" -> "confirmed"/);
  assert.throws(() => transitionOpportunity(record, "bogus"), /Unknown lifecycle state/);
  let next = record;
  for (const state of ["evaluated", "recommended", "simulated", "prepared", "approved", "submitted"]) {
    next = transitionOpportunity(next, state);
  }
  assert.equal(next.lifecycle, "submitted");
  const confirmed = transitionOpportunity(next, "confirmed", {
    txHash: `0x${"a".repeat(64)}`,
    confirmedBlock: 1001,
    actualGasPaid: { units: "450000", eth: 0.00009 },
    realizedProfitDebtUnits: "12345"
  });
  assert.equal(confirmed.lifecycle, "confirmed");
  assert.equal(confirmed.actualGasPaid.eth, 0.00009);
  // Realized USD P/L is still null: the receipt profit is in
  // debt-token units, and no price is invented to convert it.
  assert.equal(confirmed.actualRealizedProfitLossUsd, null);
  assert.equal(confirmed.realizedProfitDebtUnits, "12345");
  const reconciled = transitionOpportunity(confirmed, "reconciled");
  assert.equal(reconciled.lifecycle, "reconciled");
  assert.throws(() => transitionOpportunity(reconciled, "confirmed"), /Illegal history transition/);
});

test("realized profit/loss cannot be attached before submission", () => {
  const record = normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" });
  assert.throws(
    () => transitionOpportunity(record, "evaluated", { actualRealizedProfitLossUsd: 10 }),
    /Realized profit\/loss can only be recorded/
  );
});

test("lifecyclePath walks a fresh entry to its first reported state, and null when unreachable", () => {
  assert.deepEqual(
    lifecyclePath("discovered", "prepared"),
    ["discovered", "evaluated", "recommended", "simulated", "prepared"]
  );
  assert.deepEqual(lifecyclePath("confirmed", "reconciled"), ["confirmed", "reconciled"]);
  assert.equal(lifecyclePath("confirmed", "discovered"), null);
  assert.equal(lifecyclePath("rejected", "confirmed"), null);
  assert.ok(HISTORY_LIFECYCLE.includes("reconciled"));
});

test("upsertOpportunity dedupes replays of the same id + cycle", () => {
  const record = normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" });
  const first = upsertOpportunity([], record);
  assert.equal(first.duplicate, false);
  assert.equal(first.list.length, 1);
  const second = upsertOpportunity(first.list, normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" }));
  assert.equal(second.duplicate, true);
  assert.equal(second.list.length, 1);
  const otherCycle = upsertOpportunity(first.list, normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-2" }));
  assert.equal(otherCycle.duplicate, false);
  assert.equal(otherCycle.list.length, 2);
});

test("summarizePerformance: estimates never count as realized P/L", () => {
  const entries = [
    // Confirmed with a known USD realized value.
    entryWithHistory(["evaluated", "recommended", "simulated", "prepared", "approved", "submitted", "confirmed"],
      { actualRealizedProfitLossUsd: 12.5, actualGasPaid: { units: "450000", eth: 0.00009 } }),
    // Confirmed but realized USD unknown (Aave debt-token profit).
    entryWithHistory(["evaluated", "recommended", "simulated", "prepared", "approved", "submitted", "confirmed"],
      { actualRealizedProfitLossUsd: null, realizedProfitDebtUnits: "999", actualGasPaid: { units: "400000", eth: 0.00008 } }),
    // Failed after submission.
    entryWithHistory(["evaluated", "recommended", "simulated", "prepared", "approved", "submitted", "failed"],
      { failureReason: "receipt_mismatch", actualGasPaid: { units: "300000", eth: 0.00006 } }),
    // Rejected before submission (never executed, estimate only).
    entryWithHistory(["evaluated", "rejected"], { failureReason: "gross_profit_below_floor" }),
    // Still discovered (estimate only).
    normalizeOpportunity(AAVE_CANDIDATE, { cycleId: "cycle-1" })
  ];
  // Give the confirmed/failed entries distinct ids so they are not deduped in the test setup.
  entries.forEach((entry, i) => { entry.id = `opp-${i}`; entry.opportunityId = `opp-${i}`; });
  const summary = summarizePerformance(entries, { strategyId: "aave_liquidation" });
  assert.equal(summary.opportunitiesDiscovered, 5);
  assert.equal(summary.opportunitiesRejected, 2);
  assert.equal(summary.proposalsPrepared, 3);
  assert.equal(summary.transactionsConfirmed, 2);
  assert.equal(summary.transactionsFailed, 1);
  // Only the one confirmed trade with a USD value counts: 12.50, not
  // the estimates (8 x 5) and not the unknown debt-unit profit.
  assert.equal(summary.realizedNetPlUsd, 12.5);
  assert.equal(summary.realizedTradesWithUsdValue, 1);
  assert.equal(summary.realizedUnknownCount, 1);
  // Gas is summed only over confirmed trades.
  assert.equal(summary.gasTradesWithValue, 2);
  assert.ok(Math.abs(summary.gasPaidEth - 0.00017) < 1e-12);
  assert.equal(summary.winRate, 2 / 3);
  assert.equal(summary.averageRealizedReturnUsd, 12.5);
  // Estimates are reported separately, never mixed into realized.
  assert.equal(summary.estimatedNetReturnUsdTotal, 8 * 5);
});

test("summarizePerformance returns null (unknown), not zero, with no confirmed USD values", () => {
  const entries = [
    entryWithHistory(["evaluated", "recommended", "simulated", "prepared", "approved", "submitted", "confirmed"],
      { actualRealizedProfitLossUsd: null, actualGasPaid: { units: "1", eth: null } })
  ];
  entries[0].id = "opp-0";
  const summary = summarizePerformance(entries, { strategyId: "aave_liquidation" });
  assert.equal(summary.realizedNetPlUsd, null);
  assert.equal(summary.averageRealizedReturnUsd, null);
  assert.equal(summary.gasPaidEth, null);
  assert.equal(summary.winRate, 1);
  const empty = summarizePerformance([], { strategyId: "dex_arbitrage" });
  assert.equal(empty.opportunitiesDiscovered, 0);
  assert.equal(empty.winRate, null);
  assert.equal(empty.realizedNetPlUsd, null);
});

test("summarizePerformance filters by time period", () => {
  const old = entryWithHistory(["evaluated"], { discoveredAt: "2026-11-20T00:00:00.000Z" });
  old.id = "opp-old";
  const recent = entryWithHistory(["evaluated"], { discoveredAt: "2026-11-29T00:00:00.000Z" });
  recent.id = "opp-recent";
  const now = Date.parse("2026-11-29T12:00:00.000Z");
  const { fromMs, toMs } = parsePeriod("7d", now);
  const summary = summarizePerformance([old, recent], { strategyId: "aave_liquidation", fromMs, toMs });
  assert.equal(summary.opportunitiesDiscovered, 1);
  const all = summarizePerformance([old, recent], { strategyId: "aave_liquidation" });
  assert.equal(all.opportunitiesDiscovered, 2);
});

test("parsePeriod accepts 24h/7d/30d/90d/all and explicit ranges, rejects the rest", () => {
  const now = Date.parse("2026-11-29T12:00:00.000Z");
  assert.deepEqual(parsePeriod("all", now), { fromMs: null, toMs: null });
  const day = parsePeriod("24h", now);
  assert.equal(day.toMs, now);
  assert.equal(day.fromMs, now - 3600_000 * 24);
  assert.equal(parsePeriod("30d", now).fromMs, now - 86400_000 * 30);
  assert.deepEqual(parsePeriod({ from: "2026-11-01T00:00:00.000Z", to: "2026-11-29T00:00:00.000Z" }), {
    fromMs: Date.parse("2026-11-01T00:00:00.000Z"),
    toMs: Date.parse("2026-11-29T00:00:00.000Z")
  });
  assert.throws(() => parsePeriod("1y"), /Unknown period/);
  assert.throws(() => parsePeriod({ from: "not-a-date" }), /Invalid period range/);
  assert.throws(() => parsePeriod({ from: "2026-11-29T00:00:00.000Z", to: "2026-11-01T00:00:00.000Z" }), /from is after to/);
});

test("gasEthCost computes receipt gas cost where computable, null otherwise", () => {
  assert.equal(gasEthCost("450000", "200000000"), "0.00009");
  assert.equal(gasEthCost("0x6ddd0", "0xbebc200"), "0.00009");
  assert.equal(gasEthCost(450000, 200000000), "0.00009");
  assert.equal(gasEthCost(null, "200000000"), null);
  assert.equal(gasEthCost("450000", null), null);
  assert.equal(gasEthCost("bogus", "200000000"), null);
  assert.equal(gasEthCost("0", "200000000"), null);
});
