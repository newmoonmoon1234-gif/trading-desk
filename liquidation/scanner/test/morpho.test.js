// Phase 3 Morpho Blue lending tests (scanner side).
// Node built-ins + scanner/morpho.mjs (+ scanner/strategies.mjs
// registry shape) only. The Morpho Read API is FULLY MOCKED — no
// network calls leave this file. Mocked results prove the client +
// ranking math, never live yield.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MORPHO_ADDRESSES,
  MorphoApiError,
  assessRisk,
  createMorphoConfig,
  createMorphoLendingStrategy,
  fetchJson,
  fetchMarketBundle,
  listMarkets,
  morphoConfigFromEnv,
  normalizeMarket,
  rankMarkets,
  runMorphoDiscovery
} from "../morpho.mjs";
import {
  STRATEGY_INTERFACE_METHODS,
  createAaveLiquidationStrategy,
  createDefaultRegistry,
  createStrategyRegistry,
  validateStrategyModule
} from "../strategies.mjs";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CBBTC = "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf";
const ORACLE = "0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9";
const IRM = "0x46415998764C29aB2a25CbeA6254146D50D22687";

const MARKET_A = "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836";
const MARKET_B = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const MARKET_C = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const MARKET_D = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

function marketRow(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    loan_token: USDC,
    collateral_token: CBBTC,
    oracle_address: ORACLE,
    irm_address: IRM,
    lltv_wad: "860000000000000000",
    creation_block_number: "10000000",
    creation_timestamp: 1704067200,
    ...overrides
  };
}

function marketState(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    total_supply_assets: "20000000000000",
    total_borrow_assets: "12000000000000",
    total_supply_shares: "20000000000000",
    total_borrow_shares: "12000000000000",
    fee_wad: "0",
    rate_at_target_per_second_wad: "2440400000",
    last_accrual_timestamp: 1790000000,
    ...overrides
  };
}

function marketApy(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    supply_apy_averages: { "6h": 0.05, "24h": 0.05, "7d": 0.045, "30d": 0.042, "90d": 0.04, "1y": 0.038 },
    borrow_apy_averages: { "6h": 0.08, "24h": 0.08, "7d": 0.075, "30d": 0.07, "90d": 0.065, "1y": 0.06 },
    ...overrides
  };
}

function marketLiquidity(marketId, overrides = {}) {
  return {
    chain_id: 8453,
    market_id: marketId,
    market_liquidity: "8000000000000",
    reallocatable_liquidity: "1000000000000",
    borrow_amount_to_target_utilization: "500000000000",
    ...overrides
  };
}

function bundleA() {
  return { config: marketRow(MARKET_A), state: marketState(MARKET_A), apy: marketApy(MARKET_A), liquidity: marketLiquidity(MARKET_A) };
}

function bundleB() {
  return {
    config: marketRow(MARKET_B, { lltv_wad: "945000000000000000" }),
    state: marketState(MARKET_B, {
      total_supply_assets: "10000000000000",
      total_borrow_assets: "9200000000000",
      total_supply_shares: "10000000000000",
      total_borrow_shares: "9200000000000"
    }),
    apy: marketApy(MARKET_B, {
      supply_apy_averages: { "7d": 0.09, "30d": 0.03 },
      borrow_apy_averages: { "7d": 0.12, "30d": 0.05 }
    }),
    liquidity: marketLiquidity(MARKET_B, { market_liquidity: "800000000000" })
  };
}

function bundleC() {
  return {
    config: marketRow(MARKET_C),
    state: marketState(MARKET_C, {
      total_supply_assets: "5000000000000",
      total_borrow_assets: "1000000000000",
      total_supply_shares: "5000000000000",
      total_borrow_shares: "1000000000000"
    }),
    apy: { chain_id: 8453, market_id: MARKET_C, supply_apy_averages: {}, borrow_apy_averages: {} },
    liquidity: marketLiquidity(MARKET_C, { market_liquidity: "4000000000000" })
  };
}

function bundleD() {
  return {
    config: marketRow(MARKET_D),
    state: marketState(MARKET_D),
    apy: marketApy(MARKET_D, {
      supply_apy_averages: { "7d": 0.04, "30d": 0.038 },
      borrow_apy_averages: { "7d": 0.07, "30d": 0.065 }
    }),
    liquidity: marketLiquidity(MARKET_D)
  };
}

const BUNDLES = { [MARKET_A]: bundleA(), [MARKET_B]: bundleB(), [MARKET_C]: bundleC(), [MARKET_D]: bundleD() };
const LIST_ROWS = [MARKET_A, MARKET_B, MARKET_C, MARKET_D].map((id) => BUNDLES[id].config);

// --- Mock fetch ---

function mockResponse({ status = 200, json = null, headers = {} } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    json: async () => json,
    text: async () => (json === null ? "" : JSON.stringify(json))
  };
}

function makeMockFetch(route) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    return route(String(url), calls.length);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/**
 * Standard mock: paginated list (A,B then C,D + one invalid row),
 * per-market state / apy-averages / liquidity wrapped in { data }.
 * `fail` lets individual endpoints fail: { [marketId]: { state: 500 } }
 * or { list: 500 } etc.
 */
function standardRoute(fail = {}) {
  return (url) => {
    if (url.includes("/v0/blue/markets?")) {
      if (fail.list) return mockResponse({ status: fail.list, json: { error: "boom" } });
      if (url.includes("cursor=page2")) {
        return mockResponse({ json: { data: [BUNDLES[MARKET_C].config, BUNDLES[MARKET_D].config, { chain_id: 8453, market_id: "bad" }], cursor: null } });
      }
      return mockResponse({ json: { data: [BUNDLES[MARKET_A].config, BUNDLES[MARKET_B].config], cursor: "page2" } });
    }
    for (const [id, bundle] of Object.entries(BUNDLES)) {
      if (!url.includes(`8453:${id}`)) continue;
      const endpointFail = fail[id] || {};
      if (url.endsWith("/state")) {
        if (endpointFail.state) return mockResponse({ status: endpointFail.state, json: { error: "boom" } });
        return mockResponse({ json: { data: bundle.state } });
      }
      if (url.endsWith("/apy-averages")) {
        if (endpointFail.apy) return mockResponse({ status: endpointFail.apy, json: { error: "boom" } });
        return mockResponse({ json: { data: bundle.apy } });
      }
      if (url.endsWith("/liquidity")) {
        if (endpointFail.liquidity) return mockResponse({ status: endpointFail.liquidity, json: { error: "boom" } });
        return mockResponse({ json: { data: bundle.liquidity } });
      }
    }
    return mockResponse({ status: 404, json: { error: "unknown route" } });
  };
}

function closeTo(actual, expected, tolerance, message) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${message || "value"}: expected ${expected} ± ${tolerance}, got ${actual}`
  );
}

test("morpho strategy conforms to the ten-method interface", async () => {
  const strategy = createMorphoLendingStrategy({}, { fetch: makeMockFetch(standardRoute()) });
  assert.equal(validateStrategyModule(strategy), true);
  assert.equal(strategy.strategyId, "morpho_lending");
  for (const method of STRATEGY_INTERFACE_METHODS) {
    assert.equal(typeof strategy[method], "function", `morpho_lending.${method}`);
  }
  assert.equal(MORPHO_ADDRESSES.morphoBlue, "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb");
});

test("listMarkets follows cursor pagination and skips invalid rows", async () => {
  const fetchImpl = makeMockFetch(standardRoute());
  const { markets, pages, invalidRows } = await listMarkets(fetchImpl, {});
  assert.equal(pages, 2);
  assert.equal(markets.length, 4);
  assert.equal(invalidRows, 1);
  assert.deepEqual(markets.map((m) => m.market_id), [MARKET_A, MARKET_B, MARKET_C, MARKET_D]);
  assert.ok(fetchImpl.calls[0].includes("chain_id=8453"));
  assert.ok(fetchImpl.calls[0].includes("listed=true"));
  assert.ok(fetchImpl.calls[0].includes("limit=100"));
  assert.ok(fetchImpl.calls[1].includes("cursor=page2"));
});

test("fetchMarketBundle merges state, APY averages and liquidity", async () => {
  const fetchImpl = makeMockFetch(standardRoute());
  const bundle = await fetchMarketBundle(fetchImpl, {}, marketRow(MARKET_A));
  const market = normalizeMarket(bundle);
  assert.ok(market);
  assert.equal(market.utilization, 0.6);
  assert.equal(market.supplyApy.sustainable, 0.042);
  assert.equal(market.marketLiquidityAssets, "8000000000000");
  assert.equal(fetchImpl.calls.length, 3);
});

test("fetchMarketBundle survives a liquidity failure (best-effort)", async () => {
  const fetchImpl = makeMockFetch(standardRoute({ [MARKET_A]: { liquidity: 500 } }));
  const bundle = await fetchMarketBundle(fetchImpl, { maxRetries: 0 }, marketRow(MARKET_A));
  assert.equal(bundle.liquidity, null);
  assert.match(bundle.liquidityError, /500/);
  assert.ok(normalizeMarket(bundle));
});

test("fetchMarketBundle throws when state or APY averages fail", async () => {
  const fetchImpl = makeMockFetch(standardRoute({ [MARKET_A]: { state: 500 } }));
  await assert.rejects(
    () => fetchMarketBundle(fetchImpl, { maxRetries: 0 }, marketRow(MARKET_A)),
    (error) => error instanceof MorphoApiError && error.status === 500
  );
});

test("discoverOpportunities fetches allowlisted markets first and respects the per-cycle budget", async () => {
  const fetchImpl = makeMockFetch(standardRoute());
  const strategy = createMorphoLendingStrategy(
    { marketAllowlist: [MARKET_B], maxMarketsPerCycle: 2 },
    { fetch: fetchImpl }
  );
  const result = await strategy.discoverOpportunities({});
  assert.equal(result.status, "ok");
  assert.equal(result.marketsListed, 4);
  assert.equal(result.marketsFetched, 2);
  assert.equal(result.listPages, 2);
  assert.equal(result.marketsMonitored, 2);
  const stateCalls = fetchImpl.calls.filter((url) => url.endsWith("/state"));
  assert.equal(stateCalls.length, 2);
  assert.ok(stateCalls[0].includes(MARKET_B), "allowlisted market B is fetched first");
  assert.ok(stateCalls[1].includes(MARKET_A), "list order fills the remaining budget");
  assert.deepEqual(result.opportunities.map((o) => o.marketId), [MARKET_A, MARKET_B]);
});

test("discoverOpportunities in open mode fetches markets in list order and qualifies any passing market", async () => {
  const fetchImpl = makeMockFetch(standardRoute());
  const strategy = createMorphoLendingStrategy(
    { allowAnyMarket: true, maxMarketsPerCycle: 2 },
    { fetch: fetchImpl }
  );
  const result = await strategy.discoverOpportunities({});
  assert.equal(result.status, "ok");
  assert.equal(result.marketsFetched, 2);
  const stateCalls = fetchImpl.calls.filter((url) => url.endsWith("/state"));
  assert.equal(stateCalls.length, 2);
  assert.ok(stateCalls[0].includes(MARKET_A), "open mode: list order, not allowlist order");
  assert.ok(stateCalls[1].includes(MARKET_B), "open mode: list order, not allowlist order");
  const byId = Object.fromEntries(result.opportunities.map((o) => [o.marketId, o]));
  assert.equal(byId[MARKET_A].qualifies, true);
  assert.ok(!byId[MARKET_A].reasons.includes("allowlist_empty"));
  const status = strategy.getStrategyStatus({ enabled: true });
  assert.equal(status.config.allowAnyMarket, true);
});

test("discoverOpportunities ranks all markets and separates published from realized yield", async () => {
  const fetchImpl = makeMockFetch(standardRoute());
  const strategy = createMorphoLendingStrategy(
    { marketAllowlist: [MARKET_A, MARKET_B, MARKET_C, MARKET_D] },
    { fetch: fetchImpl }
  );
  const inputs = { plannedSupply: 10000, principalUnit: "USD", holdingPeriodDays: 30, gasPriceGwei: 2, ethPriceUsd: 3000 };
  const result = await strategy.discoverOpportunities({ inputs });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.opportunities.map((o) => o.marketId), [MARKET_A, MARKET_D, MARKET_C, MARKET_B]);
  const top = result.opportunities[0];
  assert.equal(top.supplyApy.published, 0.042);
  assert.equal(top.supplyApy.sustainable, 0.042);
  assert.ok(top.estimatedRealizedYieldApy < top.publishedSupplyApy);
  closeTo(top.estimatedRealizedYieldApy, 0.03923, 0.0001, "realized yield after costs");
  assert.equal(top.riskClassification, "medium");
  assert.equal(top.qualifies, true);
  // Determinism: a second run over the same mock data ranks identically.
  const second = await strategy.discoverOpportunities({ inputs });
  assert.deepEqual(second.opportunities.map((o) => o.marketId), result.opportunities.map((o) => o.marketId));
  assert.deepEqual(second.opportunities.map((o) => o.score), result.opportunities.map((o) => o.score));
});

test("discoverOpportunities ranks supplied bundles without fetching", async () => {
  const fetchImpl = makeMockFetch(() => { throw new Error("must not fetch"); });
  const strategy = createMorphoLendingStrategy(
    { marketAllowlist: [MARKET_A] },
    { fetch: fetchImpl }
  );
  const result = await strategy.discoverOpportunities({ markets: [bundleB(), bundleA()] });
  assert.equal(result.status, "ok");
  assert.equal(fetchImpl.calls.length, 0);
  assert.deepEqual(result.opportunities.map((o) => o.marketId), [MARKET_A, MARKET_B]);
});

test("rate-limit 429 is retried and then succeeds", async () => {
  let listAttempts = 0;
  const route = (url) => {
    if (url.includes("/v0/blue/markets?")) {
      listAttempts += 1;
      if (listAttempts <= 2) {
        return mockResponse({ status: 429, json: { error: "rate limited" }, headers: { "retry-after": "0" } });
      }
      return mockResponse({ json: { data: LIST_ROWS.slice(0, 1), cursor: null } });
    }
    return standardRoute()(url);
  };
  const fetchImpl = makeMockFetch(route);
  const result = await runMorphoDiscovery(fetchImpl, { maxRetries: 3, maxMarketsPerCycle: 1 });
  assert.equal(result.status, "ok");
  assert.equal(listAttempts, 3);
  assert.equal(result.marketsMonitored, 1);
});

test("rate-limit 429 exhausted returns an error status, never a throw", async () => {
  const fetchImpl = makeMockFetch((url) => {
    if (url.includes("/v0/blue/markets?")) {
      return mockResponse({ status: 429, json: { error: "rate limited" }, headers: { "retry-after": "0" } });
    }
    return mockResponse({ status: 200, json: { data: {} } });
  });
  const strategy = createMorphoLendingStrategy({}, { fetch: fetchImpl });
  const result = await strategy.discoverOpportunities({});
  assert.equal(result.status, "error");
  assert.match(result.reason, /429/);
  assert.deepEqual(result.opportunities, []);
  const status = strategy.getStrategyStatus({});
  assert.equal(status.scannerHealth.lastRefreshStatus, "error");
  assert.ok(status.lastError);
});

test("HTTP 500 on the list endpoint returns an error status", async () => {
  const fetchImpl = makeMockFetch(standardRoute({ list: 500 }));
  const result = await runMorphoDiscovery(fetchImpl, { maxRetries: 0 });
  assert.equal(result.status, "error");
  assert.equal(result.errorStatus, 500);
  assert.deepEqual(result.opportunities, []);
});

test("invalid list response (no data array) returns an error status", async () => {
  const fetchImpl = makeMockFetch(() => mockResponse({ json: { cursor: null } }));
  const result = await runMorphoDiscovery(fetchImpl, { maxRetries: 0 });
  assert.equal(result.status, "error");
  assert.match(result.error, /no data array/);
});

test("empty market list is ok with zero opportunities", async () => {
  const fetchImpl = makeMockFetch((url) => {
    if (url.includes("/v0/blue/markets?")) return mockResponse({ json: { data: [], cursor: null } });
    return mockResponse({ status: 404, json: {} });
  });
  const result = await runMorphoDiscovery(fetchImpl, {});
  assert.equal(result.status, "ok");
  assert.equal(result.marketsListed, 0);
  assert.deepEqual(result.opportunities, []);
});

test("a per-market failure skips that market and the rest still rank", async () => {
  const fetchImpl = makeMockFetch(standardRoute({ [MARKET_B]: { state: 500 } }));
  const strategy = createMorphoLendingStrategy(
    { marketAllowlist: [MARKET_A, MARKET_B, MARKET_C, MARKET_D], maxMarketsPerCycle: 4 },
    { fetch: fetchImpl }
  );
  const result = await strategy.discoverOpportunities({});
  assert.equal(result.status, "ok");
  assert.equal(result.marketsFetched, 3);
  assert.deepEqual(result.opportunities.map((o) => o.marketId), [MARKET_A, MARKET_D, MARKET_C]);
  assert.equal(result.perMarketErrors.length, 1);
  assert.equal(result.perMarketErrors[0].marketId, MARKET_B);
});

test("fetchJson throws MorphoApiError on a non-2xx response and on a timeout", async () => {
  const failing = makeMockFetch(() => mockResponse({ status: 404, json: { error: "nope" } }));
  await assert.rejects(
    () => fetchJson(failing, "https://api.morpho.org/v0/blue/markets", { maxRetries: 0 }),
    (error) => error instanceof MorphoApiError && error.status === 404 && error.retryable === false
  );
  const hanging = (url, options = {}) => new Promise((resolve, reject) => {
    // A real fetch rejects with AbortError when its signal aborts;
    // the mock must do the same or fetchJson would await forever.
    options.signal?.addEventListener("abort", () => {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      reject(error);
    });
  });
  await assert.rejects(
    () => fetchJson(hanging, "https://api.morpho.org/v0/blue/markets", { timeoutMs: 10, maxRetries: 0 }),
    (error) => error instanceof MorphoApiError && /timeout/.test(error.message)
  );
});

test("prepare/simulate/execute are honestly disabled; reconcile is not applicable", async () => {
  const strategy = createMorphoLendingStrategy({}, { fetch: makeMockFetch(standardRoute()) });
  assert.equal(strategy.prepareExecution({}).status, "disabled");
  assert.equal(strategy.execute({}).status, "disabled");
  assert.equal(strategy.simulateExecution({}).status, "not_ready");
  assert.equal(strategy.reconcileExecution({}).status, "not_applicable");
});

test("getStrategyStatus reports markets, best qualifying, health and freshness", async () => {
  const fetchImpl = makeMockFetch(standardRoute());
  const strategy = createMorphoLendingStrategy(
    { marketAllowlist: [MARKET_A, MARKET_D] },
    { fetch: fetchImpl }
  );
  const before = strategy.getStrategyStatus({ enabled: true });
  assert.equal(before.scannerHealth.lastRefreshStatus, "never");
  assert.equal(before.prepareEnabled, false);
  assert.equal(before.executionEnabled, false);
  await strategy.discoverOpportunities({});
  const after = strategy.getStrategyStatus({ enabled: true });
  assert.equal(after.marketsMonitored, 4);
  assert.equal(after.scannerHealth.lastRefreshStatus, "ok");
  assert.ok(after.lastRefresh);
  assert.equal(after.bestQualifyingMarkets.length, 2);
  assert.equal(after.bestQualifyingMarkets[0].marketId, MARKET_A);
  assert.equal(after.bestQualifyingMarkets[0].publishedSupplyApy, 0.042);
});

test("registry failure isolation: a Morpho API failure must not break other strategies", async () => {
  const failingFetch = makeMockFetch(() => mockResponse({ status: 500, json: { error: "down" } }));
  const registry = createStrategyRegistry({ env: {} });
  registry.register(createAaveLiquidationStrategy());
  registry.register(createMorphoLendingStrategy({}, { fetch: failingFetch }));
  const throwing = {
    strategyId: "dex_arbitrage",
    description: "throwing test strategy",
    // The registry's async invoke() isolates sync throws and async
    // rejections alike (Phase 4/5 fix); morpho's own
    // discoverOpportunities never rejects (see the defensive
    // try/catch in scanner/morpho.mjs).
    discoverOpportunities() { throw new Error("boom"); },
    evaluateOpportunity() { throw new Error("boom"); },
    estimateCosts() { throw new Error("boom"); },
    calculateNetProfit() { throw new Error("boom"); },
    assessRisk() { throw new Error("boom"); },
    prepareExecution() { throw new Error("boom"); },
    simulateExecution() { throw new Error("boom"); },
    execute() { throw new Error("boom"); },
    reconcileExecution() { throw new Error("boom"); },
    getStrategyStatus() { return { strategyId: "dex_arbitrage", status: "error" }; }
  };
  registry.register(throwing);
  registry.enable("morpho_lending");
  registry.enable("dex_arbitrage");
  const results = await registry.invokeAll("discoverOpportunities", {});
  const morpho = await results.morpho_lending;
  const aave = await results.aave_liquidation;
  const dex = await results.dex_arbitrage;
  assert.equal(morpho.status, "error");
  assert.deepEqual(morpho.opportunities, []);
  assert.equal(aave.status, "delegated");
  assert.equal(dex.status, "error");
  assert.equal(registry.getErrors("morpho_lending").length, 0);
});

test("morphoConfigFromEnv reads the documented MORPHO_* env vars and drops unset keys", async () => {
  assert.deepEqual(morphoConfigFromEnv({}), {});
  assert.deepEqual(morphoConfigFromEnv({
    MORPHO_API_BASE_URL: "https://api.morpho.org",
    MORPHO_MARKET_ALLOWLIST: `${MARKET_A}, ${MARKET_B}`,
    MORPHO_MAX_MARKETS_PER_CYCLE: "3",
    MORPHO_MARKET_REFRESH_MS: "120000",
    MORPHO_MIN_NET_YIELD_BPS: "100",
    MORPHO_MAX_SUPPLY_USD: "5000"
  }), {
    apiBaseUrl: "https://api.morpho.org",
    marketAllowlist: [MARKET_A, MARKET_B],
    maxMarketsPerCycle: 3,
    refreshIntervalMs: 120000,
    minNetYieldBps: 100,
    maxSupplyUsd: 5000
  });
  // An invalid allowlist entry is filtered by createMorphoConfig, not
  // silently accepted — the env parser only splits and trims.
  const { createMorphoConfig } = await import("../morpho.mjs");
  const config = createMorphoConfig(morphoConfigFromEnv({ MORPHO_MARKET_ALLOWLIST: "not-a-market-id" }));
  assert.deepEqual(config.marketAllowlist, []);
  // Open mode is an explicit opt-in only: the exact string "true".
  assert.deepEqual(morphoConfigFromEnv({ MORPHO_ALLOW_ANY_MARKET: "true" }), { allowAnyMarket: true });
  assert.deepEqual(morphoConfigFromEnv({ MORPHO_ALLOW_ANY_MARKET: "TRUE" }), { allowAnyMarket: true });
  assert.deepEqual(morphoConfigFromEnv({ MORPHO_ALLOW_ANY_MARKET: "false" }), { allowAnyMarket: false });
  assert.deepEqual(morphoConfigFromEnv({ MORPHO_ALLOW_ANY_MARKET: "yes" }), { allowAnyMarket: false });
  assert.equal(createMorphoConfig(morphoConfigFromEnv({ MORPHO_ALLOW_ANY_MARKET: "true" })).allowAnyMarket, true);
  assert.equal(createMorphoConfig(morphoConfigFromEnv({})).allowAnyMarket, false);
});

test("assessRisk mirrors the Worker in open mode: allowlist replaced by risk checks", async () => {
  const { assessRisk } = await import("../morpho.mjs");
  const a = normalizeMarket(bundleA());
  const open = { allowAnyMarket: true };
  const aRisk = assessRisk(a, open);
  assert.equal(aRisk.eligible, true);
  assert.ok(!aRisk.reasons.includes("allowlist_empty"));
  const cRisk = assessRisk(normalizeMarket(bundleC()), open);
  assert.equal(cRisk.classification, "blocked");
  assert.ok(cRisk.reasons.includes("no_sustainable_apy"));
  const unknownIrm = normalizeMarket({
    ...bundleA(),
    config: marketRow(MARKET_A, { irm_address: "0x1111111111111111111111111111111111111111" })
  });
  assert.equal(assessRisk(unknownIrm, open).eligible, false);
  assert.ok(assessRisk(unknownIrm, open).reasons.includes("unknown_irm"));
  assert.equal(assessRisk(unknownIrm, { marketAllowlist: [MARKET_A] }).eligible, true);
});

test("default registry wires the real Morpho module, not the scaffold", async () => {
  // Phase 4/5 integration: createDefaultRegistry registers
  // createMorphoLendingStrategy from scanner/morpho.mjs, enabled for
  // discovery, with prepare/execution gates disabled. Discovery here
  // runs against the mocked Read API — no network leaves this file.
  const fetchImpl = makeMockFetch(standardRoute());
  const registry = createDefaultRegistry({ env: {}, morphoDeps: { fetch: fetchImpl } });
  assert.equal(registry.isEnabled("morpho_lending"), true);
  const status = registry.getStrategyStatus("morpho_lending");
  assert.equal(status.implemented, true);
  assert.equal(status.prepareEnabled, false);
  assert.equal(status.executionEnabled, false);
  const result = await registry.invoke("morpho_lending", "discoverOpportunities", {});
  assert.equal(result.status, "ok");
  assert.ok(result.opportunities.length > 0);
  assert.ok(result.opportunities.every((o) => o.strategyId === "morpho_lending"));
});

test("ranking matches the Worker module on the same fixtures", async () => {
  const ranked = rankMarkets([bundleB(), bundleD(), bundleA(), bundleC()].map((b) => normalizeMarket(b)));
  assert.deepEqual(ranked.map((m) => m.marketId), [MARKET_A, MARKET_D, MARKET_C, MARKET_B]);
  closeTo(ranked[0].score, 65.52, 0.05, "market A score");
});
