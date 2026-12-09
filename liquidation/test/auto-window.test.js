// Time-boxed auto-approval tests (src/domain/auto-window.js +
// ExecutorAgent window methods + src/index.js routes).
//
// The window is the stepping stone toward always-auto: 1 hour or 4
// hours, server-side, revocable, never permanent. It waives ONLY the
// per-transaction manual approval — every other check still applies.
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
let AutoWindow = null;
let loadError = null;
try {
  worker = (await import("../src/index.js")).default;
  Agents = await import("../src/agents.js");
  Risk = await import("../src/domain/risk.js");
  AutoWindow = await import("../src/domain/auto-window.js");
} catch (error) {
  loadError = error;
}
const loaded = worker !== null && Agents !== null && Risk !== null && AutoWindow !== null;
const needs = { skip: !loaded };

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";
const BORROWER = "0x0000000000000000000000000000000000000001";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;

function makePrep(overrides = {}) {
  return {
    status: "simulation_passed",
    chainId: 8453,
    candidateId: "test-candidate",
    cycleId: "cycle-1000",
    borrower: BORROWER,
    healthFactor: 0.97,
    debtUsd: 30000,
    grossProfitUsd: 45,
    netProfitUsd: 12,
    feeEth: { l2: "0.00005", l1: "0.00003", aggregate: "0.00008" },
    estimatedFeeEth: "0.00008",
    operatorBalanceEth: 0.00025,
    preparedBlock: 1000,
    flashloanAmount: "1000000",
    premium: "500",
    minAmountOut: "1000000",
    minDebtOut: "1000000",
    minProfit: "100",
    debtAsset: DEBT_ASSET,
    collateralAsset: COLLATERAL_ASSET,
    dataHash: Risk.computeCalldataHash(TX_DATA),
    idempotencyKey: "prep-key-1",
    transaction: {
      to: SNIPER,
      data: TX_DATA,
      value: "0",
      gasLimit: "450000",
      maxFeePerGas: "100000000",
      maxPriorityFeePerGas: "10000000",
      chainId: 8453
    },
    ...overrides
  };
}

function snapshotCandidate() {
  return {
    id: "test-candidate",
    borrower: BORROWER,
    healthFactor: 0.98,
    debtUsd: 30000,
    collateralUsd: 32000,
    grossProfitUsd: 40,
    netProfitUsd: 8,
    sourceBlock: 999,
    debtAsset: DEBT_ASSET,
    debtSymbol: "USDC",
    collateralAsset: COLLATERAL_ASSET,
    collateralSymbol: "WETH",
    simulationStatus: "passed",
    updatedAt: new Date().toISOString()
  };
}

async function buildWorld({ live = "true" } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: live,
    // Explicitly enables the legacy timed-window mechanics only inside this test harness.
    // Production wrangler config deliberately leaves this flag unset.
    LEGACY_AUTO_KEY_TEST_MODE: "true",
    // Explicitly enables the legacy timed-window mechanics only inside this test harness.
    // Production wrangler config deliberately leaves this flag unset.
    LEGACY_AUTO_KEY_TEST_MODE: "true",
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: "5",
    PROPOSAL_TTL_MS: "180000",
    SCANNER_PREP_TOKEN: "scanner-prep-secret",
    MONITOR_ADAPTER_TOKEN: "monitor-adapter-secret",
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) }
  };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = {
    agent: "monitor",
    status: "connected",
    chainId: 8453,
    cycleId: "cycle-1000",
    latestBlock: 1000,
    indexedBlock: 999,
    updatedAt: new Date().toISOString(),
    lastRefreshAt: new Date().toISOString(),
    lastError: null,
    counters: {},
    candidates: [snapshotCandidate()]
  };
  stub.__stubRegistry.set(bindings.MonitorAgent, monitor);
  const executor = new Agents.ExecutorAgent(null, env);
  executor.state = structuredClone(executor.initialState);
  stub.__stubRegistry.set(bindings.ExecutorAgent, executor);
  const manager = new Agents.ManagerAgent(null, env);
  manager.state = structuredClone(manager.initialState);
  stub.__stubRegistry.set(bindings.ManagerAgent, manager);
  return { env, bindings, room, monitor, executor, manager };
}

async function createProposal(executor, prep) {
  const result = await executor.createProposalFromPreparation(prep ?? makePrep());
  assert.equal(result.status, "AWAITING_HUMAN_APPROVAL");
  return result.proposal;
}

async function enableAutoAndWindow(executor, durationMs = 3600000) {
  await executor.setMode("auto", OPERATOR);
  return executor.startAutoApprovalWindow(durationMs, OPERATOR);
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

test("auto-window deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

// --- Pure domain rules -----------------------------------------------------

test("legacy scanner claim cannot retrieve a persisted key when session-key automation is disabled", needs, async () => {
  const { env, executor } = await buildWorld();
  delete env.LEGACY_AUTO_KEY_TEST_MODE;
  executor.state.autoKey = "0x" + "11".repeat(32);
  const result = await executor.claimAutoKey();
  assert.deepEqual(result, { key: null, revoked: true });
  assert.equal(executor.state.autoKey, null);
  assert.equal(executor.state.mode, "manual");
  assert.equal(executor.state.autoEnabled, false);
});

test("AUTO stays disabled unless the smart-wallet session permission gate is explicitly enabled", needs, async () => {
  const { env, executor } = await buildWorld();
  delete env.LEGACY_AUTO_KEY_TEST_MODE;
  await assert.rejects(() => executor.setMode("auto", OPERATOR), /customer-owned smart-wallet session permissions/);
  executor.state.mode = "auto"; // Simulate a legacy persisted mode that predates the gate.
  executor.state.autoEnabled = true;
  const proposal = await createProposal(executor);
  const result = await executor.maybeAutoApprove(proposal.id);
  assert.deepEqual(result, { approved: false, reason: "smart_wallet_session_keys_not_enabled", proposalId: proposal.id });
  assert.equal(executor.getProposal(proposal.id).status, "AWAITING_HUMAN_APPROVAL");
  const status = await executor.getStatus();
  assert.equal(status.mode, "manual");
  assert.equal(status.autoEnabled, false);
});

test("only 1h and 4h durations exist; anything else is rejected", () => {
  assert.deepEqual(AutoWindow.AUTO_WINDOW_DURATIONS_MS, [3600000, 14400000]);
  assert.equal(AutoWindow.AUTO_WINDOW_MAX_MS, 14400000);
  const one = AutoWindow.createAutoApprovalWindow(3600000, 1000000);
  assert.equal(one.durationMs, 3600000);
  assert.equal(one.expiresAt, 1000000 + 3600000);
  assert.equal(one.durationLabel, "1 hour");
  const four = AutoWindow.createAutoApprovalWindow(14400000, 1000000);
  assert.equal(four.durationLabel, "4 hours");
  for (const bad of [0, 1000, 7200000, 28800000, -3600000, "forever", "1h", null, undefined]) {
    assert.throws(() => AutoWindow.createAutoApprovalWindow(bad, 1000000), /exactly 1 hour or 4 hours/);
  }
});

test("expiry is strict: at the expiry instant the window is already inactive", () => {
  const window = AutoWindow.createAutoApprovalWindow(3600000, 1000000);
  assert.equal(AutoWindow.isWindowActive(window, 1000000 + 3600000 - 1), true);
  assert.equal(AutoWindow.isWindowActive(window, 1000000 + 3600000), false);
  assert.equal(AutoWindow.isWindowActive(window, 1000000 + 3600000 + 1), false);
  assert.equal(AutoWindow.windowRemainingMs(window, 1000000 + 1800000), 1800000);
  assert.equal(AutoWindow.windowRemainingMs(window, 1000000 + 3600000), 0);
  assert.equal(AutoWindow.isWindowActive(null), false);
});

// --- Executor window lifecycle ----------------------------------------------

test("starting a window requires auto mode already enabled and the operator wallet", needs, async () => {
  const { executor } = await buildWorld();
  await assert.rejects(
    () => executor.startAutoApprovalWindow(3600000, OPERATOR),
    /auto_mode_not_enabled/
  );
  await executor.setMode("auto", OPERATOR);
  // A non-operator acting wallet is refused, no phrase involved.
  await assert.rejects(
    () => executor.startAutoApprovalWindow(3600000, "0x0000000000000000000000000000000000000009"),
    /operator wallet required/
  );
  await assert.rejects(
    () => executor.startAutoApprovalWindow(7200000, OPERATOR),
    /exactly 1 hour or 4 hours/
  );
  const started = await executor.startAutoApprovalWindow(3600000, OPERATOR);
  assert.equal(started.active, true);
  assert.equal(started.window.durationMs, 3600000);
  assert.ok(started.remainingMs > 0 && started.remainingMs <= 3600000);
});

test("auto mode alone no longer auto-approves: a live window is required", needs, async () => {
  const { executor } = await buildWorld();
  await executor.setMode("auto", OPERATOR);
  const proposal = await createProposal(executor);
  const result = await executor.maybeAutoApprove(proposal.id);
  assert.deepEqual(result, { approved: false, reason: "auto_window_inactive", proposalId: proposal.id });
  assert.equal(executor.getProposal(proposal.id).status, "AWAITING_HUMAN_APPROVAL");
});

test("approval just before expiry passes; just after expiry refuses and clears the window", needs, async () => {
  const { executor } = await buildWorld();
  const started = await enableAutoAndWindow(executor);
  const proposal = await createProposal(executor);
  // Just before expiry: the window is live.
  executor.state.autoApprovalWindow.expiresAt = Date.now() + 60000;
  const before = await executor.maybeAutoApprove(proposal.id);
  assert.equal(before.approved, true);
  assert.equal(before.proposal.autoApprovalWindowId, started.window.windowId);

  // Just after expiry: a fresh proposal is refused and the window is cleared.
  const proposal2 = await createProposal(executor, makePrep({ idempotencyKey: "prep-key-2" }));
  executor.state.autoApprovalWindow.expiresAt = Date.now() - 1000;
  const after = await executor.maybeAutoApprove(proposal2.id);
  assert.deepEqual(after, { approved: false, reason: "auto_window_inactive", proposalId: proposal2.id });
  assert.equal(executor.state.autoApprovalWindow, null);
  assert.equal(executor.getProposal(proposal2.id).status, "AWAITING_HUMAN_APPROVAL");
});

test("early cancel stops approvals; the kill switch and manual mode end the window too", needs, async () => {
  const { executor } = await buildWorld();
  await enableAutoAndWindow(executor);
  const proposal = await createProposal(executor);
  const cancelled = await executor.cancelAutoApprovalWindow(OPERATOR);
  assert.deepEqual(cancelled, { active: false, window: null, remainingMs: 0 });
  const result = await executor.maybeAutoApprove(proposal.id);
  assert.equal(result.reason, "auto_window_inactive");

  await enableAutoAndWindow(executor);
  await executor.disableAuto();
  assert.equal(executor.state.autoApprovalWindow, null);

  await enableAutoAndWindow(executor);
  await executor.setMode("manual", OPERATOR);
  assert.equal(executor.state.autoApprovalWindow, null);
});

test("a window never waives a validation failure", needs, async () => {
  const { executor } = await buildWorld();
  await enableAutoAndWindow(executor);
  // A proposal with zero net profit after creation must still be
  // refused inside a live window (the $0.50 minimum net applies now).
  const bad = await createProposal(executor);
  const stored = executor.getProposal(bad.id);
  stored.netProfitUsd = 0;
  stored.grossProfitUsd = 10;
  const result = await executor.maybeAutoApprove(bad.id);
  assert.equal(result.approved, false);
  assert.equal(result.reason, "validation_failed");
  assert.ok(result.reasons.includes("net_profit_below_floor"), result.reasons.join(","));
  assert.equal(executor.getProposal(bad.id).status, "AWAITING_HUMAN_APPROVAL");
});

test("an approval never extends the window; only a fresh operator action starts a new one", needs, async () => {
  const { executor } = await buildWorld();
  const first = await enableAutoAndWindow(executor);
  const proposal = await createProposal(executor);
  const expiresBefore = executor.state.autoApprovalWindow.expiresAt;
  const approved = await executor.maybeAutoApprove(proposal.id);
  assert.equal(approved.approved, true);
  assert.equal(executor.state.autoApprovalWindow.expiresAt, expiresBefore, "approval must not move expiry");
  // A new window is a fresh operator action: new id, fresh expiry.
  const second = await executor.startAutoApprovalWindow(14400000, OPERATOR);
  assert.notEqual(second.window.windowId, first.window.windowId);
  assert.equal(second.window.durationMs, 14400000);
  assert.ok(second.window.expiresAt >= expiresBefore);
});

test("window start/cancel routes require the operator wallet; the read needs a session", needs, async () => {
  const { env, executor } = await buildWorld();
  await executor.setMode("auto", OPERATOR);
  const operatorSession = await loginAs(env, operatorWallet);
  const otherSession = await loginAs(env, makeTestWallet());
  const loggedOut = await callApi(env, "POST", "/api/executor/auto-window", { body: { durationMs: 3600000 } });
  assert.equal(loggedOut.status, 401);
  const nonOperator = await callApi(env, "POST", "/api/executor/auto-window", { session: otherSession, body: { durationMs: 3600000 } });
  assert.equal(nonOperator.status, 403);
  // No phrase, no token: the operator wallet + click starts the window.
  const started = await callApi(env, "POST", "/api/executor/auto-window", { session: operatorSession, body: { durationMs: 3600000 } });
  assert.equal(started.status, 200, started.text);
  assert.equal(started.json.active, true);
  // The read needs a session too, but any logged-in wallet may read it.
  assert.equal((await callApi(env, "GET", "/api/executor/auto-window")).status, 401);
  const read = await callApi(env, "GET", "/api/executor/auto-window", { session: otherSession });
  assert.equal(read.status, 200);
  assert.equal(read.json.active, true);
  assert.equal(read.json.window.durationMs, 3600000);
  // Cancelling also needs the operator wallet.
  assert.equal((await callApi(env, "POST", "/api/executor/auto-window/cancel", { session: otherSession, body: {} })).status, 403);
  const cancelled = await callApi(env, "POST", "/api/executor/auto-window/cancel", { session: operatorSession, body: {} });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.json.active, false);
});

test("the UI explains future 1-hour and 4-hour smart-wallet sessions and keeps them disabled", needs, async () => {
  const { readFile } = await import("node:fs/promises");
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /1-hour trading session · coming soon/);
  assert.match(html, /4-hour trading session · coming soon/);
  assert.match(html, /id="window1hButton"[^>]*disabled/);
  assert.match(html, /id="window4hButton"[^>]*disabled/);
  assert.match(html, /temporary signing permission/i);
  assert.match(html, /revoked/i);
  assert.equal(/Approve all for/i.test(html), false);
  assert.equal(/forever/i.test(html), false, "no forever option in the page");
  const appJs = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(appJs, /startAutoWindow\(3600000\)/);
  assert.match(appJs, /startAutoWindow\(14400000\)/);
});
