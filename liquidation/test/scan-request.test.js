// Rerun-scan flag tests (src/agents.js MonitorAgent + src/index.js
// /api/scanner/scan, /api/scanner/scan-request, /api/scanner/scan-request/claim).
//
// Contract: POST /api/scanner/scan (open) sets scanRequestedAt on the
// Monitor agent; GET /api/status exposes it as monitor.scanRequestedAt;
// GET /api/scanner/scan-request (bearer MONITOR_ADAPTER_TOKEN) reads it
// without clearing; POST /api/scanner/scan-request/claim (same auth)
// atomically returns it and clears it. A snapshot push does NOT clear
// the flag — the claim is the only consumption path.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
// Log a wallet in (challenge + sign + verify) and return its session.
async function loginAs(env, wallet, opts) {
  return loginWallet(callApi, env, wallet, opts);
}


let worker = null;
let Agents = null;
let loadError = null;
try {
  worker = (await import("../src/index.js")).default;
  Agents = await import("../src/agents.js");
} catch (error) {
  loadError = error;
}
const loaded = worker !== null && Agents !== null;
const needs = { skip: !loaded };

test("scan-request deps load (src/index.js + src/agents.js, agents SDK stubbed)", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

const BORROWER = "0x0000000000000000000000000000000000000001";

// The Manager's default runtime tuning (src/domain/risk.js
// DEFAULT_TUNING): the poll/claim responses carry it, so the scanner
// can apply it for the cycle that follows.
const DEFAULT_TUNING = {
  scanBatchSize: 1,
  cycleIntervalMs: 30000,
  prioritizeSegments: "all",
  watchHfBand: { min: 1.0, max: 1.15 },
  retryBackoffMs: 30000,
  dexArbitrageMaxPairsPerCycle: 5,
  dexArbitrageQuoteTimeoutMs: 3000,
  morphoMaxMarketsPerCycle: 5,
  morphoMarketRefreshMs: 300000
};

async function buildWorld(opts = {}) {
  // NB: "monitorToken" in opts distinguishes an explicit undefined
  // (unconfigured token) from an omitted option; a plain default
  // parameter would turn explicit undefined back into "mon-secret".
  const monitorToken = "monitorToken" in opts ? opts.monitorToken : "mon-secret";
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: "true",
    SCANNER_PREP_TOKEN: "prep-secret",
    MONITOR_ADAPTER_TOKEN: monitorToken,
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) }
  };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = structuredClone(monitor.initialState);
  stub.__stubRegistry.set(bindings.MonitorAgent, monitor);
  const executor = new Agents.ExecutorAgent(null, env);
  executor.state = structuredClone(executor.initialState);
  stub.__stubRegistry.set(bindings.ExecutorAgent, executor);
  const manager = new Agents.ManagerAgent(null, env);
  manager.state = structuredClone(manager.initialState);
  stub.__stubRegistry.set(bindings.ManagerAgent, manager);
  return { env, bindings, room, monitor, executor, manager };
}

async function callApi(env, method, path, { token, session, body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (token) init.headers.authorization = `Bearer ${token}`;
  if (session) Object.assign(init.headers, sessionHeaders(session));
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await worker.fetch(new Request(`https://console.example${path}`, init), env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json, text };
}

function snapshotBody() {
  return {
    chainId: 8453, cycleId: "cycle-1000", status: "connected",
    latestBlock: 1000, indexedBlock: 999, updatedAt: new Date().toISOString(),
    candidates: [{
      id: "test-candidate", borrower: BORROWER, healthFactor: 0.98,
      debtUsd: 30000, collateralUsd: 32000, grossProfitUsd: 40, netProfitUsd: 8,
      sourceBlock: 999, debtAsset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      debtSymbol: "USDC", collateralAsset: "0x4200000000000000000000000000000000000006",
      collateralSymbol: "WETH", simulationStatus: "passed", updatedAt: new Date().toISOString()
    }]
  };
}

// --- Initial state ----------------------------------------------------------

test("monitor snapshot starts with scanRequestedAt null", needs, async () => {
  const { env, monitor } = await buildWorld();
  assert.equal(monitor.state.scanRequestedAt, null);
  const snapshot = await monitor.getSnapshot();
  assert.equal(snapshot.scanRequestedAt, null);
  const session = await loginAs(env, makeTestWallet());
  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.monitor.scanRequestedAt, null);
});

// --- Request path ------------------------------------------------------------

test("POST /api/scanner/scan sets the flag and returns the timestamp; GET /api/status shows it", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/scanner/scan", { session });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.requested, true);
  assert.equal(typeof res.json.requestedAt, "string");
  assert.ok(!Number.isNaN(Date.parse(res.json.requestedAt)), res.json.requestedAt);

  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.monitor.scanRequestedAt, res.json.requestedAt);
});

// --- Poll (read without clearing) + claim ------------------------------------

test("GET /api/scanner/scan-request returns the flag without clearing; POST claim consumes it, second claim returns requested:false", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const requested = await callApi(env, "POST", "/api/scanner/scan", { session });
  assert.equal(requested.status, 200, requested.text);
  const requestedAt = requested.json.requestedAt;

  // Poll twice: same value both times, flag still set.
  for (let i = 0; i < 2; i++) {
    const poll = await callApi(env, "GET", "/api/scanner/scan-request", { token: "mon-secret" });
    assert.equal(poll.status, 200, poll.text);
    assert.deepEqual(poll.json, { requested: true, requestedAt, tuning: DEFAULT_TUNING });
  }
  const stillPending = await callApi(env, "GET", "/api/status", { session });
  assert.equal(stillPending.json.monitor.scanRequestedAt, requestedAt);

  const claim = await callApi(env, "POST", "/api/scanner/scan-request/claim", { token: "mon-secret" });
  assert.equal(claim.status, 200, claim.text);
  assert.deepEqual(claim.json, { requested: true, requestedAt, tuning: DEFAULT_TUNING });

  const cleared = await callApi(env, "GET", "/api/status", { session });
  assert.equal(cleared.json.monitor.scanRequestedAt, null);
  const pollAfter = await callApi(env, "GET", "/api/scanner/scan-request", { token: "mon-secret" });
  assert.deepEqual(pollAfter.json, { requested: false, requestedAt: null, tuning: DEFAULT_TUNING });

  const secondClaim = await callApi(env, "POST", "/api/scanner/scan-request/claim", { token: "mon-secret" });
  assert.equal(secondClaim.status, 200, secondClaim.text);
  assert.deepEqual(secondClaim.json, { requested: false, requestedAt: null, tuning: DEFAULT_TUNING });
});

test("claim with no request pending returns requested:false and changes nothing", needs, async () => {
  const { env, monitor } = await buildWorld();
  const claim = await callApi(env, "POST", "/api/scanner/scan-request/claim", { token: "mon-secret" });
  assert.equal(claim.status, 200, claim.text);
  assert.deepEqual(claim.json, { requested: false, requestedAt: null, tuning: DEFAULT_TUNING });
  assert.equal(monitor.state.scanRequestedAt, null);
});

// --- Overwrite ---------------------------------------------------------------

test("a second scan request overwrites the timestamp (latest request wins)", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const first = await callApi(env, "POST", "/api/scanner/scan", { session });
  assert.equal(first.status, 200, first.text);
  // Timestamps have millisecond resolution; wait so the second one differs.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await callApi(env, "POST", "/api/scanner/scan", { session });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.requested, true);
  assert.notEqual(second.json.requestedAt, first.json.requestedAt);
  assert.ok(Date.parse(second.json.requestedAt) > Date.parse(first.json.requestedAt));

  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.json.monitor.scanRequestedAt, second.json.requestedAt);
  // Claiming yields the latest timestamp, not the first.
  const claim = await callApi(env, "POST", "/api/scanner/scan-request/claim", { token: "mon-secret" });
  assert.deepEqual(claim.json, { requested: true, requestedAt: second.json.requestedAt, tuning: DEFAULT_TUNING });
});

// --- Snapshot push must not clear the flag ------------------------------------

test("ingestSnapshot does NOT clear a pending scan request", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const requested = await callApi(env, "POST", "/api/scanner/scan", { session });
  assert.equal(requested.status, 200, requested.text);
  const snap = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody() });
  assert.equal(snap.status, 200, snap.text);
  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.json.monitor.scanRequestedAt, requested.json.requestedAt);
  // The request is still claimable after the push.
  const claim = await callApi(env, "POST", "/api/scanner/scan-request/claim", { token: "mon-secret" });
  assert.deepEqual(claim.json, { requested: true, requestedAt: requested.json.requestedAt, tuning: DEFAULT_TUNING });
});

// --- Auth on the scanner endpoints --------------------------------------------

test("scanner scan-request endpoints reject a wrong or missing token", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  await callApi(env, "POST", "/api/scanner/scan", { session }); // flag set, so a 200 would be observable

  const noTokenPoll = await callApi(env, "GET", "/api/scanner/scan-request");
  assert.equal(noTokenPoll.status, 401, noTokenPoll.text);
  const wrongTokenPoll = await callApi(env, "GET", "/api/scanner/scan-request", { token: "wrong-secret" });
  assert.equal(wrongTokenPoll.status, 403, wrongTokenPoll.text);

  const noTokenClaim = await callApi(env, "POST", "/api/scanner/scan-request/claim");
  assert.equal(noTokenClaim.status, 401, noTokenClaim.text);
  const wrongTokenClaim = await callApi(env, "POST", "/api/scanner/scan-request/claim", { token: "wrong-secret" });
  assert.equal(wrongTokenClaim.status, 403, wrongTokenClaim.text);

  // Rejected auth attempts did not consume the flag.
  const poll = await callApi(env, "GET", "/api/scanner/scan-request", { token: "mon-secret" });
  assert.equal(poll.json.requested, true);
});

test("scanner scan-request endpoints return 503 when MONITOR_ADAPTER_TOKEN is not configured", needs, async () => {
  const { env } = await buildWorld({ monitorToken: undefined });
  const poll = await callApi(env, "GET", "/api/scanner/scan-request", { token: "mon-secret" });
  assert.equal(poll.status, 503, poll.text);
  const claim = await callApi(env, "POST", "/api/scanner/scan-request/claim", { token: "mon-secret" });
  assert.equal(claim.status, 503, claim.text);
});

test("POST /api/scanner/scan needs a wallet session; a bearer token is ignored", needs, async () => {
  const { env } = await buildWorld();
  const loggedOut = await callApi(env, "POST", "/api/scanner/scan");
  assert.equal(loggedOut.status, 401, loggedOut.text);
  const session = await loginAs(env, makeTestWallet());
  const open = await callApi(env, "POST", "/api/scanner/scan", { session });
  assert.equal(open.status, 200, open.text);
  assert.equal(open.json.requested, true);
  const withToken = await callApi(env, "POST", "/api/scanner/scan", { session, token: "not-a-real-token" });
  assert.equal(withToken.status, 200, withToken.text);
  assert.equal(withToken.json.requested, true);
});
