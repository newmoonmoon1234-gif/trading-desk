// Plans + chaining (G2, owner direction 2026-12-02): the Manager
// turns a multi-step request into a plan — ordered steps (analyze,
// then validate, then compare), each waiting on the one before it;
// a failed step blocks its dependents and the plan reports its
// outcome once, via a follow-up to the wallet that asked.
//
// Covers: decomposeRequestToPlan (multi-step vs single-step),
// plan record validation + status derivation, the chat creating a
// plan (first step runs inline, next step queued), the scheduler
// advancing a plan to completion with a plan-outcome follow-up, a
// failed step blocking dependents and failing the plan, and the
// /api/manager/plans routes (read, operator cancel, gating).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
import {
  blockedPlanSteps,
  createPlanRecord,
  decomposeRequestToPlan,
  planStatusForSteps,
  readyPlanSteps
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

async function buildWorld({ ai } = {}) {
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
    AI: ai || { run: async () => ({ choices: [{ message: { content: "Noted — here is what I found." } }] }) }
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

async function followups(room) {
  const { messages } = await room.listManagerMessages();
  return messages.filter((m) => String(m?.kind || "") === "followup");
}

test("decompose: 'work on arbitrage' becomes analyze -> validate -> compare", needs, () => {
  const plan = decomposeRequestToPlan("work on arbitrage");
  assert.ok(plan, "a plan is returned");
  assert.equal(plan.title, "Work on arbitrage");
  assert.deepEqual(plan.steps.map((s) => s.type), [
    "monitor.analyze_arbitrage",
    "executor.validate_candidates",
    "monitor.compare_strategies"
  ]);
  assert.deepEqual(plan.steps[0].dependsOn, []);
  assert.deepEqual(plan.steps[1].dependsOn, ["step-1"]);
  assert.deepEqual(plan.steps[2].dependsOn, ["step-1", "step-2"]);
});

test("decompose: 'work on morpho' becomes analyze -> compare", needs, () => {
  const plan = decomposeRequestToPlan("work on morpho");
  assert.ok(plan, "a plan is returned");
  assert.deepEqual(plan.steps.map((s) => s.type), [
    "monitor.analyze_morpho",
    "monitor.compare_strategies"
  ]);
  assert.deepEqual(plan.steps[1].dependsOn, ["step-1"]);
});

test("decompose: 'work on arbitrage and morpho' runs the analyses in parallel, then validate, then compare", needs, () => {
  const plan = decomposeRequestToPlan("work on arbitrage and morpho");
  assert.ok(plan, "a plan is returned");
  assert.deepEqual(plan.steps.map((s) => s.type), [
    "monitor.analyze_arbitrage",
    "monitor.analyze_morpho",
    "executor.validate_candidates",
    "monitor.compare_strategies"
  ]);
  assert.deepEqual(plan.steps[0].dependsOn, []);
  assert.deepEqual(plan.steps[1].dependsOn, []);
  // Validation only waits on the arbitrage analysis (the morpho
  // analysis runs in parallel with it).
  assert.deepEqual(plan.steps[2].dependsOn, ["step-1"]);
  assert.deepEqual(plan.steps[3].dependsOn, ["step-1", "step-2", "step-3"]);
});

test("decompose: single-step requests stay single tasks (no plan)", needs, () => {
  for (const text of [
    "check arbitrage opportunities",
    "compare strategies",
    "validate the candidates",
    "how are things going",
    "refresh the monitor"
  ]) {
    assert.equal(decomposeRequestToPlan(text), null, text);
  }
});

test("plan record validation rejects bad steps", needs, () => {
  assert.throws(() => createPlanRecord({ steps: [] }), /at least one step/);
  assert.throws(() => createPlanRecord({ steps: [{ id: "step-1", type: "workers.discuss", dependsOn: [] }] }), /cannot be a plan step/);
  assert.throws(() => createPlanRecord({ steps: [{ id: "step-1", type: "monitor.scan_now", dependsOn: [] }] }), /cannot be a plan step/);
  assert.throws(() => createPlanRecord({ steps: [{ id: "step-1", type: "monitor.analyze_arbitrage", dependsOn: ["step-9"] }] }), /unknown step/);
  assert.throws(() => createPlanRecord({ steps: [
    { id: "step-1", type: "monitor.analyze_arbitrage", dependsOn: [] },
    { id: "step-1", type: "monitor.compare_strategies", dependsOn: ["step-1"] }
  ] }), /Duplicate plan step id/);
});

test("plan status derives from its steps", needs, () => {
  const steps = (statuses) => statuses.map((status, i) => ({ id: `step-${i + 1}`, status }));
  assert.equal(planStatusForSteps(steps(["queued", "queued"])), "queued");
  assert.equal(planStatusForSteps(steps(["completed", "queued"])), "in_progress");
  assert.equal(planStatusForSteps(steps(["completed", "in_progress"])), "in_progress");
  assert.equal(planStatusForSteps(steps(["completed", "completed"])), "completed");
  assert.equal(planStatusForSteps(steps(["failed", "blocked"])), "failed");
  assert.equal(planStatusForSteps(steps(["completed", "failed", "blocked"])), "failed");
  assert.equal(planStatusForSteps(steps(["cancelled", "cancelled"])), "cancelled");
  assert.equal(planStatusForSteps(steps(["completed", "cancelled", "blocked"])), "cancelled");
  assert.equal(planStatusForSteps(steps(["blocked", "blocked"])), "blocked");
});

test("ready and blocked step helpers follow dependsOn", needs, () => {
  const plan = createPlanRecord({
    title: "t",
    steps: [
      { id: "step-1", type: "monitor.analyze_arbitrage", dependsOn: [] },
      { id: "step-2", type: "executor.validate_candidates", dependsOn: ["step-1"] },
      { id: "step-3", type: "monitor.compare_strategies", dependsOn: ["step-1", "step-2"] }
    ]
  });
  assert.deepEqual(readyPlanSteps(plan).map((s) => s.id), ["step-1"]);
  assert.deepEqual(blockedPlanSteps(plan).map((s) => s.id), []);
  plan.steps[0].status = "failed";
  assert.deepEqual(readyPlanSteps(plan).map((s) => s.id), []);
  assert.deepEqual(blockedPlanSteps(plan).map((s) => s.id), ["step-2", "step-3"]);
});

test("chat: 'work on arbitrage' creates a plan — first step runs inline, next step is queued", needs, async () => {
  const { room, manager } = await buildWorld();
  const wallet = makeTestWallet().address;
  const result = await manager.chat("work on arbitrage", { wallet });
  assert.ok(result.plan, "the chat returns the plan");
  assert.equal(result.plan.title, "Work on arbitrage");
  assert.equal(result.plan.steps.length, 3);
  const { plans } = await room.listPlans();
  assert.equal(plans.length, 1);
  const plan = plans[0];
  assert.equal(plan.status, "in_progress");
  assert.equal(plan.requestedBy, wallet.toLowerCase());
  assert.equal(plan.steps[0].status, "completed", "the first step ran inline in the chat");
  assert.equal(plan.steps[1].status, "queued", "the second step is queued for the scheduler");
  assert.equal(plan.steps[2].status, "queued", "the last step waits on its dependencies");
  assert.ok(plan.steps[1].taskId, "the second step has a task record");
  assert.equal(plan.steps[2].taskId, null, "the last step has no task yet");
  const { tasks } = await room.listTasks();
  const step1Task = tasks.find((t) => t.id === plan.steps[0].taskId);
  assert.ok(step1Task, "the first step's task record exists");
  assert.equal(step1Task.planId, plan.id);
  assert.equal(step1Task.planStepId, "step-1");
  assert.equal(step1Task.requestedBy, wallet.toLowerCase());
  assert.equal((await followups(room)).length, 0, "no plan-outcome follow-up while the plan is still running");
});

test("chat: a single-step request creates no plan", needs, async () => {
  const { room, manager } = await buildWorld();
  const wallet = makeTestWallet().address;
  const result = await manager.chat("check arbitrage opportunities", { wallet });
  assert.equal(result.plan, null);
  const { plans } = await room.listPlans();
  assert.equal(plans.length, 0);
});

test("scheduler: a plan runs to completion and reports its outcome once to the requesting wallet", needs, async () => {
  const { room, manager } = await buildWorld();
  const wallet = makeTestWallet().address;
  await manager.chat("work on arbitrage", { wallet });
  let { plans } = await room.listPlans();
  const planId = plans[0].id;
  // One queued task per tick: validate, then compare.
  const first = await manager.processQueuedTasks();
  assert.match(first.summary, /completed executor\.validate_candidates/);
  ({ plans } = await room.listPlans());
  assert.equal(plans[0].status, "in_progress");
  assert.equal(plans[0].steps[1].status, "completed");
  assert.ok(plans[0].steps[2].taskId, "the compare step is queued after validation");
  const second = await manager.processQueuedTasks();
  assert.match(second.summary, /completed monitor\.compare_strategies/);
  ({ plans } = await room.listPlans());
  assert.equal(plans[0].status, "completed");
  assert.ok(plans[0].reportedAt, "the outcome was reported");
  const found = await followups(room);
  assert.equal(found.length, 1, "exactly one plan-outcome follow-up");
  assert.equal(found[0].wallet, wallet.toLowerCase());
  assert.match(found[0].text, /Plan finished: Work on arbitrage/);
  assert.match(found[0].text, /3 of 3 steps completed/);
  // Advancing again reports nothing new.
  await manager.processQueuedTasks();
  assert.equal((await followups(room)).length, 1);
});

test("scheduler: a queued discussion does not stall the plan steps behind it", needs, async () => {
  const { room, manager } = await buildWorld();
  await room.createTask({ type: "workers.discuss", assignedTo: "workers", objective: "Discuss: something" });
  const plan = await room.createPlan({
    title: "Work on arbitrage",
    objective: "work on arbitrage",
    requestedBy: OPERATOR,
    steps: [
      { id: "step-1", type: "monitor.analyze_arbitrage", objective: "Analyze arbitrage opportunities", dependsOn: [] },
      { id: "step-2", type: "monitor.compare_strategies", objective: "Compare the strategies", dependsOn: ["step-1"] }
    ]
  });
  const result = await manager.processQueuedTasks();
  assert.match(result.summary, /completed monitor\.analyze_arbitrage/);
  const stored = await room.getPlan(plan.id);
  assert.equal(stored.steps[0].status, "completed");
  assert.ok(stored.steps[1].taskId, "the next step was queued even though the discussion is still queued");
});

test("advance: a failed step blocks its dependents, fails the plan, and reports once", needs, async () => {
  const { env, room } = await buildWorld();
  const wallet = makeTestWallet().address;
  const plan = await room.createPlan({
    title: "Work on arbitrage",
    objective: "work on arbitrage",
    requestedBy: wallet,
    steps: [
      { id: "step-1", type: "monitor.analyze_arbitrage", objective: "Analyze arbitrage opportunities", dependsOn: [] },
      { id: "step-2", type: "executor.validate_candidates", objective: "Validate the candidates", dependsOn: ["step-1"] },
      { id: "step-3", type: "monitor.compare_strategies", objective: "Compare the strategies", dependsOn: ["step-1", "step-2"] }
    ]
  });
  // The first step's task exists (created by advancing the plan).
  await Agents.advancePlan(env, plan.id);
  let stored = await room.getPlan(plan.id);
  const step1Task = (await room.listTasks()).tasks.find((t) => t.id === stored.steps[0].taskId);
  assert.ok(step1Task, "the first step's task was created");
  await room.updateTask(step1Task.id, { status: "in_progress", progress: "Started." });
  await room.updateTask(step1Task.id, { status: "failed", failureReason: "analysis crashed" });
  await Agents.advancePlan(env, plan.id);
  stored = await room.getPlan(plan.id);
  assert.equal(stored.status, "failed");
  assert.equal(stored.steps[0].status, "failed");
  assert.equal(stored.steps[1].status, "blocked");
  assert.equal(stored.steps[2].status, "blocked");
  assert.match(stored.steps[1].blockedReason, /step "Analyze arbitrage opportunities".*failed/);
  assert.equal(stored.steps[1].taskId, null, "a blocked step never gets a task");
  assert.ok(stored.reportedAt, "the outcome was reported");
  const found = await followups(room);
  assert.equal(found.length, 1, "exactly one plan-outcome follow-up");
  assert.equal(found[0].wallet, wallet.toLowerCase());
  assert.match(found[0].text, /Plan stopped: Work on arbitrage/);
  assert.match(found[0].text, /analysis crashed/);
  // Advancing again reports nothing new.
  await Agents.advancePlan(env, plan.id);
  assert.equal((await followups(room)).length, 1);
});

test("plans API: read, operator cancel, gating", needs, async () => {
  const { env, room } = await buildWorld();
  const operatorSession = await loginWallet(callApi, env, operatorWallet);
  const userSession = await loginWallet(callApi, env, makeTestWallet());

  const empty = await callApi(env, "GET", "/api/manager/plans", { session: userSession });
  assert.equal(empty.status, 200, empty.text);
  assert.deepEqual(empty.json.plans, []);

  const plan = await room.createPlan({
    title: "Work on arbitrage",
    objective: "work on arbitrage",
    requestedBy: OPERATOR,
    steps: [
      { id: "step-1", type: "monitor.analyze_arbitrage", objective: "Analyze arbitrage opportunities", dependsOn: [] },
      { id: "step-2", type: "monitor.compare_strategies", objective: "Compare the strategies", dependsOn: ["step-1"] }
    ]
  });
  const listed = await callApi(env, "GET", "/api/manager/plans", { session: userSession });
  assert.equal(listed.json.plans.length, 1);
  assert.equal(listed.json.plans[0].id, plan.id);

  // Non-operator cannot cancel.
  const cancelForbidden = await callApi(env, "POST", `/api/manager/plans/${plan.id}/cancel`, { session: userSession });
  assert.equal(cancelForbidden.status, 403, cancelForbidden.text);

  // Unknown id is a 404.
  const cancelMissing = await callApi(env, "POST", "/api/manager/plans/nope/cancel", { session: operatorSession });
  assert.equal(cancelMissing.status, 404, cancelMissing.text);

  // Operator cancels: the plan and its queued step task are cancelled.
  const cancelled = await callApi(env, "POST", `/api/manager/plans/${plan.id}/cancel`, { session: operatorSession });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json.plan.status, "cancelled");
  const stored = await room.getPlan(plan.id);
  assert.equal(stored.status, "cancelled");
  assert.equal((await followups(room)).length, 0, "a cancelled plan reports nothing");
});
