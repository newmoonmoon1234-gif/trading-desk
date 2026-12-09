// Auto-mode private key handoff tests (owner's design, 2026-11-27).
//
// The operator may hand the key to the Worker once through the console's
// password-type auto-key field. The Worker stores it ONLY in Executor
// DO state (field autoKey) until the scanner claims it once, then
// deletes its copy. These tests prove the safety contract:
//   * the key is never returned by any GET (incl. /api/status),
//   * the key never appears in ops events, discussion, or errors,
//   * the claim is single-use (a second claim returns nothing),
//   * the Worker's copy is deleted after a successful claim,
//   * removing the key revokes it (the scanner drops its local copy),
//   * invalid key formats are rejected.
// The key used here is a test-only value, never a real key.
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

test("auto-key deps load (src/index.js + src/agents.js, agents SDK stubbed)", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const KEY = `0x${"a1".repeat(32)}`; // test-only key, never a real key

async function buildWorld({ live = "false", prepToken = "prep-secret", monitorToken = "mon-secret" } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: live,
    LEGACY_AUTO_KEY_TEST_MODE: "true",
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: "5",
    PROPOSAL_TTL_MS: "180000",
    ...(prepToken ? { SCANNER_PREP_TOKEN: prepToken } : {}),
    ...(monitorToken ? { MONITOR_ADAPTER_TOKEN: monitorToken } : {}),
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
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: res.status, text, data };
}

test("storeAutoKey stores a valid key and reports booleans only", needs, async () => {
  const { executor } = await buildWorld();
  const result = await executor.storeAutoKey(KEY, OPERATOR);
  assert.deepEqual(result, { stored: true });
  assert.deepEqual(await executor.getAutoKeyStatus(), { keyStored: true, keyClaimed: false });
});

test("storeAutoKey rejects invalid key formats", needs, async () => {
  const { executor } = await buildWorld();
  for (const bad of [
    "not-a-key",
    "0x1234",
    `0x${"zz".repeat(32)}`,
    `0x${"00".repeat(32)}`,
    `0x${"ab".repeat(31)}`,
    `0x${"ab".repeat(33)}`
  ]) {
    await assert.rejects(() => executor.storeAutoKey(bad, OPERATOR), /Invalid operator private key/);
  }
  assert.deepEqual(await executor.getAutoKeyStatus(), { keyStored: false, keyClaimed: false });
});

test("claimAutoKey is single-use and deletes the Worker's copy", needs, async () => {
  const { executor } = await buildWorld();
  await executor.storeAutoKey(KEY, OPERATOR);
  const first = await executor.claimAutoKey();
  assert.equal(first.key, KEY);
  assert.deepEqual(await executor.getAutoKeyStatus(), { keyStored: false, keyClaimed: true });
  // The Worker's copy is gone: getStatus (which feeds /api/status)
  // must not contain the key, and a second claim returns nothing.
  assert.equal(JSON.stringify(await executor.getStatus()).includes(KEY), false);
  assert.deepEqual(await executor.claimAutoKey(), { key: null });
});

test("the key never appears in /api/status, ops events, or discussion", needs, async () => {
  const { env, room, executor } = await buildWorld();
  await executor.storeAutoKey(KEY, OPERATOR);
  await executor.claimAutoKey();
  const session = await loginAs(env, operatorWallet);
  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.status, 200);
  assert.equal(status.text.includes(KEY), false, "key leaked into /api/status");
  const events = await room.listEvents(0, 500);
  assert.equal(JSON.stringify(events).includes(KEY), false, "key leaked into ops events");
  const discussion = await room.listDiscussion();
  assert.equal(JSON.stringify(discussion).includes(KEY), false, "key leaked into discussion");
});

test("removeAutoKey revokes: the next claim returns {revoked:true} and the one after returns nothing", needs, async () => {
  const { executor } = await buildWorld();
  await executor.storeAutoKey(KEY, OPERATOR);
  assert.deepEqual(await executor.removeAutoKey(OPERATOR), { removed: true });
  assert.deepEqual(await executor.getAutoKeyStatus(), { keyStored: false, keyClaimed: false });
  assert.deepEqual(await executor.claimAutoKey(), { revoked: true });
  assert.deepEqual(await executor.claimAutoKey(), { key: null });
});

test("auto-key routes: store -> status -> single-use claim -> status, and claim requires the prep token", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, operatorWallet);
  // A non-operator session is refused on the store route.
  const otherSession = await loginAs(env, makeTestWallet());
  assert.equal((await callApi(env, "POST", "/api/executor/auto-key", { session: otherSession, body: { key: KEY } })).status, 403);
  const stored = await callApi(env, "POST", "/api/executor/auto-key", { session, body: { key: KEY } });
  assert.equal(stored.status, 200);
  assert.deepEqual(stored.data, { stored: true });
  const statusBefore = await callApi(env, "GET", "/api/executor/auto-key-status", { session });
  assert.deepEqual(statusBefore.data, { keyStored: true, keyClaimed: false });
  const noToken = await callApi(env, "POST", "/api/scanner/auto-key/claim", { body: {} });
  assert.equal(noToken.status, 401);
  const wrongToken = await callApi(env, "POST", "/api/scanner/auto-key/claim", { token: "wrong", body: {} });
  assert.equal(wrongToken.status, 403);
  const first = await callApi(env, "POST", "/api/scanner/auto-key/claim", { token: "prep-secret", body: {} });
  assert.equal(first.status, 200);
  assert.equal(first.data.key, KEY);
  const second = await callApi(env, "POST", "/api/scanner/auto-key/claim", { token: "prep-secret", body: {} });
  assert.equal(second.status, 200);
  assert.deepEqual(second.data, { key: null });
  const statusAfter = await callApi(env, "GET", "/api/executor/auto-key-status", { session });
  assert.deepEqual(statusAfter.data, { keyStored: false, keyClaimed: true });
  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.text.includes(KEY), false, "key leaked into /api/status");
});

test("auto-key route rejects an invalid key without echoing it", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, operatorWallet);
  const bad = await callApi(env, "POST", "/api/executor/auto-key", { session, body: { key: "0xZZZ-not-a-key" } });
  assert.equal(bad.status, 400);
  assert.equal(bad.text.includes("0xZZZ-not-a-key"), false);
});
