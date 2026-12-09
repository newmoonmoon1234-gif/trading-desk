// Phase 8/9/10 scanner integration tests: per-strategy snapshot
// push (adapter), Morpho APY/liquidity passthrough (dashboard),
// and arb venue/route counts (discovery).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "b4-strategy-snapshot-test-"));
process.env.BOT_DATA_DIR = tmpDir;

const adapter = await import("../adapter.mjs");
const dashboard = await import("../dashboard.mjs");
const { discoverArbitrage } = await import("../arbitrage.mjs");
const { TOKENS } = await import("../venues.mjs");

const BASE = "https://console.example";
const MARKET_ID = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const CYCLE_ID = "scan-20261129-000000-01";

function mockFetch(handler) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

function okJson(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function withEnv(vars, fn) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  return (async () => {
    try { return await fn(); }
    finally {
      for (const key of Object.keys(vars)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  })();
}

test("pushStrategySnapshot posts the batch with the monitor bearer token", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, MONITOR_ADAPTER_TOKEN: "mon-secret" }, async () => {
    const { calls, restore } = mockFetch(async () => okJson({ status: "ingested", strategyId: "morpho_lending", cycleId: "morpho-cycle-1", candidateCount: 1 }));
    try {
      const batch = {
        chainId: 8453, strategyId: "morpho_lending", cycleId: "morpho-cycle-1",
        status: "connected", latestBlock: 1000, indexedBlock: 999,
        candidates: [{ id: `8453:${MARKET_ID}`, strategyId: "morpho_lending", marketId: MARKET_ID }]
      };
      const res = await adapter.pushStrategySnapshot(batch);
      assert.equal(res.status, "ingested");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, `${BASE}/api/scanner/strategy-snapshot`);
      assert.equal(calls[0].init.headers.authorization, "Bearer mon-secret");
      assert.deepEqual(JSON.parse(calls[0].init.body), batch);
    } finally { restore(); }
  });
});

test("pushStrategySnapshot requires a snapshot object and a strategyId", async () => {
  await assert.rejects(() => adapter.pushStrategySnapshot(null), /requires a strategy snapshot object/);
  await assert.rejects(() => adapter.pushStrategySnapshot({ cycleId: "x" }), /requires a strategyId/);
});

function morphoCandidate(overrides = {}) {
  return {
    strategyId: "morpho_lending",
    id: `8453:${MARKET_ID}`,
    selector: `8453:${MARKET_ID}`,
    marketId: MARKET_ID,
    loanToken: USDC,
    collateralToken: WETH,
    oracleAddress: "0x1111111111111111111111111111111111111111",
    irmAddress: "0x46415998764C29aB2a25CbeA6254146D50D22687",
    lltv: 0.86, score: 65, rank: 1,
    publishedSupplyApy: 0.0421, sustainableSupplyApy: 0.04,
    estimatedRealizedYieldApy: 0.038, estimatedNetYieldApy: 0.038,
    supplyApy: { avg7d: 0.039, avg30d: 0.041 },
    supplyApyAverages: { avg7d: 0.039, avg30d: 0.041 },
    utilization: 0.6,
    liquidity: { availableAssets: "1000000", totalSupplyAssets: "5000000", totalBorrowAssets: "3000000", marketLiquidityAssets: "1000000", reallocatableLiquidityAssets: "500000" },
    liquidityStatus: "liquid",
    exitReadiness: "ready",
    qualifies: true, riskClassification: "medium", confidence: 0.9,
    grossProfitUsd: 32.88, netProfitUsd: 31.23,
    sourceBlock: 63667700,
    updatedAt: "2026-11-29T00:00:05.000Z",
    ...overrides
  };
}

test("dashboard maps Morpho APY averages, liquidity, and exit readiness into snapshot candidates", async () => {
  await dashboard.beginCycle({ discoveryMode: "test", cycleId: CYCLE_ID, adapterMode: "test" });
  await dashboard.finishCycle({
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
    eModeSkipped: 0,
    arbStatus: "ok",
    arbCandidates: 1,
    arbEvaluated: 4,
    arbRejected: 3,
    arbError: null,
    arbVenuesChecked: 4,
    arbRoutesChecked: 8,
    morphoStatus: "ok",
    morphoCandidates: 1,
    morphoMarketsMonitored: 1,
    morphoError: null,
    candidates: [morphoCandidate()]
  });
  const snapshot = dashboard.getSnapshot();
  assert.equal(snapshot.counters.arbVenuesChecked, 4);
  assert.equal(snapshot.counters.arbRoutesChecked, 8);
  const candidate = snapshot.candidates[0];
  assert.equal(candidate.strategyId, "morpho_lending");
  assert.deepEqual(candidate.supplyApyAverages, { avg7d: 0.039, avg30d: 0.041 });
  assert.equal(candidate.utilization, 0.6);
  assert.equal(candidate.liquidityStatus, "liquid");
  assert.equal(candidate.exitReadiness, "ready");
  assert.equal(candidate.liquidity.availableAssets, "1000000");
});

test("dashboard Morpho mapping falls back to supplyApy averages and nulls when absent", async () => {
  const candidate = morphoCandidate({
    supplyApyAverages: undefined,
    liquidityStatus: undefined,
    exitReadiness: undefined,
    utilization: undefined,
    liquidity: undefined
  });
  await dashboard.beginCycle({ discoveryMode: "test", cycleId: "scan-20261129-000001-01", adapterMode: "test" });
  await dashboard.finishCycle({
    cycleId: "scan-20261129-000001-01",
    block: 63667701,
    indexedBlock: 63667698,
    totalBorrowers: 1,
    totalDiscovered: 1,
    checked: 1,
    near: 0,
    pairs: 0,
    simPassed: 0,
    simFailed: 0,
    eModeSkipped: 0,
    morphoStatus: "ok",
    morphoCandidates: 1,
    morphoMarketsMonitored: 1,
    morphoError: null,
    candidates: [candidate]
  });
  const mapped = dashboard.getSnapshot().candidates[0];
  assert.deepEqual(mapped.supplyApyAverages, { avg7d: 0.039, avg30d: 0.041 });
  assert.equal(mapped.liquidityStatus, null);
  assert.equal(mapped.exitReadiness, null);
  assert.equal(mapped.utilization, null);
  assert.equal(mapped.liquidity, null);
});

// --- Arb venue/route counts (mocked quotes, same market as arbitrage.test.js) ---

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
    if (tokenIn === TOKENS.WETH.address && tokenOut === TOKENS.USDC.address) {
      quotes = [
        quote("venue_a", tokenIn, tokenOut, amount, (amount * 1600n) / 10n ** 12n),
        quote("venue_b", tokenIn, tokenOut, amount, (amount * 1580n) / 10n ** 12n)
      ];
    } else if (tokenIn === TOKENS.USDC.address && tokenOut === TOKENS.WETH.address) {
      quotes = [
        quote("venue_a", tokenIn, tokenOut, amount, (amount * 10n ** 12n) / 1620n),
        quote("venue_b", tokenIn, tokenOut, amount, (amount * 10n ** 12n) / 1580n)
      ];
    }
    quotes.sort((a, b) => (b.amountOut > a.amountOut ? 1 : -1));
    return { best: quotes[0] || null, quotes, failures: quotes.length ? [] : [{ venueId: "venue_a", reason: "no_quote" }] };
  };
}

const TEST_CFG = {
  pairs: [{ tokenA: "WETH", tokenB: "USDC" }],
  tradeSizesUsd: [1600],
  maxTradeUsd: 5000,
  minGrossProfitUsd: 10,
  minNetProfitUsd: 2,
  maxSlippageBps: 50,
  maxQuoteAgeBlocks: 1,
  executorGasOverhead: 250000n,
  maxAggregateFeeEth: 0.00012
};

test("discoverArbitrage reports venuesChecked and routesChecked for the pass", async () => {
  const result = await discoverArbitrage({
    provider: {},
    config: TEST_CFG,
    deps: {
      quoteBest: mockQuoteBest(),
      getBlockNumber: async () => 100,
      getFeeData: async () => ({ gasPrice: 100000000n }),
      verifyDeployments: async () => ({ ok: true, venues: { venue_a: { ok: true }, venue_b: { ok: true } } }),
      venues: [{ id: "venue_a" }, { id: "venue_b" }]
    }
  });
  assert.equal(result.status, "ok");
  assert.equal(result.venuesChecked, 2);
  assert.ok(result.routesChecked >= 1, `expected >=1 route checked, got ${result.routesChecked}`);
  assert.ok(result.candidates.length >= 1);
});

test("discoverArbitrage reports zero venues checked when no venue is live", async () => {
  const result = await discoverArbitrage({
    provider: {},
    config: TEST_CFG,
    deps: {
      quoteBest: mockQuoteBest(),
      getBlockNumber: async () => 100,
      getFeeData: async () => ({ gasPrice: 100000000n }),
      verifyDeployments: async () => ({ ok: false, venues: { venue_a: { ok: false }, venue_b: { ok: false } } }),
      venues: [{ id: "venue_a" }, { id: "venue_b" }]
    }
  });
  assert.equal(result.status, "error");
  assert.ok(result.errors.includes("no_live_venues"));
  assert.equal(result.venuesChecked, 0);
  assert.equal(result.routesChecked, 0);
});
