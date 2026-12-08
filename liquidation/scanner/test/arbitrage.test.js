// Arbitrage discovery engine tests (Phase 2). All RPC is mocked with
// deterministic quotes — these prove the math (gross vs net, both
// directions, decimals, gas, flash-loan premium, staleness, failure
// isolation), never live profitability.
import test from "node:test";
import assert from "node:assert/strict";
import {
  FLASHLOAN_PREMIUM_BPS,
  DEFAULT_ARB_CONFIG,
  parseArbPairs,
  arbConfigFromEnv,
  flashloanPremium,
  minFlashloanRepay,
  toUsd,
  priceFromQuote,
  isQuoteFresh,
  evaluateRoundTrip,
  evaluateArbitrageCandidate,
  simulateRoundTrip,
  discoverArbitrage,
  buildArbExecutorLeg,
  buildArbExecutorCalldata,
  simulateArbExecutorCall,
  arbExecutorAddressFromEnv,
  DEX_ARBITRAGE_EXECUTOR_ADDRESS_PLACEHOLDER,
  ARB_EXECUTOR_ABI
} from "../arbitrage.mjs";
import { TOKENS, encodeClPath } from "../venues.mjs";
import { Interface } from "ethers";

const WETH = TOKENS.WETH.address;
const USDC = TOKENS.USDC.address;
const USDBC = TOKENS.USDbC.address;

// Deterministic mock market: ETH ~$1600.
//   WETH->USDC: venue_a pays 1600 USDC/WETH, venue_b pays 1580.
//   USDC->WETH: venue_a pays 1/1620 WETH per USDC, venue_b 1/1580.
// So a WETH->USDC (venue_a) -> WETH (venue_b) round trip profits.
function mockQuoteBest() {
  const quote = (venueId, tokenIn, tokenOut, amountIn, amountOut) => ({
    venueId,
    venueLabel: venueId,
    quoter: `0x00000000000000000000000000000000000000${venueId === "venue_a" ? "a1" : "b2"}`,
    tokenIn,
    tokenOut,
    amountIn: BigInt(amountIn),
    amountOut: BigInt(amountOut),
    gasEstimate: 70000n,
    path: "0x",
    segment: 500,
    segmentKind: "fee"
  });
  return async (tokenIn, tokenOut, amountIn) => {
    const amount = BigInt(amountIn);
    let quotes = [];
    if (tokenIn === WETH && tokenOut === USDC) {
      quotes = [
        quote("venue_a", tokenIn, tokenOut, amount, (amount * 1600n) / 10n ** 12n),
        quote("venue_b", tokenIn, tokenOut, amount, (amount * 1580n) / 10n ** 12n)
      ];
    } else if (tokenIn === USDC && tokenOut === WETH) {
      quotes = [
        quote("venue_a", tokenIn, tokenOut, amount, (amount * 10n ** 12n) / 1620n),
        quote("venue_b", tokenIn, tokenOut, amount, (amount * 10n ** 12n) / 1580n)
      ];
    } else if (tokenIn === WETH && tokenOut === USDBC) {
      quotes = [quote("venue_a", tokenIn, tokenOut, amount, (amount * 1590n) / 10n ** 12n)];
    } else if (tokenIn === USDBC && tokenOut === WETH) {
      quotes = [quote("venue_a", tokenIn, tokenOut, amount, (amount * 10n ** 12n) / 1610n)];
    } else if (tokenIn === USDC && tokenOut === USDBC) {
      // Stable-stable leg: venue_a pays 1.010 USDbC per USDC, venue_b 0.990.
      quotes = [
        quote("venue_a", tokenIn, tokenOut, amount, (amount * 1010n) / 1000n),
        quote("venue_b", tokenIn, tokenOut, amount, (amount * 990n) / 1000n)
      ];
    } else if (tokenIn === USDBC && tokenOut === USDC) {
      quotes = [
        quote("venue_a", tokenIn, tokenOut, amount, (amount * 990n) / 1000n),
        quote("venue_b", tokenIn, tokenOut, amount, (amount * 1010n) / 1000n)
      ];
    }
    quotes.sort((a, b) => (b.amountOut > a.amountOut ? 1 : -1));
    return { best: quotes[0] || null, quotes, failures: quotes.length ? [] : [{ venueId: "venue_a", reason: "no_quote" }] };
  };
}

const mockDeps = (overrides = {}) => ({
  quoteBest: mockQuoteBest(),
  getBlockNumber: async () => 100,
  getFeeData: async () => ({ gasPrice: 100000000n }),
  verifyDeployments: async () => ({
    ok: true,
    venues: { venue_a: { ok: true }, venue_b: { ok: true } }
  }),
  venues: [{ id: "venue_a" }, { id: "venue_b" }],
  ...overrides
});

const TEST_CFG = {
  pairs: [{ tokenA: "WETH", tokenB: "USDC" }],
  tradeSizesUsd: [1600],
  maxTradeUsd: 5000,
  minGrossProfitUsd: 0.01,
  minNetProfitUsd: 0.01,
  maxSlippageBps: 50,
  maxQuoteAgeBlocks: 1,
  executorGasOverhead: 250000n,
  maxAggregateFeeEth: 0.00012
};

test("flash-loan premium is 5 bps and min repay is amount + premium", () => {
  assert.equal(FLASHLOAN_PREMIUM_BPS, 5n);
  assert.equal(flashloanPremium(1000000n), 500n);
  assert.equal(flashloanPremium(0n), 0n);
  assert.equal(minFlashloanRepay(1000000n), 1000500n);
  assert.throws(() => flashloanPremium(-1n), /non-negative/);
});

test("toUsd converts across decimals", () => {
  assert.equal(toUsd(1000000n, 6, 1), 1);
  assert.equal(toUsd(10n ** 18n, 18, 1600), 1600);
  assert.equal(toUsd(5n * 10n ** 17n, 18, 1600), 800);
});

test("priceFromQuote derives the USD price from a WETH->USDC quote only", () => {
  const quote = { tokenIn: WETH, tokenOut: USDC, amountIn: 10n ** 18n, amountOut: 1600n * 10n ** 6n };
  assert.equal(priceFromQuote(quote), 1600);
  assert.equal(priceFromQuote({ tokenIn: USDC, tokenOut: WETH, amountIn: 1600n * 10n ** 6n, amountOut: 10n ** 18n }), null);
  assert.equal(priceFromQuote({ tokenIn: WETH, tokenOut: USDC, amountIn: 0n, amountOut: 0n }), null);
  assert.equal(priceFromQuote(null), null);
});

test("isQuoteFresh enforces the max age in blocks", () => {
  assert.equal(isQuoteFresh(100, 100, 1), true);
  assert.equal(isQuoteFresh(99, 100, 1), true);
  assert.equal(isQuoteFresh(98, 100, 1), false);
  assert.equal(isQuoteFresh(101, 100, 1), false);
  assert.equal(isQuoteFresh(null, 100, 1), false);
});

test("parseArbPairs accepts the allowlist and rejects unknown tokens", () => {
  assert.deepEqual(parseArbPairs("WETH/USDC,WETH/USDbC"), [
    { tokenA: "WETH", tokenB: "USDC" },
    { tokenA: "WETH", tokenB: "USDbC" }
  ]);
  assert.deepEqual(parseArbPairs(""), DEFAULT_ARB_CONFIG.pairs);
  assert.throws(() => parseArbPairs("WETH/NOPE"), /Invalid arbitrage pair/);
  assert.throws(() => parseArbPairs("WETH/WETH"), /Invalid arbitrage pair/);
  assert.equal(arbConfigFromEnv({ ARB_PAIRS: "WETH/USDC" }).pairs.length, 1);
});

test("arbConfigFromEnv open mode: every pair of verified tokens, explicit opt-in only", () => {
  assert.equal(DEFAULT_ARB_CONFIG.allowAnyPair, false);
  assert.deepEqual(arbConfigFromEnv({}).pairs, DEFAULT_ARB_CONFIG.pairs);
  assert.equal(arbConfigFromEnv({}).allowAnyPair, false);
  const open = arbConfigFromEnv({ ARB_ALLOW_ANY_PAIR: "true" });
  assert.equal(open.allowAnyPair, true);
  assert.deepEqual(open.pairs, [
    { tokenA: "WETH", tokenB: "USDC" },
    { tokenA: "WETH", tokenB: "USDbC" },
    { tokenA: "USDC", tokenB: "USDbC" }
  ]);
  // Open mode wins over an explicit ARB_PAIRS list.
  assert.deepEqual(arbConfigFromEnv({ ARB_ALLOW_ANY_PAIR: "true", ARB_PAIRS: "WETH/USDC" }).pairs, open.pairs);
  // Anything but the exact string "true" leaves it off.
  assert.equal(arbConfigFromEnv({ ARB_ALLOW_ANY_PAIR: "TRUE" }).allowAnyPair, true);
  assert.equal(arbConfigFromEnv({ ARB_ALLOW_ANY_PAIR: "false" }).allowAnyPair, false);
  assert.equal(arbConfigFromEnv({ ARB_ALLOW_ANY_PAIR: "yes" }).allowAnyPair, false);
  assert.deepEqual(arbConfigFromEnv({ ARB_ALLOW_ANY_PAIR: "yes" }).pairs, DEFAULT_ARB_CONFIG.pairs);
});

function roundTripInput(overrides = {}) {
  const quoteBest = mockQuoteBest();
  return {
    pair: "WETH/USDC",
    direction: "WETH->USDC->WETH",
    tokenIn: "WETH",
    tokenOut: "USDC",
    amountIn: 10n ** 18n,
    amountInUsd: 1600,
    leg1: null, // filled below (async helper cannot run here)
    leg2: null,
    gasPriceWei: 100000000n,
    ethPriceUsd: 1600,
    tokenInPriceUsd: 1600,
    slippageBps: 50,
    policy: TEST_CFG,
    quoteBlock: 100,
    ...overrides
  };
}

async function legsFor(amountIn) {
  const qb = mockQuoteBest();
  const leg1 = (await qb(WETH, USDC, amountIn)).best;
  const leg2res = await qb(USDC, WETH, leg1.amountOut);
  const leg2 = leg2res.quotes.find((q) => q.venueId !== leg1.venueId);
  return { leg1, leg2 };
}

test("evaluateRoundTrip separates gross from net (both directions)", async () => {
  const { leg1, leg2 } = await legsFor(10n ** 18n);
  const result = evaluateRoundTrip({ ...roundTripInput(), leg1, leg2 });
  // Gross: 1 WETH -> 1600 USDC -> ~1.01266 WETH = +0.01266 WETH ~ $20.25.
  assert.ok(result.grossProfitUsd > 19 && result.grossProfitUsd < 21);
  // Net must be strictly less than gross: gas + premium + slippage.
  assert.ok(result.netProfitUsd < result.grossProfitUsd);
  // Gas: (70000+70000+250000) * 0.1 gwei = 0.000039 ETH * $1600 = $0.0624.
  // (0.1 gwei is a realistic Base gas price; 1 gwei would breach the
  // 0.00012 ETH aggregate fee cap — see the gas-cap test below.)
  assert.ok(Math.abs(result.gasUsd - 0.0624) < 0.01);
  // Premium: 1 WETH * 5 bps = 0.0005 WETH = $0.80.
  assert.ok(Math.abs(result.flashloanPremiumUsd - 0.8) < 0.01);
  assert.equal(result.flashloanAmount, (10n ** 18n).toString());
  assert.equal(result.minRepayWei, (10n ** 18n + 5n * 10n ** 14n).toString());
  // Slippage allowance: 0.5% of $1600 = $8.
  assert.equal(result.slippageAllowanceUsd, 8);
  // DEX fee estimate is informational and never subtracted twice:
  // net = gross - gas - premium - slippage exactly.
  assert.ok(Math.abs(result.netProfitUsd - (result.grossProfitUsd - result.gasUsd - result.flashloanPremiumUsd - result.slippageAllowanceUsd)) < 1e-9);
  assert.ok(result.estimatedDexFeeUsd !== null && result.estimatedDexFeeUsd > 0);
  assert.equal(result.eligible, true);
  assert.deepEqual(result.reasons, []);

  // Reverse direction (USDC -> WETH -> USDC) also profits in the mock.
  const leg1r = (await mockQuoteBest()(USDC, WETH, 1600n * 10n ** 6n)).best;
  const leg2r = (await mockQuoteBest()(WETH, USDC, leg1r.amountOut)).quotes.find((q) => q.venueId !== leg1r.venueId);
  const reverse = evaluateRoundTrip({
    pair: "WETH/USDC",
    direction: "USDC->WETH->USDC",
    tokenIn: "USDC",
    tokenOut: "WETH",
    amountIn: 1600n * 10n ** 6n,
    amountInUsd: 1600,
    leg1: leg1r,
    leg2: leg2r,
    gasPriceWei: 100000000n,
    ethPriceUsd: 1600,
    tokenInPriceUsd: 1,
    slippageBps: 50,
    policy: TEST_CFG,
    quoteBlock: 100
  });
  assert.ok(reverse.grossProfitUsd > 19 && reverse.grossProfitUsd < 21);
  assert.equal(reverse.eligible, true);
});

test("evaluateRoundTrip rejects same-venue legs and losing round trips", async () => {
  const { leg1 } = await legsFor(10n ** 18n);
  assert.throws(
    () => evaluateRoundTrip({ ...roundTripInput(), leg1, leg2: leg1 }),
    /two different venues/
  );
  // Losing round trip: leg2 returns less than the input.
  const losingLeg2 = { ...leg1, venueId: "venue_b", tokenIn: USDC, tokenOut: WETH, amountIn: leg1.amountOut, amountOut: 9n * 10n ** 17n, gasEstimate: 70000n, segmentKind: "fee", segment: 500 };
  const losing = evaluateRoundTrip({ ...roundTripInput(), leg1, leg2: losingLeg2 });
  assert.ok(losing.grossProfitUsd < 0);
  assert.equal(losing.eligible, false);
  assert.ok(losing.reasons.includes("gross_profit_below_floor"));
  assert.ok(losing.reasons.includes("net_profit_below_floor"));
  // Gas above the aggregate cap is rejected.
  const pricey = evaluateRoundTrip({ ...roundTripInput(), leg1, leg2: (await legsFor(10n ** 18n)).leg2, gasPriceWei: 1000000000000n });
  assert.ok(pricey.reasons.includes("gas_above_aggregate_fee_cap"));
  assert.equal(pricey.eligible, false);
});

test("evaluateArbitrageCandidate enforces floors, staleness and premium math", async () => {
  const { leg1, leg2 } = await legsFor(10n ** 18n);
  const rt = evaluateRoundTrip({ ...roundTripInput(), leg1, leg2 });
  const candidate = {
    strategyId: "dex_arbitrage",
    grossProfitUsd: rt.grossProfitUsd,
    netProfitUsd: rt.netProfitUsd,
    amountInUsd: 1600,
    slippageBps: 50,
    simulationStatus: "passed",
    sourceBlock: 100,
    flashloanAmount: rt.flashloanAmount,
    flashloanPremiumWei: rt.flashloanPremiumWei,
    minRepayWei: rt.minRepayWei
  };
  assert.deepEqual(evaluateArbitrageCandidate(candidate, 100, TEST_CFG), { eligible: true, reasons: [] });
  assert.ok(!evaluateArbitrageCandidate(candidate, 102, TEST_CFG).eligible);
  assert.ok(evaluateArbitrageCandidate(candidate, 102, TEST_CFG).reasons.includes("candidate_data_stale"));
  assert.ok(evaluateArbitrageCandidate({ ...candidate, netProfitUsd: 0.009 }, 100, TEST_CFG).reasons.includes("net_profit_below_floor"));
  assert.ok(evaluateArbitrageCandidate({ ...candidate, simulationStatus: "failed" }, 100, TEST_CFG).reasons.includes("simulation_not_passed"));
  assert.ok(evaluateArbitrageCandidate({ ...candidate, flashloanPremiumWei: "999999" }, 100, TEST_CFG).reasons.includes("flashloan_premium_mismatch"));
  assert.ok(evaluateArbitrageCandidate({ ...candidate, slippageBps: 500 }, 100, TEST_CFG).reasons.includes("slippage_above_cap"));
  assert.deepEqual(evaluateArbitrageCandidate(null, 100, TEST_CFG), { eligible: false, reasons: ["candidate_missing"] });
});

test("simulateRoundTrip passes on stable quotes and fails when the re-quote dies", async () => {
  const { leg1, leg2 } = await legsFor(10n ** 18n);
  const rt = evaluateRoundTrip({ ...roundTripInput(), leg1, leg2 });
  const simInput = { ...rt, gasPriceWei: 100000000n, ethPriceUsd: 1600, tokenInPriceUsd: 1600, slippageBps: 50, policy: TEST_CFG };
  const passed = await simulateRoundTrip(simInput, mockQuoteBest(), 100, TEST_CFG);
  assert.equal(passed.passed, true);
  assert.equal(passed.status, "passed");
  assert.equal(passed.method, "requote-both-legs");
  assert.ok(passed.reQuotedNetProfitUsd > 0.01);

  const deadQuotes = async () => ({ best: null, quotes: [], failures: [{ venueId: "venue_a", reason: "no_quote" }] });
  const failed = await simulateRoundTrip(simInput, deadQuotes, 100, TEST_CFG);
  assert.equal(failed.passed, false);
  assert.ok(failed.reasons.includes("simulation_leg1_no_quote"));
});

test("discoverArbitrage finds both-direction candidates with full evidence", async () => {
  const result = await discoverArbitrage({ provider: {}, config: TEST_CFG, deps: mockDeps() });
  assert.equal(result.status, "ok");
  assert.equal(result.block, 100);
  assert.equal(result.ethPriceUsd, 1600);
  assert.ok(result.candidates.length >= 2, `expected >=2 candidates, got ${result.candidates.length}`);
  for (const candidate of result.candidates) {
    assert.equal(candidate.strategyId, "dex_arbitrage");
    assert.notEqual(candidate.buyVenue, candidate.sellVenue);
    assert.equal(candidate.simulationStatus, "passed");
    assert.equal(candidate.simulation.method, "requote-both-legs");
    assert.ok(candidate.netProfitUsd >= 0.01);
    assert.ok(candidate.netProfitUsd < candidate.grossProfitUsd);
    assert.ok(candidate.grossProfitUsd >= 10);
    assert.equal(candidate.quoteBlock, 100);
    assert.equal(candidate.sourceBlock, 100);
    assert.ok(candidate.flashloanAmount);
    assert.ok(candidate.minRepayWei);
    assert.ok(candidate.leg1.venueId && candidate.leg2.venueId);
    assert.ok(candidate.leg1.quoter && candidate.leg2.quoter);
    assert.ok(candidate.observedAt);
  }
  const directions = new Set(result.candidates.map((c) => c.direction));
  assert.ok(directions.has("WETH->USDC->WETH"));
  assert.ok(directions.has("USDC->WETH->USDC"));
});

test("discoverArbitrage in open mode evaluates the USDC/USDbC pair too", async () => {
  const config = arbConfigFromEnv({ ARB_ALLOW_ANY_PAIR: "true" });
  assert.equal(config.pairs.length, 3);
  const result = await discoverArbitrage({
    provider: {},
    config: { ...TEST_CFG, pairs: config.pairs, tradeSizesUsd: [1600] },
    deps: mockDeps()
  });
  assert.equal(result.status, "ok");
  const pairs = new Set(result.candidates.map((c) => c.pair));
  assert.ok(pairs.has("WETH/USDC"));
  assert.ok(pairs.has("USDC/USDbC"), `expected USDC/USDbC among ${[...pairs].join(", ")}`);
  const stable = result.candidates.find((c) => c.pair === "USDC/USDbC");
  assert.equal(stable.simulationStatus, "passed");
  assert.ok(stable.netProfitUsd >= 0.01);
  // Closed mode with the same mock never evaluates the pair at all.
  const closed = await discoverArbitrage({
    provider: {},
    config: { ...TEST_CFG, pairs: [{ tokenA: "WETH", tokenB: "USDC" }], tradeSizesUsd: [1600] },
    deps: mockDeps()
  });
  assert.ok(!closed.candidates.some((c) => c.pair === "USDC/USDbC"));
});

test("discoverArbitrage failure isolation: one bad pair does not stop the other; probe failure errors cleanly", async () => {
  // Bad pair (WETH/USDbC) has only venue_a in the mock, so leg 2 can
  // never be a different venue — it must be rejected, not crash.
  const result = await discoverArbitrage({
    provider: {},
    config: { ...TEST_CFG, pairs: [{ tokenA: "WETH", tokenB: "USDC" }, { tokenA: "WETH", tokenB: "USDbC" }] },
    deps: mockDeps()
  });
  assert.equal(result.status, "ok");
  assert.ok(result.candidates.length >= 2);
  assert.ok(result.rejected > 0);

  // ETH price probe failure: no fabricated price, clean error result.
  const noPrice = await discoverArbitrage({
    provider: {},
    config: TEST_CFG,
    deps: mockDeps({ quoteBest: async () => ({ best: null, quotes: [], failures: [] }) })
  });
  assert.equal(noPrice.status, "error");
  assert.deepEqual(noPrice.candidates, []);
  assert.ok(noPrice.errors.includes("eth_price_probe_failed"));

  // A throwing quoteBest for one pair only: the other pair still runs.
  let calls = 0;
  const flaky = mockQuoteBest();
  const flakyBest = async (tokenIn, tokenOut, amountIn) => {
    calls += 1;
    if (tokenOut === USDBC) throw new Error("rpc boom");
    return flaky(tokenIn, tokenOut, amountIn);
  };
  const flakyResult = await discoverArbitrage({
    provider: {},
    config: { ...TEST_CFG, pairs: [{ tokenA: "WETH", tokenB: "USDC" }, { tokenA: "WETH", tokenB: "USDbC" }] },
    deps: mockDeps({ quoteBest: flakyBest })
  });
  assert.equal(flakyResult.status, "ok");
  assert.ok(flakyResult.candidates.length >= 2);
  assert.ok(calls > 0);
});

// --- Executor simulation wiring (Phase 6; simulation ONLY) -----------

const UNISWAP_ROUTER = "0x2626664c2603336E57B271c5C0b26F421741e481";
const AERO_V2_ROUTER = "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43";

function executorCandidate() {
  return {
    tokenInAddress: WETH,
    tokenOutAddress: USDC,
    flashloanAmount: (10n ** 18n).toString(),
    slippageBps: 50,
    leg1: {
      venueId: "uniswap_v3",
      tokenIn: WETH,
      tokenOut: USDC,
      amountIn: 10n ** 18n,
      amountOut: 1600n * 10n ** 6n,
      path: encodeClPath([WETH, USDC], [500]),
      segment: 500,
      segmentKind: "fee"
    },
    leg2: {
      venueId: "aerodrome_v2",
      tokenIn: USDC,
      tokenOut: WETH,
      amountIn: 1600n * 10n ** 6n,
      amountOut: 101n * 10n ** 16n,
      stable: false,
      segmentKind: "v2-stable-flag"
    }
  };
}

test("buildArbExecutorLeg maps venues to the contract router kinds and applies slippage to minOut", () => {
  const candidate = executorCandidate();
  const leg1 = buildArbExecutorLeg(candidate.leg1, 50);
  assert.equal(leg1.router, UNISWAP_ROUTER);
  assert.equal(leg1.kind, 1);
  assert.equal(leg1.path, candidate.leg1.path);
  // 1600e6 * 9950/10000 = 1592e6.
  assert.equal(leg1.minOut, 1592000000n);
  const leg2 = buildArbExecutorLeg(candidate.leg2, 50);
  assert.equal(leg2.router, AERO_V2_ROUTER);
  assert.equal(leg2.kind, 3);
  assert.equal(leg2.path, "0x");
  assert.equal(leg2.stable, false);
  assert.equal(leg2.factory, "0x420DD381b31aEf6683db6B902084cB0FFECe40Da");
  assert.equal(leg2.minOut, (101n * 10n ** 16n * 9950n) / 10000n);
});

test("buildArbExecutorLeg throws for excluded venues (Curve)", () => {
  assert.throws(
    () => buildArbExecutorLeg({ venueId: "curve", tokenIn: USDC, tokenOut: USDBC, amountOut: 1n }),
    /no executor router/
  );
});

test("buildArbExecutorCalldata encodes executeArbitrage with the two legs, minFinalOut and deadline", () => {
  const candidate = executorCandidate();
  const data = buildArbExecutorCalldata(candidate, { deadline: 1700000000, minProfitWei: 123n });
  const iface = new Interface(ARB_EXECUTOR_ABI);
  const decoded = iface.decodeFunctionData("executeArbitrage", data);
  assert.equal(decoded.tokenIn.toLowerCase(), WETH.toLowerCase());
  assert.equal(decoded.amount, 10n ** 18n);
  assert.equal(decoded.leg1.router.toLowerCase(), UNISWAP_ROUTER.toLowerCase());
  assert.equal(decoded.leg1.kind, 1n);
  assert.equal(decoded.leg2.router.toLowerCase(), AERO_V2_ROUTER.toLowerCase());
  assert.equal(decoded.leg2.kind, 3n);
  assert.equal(decoded.minFinalOut, decoded.leg2.minOut);
  assert.equal(decoded.minProfit, 123n);
  assert.equal(decoded.deadline, 1700000000n);
  assert.throws(() => buildArbExecutorCalldata({ ...candidate, leg2: { ...candidate.leg2, venueId: "curve" } }), /no executor router/);
});

test("arbExecutorAddressFromEnv returns null until a real address is recorded", () => {
  assert.equal(arbExecutorAddressFromEnv({}), null);
  assert.equal(arbExecutorAddressFromEnv({ DEX_ARBITRAGE_EXECUTOR_ADDRESS: DEX_ARBITRAGE_EXECUTOR_ADDRESS_PLACEHOLDER }), null);
  assert.equal(arbExecutorAddressFromEnv({ DEX_ARBITRAGE_EXECUTOR_ADDRESS: "not-an-address" }), null);
  assert.equal(
    arbExecutorAddressFromEnv({ DEX_ARBITRAGE_EXECUTOR_ADDRESS: "0x1111111111111111111111111111111111111111" }),
    "0x1111111111111111111111111111111111111111"
  );
});

test("simulateArbExecutorCall is skipped while undeployed and never touches the provider", async () => {
  const candidate = executorCandidate();
  let called = false;
  const provider = { call: async () => { called = true; return "0x"; } };
  for (const address of [null, undefined, DEX_ARBITRAGE_EXECUTOR_ADDRESS_PLACEHOLDER, "0x0000000000000000000000000000000000000000"]) {
    const result = await simulateArbExecutorCall({ provider, candidate, executorAddress: address });
    assert.equal(result.status, "skipped");
    assert.equal(result.passed, false);
    assert.ok(result.reasons.includes("executor_not_deployed"));
  }
  assert.equal(called, false);
});

test("simulateArbExecutorCall uses a read-only eth_call once deployed (mock provider; never broadcasts)", async () => {
  const candidate = executorCandidate();
  const deployed = "0x1111111111111111111111111111111111111111";
  let seenTx = null;
  const okProvider = { call: async (tx) => { seenTx = tx; return "0x"; } };
  const passed = await simulateArbExecutorCall({ provider: okProvider, candidate, executorAddress: deployed });
  assert.equal(passed.status, "passed");
  assert.equal(passed.passed, true);
  assert.equal(seenTx.to.toLowerCase(), deployed);
  assert.ok(typeof seenTx.data === "string" && seenTx.data.startsWith("0x"));

  const revertingProvider = { call: async () => { throw new Error("execution reverted: Below minimum profit"); } };
  const failed = await simulateArbExecutorCall({ provider: revertingProvider, candidate, executorAddress: deployed });
  assert.equal(failed.status, "failed");
  assert.equal(failed.passed, false);
  assert.ok(failed.reasons.some((r) => r.includes("Below minimum profit")));
});
