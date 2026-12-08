// Persistent task lifecycle tests (Phase 2).
//
// Covers: the task domain (creation, transitions, terminal states),
// the OperationsRoom task store, Monitor.analyzeLiquidations,
// Executor.validateCandidates, the Manager chat wiring (assignment
// creates a persistent task that completes with a report), and the
// /api/manager/tasks routes (read, operator create, operator cancel).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
import {
  TASK_STATUSES,
  applyTaskUpdate,
  assigneeForTaskType,
  createTaskRecord,
  isTerminalStatus
} from "../src/domain/tasks.js";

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

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;
const NOW = Date.now();

async function buildWorld() {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: "true",
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: "5",
    PROPOSAL_TTL_MS: "180000",
    SCANNER_PREP_TOKEN: "test-scanner-prep-token",
    MONITOR_ADAPTER_TOKEN: "test-monitor-adapter-token",
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
    AI: {
      run: async () => ({ choices: [{ message: { content: "Noted — here is what I found." } }] })
    }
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

function aaveProposal(overrides = {}) {
  return {
    id: "prop-aave-1",
    strategyId: "aave_liquidation",
    candidateId: "test-candidate",
    borrower: "0x0000000000000000000000000000000000000001",
    cycleId: "cycle-1000",
    chainId: 8453,
    preparedBlock: 1000,
    sourceBlock: 1000,
    simulationStatus: "passed",
    preparedAt: new Date(NOW - 1000).toISOString(),
    expiresAt: NOW + 180000,
    grossProfitUsd: 45,
    netProfitUsd: 12,
    debtUsd: 30000,
    collateralUsd: 32000,
    feeEth: { l2: "0.00005", l1: "0.00003", aggregate: "0.00008" },
    estimatedFeeEth: "0.00008",
    operatorBalanceEth: 0.00025,
    operatorWallet: OPERATOR,
    flashloanAmount: "1000000",
    premium: "500",
    minDebtOut: "1000000",
    minAmountOut: "1000000",
    minProfit: "100",
    debtAsset: USDC,
    collateralAsset: WETH,
    prepIdempotencyKey: "prep-key-1",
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

test("task lifecycle deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

// --- Task domain: creation, transitions, terminal states --------------

test("createTaskRecord defaults and validation", () => {
  const task = createTaskRecord({ type: "monitor.analyze_arbitrage", objective: "check arb" });
  assert.equal(task.status, "queued");
  assert.equal(task.assignedTo, "monitor");
  assert.equal(task.assignedBy, "manager");
  assert.equal(task.priority, "normal");
  assert.equal(task.attempts, 0);
  assert.equal(task.findings, null);
  assert.ok(task.id);
  assert.ok(task.createdAt);
  assert.equal(assigneeForTaskType("monitor.analyze_arbitrage"), "monitor");
  assert.equal(assigneeForTaskType("executor.validate_candidates"), "executor");
  assert.equal(assigneeForTaskType("workers.discuss"), "workers");
  assert.throws(() => createTaskRecord({ type: "monitor.scan_now" }), /Unknown task type/);
  assert.throws(() => createTaskRecord({ type: "monitor.analyze_arbitrage", assignedTo: "manager" }), /Unknown task assignee/);
});

test("applyTaskUpdate enforces the lifecycle and counts attempts", () => {
  const task = createTaskRecord({ type: "executor.validate_candidates" });
  // queued -> completed is not a legal jump.
  assert.throws(() => applyTaskUpdate(task, { status: "completed" }), /cannot move from queued to completed/);
  const accepted = applyTaskUpdate(task, { status: "accepted", progress: "Acked." });
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.progress.length, 1);
  const started = applyTaskUpdate(accepted, { status: "in_progress" });
  assert.equal(started.attempts, 1);
  const done = applyTaskUpdate(started, { status: "completed", report: "All good." });
  assert.equal(done.status, "completed");
  assert.equal(done.report, "All good.");
  // Terminal states never move again.
  assert.ok(isTerminalStatus("completed"));
  assert.ok(isTerminalStatus("failed"));
  assert.ok(isTerminalStatus("cancelled"));
  assert.equal(isTerminalStatus("in_progress"), false);
  assert.throws(() => applyTaskUpdate(done, { status: "queued" }), /cannot move from completed/);
  assert.throws(() => applyTaskUpdate(done, { status: "in_progress" }), /cannot move from completed/);
  // A blocked task can be re-queued and resumed.
  const blocked = applyTaskUpdate(started, { status: "blocked", failureReason: "No data yet." });
  assert.equal(blocked.failureReason, "No data yet.");
  const requeued = applyTaskUpdate(blocked, { status: "queued" });
  assert.equal(requeued.status, "queued");
  assert.equal(TASK_STATUSES.length, 7);
});

// --- OperationsRoom task store ------------------------------------------

test("room task store: create, update, get, list, cancel", needs, async () => {
  const { room } = await buildWorld();
  const created = await room.createTask({ type: "monitor.analyze_morpho", objective: "check morpho" });
  assert.equal(created.status, "queued");
  const listed = await room.listTasks();
  assert.equal(listed.tasks.length, 1);
  assert.equal(listed.tasks[0].id, created.id);
  const fetched = await room.getTask(created.id);
  assert.equal(fetched.objective, "check morpho");
  assert.equal(await room.getTask("nope"), null);
  await room.updateTask(created.id, { status: "accepted" });
  await room.updateTask(created.id, { status: "in_progress", progress: "Working." });
  const updated = await room.getTask(created.id);
  assert.equal(updated.status, "in_progress");
  assert.equal(updated.attempts, 1);
  assert.equal(updated.progress.length, 1);
  await assert.rejects(() => room.updateTask("nope", { status: "cancelled" }), /Task not found/);
  const cancelled = await room.cancelTask(created.id);
  assert.equal(cancelled.status, "cancelled");
  // Cancelling a terminal task is rejected.
  await assert.rejects(() => room.cancelTask(created.id), /cannot move from cancelled/);
  // The task store survives alongside the rest of the room state.
  assert.ok(Array.isArray(room.state.managerMessages));
});

// --- Monitor.analyzeLiquidations -----------------------------------------

test("monitor.analyze_liquidations summarizes the stored Aave candidates", needs, async () => {
  const { monitor } = await buildWorld();
  monitor.state = {
    ...monitor.state,
    candidates: [
      { id: "liq-1", strategyId: "aave_liquidation", borrower: "0x0000000000000000000000000000000000000001", healthFactor: 0.98, netProfitUsd: 12, simulationStatus: "passed" },
      { id: "liq-2", strategyId: "aave_liquidation", borrower: "0x0000000000000000000000000000000000000002", healthFactor: 0.95, netProfitUsd: 4, simulationStatus: "failed" },
      { id: "arb-1", strategyId: "dex_arbitrage", pair: "WETH/USDC", netProfitUsd: 99, simulationStatus: "passed" }
    ]
  };
  const result = monitor.analyzeLiquidations();
  assert.equal(result.task, "monitor.analyze_liquidations");
  assert.equal(result.count, 2);
  assert.equal(result.passing, 1);
  assert.equal(result.bestNetUsd, 12);
  assert.match(result.report, /2 liquidation candidates/);
  assert.match(result.report, /best estimated net \$12\.00/);
  const empty = await buildWorld();
  assert.equal(empty.monitor.analyzeLiquidations().count, 0);
  assert.match(empty.monitor.analyzeLiquidations().report, /No liquidation candidates/);
});

// --- Executor.validateCandidates ------------------------------------------

test("executor.validate_candidates validates stored proposals deterministically", needs, async () => {
  const { monitor, executor } = await buildWorld();
  monitor.state = { ...monitor.state, latestBlock: 1000 };
  const empty = await executor.validateCandidates();
  assert.equal(empty.count, 0);
  assert.equal(empty.eligible, 0);
  assert.match(empty.report, /No proposals to validate/);

  executor.state = {
    ...executor.state,
    proposals: [aaveProposal(), aaveProposal({ id: "prop-aave-2", netProfitUsd: 0 })]
  };
  const result = await executor.validateCandidates();
  assert.equal(result.task, "executor.validate_candidates");
  assert.equal(result.count, 2);
  assert.equal(result.eligible, 1);
  assert.equal(result.ineligible, 1);
  assert.equal(result.results[0].eligible, true);
  assert.equal(result.results[1].eligible, false);
  assert.ok(result.results[1].reasons.includes("net_profit_below_floor"), result.results[1].reasons.join(","));
  assert.match(result.report, /2 proposals validated \(1 eligible, 1 ineligible\)/);
});

// --- Manager chat wiring ---------------------------------------------------

test("manager chat assigns a liquidation check as a persistent completed task", needs, async () => {
  const { env, monitor, room } = await buildWorld();
  monitor.state = {
    ...monitor.state,
    status: "connected",
    latestBlock: 1000,
    indexedBlock: 999,
    candidates: [
      { id: "liq-1", strategyId: "aave_liquidation", borrower: "0x0000000000000000000000000000000000000001", healthFactor: 0.98, netProfitUsd: 8, simulationStatus: "passed" }
    ]
  };
  // The AI stub answers from the task findings, as in the arbitrage
  // test: the task report itself is asserted on the stored task.
  env.AI = {
    run: async () => ({ choices: [{ message: { content: "I asked Monitor to check liquidations: 1 liquidation candidate, best net $8.00." } }] })
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "check liquidation candidates" } });
  assert.equal(res.status, 200, res.text);
  assert.match(res.json.answer, /1 liquidation candidate/);
  const { tasks } = await room.listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].type, "monitor.analyze_liquidations");
  assert.equal(tasks[0].assignedTo, "monitor");
  assert.equal(tasks[0].status, "completed");
  assert.equal(tasks[0].attempts, 1);
  assert.match(tasks[0].report, /1 liquidation candidate/);
  // The room message carries the real task id.
  const messages = await room.listManagerMessages();
  assert.ok(messages.messages.some((m) => m.kind === "report" && m.taskId === tasks[0].id));
});

test("manager chat assigns proposal validation to the Executor and reports the result", needs, async () => {
  const { env, monitor, executor, room } = await buildWorld();
  monitor.state = { ...monitor.state, latestBlock: 1000 };
  executor.state = { ...executor.state, proposals: [aaveProposal()] };
  // The AI stub answers from the task findings, as in the arbitrage
  // test: the task report itself is asserted on the stored task.
  env.AI = {
    run: async () => ({ choices: [{ message: { content: "I asked Executor to validate: 1 proposal validated (1 eligible, 0 ineligible)." } }] })
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "validate the candidates" } });
  assert.equal(res.status, 200, res.text);
  assert.match(res.json.answer, /1 proposal validated \(1 eligible/);
  const { tasks } = await room.listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].type, "executor.validate_candidates");
  assert.equal(tasks[0].assignedTo, "executor");
  assert.equal(tasks[0].status, "completed");
  assert.equal(tasks[0].findings.count, 1);
});

// --- Strategy comparison (Phase 3) -----------------------------------------

test("snapshot qualifying uses the $0.01 minimum-net policy (no old profit floors)", () => {
  const { buildStrategySnapshots } = Agents;
  assert.equal(typeof buildStrategySnapshots, "function");
  // The one-cent threshold is inclusive. A $0.01 net candidate with
  // a small gross clears the policy; a $0.009 candidate does not.
  // Gas, slippage and repayment costs have already been deducted.
  const snapshots = buildStrategySnapshots({
    chainId: 8453,
    cycleId: "cycle-qual",
    status: "connected",
    latestBlock: 1000,
    indexedBlock: 999,
    updatedAt: new Date().toISOString(),
    counters: {},
    candidates: [
      { id: "liq-small", strategyId: "aave_liquidation", borrower: "0x0000000000000000000000000000000000000001", healthFactor: 0.98, grossProfitUsd: 0.03, netProfitUsd: 0.01, simulationStatus: "passed" },
      { id: "arb-small", strategyId: "dex_arbitrage", pair: "WETH/USDC", buyVenue: "uniswap_v3", sellVenue: "pancakeswap_v3", grossProfitUsd: 0.02, netProfitUsd: 0.01, simulationStatus: "passed" },
      { id: "arb-dust", strategyId: "dex_arbitrage", pair: "WETH/USDC", buyVenue: "uniswap_v3", sellVenue: "pancakeswap_v3", grossProfitUsd: 0.02, netProfitUsd: 0.009, simulationStatus: "passed" },
      { id: "liq-zero", strategyId: "aave_liquidation", borrower: "0x0000000000000000000000000000000000000002", healthFactor: 0.97, grossProfitUsd: 40, netProfitUsd: 0, simulationStatus: "passed" }
    ]
  });
  assert.equal(snapshots.aave_liquidation.qualifyingCount, 1, "only the at-floor candidate qualifies");
  assert.equal(snapshots.dex_arbitrage.qualifyingCount, 1, "only the at-floor candidate qualifies");
  assert.equal(snapshots.aave_liquidation.topNetProfitUsd, 0.01);
});

function directorSnapshot(strategyId, overrides = {}) {
  return {
    strategyId,
    status: "connected",
    cycleId: "cycle-compare",
    candidateCount: 1,
    qualifyingCount: 1,
    topNetProfitUsd: 10,
    topGrossProfitUsd: 40,
    bestCandidateId: `${strategyId}-1`,
    estimatedNetYieldApy: null,
    confidence: 0.5,
    freshnessMs: 1000,
    lastError: null,
    riskWarnings: [],
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

test("monitor.compare_strategies ranks all three strategies deterministically", needs, async () => {
  const { monitor } = await buildWorld();
  monitor.state = {
    ...monitor.state,
    strategySnapshots: {
      aave_liquidation: directorSnapshot("aave_liquidation", { topNetProfitUsd: 12, topGrossProfitUsd: 45, candidateCount: 2, qualifyingCount: 1 }),
      dex_arbitrage: directorSnapshot("dex_arbitrage", { topNetProfitUsd: 5, topGrossProfitUsd: 15, candidateCount: 1, qualifyingCount: 1 }),
      morpho_lending: directorSnapshot("morpho_lending", { topNetProfitUsd: 34.85, topGrossProfitUsd: 34.85, candidateCount: 1, qualifyingCount: 1, estimatedNetYieldApy: 0.0424 })
    }
  };
  const result = monitor.compareStrategies();
  assert.equal(result.task, "monitor.compare_strategies");
  assert.equal(result.recommendation, "morpho_lending");
  assert.equal(result.rows.length, 3);
  assert.equal(result.rows[0].strategyId, "morpho_lending");
  assert.equal(result.rows[0].clearsFloors, true);
  assert.ok(result.rows.every((r) => r.clearsFloors));
  assert.match(result.report, /Strategy comparison \(deterministic ranking\)/);
  assert.match(result.report, /morpho_lending: score/);
  assert.match(result.report, /Recommendation: morpho_lending/);

  const empty = await buildWorld();
  const emptyResult = empty.monitor.compareStrategies();
  assert.equal(emptyResult.recommendation, "no_action");
  assert.deepEqual(emptyResult.rows, []);
  assert.match(emptyResult.report, /No strategy snapshots available/);
});

test("manager chat assigns a strategy comparison and reports the ranking", needs, async () => {
  const { env, monitor, room } = await buildWorld();
  monitor.state = {
    ...monitor.state,
    strategySnapshots: {
      aave_liquidation: directorSnapshot("aave_liquidation", { topNetProfitUsd: 12, topGrossProfitUsd: 45, candidateCount: 2, qualifyingCount: 1 }),
      dex_arbitrage: directorSnapshot("dex_arbitrage", { topNetProfitUsd: 5, topGrossProfitUsd: 15, candidateCount: 1, qualifyingCount: 1 }),
      morpho_lending: directorSnapshot("morpho_lending", { topNetProfitUsd: 34.85, topGrossProfitUsd: 34.85, candidateCount: 1, qualifyingCount: 1, estimatedNetYieldApy: 0.0424 })
    }
  };
  env.AI = {
    run: async () => ({ choices: [{ message: { content: "Comparison done: morpho_lending leads the ranking, then aave_liquidation, then dex_arbitrage." } }] })
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "compare the strategies — which should we prioritize?" } });
  assert.equal(res.status, 200, res.text);
  assert.match(res.json.answer, /morpho_lending leads/);
  const { tasks } = await room.listTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].type, "monitor.compare_strategies");
  assert.equal(tasks[0].status, "completed");
  assert.equal(tasks[0].findings.recommendation, "morpho_lending");
  assert.equal(tasks[0].findings.rows[0].strategyId, "morpho_lending");
});

test("manager chat carries the stored Director decision in its context", needs, async () => {
  const { env, manager } = await buildWorld();
  manager.state = {
    ...manager.state,
    directorDecision: {
      recommendation: "dex_arbitrage",
      reason: "dex_arbitrage is the priority: top net $5.00.",
      scores: { aave_liquidation: 40, dex_arbitrage: 55, morpho_lending: 30 },
      at: new Date().toISOString()
    }
  };
  const seen = [];
  env.AI = {
    run: async (_model, input) => {
      seen.push(JSON.stringify(input?.messages || []));
      return { choices: [{ message: { content: "Dex looks best right now." } }] };
    }
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "which strategy should we prioritize?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /DIRECTOR_DECISION=recommendation dex_arbitrage/);
  assert.match(seen[0], /dex_arbitrage is the priority/);
});

// --- Scheduled task processing + recovery (Phase 4) -------------------

test("scheduled processing recovers a stale in_progress task and finishes it", needs, async () => {
  const { manager, room } = await buildWorld();
  const task = await room.createTask({ type: "monitor.analyze_arbitrage", objective: "check arb" });
  await room.updateTask(task.id, { status: "accepted" });
  await room.updateTask(task.id, { status: "in_progress" });
  // Fake an interruption 10 minutes ago: no update since.
  room.state = {
    ...room.state,
    tasks: (room.state.tasks || []).map((t) => t.id === task.id
      ? { ...t, updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() }
      : t)
  };
  const result = await manager.runScheduledJob("task_processing");
  assert.equal(result.ran, true);
  // Recovery re-queued it, then the same tick processed it (oldest
  // queued): the analysis ran on the empty snapshot and completed —
  // resumed, not duplicated.
  const stored = await room.getTask(task.id);
  assert.equal(stored.status, "completed");
  assert.equal(stored.attempts, 2);
  assert.ok(stored.progress.some((p) => /Recovered/.test(p.text)));
  assert.match(stored.report, /No arbitrage opportunities/);
});

test("a task interrupted 3 times fails instead of retrying forever", needs, async () => {
  const { manager, room } = await buildWorld();
  const task = await room.createTask({ type: "monitor.analyze_morpho", objective: "check morpho" });
  // Three attempts, then interrupted again with no update for 10 min.
  room.state = {
    ...room.state,
    tasks: (room.state.tasks || []).map((t) => t.id === task.id
      ? { ...t, status: "in_progress", attempts: 3, updatedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() }
      : t)
  };
  const result = await manager.runScheduledJob("task_processing");
  assert.equal(result.ran, true);
  assert.equal(result.result.processed, null);
  const stored = await room.getTask(task.id);
  assert.equal(stored.status, "failed");
  assert.match(stored.failureReason, /giving up after 3 attempts/);
});

test("scheduled processing runs one queued task per tick and leaves discussions alone", needs, async () => {
  const { manager, monitor, room } = await buildWorld();
  monitor.state = {
    ...monitor.state,
    candidates: [
      { id: "arb-1", strategyId: "dex_arbitrage", pair: "WETH/USDC", buyVenue: "uniswap_v3", sellVenue: "pancakeswap_v3", grossProfitUsd: 40, netProfitUsd: 12, simulationStatus: "passed" }
    ]
  };
  const first = await room.createTask({ type: "monitor.analyze_arbitrage", objective: "check arb" });
  const second = await room.createTask({ type: "monitor.analyze_morpho", objective: "check morpho" });
  const discuss = await room.createTask({ type: "workers.discuss", assignedTo: "workers", objective: "Discuss: something" });
  const result = await manager.runScheduledJob("task_processing");
  assert.equal(result.ran, true);
  assert.equal(result.result.processed, first.id);
  assert.equal((await room.getTask(first.id)).status, "completed");
  assert.equal((await room.getTask(second.id)).status, "queued");
  // The next tick (after the 60s cadence) takes the second task; the
  // discussion stays queued for its chat.
  const secondRun = await manager.runScheduledJob("task_processing", Date.now() + 61000);
  assert.equal(secondRun.ran, true);
  assert.equal(secondRun.result.processed, second.id);
  assert.equal((await room.getTask(second.id)).status, "completed");
  assert.equal((await room.getTask(discuss.id)).status, "queued");
});

test("tasks API: read, operator create, operator cancel, gating", needs, async () => {
  const { env, room } = await buildWorld();
  const operatorSession = await loginWallet(callApi, env, operatorWallet);
  const userSession = await loginWallet(callApi, env, makeTestWallet());

  // Empty store reads fine for any logged-in wallet.
  const empty = await callApi(env, "GET", "/api/manager/tasks", { session: userSession });
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json.tasks, []);

  // Non-operator cannot create.
  const forbidden = await callApi(env, "POST", "/api/manager/tasks", { session: userSession, body: { type: "monitor.analyze_arbitrage" } });
  assert.equal(forbidden.status, 403, forbidden.text);

  // Unknown type is a 400, not a stored task.
  const badType = await callApi(env, "POST", "/api/manager/tasks", { session: operatorSession, body: { type: "monitor.scan_now" } });
  assert.equal(badType.status, 400, badType.text);

  // Operator creates a task: queued, with the implied assignee.
  const created = await callApi(env, "POST", "/api/manager/tasks", { session: operatorSession, body: { type: "monitor.compare_strategies", objective: "compare all three", priority: "high" } });
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.task.type, "monitor.compare_strategies");
  assert.equal(created.json.task.assignedTo, "monitor");
  assert.equal(created.json.task.assignedBy, "operator");
  assert.equal(created.json.task.status, "queued");
  assert.equal(created.json.task.priority, "high");
  const taskId = created.json.task.id;

  const listed = await callApi(env, "GET", "/api/manager/tasks", { session: userSession });
  assert.equal(listed.json.tasks.length, 1);
  assert.equal(listed.json.tasks[0].id, taskId);

  // Non-operator cannot cancel.
  const cancelForbidden = await callApi(env, "POST", `/api/manager/tasks/${taskId}/cancel`, { session: userSession });
  assert.equal(cancelForbidden.status, 403, cancelForbidden.text);

  // Unknown id is a 404.
  const cancelMissing = await callApi(env, "POST", "/api/manager/tasks/nope/cancel", { session: operatorSession });
  assert.equal(cancelMissing.status, 404, cancelMissing.text);

  // Operator cancels; a second cancel is rejected (terminal).
  const cancelled = await callApi(env, "POST", `/api/manager/tasks/${taskId}/cancel`, { session: operatorSession });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json.task.status, "cancelled");
  const cancelAgain = await callApi(env, "POST", `/api/manager/tasks/${taskId}/cancel`, { session: operatorSession });
  assert.equal(cancelAgain.status, 400, cancelAgain.text);

  // The room store agrees with the API.
  const stored = await room.getTask(taskId);
  assert.equal(stored.status, "cancelled");
});
