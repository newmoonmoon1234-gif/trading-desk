// Manager chat AI + Executor live-execution status tests.
//
// Regression for the 2026-11-30 user-manager chat report:
//   (1) the Manager always answered "my AI reply is unavailable";
//   (2) it said the Executor is "on simulation only".
//
// Root causes:
//   (1) gpt-oss-120b answers through the Workers AI binding in the
//       OpenAI-compatible chat-completion shape
//       { choices: [{ message: { content } }] }, but every AI call
//       site read only `result.response` / `result.output_text`, so
//       every answer came back "" and the fallback fired. On top of
//       that the token/timeout budgets (700/300/120 tokens, 15s/10s/3s)
//       starve a slow reasoning model that burns tokens thinking
//       before it answers (a trivial prompt took ~14s via the API and
//       returned empty content at max_tokens=10).
//   (2) ExecutorAgent.initialState.status was the hardcoded
//       "simulation_only" — a leftover from before live execution was
//       authorized — and nothing ever updated it, so the desk chip and
//       the Manager fallback reported simulation-only while
//       LIVE_EXECUTION_ENABLED=true and the arb + Morpho execution
//       gates were on.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
import { extractAiText, generateDiscussionText } from "../src/domain/discussion-ai.js";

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

async function buildWorld({ live = "true" } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: live,
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: "5",
    PROPOSAL_TTL_MS: "180000",
    SCANNER_PREP_TOKEN: "test-scanner-prep-token",
    MONITOR_ADAPTER_TOKEN: "test-monitor-adapter-token",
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

test("manager-chat-ai deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

// --- extractAiText: every Workers AI response shape ---------------------

test("extractAiText reads every Workers AI response shape", () => {
  assert.equal(extractAiText("plain string"), "plain string");
  assert.equal(extractAiText({ response: "from response" }), "from response");
  assert.equal(extractAiText({ output_text: "from output_text" }), "from output_text");
  assert.equal(
    extractAiText({ choices: [{ message: { content: "from choices", reasoning_content: "thinking" } }] }),
    "from choices"
  );
  assert.equal(extractAiText({ choices: [{ text: "from choice text" }] }), "from choice text");
  assert.equal(extractAiText({}), "");
  assert.equal(extractAiText(null), "");
  assert.equal(extractAiText(undefined), "");
  assert.equal(extractAiText({ choices: [{ message: { content: "" } }] }), "");
});

// --- Chat uses a chat-completion-shaped AI answer -----------------------

test("manager chat uses the AI answer when the model returns the chat-completion shape", needs, async () => {
  const { env } = await buildWorld();
  // Exactly what gpt-oss-120b returns through the binding: choices with a
  // message content (plus reasoning_content the extractor ignores).
  const inferenceCalls = [];
  env.AI = {
    run: async (model, input) => {
      inferenceCalls.push({ model, input });
      return {
        choices: [{
          message: {
            content: "Manager here: the desk is live and the Executor is ready.",
            reasoning_content: "The user asked about the desk."
          },
          finish_reason: "stop"
        }]
      };
    }
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "how is the desk doing?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "manager");
  assert.match(res.json.answer, /Manager here: the desk is live/);
  assert.doesNotMatch(res.json.answer, /AI reply is unavailable/);
  assert.equal(res.json.aiAnswered, true);
  assert.equal(res.json.aiError, null);
  assert.equal(inferenceCalls.length, 1);
  assert.equal(inferenceCalls[0].model, "@cf/openai/gpt-oss-120b");
  assert.equal(inferenceCalls[0].input.chat_template_kwargs, undefined, "do not send GLM-only template options to GPT-OSS");
  assert.ok(inferenceCalls[0].input.max_tokens <= 1400, "Manager has a larger bounded reasoning budget");
  assert.match(inferenceCalls[0].input.messages[0].content, /operator proposes a direction, take it seriously/);
  assert.match(inferenceCalls[0].input.messages[0].content, /Never direct anyone to initiate liquidation/);
});

test("Manager remembers wallet-scoped strategy guidance and uses it in later turns", needs, async () => {
  const { env, manager } = await buildWorld();
  const calls = [];
  env.AI = {
    run: async (_model, input) => {
      calls.push(input);
      return { choices: [{ message: { content: "I will test that direction against the live evidence." } }] };
    }
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const direction = "Going forward, concentrate on quote freshness analysis and test whether stale routes are being filtered.";
  await callApi(env, "POST", "/api/chat", { session, body: { message: direction } });
  assert.equal(manager.state.operatorGuidance.length, 1);
  assert.equal(manager.state.operatorGuidance[0].wallet, session.address.toLowerCase());
  assert.equal(manager.state.operatorGuidance[0].text, direction);
  await callApi(env, "POST", "/api/chat", { session, body: { message: "What should we investigate next?" } });
  assert.ok(calls[1].messages[0].content.includes(direction), "future Manager reasoning should include the saved direction");
});

// --- AI failure diagnostics ---------------------------------------------
// A failed reply names the cause (aiError) so the UI can say why:
// no_ai_binding | timeout | empty_response | error.

test("chat with no AI binding reports no_ai_binding, not a generic failure", needs, async () => {
  const { env } = await buildWorld();
  // env has no AI binding at all.
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "how is the desk doing?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.aiAnswered, false);
  assert.equal(res.json.aiError, "no_ai_binding");
  assert.match(res.json.answer, /couldn't reach the AI model/);
});

test("chat with an empty model response reports empty_response", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => ({ choices: [{ message: { content: "   " } }] }) };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "how is the desk doing?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.aiAnswered, false);
  assert.equal(res.json.aiError, "empty_response");
});

test("chat with a model that never answers reports timeout", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: () => new Promise(() => {}) };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "how is the desk doing?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.aiAnswered, false);
  assert.equal(res.json.aiError, "timeout");
});

test("chat with a throwing model reports error", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => { throw new Error("boom"); } };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "how is the desk doing?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.aiAnswered, false);
  assert.equal(res.json.aiError, "error");
});

// --- Manager assigns analysis tasks to the workers ---------------------
// Owner direction 2026-11-30: the Manager assigns work, the workers
// report back. A user message asking for a check runs the matching
// read-only Monitor analysis; the findings go into the answer and
// the Manager room — the Manager no longer says it cannot assign
// tasks.

test("manager chat assigns an arbitrage check to the Monitor and reports what it found", needs, async () => {
  const { env, monitor } = await buildWorld();
  monitor.state = {
    ...monitor.state,
    status: "connected",
    cycleId: "task-cycle",
    latestBlock: 1000,
    indexedBlock: 999,
    candidates: [
      { id: "arb-1", strategyId: "dex_arbitrage", pair: "WETH/USDC", buyVenue: "Uniswap V3", sellVenue: "Aerodrome", grossProfitUsd: 40, netProfitUsd: 12, simulationStatus: "passed" },
      { id: "arb-2", strategyId: "dex_arbitrage", pair: "cbBTC/USDC", buyVenue: "PancakeSwap V3", sellVenue: "Uniswap V3", grossProfitUsd: 30, netProfitUsd: 5, simulationStatus: "failed" },
      { id: "liq-1", strategyId: "aave_liquidation", pair: "WETH", healthFactor: 0.98, netProfitUsd: 8, simulationStatus: "passed" },
    ],
  };
  env.AI = {
    run: async () => ({ choices: [{ message: { content: "I asked Monitor to check arbitrage: 2 opportunities, best net $12.00." } }] })
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "check for arbitrage opportunities" } });
  assert.equal(res.status, 200, res.text);
  assert.match(res.json.answer, /2 opportunities, best net \$12/);
  // The task + report are in the Manager room for the audit trail.
  const room = await callApi(env, "GET", "/api/manager/messages", { session });
  assert.equal(room.status, 200, room.text);
  const tasks = room.json.messages.filter((m) => m.kind === "task");
  assert.ok(tasks.some((m) => /monitor\.analyze_arbitrage/.test(m.text)), "arbitrage task assigned");
  const reports = room.json.messages.filter((m) => m.kind === "report" && m.speaker === "monitor");
  assert.ok(
    reports.some((m) => /2 arbitrage opportunities/.test(m.text) && /best estimated net \$12\.00/.test(m.text)),
    "Monitor report recorded"
  );
});

test("manager chat assigns a Morpho check and reports an empty result plainly", needs, async () => {
  const { env, monitor } = await buildWorld();
  monitor.state = {
    ...monitor.state,
    status: "connected",
    cycleId: "task-cycle-2",
    latestBlock: 1000,
    indexedBlock: 999,
    candidates: [
      { id: "m-1", strategyId: "morpho_lending", marketId: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836", market: "cbBTC/USDC", score: 50.93, qualifies: true, publishedSupplyApy: 0.05, sustainableSupplyApy: 0.0424 },
    ],
  };
  env.AI = {
    run: async () => ({ choices: [{ message: { content: "I asked Monitor to check Morpho: 1 market evaluated, best score 50.93." } }] })
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "check the morpho lending markets" } });
  assert.equal(res.status, 200, res.text);
  assert.match(res.json.answer, /1 market evaluated, best score 50\.93/);
  const room = await callApi(env, "GET", "/api/manager/messages", { session });
  assert.equal(room.status, 200, room.text);
  assert.ok(room.json.messages.some((m) => m.kind === "task" && /monitor\.analyze_morpho/.test(m.text)));
  assert.ok(room.json.messages.some((m) => m.kind === "report" && /1 Morpho markets evaluated/.test(m.text)));
});

test("manager chat directs the workers to discuss any topic the operator names", needs, async () => {
  const { env } = await buildWorld();
  // One mock serves the Manager's answer and both workers' replies.
  env.AI = {
    run: async () => ({ choices: [{ message: { content: "I asked the workers to talk it through — their replies are in the thread." } }] })
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", {
    session,
    body: { message: "ask the workers to discuss whether we should focus on arbitrage or liquidations" }
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.workersDiscussionTopic, "ask the workers to discuss whether we should focus on arbitrage or liquidations");
  // The exchange ran (inline in the test harness) and landed in the
  // workers' thread: the topic plus Monitor, Executor, and Monitor's
  // one bounded follow-up reply.
  const discussion = await callApi(env, "GET", "/api/discussion", { session });
  assert.equal(discussion.status, 200, discussion.text);
  assert.equal(discussion.json.messages.length, 5);
  assert.equal(discussion.json.messages[0].agent, "user");
  assert.match(discussion.json.messages[0].text, /focus on arbitrage or liquidations/);
  assert.deepEqual(
    discussion.json.messages.slice(1).map((message) => message.agent),
    ["monitor", "executor", "monitor", "manager"]
  );
  // The direction is a persistent task, completed with the exchange.
  assert.ok(res.json.workersDiscussionTaskId);
  const tasks = await callApi(env, "GET", "/api/manager/tasks", { session });
  assert.equal(tasks.status, 200, tasks.text);
  const discussTask = tasks.json.tasks.find((t) => t.id === res.json.workersDiscussionTaskId);
  assert.equal(discussTask.type, "workers.discuss");
  assert.equal(discussTask.status, "completed");
  assert.match(discussTask.report, /4 message\(s\) posted/);
  // The direction is in the Manager room for the audit trail.
  const room = await callApi(env, "GET", "/api/manager/messages", { session });
  assert.ok(room.json.messages.some((m) => m.kind === "task" && /asked the workers to discuss/.test(m.text)));
});

test("a plain status question does not direct the workers", needs, async () => {
  const { env } = await buildWorld();
  env.AI = {
    run: async () => ({ choices: [{ message: { content: "The desk is live." } }] })
  };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "how is the desk doing?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.workersDiscussionTopic, null);
});

// --- Executor status: no more "simulation only" -------------------------

test("executor resting status is idle, not simulation_only", needs, async () => {
  const { executor } = await buildWorld();
  assert.equal(executor.initialState.status, "idle");
  const status = await executor.getStatus();
  assert.equal(status.status, "idle");
  assert.equal(status.liveExecutionEnabled, true);
});

test("executor getStatus maps a stored simulation_only to idle and reports the live flag", needs, async () => {
  const { executor } = await buildWorld({ live: "true" });
  // Simulate the persisted pre-fix DO state.
  executor.state = { ...structuredClone(executor.initialState), status: "simulation_only" };
  const live = await executor.getStatus();
  assert.equal(live.status, "idle");
  assert.equal(live.liveExecutionEnabled, true);

  const { executor: offExecutor } = await buildWorld({ live: "false" });
  offExecutor.state = { ...structuredClone(offExecutor.initialState), status: "simulation_only" };
  const off = await offExecutor.getStatus();
  assert.equal(off.status, "idle");
  assert.equal(off.liveExecutionEnabled, false);
});

test("manager chat returns an honest notice — not a canned report — when the AI is unavailable", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => { throw new Error("AI down"); } };
  const session = await loginWallet(callApi, env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "is the executor live?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.aiAnswered, false);
  assert.match(res.json.answer, /couldn't reach the AI model/);
  assert.doesNotMatch(res.json.answer, /simulation_only|simulation only|live execution enabled/i);
});

// --- Discussion AI also reads the chat-completion shape -----------------

test("generateDiscussionText uses a chat-completion-shaped answer when grounded", needs, async () => {
  const env = {
    AI: {
      run: async () => ({
        choices: [{ message: { content: "I saw 2 candidates at block 12345.", reasoning_content: "x" } }]
      })
    }
  };
  const text = await generateDiscussionText(env, "monitor", "2 candidates, latest block 12345.", ["2", "12345"]);
  assert.equal(text, "I saw 2 candidates at block 12345.");
});
