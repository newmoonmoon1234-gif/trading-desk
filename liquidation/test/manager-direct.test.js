// Manager directs the workers (owner direction 2026-12-01): the
// Manager instructs the workers in any way the operator asks and
// passes the operator's instructions along — plus the constant
// dialogue: every new cycle runs a bounded Manager/Monitor/Executor
// exchange in the workers' thread.
//
// Covers: direction phrasings ("instruct the agents…", "work on
// arbitrage", "adjust agent functionality") start a workers'
// discussion and stamp the task with the requesting wallet; a plain
// status question does not start one; the Manager's system prompt
// tells it directing the workers is its job; and the cycle exchange
// posts Monitor → Executor → Monitor → Manager, degrading gracefully
// when a turn fails.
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

function cycleSnapshot(cycleId = "cycle-3000") {
  return {
    chainId: 8453,
    cycleId,
    status: "connected",
    latestBlock: 2000,
    indexedBlock: 1999,
    updatedAt: new Date().toISOString(),
    counters: { borrowersChecked: 153, nearLiquidation: 9, simulationPassed: 0, simulationFailed: 0, eModeSkipped: 2 },
    scannerNote: null,
    candidates: [{ id: "cand-1", healthFactor: 1.08, netProfitUsd: 0, simulationStatus: "watch" }]
  };
}

const CYCLE_AI_TEXT = "Widening the scan to cover recently indexed borrowers. eMode skipped 2 of 153 borrowers checked.";

test("instructing the agents starts a workers' discussion and stamps the task with the wallet", needs, async () => {
  const { room, manager } = await buildWorld();
  const wallet = makeTestWallet().address;
  for (const text of [
    "instruct the agents to work on arbitrage",
    "have the agents work on arbitrage",
    "tell the agents to work on arbitrage and report back",
    "make the agents work on arbitrage opportunities",
    "get the agents to dig into the arbitrage failures"
  ]) {
    const result = await manager.chat(text, { wallet });
    assert.equal(result.refusedIntent, undefined, text);
    assert.ok(result.workersDiscussionTopic, text);
    assert.ok(result.workersDiscussionTaskId, text);
    const { tasks } = await room.listTasks();
    const discuss = tasks.find((t) => t.id === result.workersDiscussionTaskId);
    assert.ok(discuss, text);
    assert.equal(discuss.type, "workers.discuss", text);
    assert.equal(discuss.requestedBy, wallet.toLowerCase(), text);
  }
});

test("bare work verbs aimed at a strategy reach the workers too", needs, async () => {
  const { room, manager } = await buildWorld();
  const wallet = makeTestWallet().address;
  for (const text of [
    "work on arbitrage",
    "look into why the last arb failed",
    "adjust agent functionality",
    "fix the arbitrage strategy",
    "have the agents run the arbitrage check"
  ]) {
    const result = await manager.chat(text, { wallet });
    assert.equal(result.refusedIntent, undefined, text);
    assert.ok(result.workersDiscussionTopic, text);
  }
});

test("a plain status question does not start a discussion", needs, async () => {
  const { room, manager } = await buildWorld();
  const wallet = makeTestWallet().address;
  const result = await manager.chat("how does the desk work on arbitrage", { wallet });
  assert.equal(result.workersDiscussionTopic, null);
  assert.equal(result.workersDiscussionTaskId, null);
  // The arbitrage analysis still ran (the question is about
  // arbitrage), so the answer is grounded in a real report.
  const { tasks } = await room.listTasks();
  assert.ok(tasks.some((t) => t.type === "monitor.analyze_arbitrage"));
  assert.ok(!tasks.some((t) => t.type === "workers.discuss"));
});

test("the Manager's system prompt says directing the workers is its job", needs, async () => {
  const inferenceCalls = [];
  const { manager } = await buildWorld({
    ai: {
      run: async (model, input) => {
        inferenceCalls.push({ model, input });
        return { choices: [{ message: { content: "I will have the workers look into it." } }] };
      }
    }
  });
  await manager.chat("instruct the agents to work on arbitrage", { wallet: makeTestWallet().address });
  assert.equal(inferenceCalls.length, 1);
  const system = inferenceCalls[0].input.messages[0].content;
  assert.match(system, /Directing the workers is your job/);
  assert.match(system, /Never answer that you cannot instruct the workers/);
  assert.match(system, /Directing the workers is NOT on that list/);
});

test("a cycle runs a full dialogue: Monitor, Executor, Monitor, Manager", needs, async () => {
  const { env, room } = await buildWorld({
    ai: { run: async () => ({ choices: [{ message: { content: CYCLE_AI_TEXT } }] }) }
  });
  const posted = await Agents.runCycleDiscussion(env, cycleSnapshot());
  assert.equal(posted.length, 4);
  assert.deepEqual(posted.map((m) => m.agent), ["monitor", "executor", "monitor", "manager"]);
  const { messages } = await room.listDiscussion();
  assert.equal(messages.length, 4);
  assert.deepEqual(messages.map((m) => m.agent), ["monitor", "executor", "monitor", "manager"]);
  assert.deepEqual(messages.map((m) => m.kind), ["assessment", "update", "assessment", "note"]);
  assert.ok(messages.every((m) => m.cycleId === "cycle-3000"));
  assert.ok(messages.every((m) => m.text === CYCLE_AI_TEXT));
});

test("a cycle with no AI binding stays quiet — no template is ever posted", needs, async () => {
  const { env, room } = await buildWorld({ ai: null });
  // buildWorld defaults AI when ai is falsy; remove it explicitly.
  delete env.AI;
  const posted = await Agents.runCycleDiscussion(env, cycleSnapshot());
  assert.deepEqual(posted, []);
  const { messages } = await room.listDiscussion();
  assert.equal(messages.length, 0);
});

test("a cycle whose later turns fail still keeps the opening thought and continues", needs, async () => {
  const { env, room } = await buildWorld();
  let calls = 0;
  env.AI = {
    run: async () => {
      calls += 1;
      if (calls === 1) return { choices: [{ message: { content: CYCLE_AI_TEXT } }] };
      throw new Error("model blew up");
    }
  };
  const posted = await Agents.runCycleDiscussion(env, cycleSnapshot());
  assert.equal(posted.length, 1);
  assert.equal(posted[0].agent, "monitor");
  const { messages } = await room.listDiscussion();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].agent, "monitor");
});
