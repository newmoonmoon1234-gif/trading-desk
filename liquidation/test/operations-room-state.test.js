// OperationsRoom state-preservation tests.
//
// Regression for the wallet-login "no_challenge" failure (2026-11-30):
// the real agents SDK's setState REPLACES the whole state — it does
// not merge. OperationsRoom.appendEvent and postDiscussionMessage
// called setState with only their own fields, wiping loginChallenges,
// walletAccounts and everything else in the room. The login endpoint
// issues the challenge and then appends the wallet_connected event in
// the same request, so the challenge was deleted before the wallet
// could sign it and every verify failed with
// "Wallet login failed: no_challenge".
//
// These tests only catch the bug because the test stub's setState
// also replaces (production parity) — the old merging stub hid it.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeTestWallet } from "./test-wallet.mjs";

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

const OPERATOR = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";

async function buildWorld() {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: "true",
    OPERATOR_ADDRESS: OPERATOR,
    SCANNER_PREP_TOKEN: "test-scanner-prep-token",
    MONITOR_ADAPTER_TOKEN: "test-monitor-adapter-token",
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

async function callApi(env, method, path, { body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await worker.fetch(new Request(`https://console.example${path}`, init), env);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json, text };
}

test("operations-room deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

test("appendEvent keeps the login challenge and wallet accounts", needs, async () => {
  const { room } = await buildWorld();
  const wallet = makeTestWallet();
  const challenge = await room.issueLoginChallenge({ address: wallet.address });
  assert.ok(challenge?.message, "challenge must be issued");
  await room.appendEvent({ actor: "user", type: "wallet_connected", message: "test connect" });
  // The challenge must survive the event append — the live login
  // endpoint appends this event in the same request that issues it.
  assert.equal(room.state.loginChallenges[wallet.address.toLowerCase()]?.nonce, challenge.nonce);
  assert.equal(room.state.walletAccounts[wallet.address.toLowerCase()], undefined);
  assert.equal(room.state.events.length, 1);
});

test("postDiscussionMessage keeps the login challenge and wallet accounts", needs, async () => {
  const { room } = await buildWorld();
  const wallet = makeTestWallet();
  const challenge = await room.issueLoginChallenge({ address: wallet.address });
  await room.postDiscussionMessage({ agent: "manager", kind: "note", text: "test discussion" });
  assert.equal(room.state.loginChallenges[wallet.address.toLowerCase()]?.nonce, challenge.nonce);
  assert.equal(room.state.discussion.length, 1);
});

test("wallet login round-trips through the challenge endpoint", needs, async () => {
  const { env } = await buildWorld();
  const wallet = makeTestWallet();
  // loginWallet does the exact live sequence: POST
  // /api/operations/wallet (challenge + wallet_connected event in
  // one request) -> personal_sign -> POST verify. Before the fix
  // the verify failed with "Wallet login failed: no_challenge".
  const session = await loginWallet(callApi, env, wallet);
  assert.ok(session.sessionToken, "verify must return a session token");
  assert.equal(session.address, wallet.address);
  // The session actually opens the desk: a status read with it works.
  const status = await callApi(env, "GET", "/api/status", {
    headers: { "x-wallet-address": session.address, "x-wallet-session": session.sessionToken },
  });
  assert.equal(status.status, 200);
});
