// Discussion-thread tests (src/agents.js OperationsRoom + src/index.js
// GET /api/discussion) and the async-getAgentByName regression.
//
// The discussion thread lives in the OperationsRoom Durable Object:
// Monitor and Executor append short, data-grounded messages from real
// events only (snapshot ingest, proposal validation, approve/reject,
// tx submission, receipt verification, errors). There is no public
// POST endpoint — posting is server-side only. GET /api/discussion
// requires the operator action token and returns messages oldest-first, capped at
// 100 (FIFO).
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

test("discussion deps load (src/index.js + src/agents.js, agents SDK stubbed)", () => {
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
const TX_HASH = `0x${"d".repeat(64)}`;

function snapshotCandidate(overrides = {}) {
  return {
    id: "test-candidate", borrower: BORROWER, healthFactor: 0.98,
    debtUsd: 30000, collateralUsd: 32000, grossProfitUsd: 40, netProfitUsd: 8,
    sourceBlock: 999, debtAsset: DEBT_ASSET, debtSymbol: "USDC",
    collateralAsset: COLLATERAL_ASSET, collateralSymbol: "WETH",
    simulationStatus: "passed", updatedAt: new Date().toISOString(),
    ...overrides
  };
}

function snapshotBody({ cycleId = "cycle-1000", candidates = [snapshotCandidate()] } = {}) {
  return {
    chainId: 8453, cycleId, status: "connected",
    latestBlock: 1000, indexedBlock: 999, updatedAt: new Date().toISOString(),
    candidates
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

const operatorSessions = new WeakMap();
async function operatorSession(env) {
  if (!operatorSessions.has(env)) operatorSessions.set(env, await loginAs(env, operatorWallet));
  return operatorSessions.get(env);
}

async function getDiscussion(env) {
  const session = await operatorSession(env);
  const res = await callApi(env, "GET", "/api/discussion", { session });
  assert.equal(res.status, 200, res.text);
  return res.json.messages;
}

function assertMessageShape(message) {
  assert.deepEqual(Object.keys(message).sort(), ["agent", "createdAt", "cycleId", "id", "kind", "privilege", "text"]);
  assert.ok(["monitor", "executor", "manager", "user"].includes(message.agent), message.agent);
  assert.ok(["plan", "update", "assessment", "verification", "error", "note"].includes(message.kind), message.kind);
  assert.equal(typeof message.id, "string");
  assert.ok(message.id.length > 0);
  assert.equal(typeof message.text, "string");
  assert.ok(message.text.length > 0);
  assert.ok(message.cycleId === null || typeof message.cycleId === "string");
  assert.ok(!Number.isNaN(Date.parse(message.createdAt)), message.createdAt);
  // A user message is conversation, never a command: it is tagged
  // unprivileged at storage; agent messages are internal.
  assert.equal(message.privilege, message.agent === "user" ? "unprivileged" : "internal");
}

// --- Empty state / API shape ----------------------------------------------

test("GET /api/discussion returns { messages: [] } with no cycles yet (no seeded fakes)", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, operatorWallet);
  const res = await callApi(env, "GET", "/api/discussion", { session });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { messages: [] });
});

test("the legacy discussion URL does not allow arbitrary posting", needs, async () => {
  const { env } = await buildWorld();
  const res = await callApi(env, "POST", "/api/discussion", {
    body: { agent: "monitor", text: "hello" }
  });
  assert.equal(res.status, 404);
});

test("worker-room reads and prompts require a wallet session (any wallet may prompt)", needs, async () => {
  const { env } = await buildWorld();

  const publicRead = await callApi(env, "GET", "/api/discussion");
  assert.equal(publicRead.status, 401);
  // A bearer token is not a session.
  const wrongRead = await callApi(env, "GET", "/api/discussion", { token: "wrong-token" });
  assert.equal(wrongRead.status, 401);

  const denied = await callApi(env, "POST", "/api/discussion/message", {
    body: { message: "Review search coverage", agent: "executor" }
  });
  assert.equal(denied.status, 401);

  // Any logged-in wallet may prompt the workers; only operator
  // actions are operator-restricted.
  const session = await loginAs(env, makeTestWallet());
  // The workers answer with real AI thought: mock the model with a
  // grounded message (no numbers, so it passes the grounding check)
  // so both workers post.
  const inferenceCalls = [];
  env.AI = { run: async (model, input) => {
    inferenceCalls.push({ model, input });
    return { choices: [{ message: { content: "I reviewed the current snapshot and found nothing new to report." } }] };
  } };
  const accepted = await callApi(env, "POST", "/api/discussion/message", {
    session,
    body: { message: "Review search coverage", agent: "executor" }
  });

  assert.equal(accepted.status, 200, accepted.text);
  // The exchange runs in the background: the response returns the
  // user's message immediately (started: true) and the workers'
  // replies land in the thread — in the test harness the route awaits
  // the exchange inline (no ctx), so they are already there.
  assert.equal(accepted.json.started, true);
  assert.ok(Array.isArray(accepted.json.messages));
  assert.equal(accepted.json.messages.length, 1);
  assert.equal(accepted.json.messages[0].agent, "user");
  assert.equal(accepted.json.messages[0].kind, "note");
  assert.equal(accepted.json.messages[0].text, "Review search coverage");

  const messages = await getDiscussion(env);
  assert.equal(messages.length, 4);
  assert.deepEqual(
    messages.map((message) => message.agent),
    ["user", "monitor", "executor", "monitor"]
  );
  assert.equal(messages[1].kind, "assessment");
  assert.equal(messages[2].kind, "update");
  assert.equal(messages[3].kind, "assessment");
  assert.equal(inferenceCalls.length, 3, "Monitor, Executor, then Monitor follow-up all answered");
  assert.ok(inferenceCalls.every((call) => call.model === "@cf/zai-org/glm-4.7-flash"));
  assert.ok(inferenceCalls.every((call) => call.input.chat_template_kwargs?.enable_thinking === false));
  assert.ok(inferenceCalls.every((call) => call.input.max_tokens <= 256));
  assert.ok(inferenceCalls.every((call) => call.input.messages[0].content.includes("unknown does not mean read-only")));
  assert.ok(inferenceCalls.every((call) => call.input.messages[0].content.includes("Never recommend or direct any liquidation")));
});

test("Manager worker prompt reports monitor estimate statuses accurately", needs, async () => {
  const { env, monitor } = await buildWorld();

  monitor.state = {
    ...monitor.state,
    status: "connected",
    cycleId: "mixed-prompt-cycle",
    latestBlock: 1000,
    indexedBlock: 999,
    counters: { borrowersChecked: 4, simulationPassed: 1, simulationFailed: 1, eModeSkipped: 0 },
    candidates: [
      snapshotCandidate({ id: "passed", healthFactor: 0.98, netProfitUsd: 8, simulationStatus: "passed" }),
      snapshotCandidate({ id: "failed", healthFactor: 0.80, netProfitUsd: 999, simulationStatus: "failed" }),
      snapshotCandidate({ id: "watch", healthFactor: 1.08, netProfitUsd: 0, simulationStatus: "watch" }),
      snapshotCandidate({ id: "not-run", healthFactor: 0.90, netProfitUsd: 500, simulationStatus: "not_run" })
    ]
  };

  const session = await loginAs(env, makeTestWallet());
  // Mock the model with a grounded message using only the numbers in
  // this cycle's allow-list, so the Monitor's real AI answer posts.
  env.AI = { run: async () => ({ choices: [{ message: { content: "Screening found passed=1, failed=1, watchOnly=1, notEvaluated=1 with top estimated net profit 8 and lowest health factor 0.98." } }] }) };
  const result = await callApi(env, "POST", "/api/discussion/message", {
    session,
    body: { message: "Review current candidate quality" }
  });

  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.started, true);
  const messages = await getDiscussion(env);
  assert.equal(messages.length, 4);
  const monitorText = messages[1].text;
  assert.match(monitorText, /passed=1, failed=1, watchOnly=1, notEvaluated=1/);
  assert.match(monitorText, /top estimated net profit 8/);
  assert.match(monitorText, /lowest health factor 0.98/);
});

test("no Executor answer means no Monitor follow-up: the exchange stays bounded", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  // Monitor answers; the Executor call returns empty, so nothing is
  // posted for it — and with nothing to respond to, Monitor posts no
  // follow-up either.
  env.AI = {
    run: async (_model, input) => {
      const text = JSON.stringify(input?.messages || []);
      if (/MONITOR_PREVIOUS_CONTRIBUTION/.test(text)) {
        return { choices: [{ message: { content: "" } }] };
      }
      return { choices: [{ message: { content: "I reviewed the current snapshot and found nothing new to report." } }] };
    }
  };
  const result = await callApi(env, "POST", "/api/discussion/message", {
    session,
    body: { message: "Review search coverage" }
  });
  assert.equal(result.status, 200, result.text);
  const messages = await getDiscussion(env);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m) => m.agent), ["user", "monitor"]);
});

test("workers remember the thread: a follow-up prompt carries the earlier exchange", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  // Capture what the model is asked, per call: prompt 1 is three
  // calls (Monitor, Executor, Monitor follow-up), prompt 2 is three
  // more. The second prompt's Monitor call must contain the first
  // exchange.
  const seen = [];
  env.AI = {
    run: async (_model, input) => {
      seen.push(JSON.stringify(input?.messages || []));
      return { choices: [{ message: { content: "I reviewed the current snapshot and found nothing new to report." } }] };
    }
  };
  const first = await callApi(env, "POST", "/api/discussion/message", {
    session,
    body: { message: "Review search coverage" }
  });
  assert.equal(first.status, 200, first.text);
  const second = await callApi(env, "POST", "/api/discussion/message", {
    session,
    body: { message: "What about the borrowers you skipped?" }
  });
  assert.equal(second.status, 200, second.text);
  assert.equal(seen.length, 6);
  // Prompt 1's follow-up (call 3) answers the Executor's response.
  assert.match(seen[2], /EXECUTOR_PREVIOUS_CONTRIBUTION/);
  assert.match(seen[2], /found nothing new to report/);
  // The second prompt's Monitor call carries the earlier exchange.
  assert.match(seen[3], /Review search coverage/);
  assert.match(seen[3], /found nothing new to report/);
  assert.match(seen[3], /What about the borrowers you skipped/);
  // And the thread itself holds both exchanges (4 messages each).
  const messages = await getDiscussion(env);
  assert.equal(messages.length, 8);
  assert.deepEqual(
    messages.map((message) => message.agent),
    ["user", "monitor", "executor", "monitor", "user", "monitor", "executor", "monitor"]
  );
});

test("Manager tuning context reports monitor estimate statuses accurately", needs, async () => {
  const { env, monitor, manager } = await buildWorld();
  let tuningData = null;

  monitor.state = {
    ...monitor.state,
    status: "connected",
    cycleId: "mixed-tuning-cycle",
    latestBlock: 1000,
    indexedBlock: 999,
    counters: { borrowersChecked: 4, simulationPassed: 1, simulationFailed: 1, eModeSkipped: 0 },
    candidates: [
      snapshotCandidate({ id: "passed", simulationStatus: "passed" }),
      snapshotCandidate({ id: "failed", simulationStatus: "failed", netProfitUsd: 999 }),
      snapshotCandidate({ id: "watch", simulationStatus: "watch", healthFactor: 1.08 }),
      snapshotCandidate({ id: "not-run", simulationStatus: "not_run", netProfitUsd: 500 })
    ]
  };

  env.AI = {
    run: async (_model, request) => {
      const content = request.messages.find((item) => item.role === "user").content;
      tuningData = JSON.parse(content.slice(content.indexOf("{")));
      return JSON.stringify({ action: "none" });
    }
  };

  const result = await manager.decideTuning();
  assert.equal(result.decided, false);
  assert.equal(tuningData.monitorEstimatePassedCandidates, 1);
  assert.equal(tuningData.monitorEstimateFailedCandidates, 1);
  assert.equal(tuningData.nearLiquidationWatching, 1);
  assert.equal(tuningData.candidatesNotEvaluated, 1);
  assert.equal(tuningData.monitorGasEstimatePassCount, 1);
  assert.equal(tuningData.monitorGasEstimateFailCount, 1);
  assert.equal(Object.hasOwn(tuningData, "liquidatable"), false);
});

test("cross-origin worker-room prompt is rejected", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/discussion/message", {
    session,
    body: { message: "Review the scan" },
    headers: { origin: "https://attacker.example" }
  });
  assert.equal(res.status, 403);
});

test("Manager room has a separate persistent transcript", needs, async () => {
  const { env, room } = await buildWorld();

  const denied = await callApi(env, "GET", "/api/manager/messages");
  assert.equal(denied.status, 401);
  const wrong = await callApi(env, "GET", "/api/manager/messages", { token: "wrong-token" });
  assert.equal(wrong.status, 401);

  const session = await loginAs(env, makeTestWallet());
  const empty = await callApi(env, "GET", "/api/manager/messages", { session });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { messages: [] });

  await room.appendManagerMessage({
    speaker: "manager",
    kind: "task",
    text: "Scout, review borrower discovery coverage.",
    taskId: "task-1"
  });
  await room.appendManagerMessage({
    speaker: "monitor",
    kind: "report",
    text: "Discovery coverage review completed."
  });

  const result = await callApi(env, "GET", "/api/manager/messages", { session });
  assert.equal(result.status, 200);
  assert.equal(result.json.messages.length, 2);
  assert.equal(result.json.messages[0].speaker, "manager");
  assert.equal(result.json.messages[0].taskId, "task-1");
  assert.equal(result.json.messages[1].speaker, "monitor");
});

test("Manager room validates speakers and caps persisted history", needs, async () => {
  const { room } = await buildWorld();

  await assert.rejects(
    room.appendManagerMessage({ speaker: "unknown", text: "not allowed" }),
    /Invalid manager-room speaker/
  );

  for (let i = 0; i < 205; i++) {
    await room.appendManagerMessage({
      speaker: "manager",
      kind: "note",
      text: `Message ${i}`
    });
  }

  const result = await room.listManagerMessages();
  assert.equal(result.messages.length, 200);
  assert.equal(result.messages[0].text, "Message 5");
});

// --- Monitor ingest hook ---------------------------------------------------

test("ingestSnapshot with one candidate posts a full cycle exchange with the real numbers", needs, async () => {
  const { env } = await buildWorld();
  // Mock the model with a grounded message using only this cycle's
  // numbers, so the Monitor's real AI answer posts.
  env.AI = { run: async () => ({ choices: [{ message: { content: "I found 1 candidate passing the gas estimate with top estimated net profit 8 and lowest health factor 0.98 at block 1000." } }] }) };
  const res = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody() });
  assert.equal(res.status, 200, res.text);
  const messages = await getDiscussion(env);
  // One cycle's dialogue: Monitor assessment, Executor response,
  // Monitor follow-up, Manager coordination.
  assert.equal(messages.length, 4);
  assert.deepEqual(messages.map((m) => m.agent), ["monitor", "executor", "monitor", "manager"]);
  assert.deepEqual(messages.map((m) => m.kind), ["assessment", "update", "assessment", "note"]);
  const [message] = messages;
  assertMessageShape(message);
  assert.equal(message.agent, "monitor");
  assert.equal(message.kind, "assessment");
  assert.equal(message.cycleId, "cycle-1000");
  // The cycle ID rides as message metadata, not in the text (the AI is
  // told not to include cycle IDs).
  assert.doesNotMatch(message.text, /cycle-1000/);
  assert.match(message.text, /1 candidate passing/);
  assert.match(message.text, /top estimated net profit 8/);
  assert.match(message.text, /lowest health factor 0.98/);
});

test("ingestSnapshot with no AI binding posts no discussion message — no template is ever posted as a worker", needs, async () => {
  const { env } = await buildWorld();
  // env.AI is deliberately left unset: the thread stays quiet.
  const res = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody() });
  assert.equal(res.status, 200, res.text);
  const messages = await getDiscussion(env);
  assert.equal(messages.length, 0);
});

test("ingestSnapshot reports discussionScheduled only for a new cycle", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => ({ choices: [{ message: { content: "I found 1 candidate passing the gas estimate." } }] }) };
  const first = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody() });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.discussionScheduled, true);
  const again = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody() });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.discussionScheduled, false);
  // Exactly one cycle's exchange (4 messages) across both ingests.
  const messages = await getDiscussion(env);
  assert.equal(messages.length, 4);
});

test("Monitor discussion separates passed, failed, watch-only, and unevaluated candidates", needs, async () => {
  const { env, monitor, room } = await buildWorld();
  // Mock the model with a grounded message using only this cycle's
  // numbers, so the Monitor's real AI answer posts.
  env.AI = { run: async () => ({ choices: [{ message: { content: "Screening found passed=1, failed=1, watchOnly=1, notEvaluated=1 with top estimated net profit 8 and lowest health factor 0.98." } }] }) };

  const candidates = [
    snapshotCandidate({ id: "passed", healthFactor: 0.98, netProfitUsd: 8, simulationStatus: "passed" }),
    snapshotCandidate({ id: "failed", healthFactor: 0.80, netProfitUsd: 999, simulationStatus: "failed" }),
    snapshotCandidate({ id: "watch", healthFactor: 1.08, netProfitUsd: 0, simulationStatus: "watch" }),
    snapshotCandidate({ id: "not-run", healthFactor: 0.90, netProfitUsd: 500, simulationStatus: "not_run" })
  ];

  await monitor.postCycleDiscussion({
    ...snapshotBody({ cycleId: "mixed-status-cycle", candidates }),
    counters: { borrowersChecked: 4, simulationPassed: 1, simulationFailed: 1, eModeSkipped: 0 }
  });

  const { messages } = await room.listDiscussion();
  assert.equal(messages.length, 4);
  assert.deepEqual(messages.map((m) => m.agent), ["monitor", "executor", "monitor", "manager"]);
  const text = messages[0].text;

  assert.match(text, /passed=1, failed=1, watchOnly=1, notEvaluated=1/);
  assert.match(text, /top estimated net profit 8/);
  assert.match(text, /lowest health factor 0.98/);
  assert.doesNotMatch(text, /\$999\.00|\$500\.00/);
  assert.doesNotMatch(text, /0\.80|0\.90/);
});

test("ingestSnapshot with zero candidates posts a factual zero-candidate note, not invented content", needs, async () => {
  const { env } = await buildWorld();
  // Mock the model with a grounded zero-candidate message.
  env.AI = { run: async () => ({ choices: [{ message: { content: "No candidates passed the monitor-stage gas estimate with passed=0 at block 1000." } }] }) };
  const res = await callApi(env, "POST", "/api/scanner/snapshot", {
    token: "mon-secret", body: snapshotBody({ candidates: [] })
  });
  assert.equal(res.status, 200, res.text);
  const messages = await getDiscussion(env);
  assert.equal(messages.length, 4);
  assert.deepEqual(messages.map((m) => m.agent), ["monitor", "executor", "monitor", "manager"]);
  assert.equal(messages[0].agent, "monitor");
  assert.equal(messages[0].kind, "assessment");
  assert.equal(messages[0].cycleId, "cycle-1000");
  assert.match(messages[0].text, /No candidates passed the monitor-stage gas estimate/);
  assert.match(messages[0].text, /passed=0/);
  assert.doesNotMatch(messages[0].text, /\$\d/); // no profit figure invented
  assert.doesNotMatch(messages[0].text, /health factor [\d.]+ \(/);
});

test("discussion persists across calls, oldest-first, across cycles", needs, async () => {
  const { env } = await buildWorld();
  // Mock the model: answer each cycle with that cycle's top net
  // profit, read from the context it is given.
  env.AI = { run: async (_model, request) => {
    const content = request.messages.find((item) => item.role === "user").content;
    const top = content.includes("topEstimatedNetProfitUsd: 15") ? "15" : "8";
    return { choices: [{ message: { content: `I found 1 candidate passing the gas estimate with top estimated net profit ${top} at block 1000.` } }] };
  } };
  await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody({ cycleId: "cycle-1000" }) });
  await callApi(env, "POST", "/api/scanner/snapshot", {
    token: "mon-secret",
    body: snapshotBody({ cycleId: "cycle-1001", candidates: [snapshotCandidate({ id: "cand-2", healthFactor: 0.9, netProfitUsd: 15 })] })
  });
  const messages = await getDiscussion(env);
  assert.equal(messages.length, 8);
  assert.deepEqual(messages.slice(0, 4).map((m) => m.cycleId), ["cycle-1000", "cycle-1000", "cycle-1000", "cycle-1000"]);
  assert.deepEqual(messages.slice(4).map((m) => m.cycleId), ["cycle-1001", "cycle-1001", "cycle-1001", "cycle-1001"]);
  assert.equal(messages[0].cycleId, "cycle-1000");
  assert.equal(messages[4].cycleId, "cycle-1001");
  assert.match(messages[4].text, /top estimated net profit 15/);
  assert.match(messages[0].text, /top estimated net profit 8/);
  // A later read returns the same thread (persistence, not a fresh view).
  const again = await getDiscussion(env);
  assert.deepEqual(again, messages);
});

// --- Cap + validation (OperationsRoom methods directly) ---------------------

test("message cap is 100 FIFO: the oldest messages are dropped", needs, async () => {
  const { room } = await buildWorld();
  for (let i = 0; i < 105; i++) {
    await room.postDiscussionMessage({ agent: "monitor", kind: "note", text: `message ${i}`, cycleId: null });
  }
  const { messages } = await room.listDiscussion();
  assert.equal(messages.length, 100);
  assert.equal(messages[0].text, "message 5");
  assert.equal(messages[99].text, "message 104");
  assert.ok(messages.every((m) => m.text !== "message 0"));
});

test("postDiscussionMessage validates agent, kind and text", needs, async () => {
  const { room } = await buildWorld();
  await assert.rejects(() => room.postDiscussionMessage({ agent: "intruder", kind: "note", text: "x" }), /Discussion agent must be/);
  await assert.rejects(() => room.postDiscussionMessage({ agent: "monitor", kind: "chat", text: "x" }), /Discussion kind must be/);
  await assert.rejects(() => room.postDiscussionMessage({ agent: "monitor", kind: "note", text: "   " }), /text is required/);
  const ok = await room.postDiscussionMessage({ agent: "manager", kind: "note", text: "Framing note.", cycleId: "cycle-1" });
  assert.equal(ok.agent, "manager");
  assert.equal(ok.cycleId, "cycle-1");
});

test("a room whose stored state predates the discussion field reads [] and then posts fine", needs, async () => {
  const { room } = await buildWorld();
  room.state = { agent: "operations-room", nextSequence: 1, events: [] }; // legacy: no `discussion`
  assert.deepEqual(await room.listDiscussion(), { messages: [] });
  await room.postDiscussionMessage({ agent: "executor", kind: "note", text: "First message on legacy state." });
  const { messages } = await room.listDiscussion();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, "First message on legacy state.");
});

// --- Executor hooks ---------------------------------------------------------

async function ingestAndPrepare(env, prepOverrides = {}) {
  const snap = await callApi(env, "POST", "/api/scanner/snapshot", { token: "mon-secret", body: snapshotBody() });
  assert.equal(snap.status, 200, snap.text);
  const prep = await callApi(env, "POST", "/api/scanner/prepare", { token: "prep-secret", body: makePrep(prepOverrides) });
  return prep;
}

// --- Executor event threads ------------------------------------------------
//
// Mock Workers AI for the Executor event tests below: answer each call
// with a grounded message chosen from the context it is given, so the
// thread shows real AI thought. Monitor cycle contexts get the cycle
// message; Executor event contexts get the event message matching
// their facts. Every number in a message is in that call's allow-list
// (the grounding check rejects anything else), and opaque IDs /
// transaction hashes are never in a message — they live in the ops
// log and the proposal record instead.
function mockEventAi() {
  return { run: async (_model, request) => {
    const content = request.messages.find((item) => item.role === "user").content;
    if (content.includes("Cycle facts")) {
      return { choices: [{ message: { content: "I found 1 candidate passing the gas estimate with top estimated net profit 8 and lowest health factor 0.98 at block 1000." } }] };
    }
    if (content.includes("failed validation")) {
      return { choices: [{ message: { content: "Preparation failed validation: fee_breakdown_missing. No proposal created." } }] };
    }
    if (content.includes("passed all policy checks")) {
      return { choices: [{ message: { content: "Validated proposal with gross profit 45 and net profit 12 and aggregate fee 0.00008 ETH. Awaiting operator approval." } }] };
    }
    if (content.includes("operator approved a proposal")) {
      return { choices: [{ message: { content: "Approved proposal with gross profit 45 and net profit 12; transaction returned for wallet signature." } }] };
    }
    if (content.includes("operator rejected a pending execution proposal")) {
      return { choices: [{ message: { content: "Rejected proposal with gross profit 45 and net profit 12." } }] };
    }
    if (content.includes("transaction was submitted")) {
      return { choices: [{ message: { content: "Submitted transaction for a validated proposal; awaiting receipt verification." } }] };
    }
    if (content.includes("receipt verification confirmed a SnipeExecuted")) {
      return { choices: [{ message: { content: "Verified proposal: SnipeExecuted confirmed on-chain; net profit 5000 debt-token units." } }] };
    }
    if (content.includes("receipt verification failed")) {
      return { choices: [{ message: { content: "Verification failed: receipt_status_not_success." } }] };
    }
    return { choices: [{ message: { content: "I reviewed the current state and found nothing new to report." } }] };
  } };
}

test("createProposalFromPreparation posts an Executor assessment with gross/net/fee on success", needs, async () => {
  const { env } = await buildWorld();
  env.AI = mockEventAi();
  const prep = await ingestAndPrepare(env);
  assert.equal(prep.status, 200, prep.text);
  assert.equal(prep.json.status, "awaiting_approval");
  const messages = await getDiscussion(env);
  // One cycle exchange (4 messages) + the Executor's proposal assessment.
  assert.equal(messages.length, 5);
  assert.deepEqual(messages.slice(0, 4).map((m) => m.agent), ["monitor", "executor", "monitor", "manager"]);
  const [monitorMsg, , , , executorMsg] = messages;
  assert.equal(monitorMsg.agent, "monitor");
  assert.equal(executorMsg.agent, "executor");
  assert.equal(executorMsg.kind, "assessment");
  assert.equal(executorMsg.cycleId, "cycle-1000");
  assert.match(executorMsg.text, /Validated proposal/);
  assert.match(executorMsg.text, /gross profit 45/); // gross from the real prep
  assert.match(executorMsg.text, /net profit 12/); // net from the real prep
  assert.match(executorMsg.text, /0\.00008 ETH/); // aggregate fee from the real prep
});

test("a rejected preparation posts an Executor assessment with the real reasons and creates no proposal", needs, async () => {
  const { env } = await buildWorld();
  env.AI = mockEventAi();
  const prep = await ingestAndPrepare(env, { feeEth: undefined, flashloanAmount: undefined, idempotencyKey: "" });
  assert.equal(prep.status, 422, prep.text);
  assert.equal(prep.json.status, "rejected");
  const messages = await getDiscussion(env);
  // One cycle exchange (4 messages) + the Executor's rejection assessment.
  assert.equal(messages.length, 5);
  const executorMsg = messages[4];
  assert.equal(executorMsg.agent, "executor");
  assert.equal(executorMsg.kind, "assessment");
  assert.match(executorMsg.text, /failed validation/);
  assert.match(executorMsg.text, /fee_breakdown_missing/);
  assert.match(executorMsg.text, /No proposal created/);
});

test("approveProposal posts the decision; rejectProposal posts the decision", needs, async () => {
  const { env } = await buildWorld();
  env.AI = mockEventAi();
  const prep = await ingestAndPrepare(env);
  const proposalId = prep.json.proposalId;
  const session = await operatorSession(env);
  const approve = await callApi(env, "POST", "/api/executor/approve", {
    session,
    body: { proposalId }
  });
  assert.equal(approve.status, 200, approve.text);
  let messages = await getDiscussion(env);
  const approval = messages[messages.length - 1];
  assert.equal(approval.agent, "executor");
  assert.equal(approval.kind, "update");
  assert.match(approval.text, /Approved proposal/);
  assert.match(approval.text, /wallet signature/);

  // A second proposal in a new cycle, rejected by the operator.
  const { env: env2 } = await buildWorld();
  env2.AI = mockEventAi();
  const prep2 = await ingestAndPrepare(env2, { idempotencyKey: "prep-key-2" });
  const session2 = await operatorSession(env2);
  const reject = await callApi(env2, "POST", "/api/executor/reject", { session: session2, body: { proposalId: prep2.json.proposalId } });
  assert.equal(reject.status, 200, reject.text);
  messages = await getDiscussion(env2);
  const rejection = messages[messages.length - 1];
  assert.equal(rejection.agent, "executor");
  assert.equal(rejection.kind, "update");
  assert.match(rejection.text, /Rejected proposal/);
});

// --- Verification hooks ------------------------------------------------------

function word(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}

function topicAddress(address) {
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

function makeReceiptAndTx({ status = 1, logs = null } = {}) {
  const receipt = {
    status,
    to: SNIPER,
    from: OPERATOR.toLowerCase(),
    gasUsed: "200000",
    effectiveGasPrice: "100000000",
    blockNumber: "0x3bd238",
    logs: logs ?? [{
      address: SNIPER,
      topics: [Risk.SNIPE_EXECUTED_TOPIC0, topicAddress(BORROWER), topicAddress(DEBT_ASSET), topicAddress(COLLATERAL_ASSET)],
      data: `0x${["1000000", "500", "2000000", "2000000", "5000"].map(word).join("")}`
    }]
  };
  const tx = { from: OPERATOR.toLowerCase(), to: SNIPER, input: TX_DATA, hash: TX_HASH };
  return { receipt, tx };
}

function mockRpc({ receipt = null, tx = null } = {}) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    let result = null;
    if (body.method === "eth_getTransactionReceipt") result = receipt;
    else if (body.method === "eth_getTransactionByHash") result = tx;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  return () => { globalThis.fetch = realFetch; };
}

async function submittedProposalWorld() {
  const { env } = await buildWorld();
  env.AI = mockEventAi();
  const prep = await ingestAndPrepare(env);
  const proposalId = prep.json.proposalId;
  const session = await operatorSession(env);
  const approve = await callApi(env, "POST", "/api/executor/approve", {
    session,
    body: { proposalId }
  });
  assert.equal(approve.status, 200, approve.text);
  const submit = await callApi(env, "POST", "/api/executor/submit-tx", { session, body: { proposalId, txHash: TX_HASH } });
  assert.equal(submit.status, 200, submit.text);
  env.BASE_RPC_URL = "https://rpc.example";
  return { env, proposalId, session };
}

test("submit-tx posts an Executor update; a pending verify posts nothing new", needs, async () => {
  const { env, proposalId, session } = await submittedProposalWorld();
  let messages = await getDiscussion(env);
  const submission = messages[messages.length - 1];
  assert.equal(submission.agent, "executor");
  assert.equal(submission.kind, "update");
  assert.match(submission.text, /Submitted transaction/);
  // The transaction hash is never in a discussion message (the AI is
  // told not to include it) — it lives in the ops log and the
  // proposal record instead.

  const before = messages.length;
  const restore = mockRpc({ receipt: null, tx: null });
  try {
    const verify = await callApi(env, "POST", "/api/executor/verify", { session, body: { proposalId } });
    assert.equal(verify.status, 200, verify.text);
    assert.equal(verify.json.status, "pending");
  } finally { restore(); }
  messages = await getDiscussion(env);
  assert.equal(messages.length, before); // pending is not an outcome — no message
});

test("verifyReceipt success posts a verification message with the real SnipeExecuted profit (debt units, not USD)", needs, async () => {
  const { env, proposalId, session } = await submittedProposalWorld();
  const { receipt, tx } = makeReceiptAndTx();
  const restore = mockRpc({ receipt, tx });
  try {
    const verify = await callApi(env, "POST", "/api/executor/verify", { session, body: { proposalId } });
    assert.equal(verify.status, 200, verify.text);
    assert.equal(verify.json.status, "VERIFIED_SUCCESS");
  } finally { restore(); }
  const messages = await getDiscussion(env);
  const verification = messages[messages.length - 1];
  assert.equal(verification.agent, "executor");
  assert.equal(verification.kind, "verification");
  assert.match(verification.text, /Verified proposal/);
  assert.match(verification.text, /SnipeExecuted confirmed/);
  assert.match(verification.text, /5000 debt-token units/);
  assert.doesNotMatch(verification.text, /\$\d+\.\d\d/); // no invented USD profit
});

test("verifyReceipt failure posts a verification message with the real reasons", needs, async () => {
  const { env, proposalId, session } = await submittedProposalWorld();
  const { receipt, tx } = makeReceiptAndTx({ status: 0 });
  const restore = mockRpc({ receipt, tx });
  try {
    const verify = await callApi(env, "POST", "/api/executor/verify", { session, body: { proposalId } });
    assert.equal(verify.status, 200, verify.text);
    assert.equal(verify.json.status, "VERIFIED_FAILED");
  } finally { restore(); }
  const messages = await getDiscussion(env);
  const verification = messages[messages.length - 1];
  assert.equal(verification.kind, "verification");
  assert.match(verification.text, /Verification failed/);
  assert.match(verification.text, /receipt_status_not_success/);
});

// --- Error hooks --------------------------------------------------------------

test("a Monitor refresh failure posts a Monitor error message from the real error", needs, async () => {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { OperationsRoom: {} };
  const env = { ...bindings, MONITOR_ADAPTER_URL: "http://127.0.0.1:9/snapshot" };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = structuredClone(monitor.initialState);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("adapter unreachable"); };
  try {
    await assert.rejects(() => monitor.refresh(), /adapter unreachable/);
  } finally { globalThis.fetch = realFetch; }
  const { messages } = await room.listDiscussion();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].agent, "monitor");
  assert.equal(messages[0].kind, "error");
  assert.match(messages[0].text, /Monitor refresh failed \(1 in a row\): adapter unreachable/);
});

test("a discussion write failure never breaks the flow that produced it", needs, async () => {
  // No OperationsRoom registered at all: getAgentByName throws in the
  // stub, recordDiscussion must swallow it and ingest must still succeed.
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const env = {};
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = structuredClone(monitor.initialState);
  const state = await monitor.ingestSnapshot(snapshotBody());
  assert.equal(state.status, "connected");
  assert.equal(state.cycleId, "cycle-1000");
});
