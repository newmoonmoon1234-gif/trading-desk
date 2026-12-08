// Live prices (Arbitrage page): GeckoTerminal trending picks the
// tokens, DexScreener prices them per venue. Pure parsing/grouping
// is tested with fixtures; fetchLivePrices is tested with a stubbed
// fetch (no live network). The /api/prices route itself is tested
// for session gating + shape with a stubbed global fetch.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
import {
  parseTrendingTokens,
  groupPairsByVenue,
  buildPricePayload,
  fetchLivePrices,
  __resetPriceCache,
  PRICE_VENUES,
  FALLBACK_TOKENS,
} from "../src/domain/prices.js";

let worker = null;
let loadError = null;
try {
  worker = (await import("../src/index.js")).default;
} catch (error) {
  loadError = error;
}
const loaded = worker !== null;
const needs = { skip: !loaded };

const TRENDING_FIXTURE = {
  data: [
    {
      id: "base_0xaaa",
      attributes: {
        name: "TOKA / USDC 0.3%",
        base_token_price_usd: "2.5",
        price_change_percentage: { h24: "4.25" },
        volume_usd: { h24: "1234567" },
      },
      relationships: {
        base_token: { data: { id: "base_0x1111111111111111111111111111111111111111", type: "token" } },
        dex: { data: { id: "aero-slipstream-base", type: "dex" } },
      },
    },
    {
      id: "base_0xbbb",
      attributes: {
        name: "TOKB / WETH 1%",
        base_token_price_usd: "0.000123",
        price_change_percentage: { h24: "-1.5" },
        volume_usd: { h24: "765432" },
      },
      relationships: {
        base_token: { data: { id: "base_0x2222222222222222222222222222222222222222", type: "token" } },
        dex: { data: { id: "uniswap-v3-base", type: "dex" } },
      },
    },
    // Same base token again on another pool: deduped.
    {
      id: "base_0xccc",
      attributes: {
        name: "TOKA / WETH 0.05%",
        base_token_price_usd: "2.51",
        price_change_percentage: { h24: "4.3" },
        volume_usd: { h24: "999999" },
      },
      relationships: {
        base_token: { data: { id: "base_0x1111111111111111111111111111111111111111", type: "token" } },
        dex: { data: { id: "uniswap-v3-base", type: "dex" } },
      },
    },
  ],
  included: [
    { type: "token", id: "base_0x1111111111111111111111111111111111111111", attributes: { address: "0x1111111111111111111111111111111111111111", name: "Token A", symbol: "TOKA" } },
    { type: "token", id: "base_0x2222222222222222222222222222222222222222", attributes: { address: "0x2222222222222222222222222222222222222222", name: "Token B", symbol: "TOKB" } },
  ],
};

const TOKENS = [
  { address: "0x1111111111111111111111111111111111111111", symbol: "TOKA", name: "Token A", priceUsd: 2.5, change24h: 4.25, volume24h: 1234567, topVenue: "aerodrome_slipstream" },
  { address: "0x2222222222222222222222222222222222222222", symbol: "TOKB", name: "Token B", priceUsd: 0.000123, change24h: -1.5, volume24h: 765432, topVenue: "uniswap" },
];

const BOARD_PAIRS_FIXTURE = [
  {
    chainId: "base", dexId: "uniswap", labels: ["v3"], pairAddress: "0xboarduni",
    baseToken: { address: FALLBACK_TOKENS[0].address, symbol: "WETH" },
    quoteToken: { address: FALLBACK_TOKENS[1].address, symbol: "USDC" },
    priceUsd: "3200", liquidity: { usd: 1000000 }, volume: { h24: 250000 }
  },
  {
    chainId: "base", dexId: "aero", pairAddress: "0xboardaero",
    baseToken: { address: FALLBACK_TOKENS[0].address, symbol: "WETH" },
    quoteToken: { address: FALLBACK_TOKENS[1].address, symbol: "USDC" },
    priceUsd: "3202", liquidity: { usd: 1200000 }, volume: { h24: 300000 }
  }
];

const PAIRS_FIXTURE = [
  { chainId: "base", dexId: "uniswap", labels: ["v3"], pairAddress: "0xpairuni", baseToken: { address: "0x1111111111111111111111111111111111111111", symbol: "TOKA" }, quoteToken: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC" }, priceUsd: "2.49", liquidity: { usd: 500000 }, volume: { h24: 100000 } },
  // Same token+venue, lower liquidity: loses.
  { chainId: "base", dexId: "uniswap", labels: ["v3"], pairAddress: "0xpairuni2", baseToken: { address: "0x1111111111111111111111111111111111111111", symbol: "TOKA" }, quoteToken: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC" }, priceUsd: "2.48", liquidity: { usd: 1000 }, volume: { h24: 500 } },
  { chainId: "base", dexId: "aero", pairAddress: "0xpairaero", baseToken: { address: "0x1111111111111111111111111111111111111111", symbol: "TOKA" }, quoteToken: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC" }, priceUsd: "2.52", liquidity: { usd: 900000 }, volume: { h24: 200000 } },
  { chainId: "base", dexId: "aerodrome", pairAddress: "0xpairaerov2", baseToken: { address: "0x2222222222222222222222222222222222222222", symbol: "TOKB" }, quoteToken: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC" }, priceUsd: "0.00012", liquidity: { usd: 300000 }, volume: { h24: 40000 } },
  // Wrong chain: ignored.
  { chainId: "ethereum", dexId: "uniswap", pairAddress: "0xpaireth", baseToken: { address: "0x1111111111111111111111111111111111111111", symbol: "TOKA" }, quoteToken: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC" }, priceUsd: "99", liquidity: { usd: 99999999 }, volume: { h24: 1 } },
  // Token A is only the quote: derive its USD price from base price / priceNative.
  { chainId: "base", dexId: "pancakeswap", labels: ["v3"], pairAddress: "0xpairquote", baseToken: { address: "0x9999999999999999999999999999999999999999", symbol: "OTHER" }, quoteToken: { address: "0x1111111111111111111111111111111111111111", symbol: "TOKA" }, priceUsd: "1", priceNative: "0.4", liquidity: { usd: 800000 }, volume: { h24: 300000 } },
  // Uniswap V2 is not the tracked Uniswap V3 venue.
  { chainId: "base", dexId: "uniswap", labels: ["v2"], pairAddress: "0xwrongversion", baseToken: { address: "0x1111111111111111111111111111111111111111", symbol: "TOKA" }, quoteToken: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC" }, priceUsd: "9.99", liquidity: { usd: 9000000 }, volume: { h24: 900000 } },
  // SushiSwap is not tracked: ignored.
  { chainId: "base", dexId: "sushiswap", pairAddress: "0xpairsushi", baseToken: { address: "0x1111111111111111111111111111111111111111", symbol: "TOKA" }, quoteToken: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC" }, priceUsd: "2.47", liquidity: { usd: 700000 }, volume: { h24: 90000 } },
];

test("parseTrendingTokens dedupes by token and maps the top venue", () => {
  const tokens = parseTrendingTokens(TRENDING_FIXTURE);
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0].symbol, "TOKA");
  assert.equal(tokens[0].address, "0x1111111111111111111111111111111111111111");
  assert.equal(tokens[0].priceUsd, 2.5);
  assert.equal(tokens[0].change24h, 4.25);
  assert.equal(tokens[0].volume24h, 1234567);
  assert.equal(tokens[0].topVenue, "aerodrome_slipstream");
  assert.equal(tokens[1].symbol, "TOKB");
  assert.equal(tokens[1].topVenue, "uniswap");
});

test("groupPairsByVenue compares identical tokens across exact venues and handles either pool side", () => {
  const venues = groupPairsByVenue(PAIRS_FIXTURE, TOKENS);
  assert.deepEqual(Object.keys(venues).sort(), PRICE_VENUES.map((v) => v.id).sort());
  assert.equal(venues.uniswap[0].pairAddress, "0xpairuni");
  assert.equal(venues.uniswap[0].priceUsd, 2.49);
  assert.equal(venues.uniswap[0].pairOrientation, "base");
  assert.notEqual(venues.uniswap[0].pairAddress, "0xwrongversion");
  assert.equal(venues.uniswap[1].priceUsd, null); // TOKB has no Uniswap pair
  assert.equal(venues.aerodrome_slipstream[0].priceUsd, 2.52);
  assert.equal(venues.aerodrome_v2[1].priceUsd, 0.00012);
  assert.equal(venues.pancakeswap[0].priceUsd, 2.5);
  assert.equal(venues.pancakeswap[0].pairAddress, "0xpairquote");
  assert.equal(venues.pancakeswap[0].pairOrientation, "quote");
});

test("buildPricePayload aligns venue rows to the token list", () => {
  const payload = buildPricePayload({ trending: TOKENS, pairs: PAIRS_FIXTURE, updatedAt: "2026-11-30T00:00:00.000Z" });
  assert.equal(payload.updatedAt, "2026-11-30T00:00:00.000Z");
  assert.equal(payload.tokens.length, 2);
  assert.equal(payload.venues.uniswap.length, 2);
  assert.equal(payload.venues.uniswap[0].symbol, "TOKA");
});

function stubFetch({ trending = TRENDING_FIXTURE, pairs = PAIRS_FIXTURE, failTrending = false, failPairs = false } = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("geckoterminal")) {
      if (failTrending) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => trending };
    }
    if (String(url).includes("dexscreener")) {
      if (failPairs) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ pairs }) };
    }
    throw new Error(`unexpected url ${url}`);
  };
  return { impl, calls };
}

test("fetchLivePrices caches for 30s and refetches after expiry", async () => {
  __resetPriceCache();
  const { impl, calls } = stubFetch();
  const first = await fetchLivePrices({ fetchImpl: impl, nowMs: 1000 });
  assert.equal(first.cached, false);
  assert.equal(first.tokens.length, FALLBACK_TOKENS.length);
  assert.equal(calls.length, 2);
  const second = await fetchLivePrices({ fetchImpl: impl, nowMs: 30000 });
  assert.equal(second.cached, true);
  assert.equal(calls.length, 2);
  const third = await fetchLivePrices({ fetchImpl: impl, nowMs: 70000 });
  assert.equal(third.cached, false);
  assert.equal(calls.length, 4);
  __resetPriceCache();
});

test("fetchLivePrices falls back to major tokens when trending fails, and to empty venues when pairs fail", async () => {
  __resetPriceCache();
  const { impl } = stubFetch({ failTrending: true });
  const payload = await fetchLivePrices({ fetchImpl: impl, nowMs: 1000 });
  assert.deepEqual(payload.tokens.map((t) => t.symbol), FALLBACK_TOKENS.map((t) => t.symbol));
  assert.equal(payload.tokens[0].priceUsd, null);
  __resetPriceCache();

  const { impl: impl2 } = stubFetch({ failPairs: true });
  const payload2 = await fetchLivePrices({ fetchImpl: impl2, nowMs: 1000 });
  assert.equal(payload2.tokens.length, FALLBACK_TOKENS.length);
  assert.equal(payload2.venues.uniswap[0].priceUsd, null);
  __resetPriceCache();
});

async function callApi(env, method, path, { session, body } = {}) {
  const init = { method, headers: { "content-type": "application/json", ...(session ? sessionHeaders(session) : {}) } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await worker.fetch(new Request(`https://console.example${path}`, init), env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, text, json };
}

test("GET /api/prices requires a session and returns the live payload", needs, async () => {
  if (!loaded) assert.fail(`could not import worker: ${loadError?.message}`);
  const stub = await import("./stub-agents.mjs");
  const Agents = await import("../src/agents.js");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: "true",
    OPERATOR_ADDRESS: makeOperatorWallet().address,
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
  };
  for (const [Binding, Cls] of [[bindings.OperationsRoom, Agents.OperationsRoom], [bindings.MonitorAgent, Agents.MonitorAgent], [bindings.ExecutorAgent, Agents.ExecutorAgent], [bindings.ManagerAgent, Agents.ManagerAgent]]) {
    const agent = new Cls(null, env);
    agent.state = structuredClone(agent.initialState);
    stub.__stubRegistry.set(Binding, agent);
  }
  assert.equal((await callApi(env, "GET", "/api/prices")).status, 401);

  const originalFetch = globalThis.fetch;
  const { impl } = stubFetch({ pairs: BOARD_PAIRS_FIXTURE });
  globalThis.fetch = impl;
  try {
    __resetPriceCache();
    const session = await loginWallet(callApi, env, makeTestWallet());
    const res = await callApi(env, "GET", "/api/prices", { session });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.tokens.length, FALLBACK_TOKENS.length);
    assert.equal(res.json.venues.uniswap[0].priceUsd, 3200);
    assert.equal(res.json.venues.aerodrome_slipstream[0].priceUsd, 3202);
  } finally {
    globalThis.fetch = originalFetch;
    __resetPriceCache();
  }
});
