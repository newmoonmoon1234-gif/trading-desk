// Multi-turn conversation tests (POST /api/chat): a chat must carry
// a conversation, not just answer one message. The second message
// the user sends to an agent must reach that agent's AI with the
// first exchange in the history, so the agent can answer in context
// ("what did I just ask?" / "and the block I mentioned?"). Each
// agent keeps its own thread (Manager, Monitor, Executor separate),
// the Manager's thread is served through /api/status so the console
// can rehydrate it after a reload, and the client-side threads are
// hydrated from the same payloads.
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

test("chat conversation deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

// The Manager is the default chat partner. Its second answer must be
// built with the first exchange in the AI's history, so it can refer
// back to what the user said.
test("a Manager chat carries a conversation: the second message sees the first", needs, async () => {
  const { env, manager } = await buildWorld();
  const aiCalls = [];
  env.AI = {
    run: async (_model, input) => {
      aiCalls.push(structuredClone(input?.messages || []));
      return `Manager answer ${aiCalls.length}.`;
    }
  };
  const session = await loginAs(env, makeTestWallet());
  const first = await callApi(env, "POST", "/api/chat", { session, body: { message: "what is the latest block?", agent: "manager" } });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.agent, "manager");
  const second = await callApi(env, "POST", "/api/chat", { session, body: { message: "and what did I just ask you about?", agent: "manager" } });
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.agent, "manager");
  // The AI saw the first exchange when answering the second message.
  assert.equal(aiCalls.length, 2, "expected two AI calls");
  const secondMessages = aiCalls[1];
  const userTexts = secondMessages.filter((m) => m.role === "user").map((m) => m.content);
  assert.ok(userTexts.some((t) => t.includes("what is the latest block?")), "second AI call should include the first user message");
  assert.ok(userTexts.some((t) => t.includes("and what did I just ask you about?")), "second AI call should include the second user message");
  assert.ok(secondMessages.some((m) => m.role === "assistant" && m.content.includes("Manager answer 1")), "second AI call should include the first assistant reply");
  // The stored thread has both exchanges, in order.
  const history = manager.state.history;
  assert.equal(history.length, 4);
  assert.equal(history[0].content, "what is the latest block?");
  assert.equal(history[2].content, "and what did I just ask you about?");
});

// Same carry-over for the Monitor: its own thread, separate from the
// Manager's, and the second message sees the first.
test("a Monitor chat carries a conversation: the second message sees the first", needs, async () => {
  const { env, monitor, manager } = await buildWorld();
  const aiCalls = [];
  env.AI = {
    run: async (_model, input) => {
      aiCalls.push(structuredClone(input?.messages || []));
      return `Monitor answer ${aiCalls.length}.`;
    }
  };
  const session = await loginAs(env, makeTestWallet());
  const first = await callApi(env, "POST", "/api/chat", { session, body: { message: "@monitor what is the latest block?" } });
  assert.equal(first.status, 200, first.text);
  const second = await callApi(env, "POST", "/api/chat", { session, body: { message: "@monitor and how many candidates are stored?" } });
  assert.equal(second.status, 200, second.text);
  assert.equal(aiCalls.length, 2, "expected two AI calls");
  const secondMessages = aiCalls[1];
  const userTexts = secondMessages.filter((m) => m.role === "user").map((m) => m.content);
  assert.ok(userTexts.some((t) => t.includes("what is the latest block?")), "second AI call should include the first user message");
  assert.ok(secondMessages.some((m) => m.role === "assistant" && m.content.includes("Monitor answer 1")), "second AI call should include the first assistant reply");
  const history = await monitor.getChatHistory();
  assert.equal(history.length, 4);
  // The Manager's thread is untouched by the Monitor chats.
  assert.equal(manager.state.history.length, 0);
});

// Same carry-over for the Executor.
test("an Executor chat carries a conversation: the second message sees the first", needs, async () => {
  const { env, executor } = await buildWorld();
  const aiCalls = [];
  env.AI = {
    run: async (_model, input) => {
      aiCalls.push(structuredClone(input?.messages || []));
      return `Executor answer ${aiCalls.length}.`;
    }
  };
  const session = await loginAs(env, makeTestWallet());
  const first = await callApi(env, "POST", "/api/chat", { session, body: { message: "@executor do you have a pending proposal?" } });
  assert.equal(first.status, 200, first.text);
  const second = await callApi(env, "POST", "/api/chat", { session, body: { message: "@executor what mode are you in?" } });
  assert.equal(second.status, 200, second.text);
  assert.equal(aiCalls.length, 2, "expected two AI calls");
  const secondMessages = aiCalls[1];
  const userTexts = secondMessages.filter((m) => m.role === "user").map((m) => m.content);
  assert.ok(userTexts.some((t) => t.includes("do you have a pending proposal?")), "second AI call should include the first user message");
  assert.ok(secondMessages.some((m) => m.role === "assistant" && m.content.includes("Executor answer 1")), "second AI call should include the first assistant reply");
  const history = await executor.getChatHistory();
  assert.equal(history.length, 4);
});

// Every public chat request, including legacy agent addressing, belongs
// to the single Manager conversation.
test("/api/status serves one Manager chat history for every chat message", needs, async () => {
  const { env } = await buildWorld();
  env.AI = { run: async () => "Manager answer." };
  const session = await loginAs(env, makeTestWallet());
  await callApi(env, "POST", "/api/chat", { session, body: { message: "hello manager, what is the latest block?", agent: "manager" } });
  env.AI = { run: async () => "Monitor answer." };
  await callApi(env, "POST", "/api/chat", { session, body: { message: "@monitor what is the latest block?" } });
  const status = await callApi(env, "GET", "/api/status", { session });
  assert.equal(status.status, 200, status.text);
  assert.ok(Array.isArray(status.json.manager?.history), "manager.history should be an array in /api/status");
  assert.equal(status.json.manager.history.length, 4, "both messages should remain in the Manager conversation");
  assert.equal(status.json.manager.history[0].content, "hello manager, what is the latest block?");
  assert.equal(status.json.manager.history[2].content, "what is the latest block?");
  assert.ok(!status.json.monitor?.chatHistory?.length, "workers are not user-facing chat destinations");
});

// The console chat must never leave the input stuck disabled: the
// request is bounded (AbortController + timeout) and the user sees a
// "thinking" bubble while the bot works, so a slow AI reply reads as
// the bot working, not a dead chat box. The timeout message tells
// the user to try again, and the input is re-enabled.
test("the console chat is bounded and shows a thinking state (public/app.js)", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.ok(source.includes("CHAT_TIMEOUT_MS"), "app.js must bound the chat request with CHAT_TIMEOUT_MS");
  assert.ok(source.includes("AbortController"), "app.js must use an AbortController for the chat request");
  assert.ok(source.includes("controller.abort()"), "app.js must abort the chat request on timeout");
  assert.ok(source.includes("showThinking"), "app.js must show a thinking bubble while the chat reply is pending");
  assert.ok(source.includes("Thinking…"), "app.js must render a Thinking… bubble");
  assert.ok(source.includes("That reply took too long"), "app.js must tell the user a timed-out reply can be retried");
  const styles = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.ok(styles.includes(".chat-bubble.thinking"), "styles.css must style the thinking bubble");
});

// A chat that is refused (execution / control / secret request) still
// records the exchange in that agent's thread, so the refusal itself
// is part of the conversation and the next message has context.
test("a refused chat is recorded in the thread, so the conversation keeps its context", needs, async () => {
  const { env, room } = await buildWorld();
  env.AI = { run: async () => "Executor answer." };
  const session = await loginAs(env, makeTestWallet());
  const refused = await callApi(env, "POST", "/api/chat", { session, body: { message: "@executor approve the pending proposal now", agent: "executor" } });
  assert.equal(refused.status, 200, refused.text);
  assert.ok(refused.json.refusedIntent, "expected a refused intent");
  const messages = (await room.listManagerMessages()).messages;
  assert.ok(messages.some((m) => m.speaker === "user" && /approve the pending proposal/i.test(m.text)), "the request should be recorded in the Manager room");
  assert.ok(messages.some((m) => m.speaker === "manager" && /could not produce a safe response|couldn't reach the AI model/i.test(m.text)), "the non-canned safety notice should be recorded in the Manager room");
});
