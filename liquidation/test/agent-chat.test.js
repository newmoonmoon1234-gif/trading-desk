// Per-agent chat tests (POST /api/chat): the user can address the
// Manager, the Monitor, or the Executor — by the `agent` field or by
// an @mention at the start of the message — and the addressed agent
// answers from its own state, labelled with its own name. The guard
// still applies to every agent: an execution / control / secret
// request is refused verbatim, nothing is executed or changed. A
// chat always answers, even when the AI is unavailable (the
// deterministic grounded fallback), and the workers' histories are
// served through /api/status.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
async function loginAs(env, wallet, opts) {
  return loginWallet(callApi, env, wallet, opts);
}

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
    SCANNER_PREP_TOKEN: "scanner-prep-secret",
    MONITOR_ADAPTER_TOKEN: "monitor-adapter-secret",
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

test("agent-chat deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

test("a chat addressed to @monitor is answered by the Monitor from its own state", needs, async () => {
  const { env, monitor } = await buildWorld();
  env.AI = {
    run: async () => "Monitor here: latest block 12345, 2 candidates stored, live reads ok."
  };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "@monitor what is the latest block?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "monitor");
  assert.match(res.json.answer, /Monitor here/);
  assert.equal(res.json.monitorStatus, "not_configured");
  // The exchange is recorded in the Monitor's own history, not the
  // Manager's.
  const history = await monitor.getChatHistory();
  assert.equal(history.length, 2);
  assert.equal(history[0].role, "user");
  assert.equal(history[0].content, "what is the latest block?");
  assert.equal(history[1].role, "assistant");
  assert.match(history[1].content, /Monitor here/);
});

test("a chat addressed to @executor is answered by the Executor from its own state", needs, async () => {
  const { env, executor } = await buildWorld();
  env.AI = {
    run: async () => "Executor here: mode manual, no pending proposal, 0 proposals recorded."
  };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "@executor do you have a pending proposal?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "executor");
  assert.match(res.json.answer, /Executor here/);
  const history = await executor.getChatHistory();
  assert.equal(history.length, 2);
  assert.equal(history[1].role, "assistant");
  assert.match(history[1].content, /Executor here/);
});

test("an agent field routes the chat without an @mention", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => "Monitor here: all quiet." };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "what is your status?", agent: "monitor" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "monitor");
});

test("an @mention wins over the agent field", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => "Executor here: all quiet." };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "@executor what is your status?", agent: "monitor" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "executor");
});

test("no addressee still goes to the Manager", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => "Manager here: all three agents are ready." };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "what is the current status?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "manager");
  assert.match(res.json.answer, /Manager here/);
});

test("team chat puts the user and all three agents in one shared roundtable", needs, async () => {
  const { env, room, manager } = await buildWorld();
  env.AI = {
    run: async () => "I reviewed the available evidence. We should challenge the assumptions and verify net outcomes before prioritizing."
  };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", {
    session,
    body: { message: "hello all agents", agent: "team" }
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "team");
  assert.equal(res.json.teamRoundtable, true);
  assert.equal(res.json.teamDiscussionStarted, true);
  const { messages } = await room.listDiscussion();
  assert.deepEqual(
    messages.map((message) => message.agent),
    ["user", "manager", "monitor", "executor", "monitor", "manager"]
  );
  assert.ok(messages.every((message) => typeof message.text === "string" && message.text.length > 0));
  const task = (await room.listTasks()).tasks.find((item) => item.type === "workers.discuss");
  assert.ok(task, "team roundtable should have a persisted task record");
  assert.equal(task.status, "completed");
  assert.ok(manager.state.history.length >= 2, "Manager keeps its private conversational history as well");
});

test("team chat assigns explicit arbitrage research to the Monitor", needs, async () => {
  const { env, room, monitor } = await buildWorld();
  monitor.state = {
    ...monitor.state,
    status: "connected",
    candidates: [{
      id: "arb-candidate-1",
      strategyId: "dex_arbitrage",
      pair: "WETH/USDC",
      grossProfitUsd: 8,
      netProfitUsd: 2,
      simulationStatus: "passed",
      updatedAt: new Date().toISOString()
    }]
  };
  env.AI = {
    run: async () => "I reviewed the available evidence. We should verify the quote freshness and net outcome before prioritizing."
  };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", {
    session,
    body: { message: "@all analyze arbitrage opportunities", agent: "manager" }
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "team");
  const { tasks } = await room.listTasks();
  const research = tasks.find((task) => task.type === "monitor.analyze_arbitrage");
  assert.ok(research, "Manager should create the explicit Monitor analysis task");
  assert.equal(research.assignedTo, "monitor");
  assert.equal(research.status, "completed");
  const { messages } = await room.listDiscussion();
  const monitorReport = messages.find((message) =>
    message.agent === "monitor" && /monitor\.analyze_arbitrage:/.test(message.text)
  );
  assert.ok(monitorReport, "Monitor's completed analysis report should appear in the shared chat");
  assert.match(monitorReport.text, /arbitrage/i);
});

test("Manager chat reads durable team hypotheses and validated lessons", needs, async () => {
  const { env, room } = await buildWorld();
  await room.postThreadIdea({
    agent: "monitor",
    kind: "hypothesis",
    text: "Fresh WETH/USDC quote blocks should outperform the previously observed stale route.",
    cycleId: "scan-9001",
    grounding: { numbers: [], sources: ["cycle:scan-9001"] },
    test: {
      proves: "The next quote is newer than the source snapshot.",
      kills: "The next quote is stale again.",
      nextStep: "Compare quoteBlock and sourceBlock on the next cycle."
    },
    dimension: { strategyId: "dex_arbitrage", pair: "WETH/USDC" }
  });
  let messages = [];
  env.AI = {
    run: async (_model, input) => {
      messages = structuredClone(input?.messages || []);
      return "I have the previous Monitor hypothesis in view and will ask the team to test it against fresh quotes.";
    }
  };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", {
    session,
    body: { message: "What should the team test next?", agent: "manager" }
  });
  assert.equal(res.status, 200, res.text);
  const system = messages.find((item) => item.role === "system")?.content || "";
  assert.match(system, /PERSISTENT_TEAM_MEMORY=/);
  assert.match(system, /previously observed stale route/);
  assert.match(system, /open/i);
});

test("Manager explains that the Aave liquidation bonus is already included in gross profit", needs, async () => {
  const { env } = await buildWorld();
  let messages = [];
  env.AI = {
    run: async (_model, input) => {
      messages = structuredClone(input?.messages || []);
      return "The Aave liquidation bonus is already included in the collateral amount received and the gross estimate.";
    }
  };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", {
    session,
    body: { message: "Does gross profit already include the Aave liquidation bonus?", agent: "manager" }
  });
  assert.equal(res.status, 200, res.text);
  const system = messages.find((item) => item.role === "system")?.content || "";
  assert.match(system, /liquidation bonus is already included/i);
  assert.match(system, /must never be added again/i);
  assert.match(system, /L2 \+ L1 \+ operator fee/i);
});

test("an execution request to a worker is refused and nothing changes", needs, async () => {
  const { env, executor } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const before = (await executor.getStatus()).proposals;
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "@executor approve proposal abc and execute it now" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "executor");
  assert.equal(res.json.refusedIntent, "execution_request");
  assert.match(res.json.answer, /can't authorize/i);
  assert.deepEqual((await executor.getStatus()).proposals, before);
  assert.equal((await executor.getStatus()).autoEnabled, false);
  const history = await executor.getChatHistory();
  assert.ok(history.some((m) => m.role === "assistant" && /can't authorize/i.test(m.content)));
});

test("a worker chat returns an honest notice — not a canned report — when the AI is unavailable", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => { throw new Error("AI down"); } };
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "@monitor what is the latest block?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "monitor");
  assert.equal(res.json.aiAnswered, false);
  assert.match(res.json.answer, /couldn't reach the AI model/);
  assert.doesNotMatch(res.json.answer, /Monitor here|Status not_configured/);
});

test("a worker chat returns an honest notice — not a canned report — when there is no AI binding at all", needs, async () => {
  const { env } = await buildWorld();
  // env.AI is deliberately left unset: the chat must say plainly that
  // no answer was generated, not pretend a canned status report is
  // the Executor speaking.
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "@executor what is your mode?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "executor");
  assert.equal(res.json.aiAnswered, false);
  assert.match(res.json.answer, /couldn't reach the AI model/);
  assert.doesNotMatch(res.json.answer, /Executor here|mode manual/);
});

test("/api/status serves the workers' chat histories", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => "Monitor here: all quiet." };
  const session = await loginAs(env, makeTestWallet());
  await callApi(env, "POST", "/api/chat", { session, body: { message: "@monitor hello" } });
  const res = await callApi(env, "GET", "/api/status", { session });
  assert.equal(res.status, 200, res.text);
  assert.ok(Array.isArray(res.json.monitor.chatHistory), "monitor chatHistory present");
  assert.equal(res.json.monitor.chatHistory.length, 2);
  assert.equal(res.json.monitor.chatHistory[0].content, "hello");
  assert.ok(Array.isArray(res.json.executor.chatHistory), "executor chatHistory present");
  assert.equal(res.json.executor.chatHistory.length, 0);
});
