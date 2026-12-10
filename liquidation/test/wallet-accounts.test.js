// Wallet-account tests (src/domain/wallet-accounts.js, OperationsRoom
// wallet-account methods, src/index.js /api/account routes).
//
// A wallet that connects gets an account automatically, keyed by its
// address — no separate signup. The account remembers that wallet's
// own activity; sign out ends the session but keeps the account and
// its history; delete removes the account entirely. Privacy is
// enforced server-side via a per-account session token (page memory
// only): wallet A can never read, write, or delete wallet B's
// account. An account is an identity, never an authorization: an
// account session token is never accepted as an operator token.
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
let WalletAccounts = null;
let Risk = null;
let loadError = null;
try {
  worker = (await import("../src/index.js")).default;
  Agents = await import("../src/agents.js");
  WalletAccounts = await import("../src/domain/wallet-accounts.js");
  Risk = await import("../src/domain/risk.js");
} catch (error) {
  loadError = error;
}
const loaded = worker !== null && Agents !== null && WalletAccounts !== null && Risk !== null;
const needs = { skip: !loaded };

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const walletB = makeTestWallet();
const WALLET_B = walletB.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";
const BORROWER = "0x0000000000000000000000000000000000000001";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;
const DELETE_PHRASE = "DELETE MY ACCOUNT";

async function buildWorld({ live = "true" } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: live,
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: "5",
    PROPOSAL_TTL_MS: "180000",
    SCANNER_PREP_TOKEN: "prep-secret",
    MONITOR_ADAPTER_TOKEN: "monitor-secret",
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

async function connectWallet(env, wallet) {
  // Login is challenge + signature + verify (no token, no phrase).
  // The entry gate needs both Terms and Privacy acceptance, which
  // loginAs sends by default.
  const session = await loginAs(env, wallet);
  assert.ok(session.sessionToken, "connect must return a session token");
  assert.ok(session.account, "connect must return the account");
  return { address: session.address, sessionToken: session.sessionToken, account: session.account };
}

async function getAccount(env, address, session) {
  // The session gate needs both headers; the query address may differ
  // from the session wallet (cross-account read -> 403).
  return callApi(env, "GET", `/api/account?address=${encodeURIComponent(address)}`, {
    headers: sessionHeaders(session)
  });
}

// --- Pure domain -----------------------------------------------------------

test("wallet-accounts deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

test("normalizeWalletAddress lowercases and rejects bad input", needs, () => {
  assert.equal(WalletAccounts.normalizeWalletAddress(OPERATOR), OPERATOR.toLowerCase());
  assert.equal(WalletAccounts.normalizeWalletAddress("  0xABCDEF0000000000000000000000000000000000  "), "0xabcdef0000000000000000000000000000000000");
  assert.equal(WalletAccounts.normalizeWalletAddress("not-an-address"), null);
  assert.equal(WalletAccounts.normalizeWalletAddress("0x1234"), null);
  assert.equal(WalletAccounts.normalizeWalletAddress(null), null);
});

test("appendWalletActivity rejects unknown types and caps history", needs, () => {
  let record = WalletAccounts.createWalletAccount(OPERATOR.toLowerCase());
  assert.throws(() => WalletAccounts.appendWalletActivity(record, "do_a_crime"), /Unknown wallet activity type/);
  for (let i = 0; i < WalletAccounts.WALLET_ACCOUNT_HISTORY_MAX + 10; i++) {
    record = WalletAccounts.appendWalletActivity(record, "proposal_viewed", { proposalId: `p-${i}` });
  }
  assert.equal(record.history.length, WalletAccounts.WALLET_ACCOUNT_HISTORY_MAX);
  assert.equal(record.history[0].details.proposalId, `p-${WalletAccounts.WALLET_ACCOUNT_HISTORY_MAX + 9}`);
  assert.equal(record.history[0].type, "proposal_viewed");
  assert.ok(record.history[0].id);
  // The public view never carries the session token.
  assert.equal("sessionToken" in WalletAccounts.publicWalletAccount({ ...record, sessionToken: "secret" }), false);
});

test("delete confirmation phrase matches exactly, nothing else", needs, () => {
  assert.equal(WalletAccounts.deleteConfirmationMatches("DELETE MY ACCOUNT"), true);
  assert.equal(WalletAccounts.deleteConfirmationMatches("delete my account"), false);
  assert.equal(WalletAccounts.deleteConfirmationMatches(" DELETE MY ACCOUNT "), false);
  assert.equal(WalletAccounts.deleteConfirmationMatches(""), false);
});

// --- Connect creates the account -------------------------------------------

test("connect creates the account automatically and returns a session token", needs, async () => {
  const { env } = await buildWorld();
  const connected = await connectWallet(env, operatorWallet);
  assert.equal(connected.account.address, OPERATOR.toLowerCase());
  assert.ok(connected.account.createdAt);
  assert.deepEqual(connected.account.history.map((h) => h.type), ["wallet_connected"]);
  const read = await getAccount(env, OPERATOR, connected);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.json.account.address, OPERATOR.toLowerCase());
  // No session token leaks in any public read.
  assert.equal("sessionToken" in read.json.account, false);
});

test("activity recorded by the wallet is visible in its history", needs, async () => {
  const { env } = await buildWorld();
  const connected = await connectWallet(env, operatorWallet);
  const posted = await callApi(env, "POST", "/api/account/activity", {
    headers: sessionHeaders(connected),
    body: { address: OPERATOR, type: "proposal_viewed", details: { proposalId: "prop-123" } }
  });
  assert.equal(posted.status, 200, posted.text);
  assert.deepEqual(posted.json.account.history.map((h) => h.type), ["proposal_viewed", "wallet_connected"]);
  assert.equal(posted.json.account.history[0].details.proposalId, "prop-123");
  const bad = await callApi(env, "POST", "/api/account/activity", {
    headers: sessionHeaders(connected),
    body: { address: OPERATOR, type: "approve_everything" }
  });
  assert.equal(bad.status, 400);
});

// --- Sign out keeps data, delete removes it ---------------------------------

test("sign out ends the session but the account and history persist on reconnect", needs, async () => {
  const { env } = await buildWorld();
  const connected = await connectWallet(env, operatorWallet);
  await callApi(env, "POST", "/api/account/activity", {
    headers: sessionHeaders(connected),
    body: { address: OPERATOR, type: "proposal_viewed", details: { proposalId: "prop-9" } }
  });
  const signedOut = await callApi(env, "POST", "/api/account/signout", {
    headers: sessionHeaders(connected),
    body: { address: OPERATOR }
  });
  assert.equal(signedOut.status, 200, signedOut.text);
  // The old token is dead: the server refuses it now.
  const stale = await getAccount(env, OPERATOR, connected);
  assert.equal(stale.status, 403);
  // Reconnecting issues a fresh token and restores the same history.
  const again = await connectWallet(env, operatorWallet);
  assert.notEqual(again.sessionToken, connected.sessionToken);
  assert.equal(again.account.createdAt, connected.account.createdAt);
  const types = again.account.history.map((h) => h.type);
  assert.deepEqual(types, ["wallet_connected", "wallet_signed_out", "proposal_viewed", "wallet_connected"]);
});

test("delete needs the exact phrase; after delete the account and Manager memory are gone", needs, async () => {
  const { env, manager, room } = await buildWorld();
  const connected = await connectWallet(env, operatorWallet);
  const mcp = await callApi(env, "POST", "/api/mcp/credentials", {
    headers: sessionHeaders(connected),
    body: { label: "delete-test" }
  });
  assert.equal(mcp.status, 200, mcp.text);
  env.AI = { run: async () => "I will test that direction against the evidence." };
  await callApi(env, "POST", "/api/chat", {
    headers: sessionHeaders(connected),
    body: { message: "Going forward, focus on quote freshness." }
  });
  assert.equal(manager.state.chatHistoryByWallet[OPERATOR.toLowerCase()].length, 2);
  assert.equal(manager.state.operatorGuidance.length, 1);
  assert.ok(manager.state.researchAgenda.some((item) => item.sourceWallet === OPERATOR.toLowerCase()), "operator guidance is tagged in the shared agenda");
  const wrongPhrase = await callApi(env, "POST", "/api/account/delete", {
    headers: sessionHeaders(connected),
    body: { address: OPERATOR, confirmation: "delete" }
  });
  assert.equal(wrongPhrase.status, 400);
  const stillThere = await getAccount(env, OPERATOR, connected);
  assert.equal(stillThere.status, 200);
  const deleted = await callApi(env, "POST", "/api/account/delete", {
    headers: sessionHeaders(connected),
    body: { address: OPERATOR, confirmation: DELETE_PHRASE }
  });
  assert.equal(deleted.status, 200, deleted.text);
  assert.equal(deleted.json.deleted, true);
  assert.equal(manager.state.chatHistoryByWallet[OPERATOR.toLowerCase()], undefined, "private Manager transcript is deleted");
  assert.equal(manager.state.operatorGuidance.length, 0, "saved strategy guidance is deleted");
  assert.equal(manager.state.researchAgenda.some((item) => item.sourceWallet === OPERATOR.toLowerCase()), false, "operator-sourced agenda items are deleted");
  assert.equal((await room.getMcpCredential(OPERATOR)).active, false, "the wallet's MCP token is revoked");
  assert.equal((await room.listManagerMessages()).messages.some((message) => message.wallet === OPERATOR.toLowerCase()), false, "wallet-scoped Manager room messages are deleted");
  // The old session is dead now: the session gate refuses it (401 —
  // the account is gone, so the session no longer resolves). The
  // proof the account is gone is the fresh reconnect below.
  const gone = await getAccount(env, OPERATOR, connected);
  assert.equal(gone.status, 401);
  // Reconnecting afterwards starts a fresh account (new createdAt,
  // history holding only the new connection).
  const fresh = await connectWallet(env, operatorWallet);
  assert.notEqual(fresh.account.createdAt, connected.account.createdAt);
  assert.deepEqual(fresh.account.history.map((h) => h.type), ["wallet_connected"]);
});

// --- Privacy is server-side --------------------------------------------------

test("wallet A cannot see, write, or delete wallet B's account", needs, async () => {
  const { env } = await buildWorld();
  const a = await connectWallet(env, operatorWallet);
  const b = await connectWallet(env, walletB);
  // No token at all.
  const noToken = await callApi(env, "GET", `/api/account?address=${encodeURIComponent(OPERATOR)}`);
  assert.equal(noToken.status, 401);
  // A's token on B's account.
  const crossRead = await getAccount(env, WALLET_B, a);
  assert.equal(crossRead.status, 403);
  // A's token writing to B's account.
  const crossWrite = await callApi(env, "POST", "/api/account/activity", {
    headers: sessionHeaders(a),
    body: { address: WALLET_B, type: "proposal_viewed", details: { proposalId: "snoop" } }
  });
  assert.equal(crossWrite.status, 403);
  const bAfter = await getAccount(env, WALLET_B, b);
  assert.equal(bAfter.status, 200);
  assert.deepEqual(bAfter.json.account.history.map((h) => h.type), ["wallet_connected"]);
  // A's token deleting B's account.
  const crossDelete = await callApi(env, "POST", "/api/account/delete", {
    headers: sessionHeaders(a),
    body: { address: WALLET_B, confirmation: DELETE_PHRASE }
  });
  assert.equal(crossDelete.status, 403);
  const bStillThere = await getAccount(env, WALLET_B, b);
  assert.equal(bStillThere.status, 200);
});

test("an account session token is never operator authorization", needs, async () => {
  const { env } = await buildWorld();
  const connected = await connectWallet(env, operatorWallet);
  // The session token as a bearer token buys nothing (no operator
  // token exists anymore): desk reads refuse it.
  const read = await callApi(env, "GET", "/api/discussion", { token: connected.sessionToken });
  assert.equal(read.status, 401);
  // A valid session for a NON-operator wallet is refused on operator
  // actions, in code.
  const other = await connectWallet(env, walletB);
  const approve = await callApi(env, "POST", "/api/executor/approve", {
    session: other,
    body: { proposalId: "no-such-proposal" }
  });
  assert.equal(approve.status, 403);
  assert.match(approve.json.error, /operator wallet required/);
  // The operator session passes the gate and reaches the handler
  // (a bogus proposal fails in the handler, not at the gate).
  const operatorApprove = await callApi(env, "POST", "/api/executor/approve", {
    session: connected,
    body: { proposalId: "no-such-proposal" }
  });
  assert.equal(operatorApprove.status, 400);
  assert.match(operatorApprove.json.error, /Proposal not found/);
});

// --- Server-side recording on approval ---------------------------------------

function snapshotBody({ cycleId = "cycle-1000", candidates } = {}) {
  return {
    chainId: 8453, cycleId, status: "connected",
    latestBlock: 1000, indexedBlock: 999, updatedAt: new Date().toISOString(),
    candidates: candidates ?? [{
      id: "test-candidate", borrower: BORROWER, healthFactor: 0.98,
      debtUsd: 30000, collateralUsd: 32000, grossProfitUsd: 40, netProfitUsd: 8,
      sourceBlock: 999, debtAsset: DEBT_ASSET, debtSymbol: "USDC",
      collateralAsset: COLLATERAL_ASSET, collateralSymbol: "WETH",
      simulationStatus: "passed", updatedAt: new Date().toISOString()
    }]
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

test("approving a proposal records proposal_approved in the operator wallet's history", needs, async () => {
  const { env } = await buildWorld();
  const connected = await connectWallet(env, operatorWallet);
  const snap = await callApi(env, "POST", "/api/scanner/snapshot", {
    token: "monitor-secret",
    body: snapshotBody()
  });
  assert.equal(snap.status, 200, snap.text);
  const prep = await callApi(env, "POST", "/api/scanner/prepare", {
    token: "prep-secret",
    body: makePrep()
  });
  assert.equal(prep.status, 200, prep.text);
  const proposalId = prep.json.proposalId;
  assert.ok(proposalId);
  const approved = await callApi(env, "POST", "/api/executor/approve", {
    session: connected,
    body: { proposalId }
  });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.status, "BROWSER_WALLET_APPROVAL_REQUIRED");
  const accountAfter = await getAccount(env, OPERATOR, connected);
  assert.equal(accountAfter.status, 200, accountAfter.text);
  const types = accountAfter.json.account.history.map((h) => h.type);
  assert.deepEqual(types, ["proposal_approved", "wallet_connected"]);
  assert.equal(accountAfter.json.account.history[0].details.proposalId, proposalId);
});
