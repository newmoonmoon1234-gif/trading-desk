// Scanner performance-ledger tests (scanner/performance-ledger.mjs
// + the ranking wiring in scanner/strategies.mjs).
//
// Same rules as the Worker ledger: factors clamped to [0.85, 1.15],
// fewer than 3 realized trades means 1.0, realized counts ONLY over
// entries that reached "confirmed" with a non-null realized USD
// value, and the factor only reorders opportunities — eligibility
// floors, caps, gates, and allowlists are untouched.
import test from "node:test";
import assert from "node:assert/strict";
import {
  LEDGER_FACTOR_MAX,
  LEDGER_FACTOR_MIN,
  applyLedgerFactors,
  ledgerFactors,
  summarizeLedger
} from "../performance-ledger.mjs";
import {
  applyPerformanceFactors,
  createDexArbitrageStrategy
} from "../strategies.mjs";

function historyEntry({ id, strategyId = "dex_arbitrage", pair = "WETH/USDC", realized = 10, estimated = 12, lifecycle = "confirmed" } = {}) {
  const at = new Date().toISOString();
  const reached = lifecycle === "confirmed"
    ? [{ state: "discovered", at }, { state: "confirmed", at }]
    : [{ state: "discovered", at }, { state: lifecycle, at }];
  return {
    id, strategyId, pair, lifecycle,
    discoveredAt: at, history: reached,
    actualRealizedProfitLossUsd: realized,
    estimatedNetReturnUsd: estimated,
    failureReason: null
  };
}

function winningHistory(count, overrides = {}) {
  return Array.from({ length: count }, (_, i) => historyEntry({ id: `win-${i}`, ...overrides }));
}

test("scanner ledger factor never leaves [0.85, 1.15] under extreme history", () => {
  assert.equal(LEDGER_FACTOR_MIN, 0.85);
  assert.equal(LEDGER_FACTOR_MAX, 1.15);
  const best = ledgerFactors(summarizeLedger(winningHistory(100, { realized: 1000 })));
  assert.equal(best.dimensions["pair:WETH/USDC"].factor, 1.15);
  const worst = ledgerFactors(summarizeLedger(winningHistory(100, { realized: -1000 })));
  assert.equal(worst.dimensions["pair:WETH/USDC"].factor, 0.85);
  const adjusted = applyLedgerFactors(
    [{ strategyId: "dex_arbitrage", score: 50, estimatedNetUsd: 8, clearsFloors: true }],
    { strategies: { dex_arbitrage: { factor: -5, reason: "forged" } } }
  );
  assert.equal(adjusted[0].ledgerFactor, 0.85);
});

test("scanner ledger: fewer than 3 realized trades means factor 1.0", () => {
  const factors = ledgerFactors(summarizeLedger(winningHistory(2, { realized: 500 })));
  assert.equal(factors.dimensions["pair:WETH/USDC"].factor, 1.0);
});

test("scanner ranking: a winning pair outranks a flat pair on adjusted net, raw figures unchanged", () => {
  const history = winningHistory(3, { realized: 10, pair: "WETH/USDC" });
  const opportunities = [
    { id: "opp-flat", strategyId: "dex_arbitrage", pair: "WETH/USDbC", netProfitUsd: 9, grossProfitUsd: 20, buyVenue: "uniswap_v3", sellVenue: "pancakeswap_v3" },
    { id: "opp-win", strategyId: "dex_arbitrage", pair: "WETH/USDC", netProfitUsd: 8, grossProfitUsd: 20, buyVenue: "uniswap_v3", sellVenue: "pancakeswap_v3" }
  ];
  const ranked = applyPerformanceFactors(opportunities, history);
  // WETH/USDC factor 1.11 (3 wins, avg +$10) lifts $8 to $8.88;
  // WETH/USDbC has no signal (1.0) and stays $9.00 — so the flat
  // pair still wins: the factor reorders, it does not invent profit.
  assert.equal(ranked[0].id, "opp-flat");
  assert.equal(ranked[1].id, "opp-win");
  assert.equal(ranked[1].performanceFactor, 1.11);
  assert.equal(ranked[1].adjustedNetProfitUsd, 8.88);
  assert.equal(ranked[1].netProfitUsd, 8); // raw figure untouched

  // With a bigger win history the winning pair takes the lead.
  const strong = winningHistory(10, { realized: 50, pair: "WETH/USDC" });
  const rankedStrong = applyPerformanceFactors(opportunities, strong);
  assert.equal(rankedStrong[0].id, "opp-win");
  assert.equal(rankedStrong[0].performanceFactor, 1.15);
});

test("scanner ranking: a below-floor opportunity stays ineligible no matter the ledger", () => {
  const dex = createDexArbitrageStrategy();
  const history = winningHistory(100, { realized: 1000, pair: "WETH/USDC" });
  const discovered = dex.discoverOpportunities({
    candidates: [{
      strategyId: "dex_arbitrage", id: "opp-bad", pair: "WETH/USDC",
      direction: "WETH->USDC->WETH", buyVenue: "uniswap_v3", sellVenue: "pancakeswap_v3",
      tokenIn: "WETH", tokenOut: "USDC", amountIn: "100000000000000000", amountInUsd: 1000,
      grossProfitUsd: 15, netProfitUsd: 0.5, gasUsd: 1,
      flashloanAmount: "100000000000000000", flashloanPremiumWei: "50000000000000",
      minRepayWei: "100050000000000000", slippageBps: 50,
      simulationStatus: "passed", sourceBlock: 1000, quoteBlock: 1000
    }],
    performanceHistory: history
  });
  assert.equal(discovered.opportunities.length, 1);
  assert.equal(discovered.opportunities[0].performanceFactor, 1.15);
  // Even at the maximum factor, eligibility is decided on the raw
  // $0.50 net — below the $2 floor — and stays ineligible.
  const check = dex.evaluateOpportunity(discovered.opportunities[0], 1000);
  assert.equal(check.eligible, false);
  assert.ok(check.reasons.includes("net_profit_below_floor"));
});
