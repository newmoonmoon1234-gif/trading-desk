// Regression tests for the async getAgentByName RPC bug.
//
// Diagnosis (verified against the installed SDK, agents 0.34.1):
// node_modules/agents/dist/agent-routing.js declares
// `async function getAgentByName(namespace, name, options)` and the
// .d.ts types it as returning Promise<DurableObjectStub<T>> — it awaits
// lifecycle startup (`__unsafe_ensureInitialized`) and returns the raw
// Durable Object stub, whose RPC surface exposes the Agent subclass
// methods (getStatus, listEvents, ...). src/index.js and src/agents.js
// called it WITHOUT await, so every call site held a Promise and
// `manager.getStatus()` / `room.listEvents()` threw
// "X is not a function" — exactly the live errors on GET /api/status
// and GET /api/operations/events. The fix is `await` at every call
// site (23 in src/index.js, 4 in src/agents.js).
//
// These tests pin the fix: the test stub's getAgentByName is async
// like the real SDK, so any production code that forgets `await` fails
// here the same way it fails live. The old synchronous stub masked
// the bug entirely.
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
let Risk = null;
let loadError = null;
try {
  worker = (await import("../src/index.js")).default;
  Agents = await import("../src/agents.js");
  Risk = await import("../src/domain/risk.js");
} catch (error) {
  loadError = error;
}
const loaded = worker !== null && Agents !== null && Risk !== null;
const needs = { skip: !loaded };

test("route/agent deps load (agents SDK stubbed)", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";
const BORROWER = "0x0000000000000000000000000000000000000001";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;

async function buildWorld() {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: "true",
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: "5",
    PROPOSAL_TTL_MS: "180000",
    SCANNER_PREP_TOKEN: "prep-secret",
    MONITOR_ADAPTER_TOKEN: "mon-secret",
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

async function callApi(env, method, path, { token, session, body } = {}) {
  const init = { method, headers: {} };
  if (token) init.headers.authorization = `Bearer ${token}`;
  if (session) Object.assign(init.headers, sessionHeaders(session));
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await worker.fetch(new Request(`https://console.example${path}`, init), env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json, text };
}

test("the stub getAgentByName returns a Promise, like the real SDK (agents 0.34.1)", needs, async () => {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const binding = {};
  const instance = { getStatus: async () => ({ ok: true }) };
  stub.__stubRegistry.set(binding, instance);
  const result = stub.getAgentByName(binding, "test");
  assert.ok(result instanceof Promise, "getAgentByName must return a Promise");
  assert.equal(await result, instance);
  // And the un-awaited failure mode is real: a method call on the
  // Promise itself is exactly the live "X is not a function" error.
  assert.throws(() => result.getStatus(), /is not a function/);
});

test("GET /api/status works with the async mock (live: manager.getStatus is not a function)", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "GET", "/api/status", { session });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.app, "Flashloan.Click");
  assert.equal(res.json.manager.agent, "manager");
  assert.equal(res.json.monitor.agent, "monitor");
  assert.equal(res.json.executor.agent, "executor");
  assert.equal(res.json.policy.mode, "manual");
});

test("GET /api/operations/events works with the async mock (live: room.listEvents is not a function)", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "GET", "/api/operations/events?after=0&limit=200", { session });
  assert.equal(res.status, 200, res.text);
  assert.ok(Array.isArray(res.json.events));
});

test("scanner snapshot + prepare work through the awaited agent calls in src/agents.js", needs, async () => {
  // createProposalFromPreparation awaits monitor.getSnapshot() via
  // getAgentByName inside ExecutorAgent — with a sync stub this passed
  // even un-awaited; with the async stub it only passes with `await`.
  const { env } = await buildWorld();
  const snapshot = {
    chainId: 8453, cycleId: "cycle-1000", status: "connected",
    latestBlock: 1000, indexedBlock: 999, updatedAt: new Date().toISOString(),
    candidates: [{
      id: "test-candidate", borrower: BORROWER, healthFactor: 0.98,
      debtUsd: 30000, collateralUsd: 32000, grossProfitUsd: 40, netProfitUsd: 8,
      sourceBlock: 999, debtAsset: DEBT_ASSET, debtSymbol: "USDC",
      collateralAsset: COLLATERAL_ASSET, collateralSymbol: "WETH",
      simulationStatus: "passed", updatedAt: new Date().toISOString()
    }]
  };
  const snap = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshot });
  assert.equal(snap.status, 200, snap.text);
  assert.equal(snap.json.status, "connected");
  const prep = await callApi(env, "POST", "/api/scanner/prepare", {
    token: "prep-secret",
    body: {
      status: "simulation_passed", chainId: 8453, candidateId: "test-candidate",
      cycleId: "cycle-1000", borrower: BORROWER, healthFactor: 0.97,
      debtUsd: 30000, grossProfitUsd: 45, netProfitUsd: 12,
      feeEth: { l2: "0.00005", l1: "0.00003", aggregate: "0.00008" },
      estimatedFeeEth: "0.00008", operatorBalanceEth: 0.00025, preparedBlock: 1000,
      flashloanAmount: "1000000", premium: "500", minAmountOut: "1000000",
      minDebtOut: "1000000", minProfit: "100",
      debtAsset: DEBT_ASSET, collateralAsset: COLLATERAL_ASSET,
      dataHash: Risk.computeCalldataHash(TX_DATA),
      idempotencyKey: "prep-key-1",
      transaction: {
        to: SNIPER, data: TX_DATA, value: "0", gasLimit: "450000",
        maxFeePerGas: "100000000", maxPriorityFeePerGas: "10000000", chainId: 8453
      }
    }
  });
  assert.equal(prep.status, 200, prep.text);
  assert.equal(prep.json.status, "awaiting_approval");
});

test("the scheduled handler awaits its agent stubs (no un-awaited monitor.refresh)", needs, async () => {
  const { env } = await buildWorld();
  const waited = [];
  const ctx = { waitUntil: (promise) => { waited.push(promise); } };
  // No MONITOR_ADAPTER_URL: refresh resolves to not_configured.
  await worker.scheduled({}, env, ctx);
  assert.ok(waited.length >= 2, "scheduled handler must waitUntil both refresh and reconcile");
  await Promise.all(waited.map((p) => p.catch((error) => { throw error; })));
  const session = await loginAs(env, makeTestWallet());
  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.status, 200);
  assert.equal(status.json.monitor.status, "not_configured");
});

test("POST /api/chat reaches the Manager through awaited stubs (no live failure mode)", needs, async () => {
  // Manager.chat awaits both Monitor and Executor stubs. With no AI
  // binding the chat falls back to a state summary — but the route
  // must not fail with "getSnapshot is not a function".
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "status check" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(typeof res.json.answer, "string");
  assert.doesNotMatch(res.text, /is not a function/);
});
