// Wallet-access tests: the whole access model at route level, plus a
// source-text sweep proving the token popup is gone all the way.
//
// The model (owner direction 2026-11-29):
//   - Nobody uses the desk without logging in: logged-out requests for
//     desk data or actions are refused (401), and the UI shows only
//     the login screen + entry banner until a session exists.
//   - The operator wallet (OPERATOR_ADDRESS) is the ONLY execution
//     authority; every operator action enforces that server-side.
//     Other logged-in wallets can view, prompt, and use their own
//     account, but are refused (403) on every operator action.
//   - No operator token, no typed phrase, anywhere: the verified
//     operator wallet + explicit click + wallet signature is the
//     authorization. Scanner machine tokens are unchanged.
//   - Entry gate: a session is created only with Terms + Privacy
//     acceptance (fresh flags, or acceptance already on record).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFile } from "node:fs/promises";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders, signMessage } from "./test-wallet.mjs";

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

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";
const BORROWER = "0x0000000000000000000000000000000000000001";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;

async function buildWorld({ live = "true" } = {}) {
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

function snapshotBody() {
  return {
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
}

function makePrep() {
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
    }
  };
}

async function prepareProposal(env) {
  const snap = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody() });
  assert.equal(snap.status, 200, snap.text);
  const prep = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep() });
  assert.equal(prep.status, 200, prep.text);
  return prep.json.proposalId;
}

// --- The token popup is gone all the way (source-text sweep) -----------

test("no token prompt exists in the UI: source-text sweep of public/app.js + index.html", async () => {
  const appJs = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const css = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  const privacy = await readFile(new URL("../public/privacy.html", import.meta.url), "utf8");
  // The popup itself, the token plumbing, and both phrases: none of
  // these strings may appear in any user-facing file.
  for (const forbidden of [
    "OPERATOR_ACTION_TOKEN", "operatorActionToken", "Operator action token",
    "Operator authorization cancelled", "EXECUTE ONE BASE LIQUIDATION",
    "ENABLE AUTO EXECUTION", "confirmationPhrase", "APPROVE_PHRASE", "AUTO_PHRASE",
    "window.prompt", "Bearer ${operatorActionToken}", "Authorization"
  ]) {
    assert.equal(appJs.includes(forbidden), false, `public/app.js still contains: ${forbidden}`);
    assert.equal(html.includes(forbidden), false, `public/index.html still contains: ${forbidden}`);
  }
  for (const forbiddenId of ["autoPhrase", "autoWindowPhrase", "approvalPhrase"]) {
    assert.equal(html.includes(forbiddenId), false, `public/index.html still has field #${forbiddenId}`);
  }
  // The wallet-login flow must be wired: session headers on every desk
  // call, challenge sign-in, and the entry banner with both checkboxes.
  for (const required of ["x-wallet-address", "x-wallet-session", "sessionHeaders()", "personal_sign", "/api/operations/wallet/verify", "onSessionExpired"]) {
    assert.ok(appJs.includes(required), `public/app.js is missing: ${required}`);
  }
  for (const required of ["loginScreen", "loginEntryBanner", "loginTermsCheck", "loginPrivacyCheck", "loginSignInButton", "loginConnectButton", "Enter at your own risk", "/terms.html", "/privacy.html"]) {
    assert.ok(html.includes(required), `public/index.html is missing: ${required}`);
  }
  // The desk is hidden until login (CSS), and the disclosure wording is
  // the plain, direct text the owner asked for.
  assert.ok(css.includes("body.logged-out .deck"), "styles.css must hide the desk until login");
  assert.ok(html.includes("you can lose some or all of the funds you commit"), "disclosure must say funds can be lost");
  assert.ok(html.includes("no returns are guaranteed"), "disclosure must say no returns are guaranteed");
  assert.ok(html.includes("You are responsible for your own decisions and your own funds"), "disclosure must put responsibility on the user");
  assert.ok(privacy.includes("Privacy Policy"), "public/privacy.html must exist with real content");
  assert.ok(privacy.includes("never asks for, stores, or transmits your private keys"), "privacy page must state keys are never collected");
});

// --- Mobile wallet connect (Android/iOS) --------------------------------

test("mobile wallet connect: WalletConnect fallback + wallet-app deep links", async () => {
  const appJs = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  // One provider abstraction: every wallet call goes through
  // getProvider() so mobile (WalletConnect) and desktop (injected)
  // share a code path. No direct window.ethereum.request remains.
  assert.ok(appJs.includes("function getProvider()"), "public/app.js must define getProvider()");
  assert.equal(appJs.includes("window.ethereum.request"), false, "public/app.js must not call window.ethereum.request directly");
  // Connect falls back to WalletConnect when there is no injected wallet.
  assert.ok(appJs.includes("connectWalletConnect"), "public/app.js must have a WalletConnect connect path");
  assert.ok(appJs.includes("EthereumProvider.init"), "public/app.js must init the WalletConnect EthereumProvider");
  assert.ok(appJs.includes("showQrModal: true"), "WalletConnect must show the wallet modal (deep-link on Android, QR on desktop)");
  // The Connect button must not be disabled for lack of an injected
  // wallet — on a phone it opens WalletConnect instead.
  assert.ok(appJs.includes("connectBtn.disabled = loginState.signing;"), "the Connect button must not be disabled when there is no injected wallet");
  // Wallet-app deep links on the login screen, shown when there is no
  // injected wallet, so a phone user can open the site inside their
  // wallet app's browser.
  for (const required of ["loginMobileLinks", "metamask.app.link/dapp/flashloan.click", "go.cb-w.com/dapp"]) {
    assert.ok(html.includes(required), `public/index.html is missing: ${required}`);
  }
});

// --- Logged-out: nothing but the login screen ---------------------------

test("logged-out requests for desk data and actions are refused (401)", needs, async () => {
  const { env } = await buildWorld();
  for (const path of [
    "/api/status", "/api/strategies", "/api/strategies/history",
    "/api/strategies/performance", "/api/strategies/opportunities",
    "/api/strategies/positions", "/api/schedule", "/api/discussion",
    "/api/manager/messages", "/api/thread-memory", "/api/director",
    "/api/monitor/live-reads", "/api/monitor/tuning",
    "/api/operations/events", "/api/executor/auto-key-status",
    "/api/executor/auto-window", "/api/mcp/credentials"
  ]) {
    const res = await callApi(env, "GET", path);
    assert.equal(res.status, 401, path);
    assert.match(res.json.error, /Wallet login required/);
  }
  for (const [path, body] of [
    ["/api/executor/approve", { proposalId: "x" }],
    ["/api/executor/reject", { proposalId: "x" }],
    ["/api/executor/mode", { mode: "auto" }],
    ["/api/executor/auto-window", { durationMs: 3600000 }],
    ["/api/executor/auto-window/cancel", {}],
    ["/api/executor/auto-key", { key: `0x${"a".repeat(64)}` }],
    ["/api/manager/tuning/reset", {}],
    ["/api/chat", { message: "hi" }],
    ["/api/scanner/scan", {}]
  ]) {
    const res = await callApi(env, "POST", path, { body });
    assert.equal(res.status, 401, path);
  }
  const retiredDiscussion = await callApi(env, "POST", "/api/discussion/message", { body: { message: "hi" } });
  assert.equal(retiredDiscussion.status, 404);
  // A bearer token is not a login: the old token buys nothing.
  const bearer = await callApi(env, "GET", "/api/status", { token: "op-secret" });
  assert.equal(bearer.status, 401);
});

// --- Non-operator wallet: view + own account, never operator actions ---

test("a non-operator wallet can log in, view, and use its own account but is refused on every operator action", needs, async () => {
  const { env } = await buildWorld();
  const other = makeTestWallet();
  const session = await loginAs(env, other);
  // View: desk reads work.
  assert.equal((await callApi(env, "GET", "/api/status", { session })).status, 200);
  assert.equal((await callApi(env, "GET", "/api/discussion", { session })).status, 200);
  assert.equal((await callApi(env, "GET", "/api/strategies/history", { session })).status, 200);
  // Use: the Manager is the only user-facing chat destination.
  assert.equal((await callApi(env, "POST", "/api/chat", { session, body: { message: "what is the current status?" } })).status, 200);
  assert.equal((await callApi(env, "POST", "/api/discussion/message", { session, body: { message: "Review coverage" } })).status, 404);
  // Each signed-in wallet can create and revoke its own read-only MCP token.
  const mcpStatus = await callApi(env, "GET", "/api/mcp/credentials", { session });
  assert.equal(mcpStatus.status, 200, mcpStatus.text);
  const mcpCreated = await callApi(env, "POST", "/api/mcp/credentials", { session, body: { label: "My external model" } });
  assert.equal(mcpCreated.status, 200, mcpCreated.text);
  assert.match(mcpCreated.json.token, /^flmcp_/);
  const mcpRevoked = await callApi(env, "POST", "/api/mcp/credentials/revoke", { session, body: {} });
  assert.equal(mcpRevoked.status, 200, mcpRevoked.text);
  // Own account: readable, and another wallet's account is not.
  const mine = await callApi(env, "GET", `/api/account?address=${other.address}`, { session });
  assert.equal(mine.status, 200);
  const operatorSession = await loginAs(env, operatorWallet);
  const theirs = await callApi(env, "GET", `/api/account?address=${OPERATOR}`, { session });
  assert.equal(theirs.status, 403);
  // Operator actions: refused in code, every one.
  const proposalId = await prepareProposal(env);
  for (const [path, body] of [
    ["/api/executor/approve", { proposalId }],
    ["/api/executor/reject", { proposalId }],
    ["/api/executor/mode", { mode: "auto" }],
    ["/api/executor/auto-window", { durationMs: 3600000 }],
    ["/api/executor/auto-window/cancel", {}],
    ["/api/executor/auto-key", { key: `0x${"a".repeat(64)}` }],
    ["/api/executor/auto-key/remove", {}],
    ["/api/manager/tuning/reset", {}],
    ["/api/strategies/dex_arbitrage/pause", { reason: "test" }],
    ["/api/strategies/dex_arbitrage/resume", {}]
  ]) {
    const res = await callApi(env, "POST", path, { session, body });
    assert.equal(res.status, 403, path);
    assert.match(res.json.error, /operator wallet required/);
  }
  // The operator can still approve that same proposal afterwards.
  const approve = await callApi(env, "POST", "/api/executor/approve", { session: operatorSession, body: { proposalId } });
  assert.equal(approve.status, 200, approve.text);
});

// --- Operator wallet: everything works with wallet-only auth ------------

test("operator wallet: approve, mode, and timed windows work with wallet-only auth (no token, no phrase)", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, operatorWallet);
  const proposalId = await prepareProposal(env);
  // Approve: no token header, no phrase in the body — the session's
  // operator wallet + the click is the authorization, and the exact
  // transaction comes back for the wallet to sign.
  const approve = await callApi(env, "POST", "/api/executor/approve", { session, body: { proposalId } });
  assert.equal(approve.status, 200, approve.text);
  assert.equal(approve.json.status, "BROWSER_WALLET_APPROVAL_REQUIRED");
  assert.equal(approve.json.transaction.to.toLowerCase(), SNIPER.toLowerCase());
  assert.equal(approve.json.transaction.chainId, 8453);
  // Mode: auto on, then back to manual — click only.
  const auto = await callApi(env, "POST", "/api/executor/mode", { session, body: { mode: "auto" } });
  assert.equal(auto.status, 200, auto.text);
  assert.equal(auto.json.mode, "auto");
  // Timed window: 1h start + cancel, click only, no phrase.
  const started = await callApi(env, "POST", "/api/executor/auto-window", { session, body: { durationMs: 3600000 } });
  assert.equal(started.status, 200, started.text);
  assert.equal(started.json.active, true);
  assert.equal(started.json.window.durationMs, 3600000);
  const cancelled = await callApi(env, "POST", "/api/executor/auto-window/cancel", { session, body: {} });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json.active, false);
  // 4h window: same path, longer duration.
  const four = await callApi(env, "POST", "/api/executor/auto-window", { session, body: { durationMs: 14400000 } });
  assert.equal(four.status, 200, four.text);
  assert.equal(four.json.window.durationMs, 14400000);
  await callApi(env, "POST", "/api/executor/auto-window/cancel", { session, body: {} });
  const manual = await callApi(env, "POST", "/api/executor/mode", { session, body: { mode: "manual" } });
  assert.equal(manual.status, 200, manual.text);
  assert.equal(manual.json.mode, "manual");
});

// --- Entry gate: login blocked until both boxes are checked -------------

test("entry gate: login is refused without both acceptances, recorded per account, and not asked again", needs, async () => {
  const { env } = await buildWorld();
  const wallet = makeTestWallet();
  // Fresh wallet, no acceptance on record.
  const pre = await callApi(env, "GET", `/api/operations/wallet/acceptance?address=${wallet.address}`);
  assert.equal(pre.status, 200);
  assert.equal(pre.json.accepted, false);
  // Sign the challenge but send no acceptance flags: the server refuses.
  const challengeRes = await callApi(env, "POST", "/api/operations/wallet", {
    body: { account: wallet.address, chainId: "8453", isBase: true }
  });
  assert.equal(challengeRes.status, 200, challengeRes.text);
  const message = challengeRes.json.challenge.message;
  const signature = signMessage(wallet, message);
  const refused = await callApi(env, "POST", "/api/operations/wallet/verify", {
    body: { address: wallet.address, message, signature, termsAccepted: false, privacyAccepted: false }
  });
  assert.equal(refused.status, 403);
  assert.match(refused.json.error, /terms_privacy_acceptance_required/);
  // One box only is still refused. (The challenge is single-use, so
  // a fresh challenge is issued for this second attempt.)
  const challengeRes2 = await callApi(env, "POST", "/api/operations/wallet", {
    body: { account: wallet.address, chainId: "8453", isBase: true }
  });
  assert.equal(challengeRes2.status, 200, challengeRes2.text);
  const message2 = challengeRes2.json.challenge.message;
  const signature2 = signMessage(wallet, message2);
  const half = await callApi(env, "POST", "/api/operations/wallet/verify", {
    body: { address: wallet.address, message: message2, signature: signature2, termsAccepted: true, privacyAccepted: false }
  });
  assert.equal(half.status, 403);
  // Both boxes checked: the session is issued and acceptance is recorded.
  const session = await loginAs(env, wallet, { termsAccepted: true, privacyAccepted: true });
  assert.ok(session.sessionToken);
  const post = await callApi(env, "GET", `/api/operations/wallet/acceptance?address=${wallet.address}`);
  assert.equal(post.json.accepted, true);
  assert.equal(post.json.termsAccepted, true);
  assert.equal(post.json.privacyAccepted, true);
  // Returning user: a fresh login with NO flags succeeds — acceptance
  // is on record, so the banner is not shown again.
  const returning = await loginAs(env, wallet, { termsAccepted: false, privacyAccepted: false });
  assert.ok(returning.sessionToken);
  // Acceptance is per wallet: a different wallet is still unaccepted.
  const stranger = await callApi(env, "GET", `/api/operations/wallet/acceptance?address=${makeTestWallet().address}`);
  assert.equal(stranger.json.accepted, false);
});

test("wallet-access deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});
