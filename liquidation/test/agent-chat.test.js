// Manager-only chat contract: every user message reaches the Manager.
// Monitor and Executor remain specialist workers, never user-facing chat
// destinations. Legacy @mentions and agent fields are ignored as routing
// hints; the Manager may delegate read-only analysis itself.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";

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

test("all user chat messages reach the Manager regardless of legacy addressing", needs, async () => {
  const { env, manager, monitor, executor } = await buildWorld();
  let calls = 0;
  env.AI = { run: async () => ({ choices: [{ message: { content: `Manager response ${++calls}.` } }] }) };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const messages = [
    { message: "@monitor what is the latest block?" },
    { message: "@executor do you have a pending proposal?" },
    { message: "what is your status?", agent: "monitor" },
    { message: "@executor what is your status?", agent: "monitor" },
    { message: "hello all agents", agent: "team" }
  ];
  for (const body of messages) {
    const res = await callApi(env, "POST", "/api/chat", { session, body });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.agent, "manager");
    assert.equal(res.json.aiAnswered, true);
  }
  assert.equal(calls, messages.length);
  assert.equal(manager.state.chatHistoryByWallet[session.address.toLowerCase()].length, messages.length * 2);
  assert.equal(await monitor.getChatHistory().then((items) => items.length), 0);
  assert.equal(await executor.getChatHistory().then((items) => items.length), 0);
});

test("Manager can delegate a user's strategy direction to read-only analysis", needs, async () => {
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
  env.AI = { run: async () => "I will test the arbitrage hypothesis against the latest evidence." };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", {
    session,
    body: { message: "analyze arbitrage opportunities and report what the scanner sees" }
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "manager");
  const { tasks } = await room.listTasks();
  const research = tasks.find((task) => task.type === "monitor.analyze_arbitrage");
  assert.ok(research, "Manager should create the explicit Monitor analysis task");
  assert.equal(research.assignedTo, "monitor");
  assert.equal(research.status, "completed");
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
      return "I have the previous Monitor hypothesis in view and will test it against fresh quotes.";
    }
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", {
    session,
    body: { message: "What should the team test next?" }
  });
  assert.equal(res.status, 200, res.text);
  const system = messages.find((item) => item.role === "system")?.content || "";
  assert.match(system, /PERSISTENT_TEAM_MEMORY=/);
  assert.match(system, /previously observed stale route/);
  assert.match(system, /open/i);
});

test("Manager receives wallet-scoped strategy guidance in its future context", needs, async () => {
  const { env, manager } = await buildWorld();
  const calls = [];
  env.AI = { run: async (_model, input) => {
    calls.push(input);
    return "I will test that direction against the evidence.";
  } };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const direction = "Going forward, concentrate on DEX arbitrage and test whether the strongest routes survive fees.";
  await callApi(env, "POST", "/api/chat", { session, body: { message: direction } });
  assert.equal(manager.state.operatorGuidance.length, 1);
  assert.equal(manager.state.operatorGuidance[0].wallet, session.address.toLowerCase());
  await callApi(env, "POST", "/api/chat", { session, body: { message: "What should we investigate next?" } });
  assert.ok(calls[1].messages[0].content.includes(direction));
});

test("Manager conversation history is private to each wallet", needs, async () => {
  const { env, manager } = await buildWorld();
  env.AI = { run: async (_model, input) => {
    const user = input.messages.filter((item) => item.role === "user").at(-1)?.content || "";
    return `Reply to ${user}.`;
  } };
  const walletA = await loginWallet(callApi, env, makeTestWallet());
  const walletB = await loginWallet(callApi, env, makeTestWallet());
  await callApi(env, "POST", "/api/chat", { session: walletA, body: { message: "private message from wallet A" } });
  await callApi(env, "POST", "/api/chat", { session: walletB, body: { message: "private message from wallet B" } });
  const statusA = await callApi(env, "GET", "/api/status", { session: walletA });
  const statusB = await callApi(env, "GET", "/api/status", { session: walletB });
  assert.equal(statusA.json.manager.history.length, 2);
  assert.equal(statusB.json.manager.history.length, 2);
  assert.match(statusA.json.manager.history[0].content, /wallet A/);
  assert.doesNotMatch(JSON.stringify(statusA.json.manager.history), /wallet B/);
  assert.match(statusB.json.manager.history[0].content, /wallet B/);
  assert.doesNotMatch(JSON.stringify(statusB.json.manager.history), /wallet A/);
  const roomA = await callApi(env, "GET", "/api/manager/messages", { session: walletA });
  const roomB = await callApi(env, "GET", "/api/manager/messages", { session: walletB });
  assert.doesNotMatch(JSON.stringify(roomA.json.messages), /wallet B/);
  assert.doesNotMatch(JSON.stringify(roomB.json.messages), /wallet A/);
  assert.equal((await manager.getStatus()).chatHistoryByWallet, undefined, "shared status must not expose private transcripts");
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
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", {
    session,
    body: { message: "Does gross profit already include the Aave liquidation bonus?" }
  });
  assert.equal(res.status, 200, res.text);
  const system = messages.find((item) => item.role === "system")?.content || "";
  assert.match(system, /liquidation bonus is already included/i);
  assert.match(system, /must never be added again/i);
  assert.match(system, /L2 \+ L1 \+ operator fee/i);
});

test("an execution request is refused and nothing changes", needs, async () => {
  const { env, executor, room } = await buildWorld();
  const session = await loginWallet(callApi, env, makeTestWallet());
  const before = (await executor.getStatus()).proposals;
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "approve proposal abc and execute it now" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "manager");
  assert.equal(res.json.refusedIntent, "execution_request");
  assert.match(res.json.answer, /couldn't reach the AI model|could not produce a safe response/i);
  assert.deepEqual((await executor.getStatus()).proposals, before);
  assert.equal((await executor.getStatus()).autoEnabled, false);
  const messages = (await room.listManagerMessages()).messages;
  assert.ok(messages.some((m) => m.speaker === "manager" && /couldn't reach the AI model|could not produce a safe response/i.test(m.text)));
});

test("the Manager returns an honest notice when its AI is unavailable", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => { throw new Error("AI down"); } };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "what is the latest block?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "manager");
  assert.equal(res.json.aiAnswered, false);
  assert.match(res.json.answer, /couldn't reach the AI model/);
});

test("the Manager returns an honest notice when there is no AI binding", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "what is the Executor mode?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "manager");
  assert.equal(res.json.aiAnswered, false);
  assert.match(res.json.answer, /couldn't reach the AI model/);
});

test("/api/status exposes only the Manager as the user chat history", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => "Manager here: all quiet." };
  const session = await loginWallet(callApi, env, makeTestWallet());
  await callApi(env, "POST", "/api/chat", { session, body: { message: "@monitor hello" } });
  const res = await callApi(env, "GET", "/api/status", { session });
  assert.equal(res.status, 200, res.text);
  assert.ok(Array.isArray(res.json.manager.history));
  assert.equal(res.json.manager.history.length, 2);
  assert.ok(!res.json.monitor.chatHistory?.length);
  assert.ok(!res.json.executor.chatHistory?.length);
});
