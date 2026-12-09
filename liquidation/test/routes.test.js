// Route tests for src/index.js (handleApi via the default export).
//
// Tested WITHOUT a running Worker: the default export's fetch() is
// called directly with undici Request objects and a fake env whose
// DO bindings are stub instances (see test/stub-agents.mjs — the
// `agents` SDK is redirected there by test/stub-agents-hooks.mjs).
// Nothing here proves live Workers behaviour (wrangler dev / deploy
// still needed for that); it proves routing, auth, body limits and
// response shapes of the handler code as written.
// NOTE: src/index.js imports src/agents.js, which imports
// src/domain/risk.js, which statically imports js-sha3. Until
// `npm install` runs, the import fails and every test below is
// skipped except the loader test, which fails loudly.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";

register("./stub-agents-hooks.mjs", import.meta.url);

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
const routesLoaded = worker !== null && Agents !== null && Risk !== null;
const needsRoutes = { skip: !routesLoaded };

test("src/index.js loads (needs js-sha3 installed; agents SDK is stubbed)", () => {
  if (!routesLoaded) assert.fail(`src/index.js could not be imported: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";
const BORROWER = "0x0000000000000000000000000000000000000001";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;
const TX_HASH = `0x${"d".repeat(64)}`;

function snapshotCandidate() {
  return {
    id: "test-candidate", borrower: BORROWER, healthFactor: 0.98,
    debtUsd: 30000, collateralUsd: 32000, grossProfitUsd: 40, netProfitUsd: 8,
    sourceBlock: 999, debtAsset: DEBT_ASSET, debtSymbol: "USDC",
    collateralAsset: COLLATERAL_ASSET, collateralSymbol: "WETH",
    simulationStatus: "passed", updatedAt: new Date().toISOString()
  };
}

function snapshotBody() {
  return {
    chainId: 8453, cycleId: "cycle-1000", status: "connected",
    latestBlock: 1000, indexedBlock: 999, updatedAt: new Date().toISOString(),
    candidates: [snapshotCandidate()]
  };
}

function makePrep(overrides = {}) {
  return {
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
    },
    ...overrides
  };
}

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
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json, text };
}

// Log a wallet in (challenge + sign + verify) and return its session.
async function loginAs(env, wallet, opts) {
  return loginWallet(callApi, env, wallet, opts);
}

async function ingestSnapshot(env) {
  const res = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody() });
  assert.equal(res.status, 200, `snapshot ingest failed: ${res.text}`);
  return res;
}

// --- Scanner auth ---------------------------------------------------------

test("scanner endpoints: missing token -> 401, wrong token -> 403, unconfigured token -> 503", needsRoutes, async () => {
  const { env } = await buildWorld();
  for (const path of ["/api/scanner/prepare", "/api/scanner/snapshot", "/api/scanner/submit-tx", "/api/scanner/outcome"]) {
    const missing = await callApi(env, "POST", path, { body: {} });
    assert.equal(missing.status, 401, path);
    assert.match(missing.json.error, /bearer token required/i);
    const wrong = await callApi(env, "POST", path, { token: "wrong-token", body: {} });
    assert.equal(wrong.status, 403, path);
    assert.match(wrong.json.error, /Invalid scanner token/);
  }
  const noTokenEnv = (await buildWorld({ prepToken: null, monitorToken: null })).env;
  const unconfigured = await callApi(noTokenEnv, "POST", "/api/scanner/prepare", { token: "prep-secret", body: {} });
  assert.equal(unconfigured.status, 503);
  assert.match(unconfigured.json.error, /not configured/);
});

// --- Wallet session + operator gate --------------------------------------
// No operator token and no typed phrase anymore (owner direction
// 2026-11-29): operator actions require a session whose wallet is
// OPERATOR_ADDRESS. Logged-out -> 401; logged-in non-operator -> 403.

test("legacy auto-key handoff is rejected even for the operator", needsRoutes, async () => {
  const { env } = await buildWorld({ live: "true" });
  delete env.LEGACY_AUTO_KEY_TEST_MODE;
  const operatorSession = await loginAs(env, operatorWallet);
  const result = await callApi(env, "POST", "/api/executor/auto-key", {
    session: operatorSession,
    body: { key: "0x" + "11".repeat(32) }
  });
  assert.equal(result.status, 400);
  assert.match(result.json.error, /Legacy private-key automation is disabled/);
});

test("operator actions: logged-out -> 401, non-operator wallet -> 403, operator wallet passes the gate", needsRoutes, async () => {
  const { env } = await buildWorld({ live: "true" });
  const otherWallet = makeTestWallet();
  const otherSession = await loginAs(env, otherWallet);
  const operatorSession = await loginAs(env, operatorWallet);
  // The gate fires before any business logic: a mode switch with no
  // session never reaches the mode check.
  for (const path of ["/api/executor/mode", "/api/executor/approve", "/api/executor/reject", "/api/executor/reconcile", "/api/executor/auto-key", "/api/executor/auto-key/remove", "/api/manager/tuning/reset"]) {
    const loggedOut = await callApi(env, "POST", path, { body: {} });
    assert.equal(loggedOut.status, 401, path);
    assert.match(loggedOut.json.error, /Wallet login required/);
    const nonOperator = await callApi(env, "POST", path, { session: otherSession, body: {} });
    assert.equal(nonOperator.status, 403, path);
    assert.match(nonOperator.json.error, /operator wallet required/);
  }
  // The operator session passes the gate and reaches business logic:
  // a mode switch to manual succeeds; an approve with no proposal
  // fails in the handler (400), not at the gate.
  const mode = await callApi(env, "POST", "/api/executor/mode", { session: operatorSession, body: { mode: "manual" } });
  assert.equal(mode.status, 200, mode.text);
  const approve = await callApi(env, "POST", "/api/executor/approve", { session: operatorSession, body: { proposalId: "nope" } });
  assert.equal(approve.status, 400, approve.text);
  assert.match(approve.json.error, /Proposal not found/);
  // Desk reads need a session too, but any logged-in wallet may read.
  assert.equal((await callApi(env, "GET", "/api/status")).status, 401);
  assert.equal((await callApi(env, "GET", "/api/status", { session: otherSession })).status, 200);
  assert.equal((await callApi(env, "GET", "/api/executor/auto-key-status", { session: otherSession })).status, 200);
  // The emergency auto-disable is session-gated (any logged-in
  // wallet can hit the kill switch — it can only turn automation off).
  assert.equal((await callApi(env, "POST", "/api/executor/auto/disable", { body: {} })).status, 401);
  assert.equal((await callApi(env, "POST", "/api/executor/auto/disable", { session: otherSession, body: {} })).status, 200);
  // A bearer token is not a session: the old operator token buys nothing.
  const tokenOnly = await callApi(env, "POST", "/api/executor/mode", { token: "op-secret", body: { mode: "manual" } });
  assert.equal(tokenOnly.status, 401);
});

test("POST /api/scanner/outcome records a scanner-reported outcome without changing the authoritative status", needsRoutes, async () => {
  const { env, executor } = await buildWorld();
  await ingestSnapshot(env);
  const prepared = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  assert.equal(prepared.status, 200, prepared.text);
  const proposalId = prepared.json.proposalId;
  assert.ok(proposalId);
  const unknown = await callApi(env, "POST", "/api/scanner/outcome", {
    token: "prep-secret", body: { proposalId: "prop-nope", status: "CONFIRMED" }
  });
  assert.equal(unknown.status, 404);
  const badStatus = await callApi(env, "POST", "/api/scanner/outcome", {
    token: "prep-secret", body: { proposalId, status: "BOGUS" }
  });
  assert.equal(badStatus.status, 400);
  const recorded = await callApi(env, "POST", "/api/scanner/outcome", {
    token: "prep-secret",
    body: { proposalId, status: "CONFIRMED", txHash: TX_HASH, blockNumber: 3900000, receiptStatus: 1 }
  });
  assert.equal(recorded.status, 200, recorded.text);
  assert.equal(recorded.json.status, "recorded");
  assert.equal(recorded.json.scannerOutcome.status, "CONFIRMED");
  assert.equal(recorded.json.scannerOutcome.txHash, TX_HASH);
  const stored = await executor.getProposalById(proposalId);
  assert.equal(stored.status, "AWAITING_HUMAN_APPROVAL");
  assert.equal(stored.scannerOutcome.status, "CONFIRMED");
});

// --- Wallet login required to begin --------------------------------------

test("the desk requires wallet login: logged-out desk reads are refused, the login routes exist", needsRoutes, async () => {
  const { env } = await buildWorld();
  // There is no /api/login route (the old removed-auth name stays gone).
  const login = await callApi(env, "POST", "/api/login", { body: { password: "x" } });
  assert.equal(login.status, 404);
  // Logged-out: no desk data at all.
  assert.equal((await callApi(env, "GET", "/api/status")).status, 401);
  assert.equal((await callApi(env, "GET", "/api/strategies")).status, 401);
  assert.equal((await callApi(env, "GET", "/api/discussion")).status, 401);
  // The login routes exist: challenge issuance + verify + acceptance.
  const challenge = await callApi(env, "POST", "/api/operations/wallet", {
    body: { account: OPERATOR, chainId: "8453", isBase: true }
  });
  assert.equal(challenge.status, 200);
  assert.ok(challenge.json.challenge?.message);
  assert.equal(challenge.json.isOperator, true);
  const acceptance = await callApi(env, "GET", `/api/operations/wallet/acceptance?address=${OPERATOR}`);
  assert.equal(acceptance.status, 200);
  assert.equal(acceptance.json.accepted, false);
  // After login the desk opens.
  const session = await loginAs(env, operatorWallet);
  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.status, 200);
  assert.equal(status.json.app, "Flashloan.Click");
});

test("GET /api/status exposes operatorAddress, mode, autoEnabled, autoCaps, aggregate cap and TTL", needsRoutes, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, operatorWallet);
  const res = await callApi(env, "GET", "/api/status", { session });
  assert.equal(res.status, 200);
  const policy = res.json.policy;
  assert.equal(policy.operatorAddress, OPERATOR);
  assert.equal(policy.mode, "manual");
  assert.equal(policy.autoEnabled, false);
  assert.deepEqual(policy.autoCaps, { maxPerDay: 5 });
  assert.equal(policy.maxAggregateFeeEth, 0.00012);
  assert.equal(policy.maxProposalTtlMs, 180000);
  assert.equal(policy.liveExecutionEnabled, false);
  assert.equal(res.json.chainId, 8453);
  // Phase 1: per-strategy statuses ride on /api/status too.
  assert.equal(res.json.strategies.length, 3);
  assert.equal(res.json.strategies.find((s) => s.strategyId === "aave_liquidation").status, "active");
  assert.equal(res.json.strategies.find((s) => s.strategyId === "dex_arbitrage").status, "active");
});

// --- Strategies (Phase 1) -------------------------------------------------

test("GET /api/strategies lists all three strategies with execution disabled for the new strategies", needsRoutes, async () => {
  const { env, monitor } = await buildWorld({ live: "true" });
  await ingestSnapshot(env);
  const session = await loginAs(env, operatorWallet);
  const res = await callApi(env, "GET", "/api/strategies", { session });
  assert.equal(res.status, 200);
  assert.equal(res.json.strategies.length, 3);
  const byId = Object.fromEntries(res.json.strategies.map((s) => [s.strategyId, s]));
  assert.equal(byId.aave_liquidation.status, "active");
  assert.equal(byId.aave_liquidation.enabled, true);
  assert.equal(byId.aave_liquidation.executionEnabled, true);
  assert.equal(byId.aave_liquidation.hasProposal, false);
  assert.equal(byId.aave_liquidation.snapshot.candidateCount, 1);
  assert.equal(byId.aave_liquidation.snapshot.status, "connected");
  assert.equal(byId.dex_arbitrage.status, "active");
  assert.equal(byId.dex_arbitrage.enabled, true);
  assert.equal(byId.dex_arbitrage.executionEnabled, false);
  assert.equal(byId.dex_arbitrage.snapshot.candidateCount, 0);
  // Phase 4/5: morpho is the real module now (active, enabled for
  // discovery), but its execution gates stay disabled.
  assert.equal(byId.morpho_lending.status, "active");
  assert.equal(byId.morpho_lending.enabled, true);
  assert.equal(byId.morpho_lending.executionEnabled, false);
  assert.equal(byId.morpho_lending.prepareEnabled, false);
  // Monitor aggregates per-strategy snapshots on ingest.
  const snapshots = await monitor.getStrategySnapshots();
  assert.equal(snapshots.aave_liquidation.candidateCount, 1);
  assert.equal(snapshots.dex_arbitrage.candidateCount, 0);
  assert.equal(snapshots.dex_arbitrage.status, "not_implemented");
});

test("unknown routes return 404 and cross-origin POSTs are refused", needsRoutes, async () => {
  const { env } = await buildWorld();
  assert.equal((await callApi(env, "GET", "/api/nope")).status, 404);
  assert.equal((await callApi(env, "GET", "/agents/foo")).status, 404);
  const cross = await callApi(env, "POST", "/api/executor/mode", {
    body: { mode: "manual" },
    headers: { origin: "https://evil.example" }
  });
  assert.equal(cross.status, 403);
  assert.match(cross.json.error, /Cross-origin/);
});

test("oversized and malformed scanner bodies are rejected", needsRoutes, async () => {
  const { env } = await buildWorld();
  const big = await callApi(env, "POST", "/api/scanner/prepare", {
    token: "prep-secret",
    body: JSON.stringify({ pad: "x".repeat(20000) })
  });
  assert.equal(big.status, 400);
  assert.match(big.json.error, /too large/);
  const badJson = await callApi(env, "POST", "/api/scanner/prepare", {
    token: "prep-secret",
    body: "{not json"
  });
  assert.equal(badJson.status, 400);
  assert.match(badJson.json.error, /valid JSON/);
});

// --- Scanner prepare flow ---------------------------------------------------

test("scanner prepare returns awaiting_approval in manual mode and the proposal is fetchable", needsRoutes, async () => {
  const { env, executor } = await buildWorld();
  await ingestSnapshot(env);
  const prep = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  assert.equal(prep.status, 200, prep.text);
  assert.equal(prep.json.status, "awaiting_approval");
  assert.ok(prep.json.proposalId);
  const stored = await executor.getProposalById(prep.json.proposalId);
  assert.ok(stored);
  assert.equal(stored.status, "AWAITING_HUMAN_APPROVAL");

  const byScanner = await callApi(env, "GET", `/api/scanner/proposal/${prep.json.proposalId}`, { token: "prep-secret" });
  assert.equal(byScanner.status, 200);
  assert.equal(byScanner.json.proposalId, prep.json.proposalId);
  assert.equal(byScanner.json.status, "AWAITING_HUMAN_APPROVAL");
  assert.equal(byScanner.json.txHash, null);

  const missingToken = await callApi(env, "GET", `/api/scanner/proposal/${prep.json.proposalId}`);
  assert.equal(missingToken.status, 401);
  const unknown = await callApi(env, "GET", "/api/scanner/proposal/does-not-exist", { token: "prep-secret" });
  assert.equal(unknown.status, 404);
});

test("a scanner-shaped prep payload is rejected 422 (B1<->B2 payload-shape mismatch)", needsRoutes, async () => {
  const { env } = await buildWorld();
  await ingestSnapshot(env);
  const scannerShaped = {
    status: "simulation_passed", proposalId: "prop-cycle-1000-abcdef123456",
    cycleId: "cycle-1000", candidateId: "test-candidate", chainId: 8453,
    borrower: BORROWER, healthFactor: 0.97, debtUsd: 30000, collateralUsd: 32000,
    grossProfitUsd: 45, netProfitUsd: 12, estimatedFeeEth: "0.00008",
    operatorBalanceEth: 0.00025, preparedBlock: 1000,
    preparedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 180000).toISOString(),
    transaction: {
      to: SNIPER, data: TX_DATA, dataHash: Risk.computeCalldataHash(TX_DATA),
      gasLimit: "450000", maxFeePerGas: "100000000", maxPriorityFeePerGas: "10000000",
      value: "0", nonce: null
    }
  };
  const res = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: scannerShaped });
  assert.equal(res.status, 422);
  assert.equal(res.json.status, "rejected");
  for (const reason of ["fee_breakdown_missing", "flashloan_amount_missing_or_not_positive", "min_amount_out_missing_or_not_positive", "idempotency_key_missing_or_invalid"]) {
    assert.ok(res.json.reasons.includes(reason), `missing reason ${reason}`);
  }
});

test("duplicate prep idempotency key and a second prep in the same cycle return 409", needsRoutes, async () => {
  const { env } = await buildWorld();
  await ingestSnapshot(env);
  assert.equal((await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() })).status, 200);
  const dup = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  assert.equal(dup.status, 409);
  assert.match(dup.json.error, /Duplicate idempotency key/);
  const second = await callApi(env, "POST", "/api/scanner/prepare", {
    token: "prep-secret",
    body: makePrep({ idempotencyKey: "prep-key-2" })
  });
  assert.equal(second.status, 409);
  assert.match(second.json.error, /already exists for this monitor cycle/);
});

// --- Approve / submit / verify through the routes ---------------------------

test("approve returns live_execution_disabled (403) while the live gate is off", needsRoutes, async () => {
  const { env } = await buildWorld({ live: "false" });
  await ingestSnapshot(env);
  const prep = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  const session = await loginAs(env, operatorWallet);
  const res = await callApi(env, "POST", "/api/executor/approve", {
    session,
    body: { proposalId: prep.json.proposalId }
  });
  assert.equal(res.status, 403);
  assert.equal(res.json.error, "live_execution_disabled");
});

test("approve with live on returns {status, proposal, transaction} with the exact tx; submit-tx then verify pending", needsRoutes, async () => {
  const { env } = await buildWorld({ live: "true" });
  await ingestSnapshot(env);
  const prep = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  const proposalId = prep.json.proposalId;

  // Wallet login: challenge + signature + verify (no token, no phrase).
  const session = await loginAs(env, operatorWallet);
  const badWallet = await callApi(env, "POST", "/api/operations/wallet", {
    body: { account: "not-an-address", chainId: "8453", isBase: true }
  });
  assert.equal(badWallet.status, 400);

  const approve = await callApi(env, "POST", "/api/executor/approve", {
    session,
    body: { proposalId }
  });
  assert.equal(approve.status, 200, approve.text);
  assert.equal(approve.json.status, "BROWSER_WALLET_APPROVAL_REQUIRED");
  assert.equal(approve.json.proposal.id, proposalId);
  assert.equal(approve.json.transaction.to, SNIPER);
  assert.equal(approve.json.transaction.data, TX_DATA);
  assert.equal(approve.json.transaction.chainId, 8453);
  assert.deepEqual(approve.json.transaction, approve.json.proposal.transaction);

  const full = await callApi(env, "GET", `/api/executor/proposal/${proposalId}`, { session });
  assert.equal(full.status, 200);
  assert.equal(full.json.proposal.status, "BROWSER_WALLET_APPROVAL_REQUIRED");
  assert.equal((await callApi(env, "GET", "/api/executor/proposal/nope", { session })).status, 404);

  const submit = await callApi(env, "POST", "/api/executor/submit-tx", {
    session,
    body: { proposalId, txHash: TX_HASH }
  });
  assert.equal(submit.status, 200, submit.text);
  assert.equal(submit.json.status, "TX_SUBMITTED");

  // Scanner-side submit-tx for the same proposal is idempotent on the same hash.
  const scannerSubmit = await callApi(env, "POST", "/api/scanner/submit-tx", {
    token: "prep-secret",
    body: { proposalId, txHash: TX_HASH }
  });
  assert.equal(scannerSubmit.status, 200);
  assert.equal(scannerSubmit.json.status, "TX_SUBMITTED");

  env.BASE_RPC_URL = "https://rpc.example";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    const result = body.method === "eth_getTransactionReceipt" ? null : null;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  try {
    const verify = await callApi(env, "POST", "/api/executor/verify", { session, body: { proposalId } });
    assert.equal(verify.status, 200, verify.text);
    assert.equal(verify.json.status, "pending");
  } finally { globalThis.fetch = realFetch; }
});

test("mode and auto/disable routes switch mode and kill auto execution", needsRoutes, async () => {
  const { env } = await buildWorld({ live: "true" });
  const session = await loginAs(env, operatorWallet);
  const otherSession = await loginAs(env, makeTestWallet());
  // A non-operator wallet cannot switch mode, even with a session.
  const nonOperator = await callApi(env, "POST", "/api/executor/mode", {
    session: otherSession,
    body: { mode: "auto" }
  });
  assert.equal(nonOperator.status, 403);
  // The operator enables auto with a click only — no phrase, no token.
  const enable = await callApi(env, "POST", "/api/executor/mode", {
    session,
    body: { mode: "auto" }
  });
  assert.equal(enable.status, 200);
  assert.deepEqual(enable.json, { mode: "auto", autoEnabled: true });
  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.json.policy.mode, "auto");
  assert.equal(status.json.policy.autoEnabled, true);
  const disable = await callApi(env, "POST", "/api/executor/auto/disable", { session, body: {} });
  assert.equal(disable.status, 200);
  assert.equal(disable.json.autoEnabled, false);
  const back = await callApi(env, "POST", "/api/executor/mode", { session, body: { mode: "manual" } });
  assert.deepEqual(back.json, { mode: "manual", autoEnabled: false });
});

test("GET /api/operations/events returns the Operations Room feed", needsRoutes, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, operatorWallet);
  const res = await callApi(env, "GET", "/api/operations/events?after=0&limit=200", { session });
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.json.events));
  assert.ok(res.json.events.some((e) => e.type === "wallet_connected"));
  const badCursor = await callApi(env, "GET", "/api/operations/events?after=-1&limit=200", { session });
  assert.equal(badCursor.status, 400);
});
