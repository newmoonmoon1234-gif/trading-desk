// Strategy focus (owner direction 2026-12-02): arbitrage and
// lending are tasks alongside liquidation — asking the Manager to
// "focus on" any of the three strategies assigns the matching
// read-only analysis, starts a plan that chains through validation
// and comparison, and sends the topic to the workers' thread. This
// pins the 2026-12-01 failure ("I don't have the ability to adjust
// bot functionality or agent functionality, beyond a hard scan for
// liquidations") as fixed: the Manager's system prompt tells it the
// analysis was assigned, so it cannot answer that it lacks the
// capability.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { makeOperatorWallet, makeTestWallet } from "./test-wallet.mjs";

let Agents = null;
let loadError = null;
try {
  Agents = await import("../src/agents.js");
} catch (error) {
  loadError = error;
}
const loaded = Agents !== null;
const needs = { skip: !loaded };

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;

async function buildWorld() {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  // Capture every system prompt the model is given, so the tests can
  // prove the Manager is told the analysis was assigned.
  const systems = [];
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
      run: async (_model, options) => {
        const messages = Array.isArray(options?.messages) ? options.messages : [];
        const system = messages.find((m) => m?.role === "system");
        if (system) systems.push(String(system.content || ""));
        return { choices: [{ message: { content: "Noted — here is what I found." } }] };
      }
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
  return { env, room, monitor, executor, manager, systems };
}

async function focusOn(message) {
  const { room, manager, systems } = await buildWorld();
  const wallet = makeTestWallet().address;
  const result = await manager.chat(message, { wallet });
  const { tasks } = await room.listTasks();
  const { plans } = await room.listPlans();
  return { result, tasks, plans, systems };
}

test("test deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof Agents.ManagerAgent, "function");
});

test("free-form concentration guidance is passed to the workers even outside fixed strategy names", needs, async () => {
  const direction = "I think we should concentrate on quote freshness and stale-route detection.";
  const { result, tasks } = await focusOn(direction);
  assert.equal(result.workersDiscussionTopic, direction);
  assert.ok(tasks.some((task) => task.type === "workers.discuss"));
});

test("\"focus on arbitrage\" assigns the arbitrage analysis, plans it, and directs the workers", needs, async () => {
  const { result, tasks, plans, systems } = await focusOn("focus on arbitrage");
  assert.equal(result.refusedIntent, undefined);
  assert.ok(result.plan, "a plan is created");
  assert.deepEqual(result.plan.steps.map((s) => s.type), ["monitor.analyze_arbitrage", "executor.validate_candidates", "monitor.compare_strategies"]);
  assert.equal(result.plan.steps[0].status, "completed", "the first step ran inline");
  assert.ok(tasks.some((t) => t.type === "monitor.analyze_arbitrage"), "an arbitrage task record exists");
  assert.ok(result.workersDiscussionTopic, "the topic goes to the workers' thread");
  const system = systems[systems.length - 1] || "";
  assert.match(system, /TASK_REPORTS=.*arbitrage/i, "the model is told the arbitrage analysis was assigned");
  assert.match(system, /Directing the workers is your job/, "the model is told directing the workers is its job");
  assert.match(system, /Directing the workers is NOT on that list/, "the model is told directing the workers is not a forbidden action");
});

test("\"focus on lending\" assigns the Morpho analysis, plans it, and directs the workers", needs, async () => {
  const { result, tasks, plans, systems } = await focusOn("focus on lending");
  assert.equal(result.refusedIntent, undefined);
  assert.ok(result.plan, "a plan is created");
  assert.deepEqual(result.plan.steps.map((s) => s.type), ["monitor.analyze_morpho", "monitor.compare_strategies"]);
  assert.equal(result.plan.steps[0].status, "completed", "the first step ran inline");
  assert.ok(tasks.some((t) => t.type === "monitor.analyze_morpho"), "a Morpho task record exists");
  assert.ok(result.workersDiscussionTopic, "the topic goes to the workers' thread");
  const system = systems[systems.length - 1] || "";
  assert.match(system, /TASK_REPORTS=.*Morpho/i, "the model is told the Morpho analysis was assigned");
});

test("\"focus on liquidations\" assigns the liquidation analysis, plans it, and directs the workers", needs, async () => {
  const { result, tasks, plans, systems } = await focusOn("focus on liquidations");
  assert.equal(result.refusedIntent, undefined);
  assert.ok(result.plan, "a plan is created");
  assert.deepEqual(result.plan.steps.map((s) => s.type), ["monitor.analyze_liquidations", "executor.validate_candidates", "monitor.compare_strategies"]);
  assert.equal(result.plan.steps[0].status, "completed", "the first step ran inline");
  assert.ok(tasks.some((t) => t.type === "monitor.analyze_liquidations"), "a liquidation task record exists");
  assert.ok(result.workersDiscussionTopic, "the topic goes to the workers' thread");
  const system = systems[systems.length - 1] || "";
  assert.match(system, /TASK_REPORTS=.*liquidation/i, "the model is told the liquidation analysis was assigned");
});

test("\"focus on arbitrage and lending\" plans both analyses in parallel", needs, async () => {
  const { result, tasks } = await focusOn("focus on arbitrage and lending");
  assert.ok(result.plan, "a plan is created");
  assert.deepEqual(result.plan.steps.map((s) => s.type), ["monitor.analyze_arbitrage", "monitor.analyze_morpho", "executor.validate_candidates", "monitor.compare_strategies"]);
  assert.ok(tasks.some((t) => t.type === "monitor.analyze_arbitrage"));
  assert.ok(tasks.some((t) => t.type === "monitor.analyze_morpho"));
});
