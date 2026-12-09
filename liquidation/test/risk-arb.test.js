// DEX arbitrage Worker validation tests (Phase 2).
// Aave validation is untouched — see test/risk.test.js for its suite.
import test from "node:test";
import assert from "node:assert/strict";
import {
  STRATEGY_RISK_POLICIES,
  isValidArbPair,
  validateArbitrageCandidate,
  validateMonitorSnapshot
} from "../src/domain/risk.js";

const snapshot = {
  chainId: 8453,
  latestBlock: 1000,
  indexedBlock: 999,
  cycleId: "cycle-1000",
  updatedAt: new Date().toISOString(),
  candidates: []
};

const arbCandidate = {
  id: "arb-WETH/USDC-WETH-uniswap_v3-pancakeswap_v3-1000000000000000000-999",
  strategyId: "dex_arbitrage",
  pair: "WETH/USDC",
  direction: "WETH->USDC->WETH",
  tokenIn: "WETH",
  tokenOut: "USDC",
  tokenInAddress: "0x4200000000000000000000000000000000000006",
  tokenOutAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  buyVenue: "uniswap_v3",
  sellVenue: "pancakeswap_v3",
  amountIn: "1000000000000000000",
  amountInUsd: 1600,
  grossProfitUsd: 20,
  netProfitUsd: 11,
  gasUsd: 0.06,
  gasEth: 0.000039,
  estimatedDexFeeUsd: 1.6,
  flashloanAmount: "1000000000000000000",
  flashloanPremiumWei: "500000000000000",
  minRepayWei: "1000500000000000000",
  slippageBps: 50,
  slippageAllowanceUsd: 8,
  simulationStatus: "passed",
  sourceBlock: 999,
  quoteBlock: 999,
  observedAt: new Date().toISOString(),
  legs: [
    { venueId: "uniswap_v3", amountOut: "1600000000" },
    { venueId: "pancakeswap_v3", amountOut: "1012658227848101265" }
  ],
  simulation: { method: "requote-both-legs", status: "passed", passed: true, block: 999 }
};

test("validateArbitrageCandidate accepts a candidate above both floors with exact premium math", () => {
  assert.deepEqual(validateArbitrageCandidate(arbCandidate, snapshot), { eligible: true, reasons: [] });
});

test("isValidArbPair: closed mode is ARB_PAIRS only; open mode is any two different verified tokens", () => {
  assert.equal(isValidArbPair("WETH/USDC"), true);
  assert.equal(isValidArbPair("WETH/USDbC"), true);
  assert.equal(isValidArbPair("USDC/USDbC"), false);
  assert.equal(isValidArbPair("WETH/NOPE"), false);
  assert.equal(isValidArbPair("WETH/WETH"), false);
  assert.equal(isValidArbPair(""), false);
  assert.equal(isValidArbPair(null), false);
  assert.equal(isValidArbPair("USDC/USDbC", true), true);
  assert.equal(isValidArbPair("USDbC/WETH", true), true);
  assert.equal(isValidArbPair("WETH/USDC", true), true);
  assert.equal(isValidArbPair("WETH/WETH", true), false);
  assert.equal(isValidArbPair("WETH/NOPE", true), false);
  assert.equal(isValidArbPair("WETH/DAI", true), false);
  assert.equal(isValidArbPair("USDC", true), false);
});

test("validateArbitrageCandidate in open mode accepts USDC/USDbC but still rejects bad pairs and bad math", () => {
  const pairCandidate = { ...arbCandidate, pair: "USDC/USDbC", tokenIn: "USDC", tokenOut: "USDbC" };
  // Closed mode: the pair is not in ARB_PAIRS.
  let result = validateArbitrageCandidate(pairCandidate, snapshot);
  assert.ok(result.reasons.includes("arbitrage_pair_not_allowlisted"));
  // Open mode: same candidate, same floors — eligible.
  assert.deepEqual(validateArbitrageCandidate(pairCandidate, snapshot, STRATEGY_RISK_POLICIES.dex_arbitrage, { allowAnyPair: true }), { eligible: true, reasons: [] });
  // Open mode does not waive the other checks: unknown token pair
  // and below-floor profit still fail.
  result = validateArbitrageCandidate({ ...arbCandidate, pair: "WETH/DAI" }, snapshot, STRATEGY_RISK_POLICIES.dex_arbitrage, { allowAnyPair: true });
  assert.ok(result.reasons.includes("arbitrage_pair_not_allowlisted"));
  result = validateArbitrageCandidate({ ...pairCandidate, netProfitUsd: 0 }, snapshot, STRATEGY_RISK_POLICIES.dex_arbitrage, { allowAnyPair: true });
  assert.ok(result.reasons.includes("net_profit_below_floor"));
});

test("validateArbitrageCandidate rejects below-floor profit, bad pair, same venue is a snapshot error, stale quotes", () => {
  const policy = STRATEGY_RISK_POLICIES.dex_arbitrage;
  assert.equal(policy.minGrossProfitUsd, 0);
  assert.equal(policy.minNetProfitUsd, 0.01);
  assert.equal(policy.maxCandidateAgeBlocks, 1);
  let result = validateArbitrageCandidate({ ...arbCandidate, grossProfitUsd: -1 }, snapshot);
  assert.ok(result.reasons.includes("gross_profit_below_floor"));
  result = validateArbitrageCandidate({ ...arbCandidate, netProfitUsd: 0 }, snapshot);
  assert.ok(result.reasons.includes("net_profit_below_floor"));
  result = validateArbitrageCandidate({ ...arbCandidate, pair: "WETH/NOPE" }, snapshot);
  assert.ok(result.reasons.includes("arbitrage_pair_not_allowlisted"));
  result = validateArbitrageCandidate({ ...arbCandidate, simulationStatus: "failed" }, snapshot);
  assert.ok(result.reasons.includes("simulation_not_passed"));
  // maxCandidateAgeBlocks is 1: one block old is fine, two is stale.
  assert.deepEqual(validateArbitrageCandidate({ ...arbCandidate, sourceBlock: 999 }, { ...snapshot, latestBlock: 1000 }), { eligible: true, reasons: [] });
  result = validateArbitrageCandidate({ ...arbCandidate, sourceBlock: 998 }, { ...snapshot, latestBlock: 1000 });
  assert.ok(result.reasons.includes("candidate_data_stale"));
  result = validateArbitrageCandidate({ ...arbCandidate, sourceBlock: 1001 }, snapshot);
  assert.ok(result.reasons.includes("candidate_from_future_block"));
  result = validateArbitrageCandidate({ ...arbCandidate, amountInUsd: 5001 }, snapshot);
  assert.ok(result.reasons.includes("trade_above_max_trade_usd"));
  result = validateArbitrageCandidate({ ...arbCandidate, slippageBps: 51 }, snapshot);
  assert.ok(result.reasons.includes("slippage_above_cap"));
});

test("validateArbitrageCandidate rejects wrong flash-loan premium and min repay", () => {
  let result = validateArbitrageCandidate({ ...arbCandidate, flashloanPremiumWei: "999999" }, snapshot);
  assert.ok(result.reasons.includes("flashloan_premium_mismatch"));
  result = validateArbitrageCandidate({ ...arbCandidate, minRepayWei: "1000000000000000000" }, snapshot);
  assert.ok(result.reasons.includes("flashloan_min_repay_mismatch"));
  result = validateArbitrageCandidate({ ...arbCandidate, flashloanAmount: "0" }, snapshot);
  assert.ok(result.reasons.includes("flashloan_amount_missing_or_not_positive"));
});

test("validateMonitorSnapshot ingests arb candidates with their evidence and keeps Aave candidates unchanged", () => {
  const aave = {
    id: "liq-1",
    borrower: "0x0000000000000000000000000000000000000001",
    healthFactor: 0.98,
    debtUsd: 30000,
    collateralUsd: 32000,
    grossProfitUsd: 40,
    netProfitUsd: 8,
    sourceBlock: 999,
    simulationStatus: "passed"
  };
  const out = validateMonitorSnapshot({ ...snapshot, candidates: [aave, arbCandidate] });
  assert.equal(out.candidates.length, 2);
  const [aaveOut, arbOut] = out.candidates;
  assert.equal(aaveOut.strategyId, "aave_liquidation");
  assert.equal(aaveOut.borrower, "0x0000000000000000000000000000000000000001");
  assert.equal(arbOut.strategyId, "dex_arbitrage");
  assert.equal(arbOut.pair, "WETH/USDC");
  assert.equal(arbOut.buyVenue, "uniswap_v3");
  assert.equal(arbOut.sellVenue, "pancakeswap_v3");
  assert.equal(arbOut.netProfitUsd, 11);
  assert.equal(arbOut.flashloanPremiumWei, "500000000000000");
  assert.equal(arbOut.healthFactor, null);
  assert.equal(arbOut.borrower, "");
  assert.equal(arbOut.legs.length, 2);
  assert.equal(arbOut.simulation.status, "passed");
});

test("validateMonitorSnapshot throws on malformed arb candidates, never silently drops them", () => {
  const badPair = { ...arbCandidate, pair: "WETH/NOPE" };
  assert.throws(() => validateMonitorSnapshot({ ...snapshot, candidates: [badPair] }), /not allowlisted/);
  const sameVenue = { ...arbCandidate, sellVenue: "uniswap_v3" };
  assert.throws(() => validateMonitorSnapshot({ ...snapshot, candidates: [sameVenue] }), /must differ/);
  const unknownToken = { ...arbCandidate, tokenOutAddress: "0x0000000000000000000000000000000000000001" };
  assert.throws(() => validateMonitorSnapshot({ ...snapshot, candidates: [unknownToken] }), /not an allowlisted token/);
  const noId = { ...arbCandidate, id: "" };
  assert.throws(() => validateMonitorSnapshot({ ...snapshot, candidates: [noId] }), /id is required/);
  // An Aave-shaped candidate stamped dex_arbitrage still validates on
  // the Aave path (Phase 1 compatibility).
  const stamped = {
    id: "liq-1",
    strategyId: "dex_arbitrage",
    borrower: "0x0000000000000000000000000000000000000001",
    healthFactor: 0.98,
    debtUsd: 30000,
    collateralUsd: 32000,
    grossProfitUsd: 40,
    netProfitUsd: 8,
    sourceBlock: 999,
    simulationStatus: "passed"
  };
  assert.equal(validateMonitorSnapshot({ ...snapshot, candidates: [stamped] }).candidates[0].strategyId, "dex_arbitrage");
});
