// Community chat + Help chat + no-preset responses (owner direction
// 2026-12-02): every agent answers with realtime AI, never a preset
// response; the community thread is a public chat every logged-in
// wallet can post in and the Manager answers in; the help chat is a
// separate user↔Manager chat for basic help and general guidance.
//
// Covers: the room community store (post/list/cap/delete), the
// community routes (session-gated read/post, operator-only delete,
// Manager reply in the thread, AI-phrased guard refusal in the
// thread), the help chat (own history, no tasks, no discussion, no
// plans, AI-phrased refusal), the AI retry (a fast failure is
// retried once and still comes back as a real answer), the
// discussion retry (an ungrounded or failed turn is retried once),
// and the UI wiring (Community panel + Help popup in public/).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
import { classifyUserPrompt } from "../src/domain/user-prompt.js";
import { generateDiscussionText } from "../src/domain/discussion-ai.js";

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

// A scripted mock AI: each run() call consumes the next behavior —
// a string (returned as the model answer), an empty string (the
// model answered empty), or an Error (the model call failed).
// `calls` counts how many times the model was invoked.
function makeQueueAi(behaviors) {
  const state = { calls: 0 };
  const ai = {
    get calls() { return state.calls; },
    run: async () => {
      const next = behaviors[Math.min(state.calls, behaviors.length - 1)];
      state.calls += 1;
      if (next instanceof Error) throw next;
      return next;
    }
  };
  return ai;
}

async function buildWorld(ai) {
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
    AI: ai || { run: async () => "Monitor is connected and Executor is idle. No proposals are waiting." }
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

async function loginAs(env, wallet) {
  return loginWallet(callApi, env, wallet);
}

const appJs = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "app.js"), "utf8");
const indexHtml = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "index.html"), "utf8");
const stylesCss = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "styles.css"), "utf8");

test("test deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
});

// ---------------------------------------------------------------- room store

test("the room stores community messages and lists them in order", needs, async () => {
  const { room } = await buildWorld();
  const wallet = makeTestWallet().address;
  const first = await room.postCommunityMessage({ wallet, text: "Has anyone seen a good arb today?" });
  const second = await room.postCommunityMessage({ agent: "manager", text: "Nothing passing simulation right now." });
  assert.equal(first.wallet, wallet.toLowerCase());
  assert.equal(first.agent, null);
  assert.equal(second.agent, "manager");
  assert.equal(second.wallet, null);
  const { messages } = await room.listCommunityMessages();
  assert.equal(messages.length, 2);
  assert.equal(messages[0].id, first.id);
  assert.equal(messages[1].id, second.id);
});

test("the community store caps at 100 messages, oldest first out", needs, async () => {
  const { room } = await buildWorld();
  const wallet = makeTestWallet().address;
  let firstId = null;
  for (let i = 0; i < 101; i++) {
    const posted = await room.postCommunityMessage({ wallet, text: `message ${i}` });
    if (i === 0) firstId = posted.id;
  }
  const { messages } = await room.listCommunityMessages();
  assert.equal(messages.length, 100);
  assert.equal(messages.some((m) => m.id === firstId), false);
  assert.equal(messages[0].text, "message 1");
  assert.equal(messages[99].text, "message 100");
});

test("the room deletes a community message and rejects bad posts", needs, async () => {
  const { room } = await buildWorld();
  const wallet = makeTestWallet().address;
  const posted = await room.postCommunityMessage({ wallet, text: "to delete" });
  await room.postCommunityMessage({ wallet, text: "to keep" });
  const deleted = await room.deleteCommunityMessage(posted.id);
  assert.equal(deleted.id, posted.id);
  const { messages } = await room.listCommunityMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, "to keep");
  await assert.rejects(() => room.deleteCommunityMessage("missing-id"), /not found/i);
  await assert.rejects(() => room.postCommunityMessage({ wallet, text: "   " }), /between 1 and 2,000/i);
  await assert.rejects(() => room.postCommunityMessage({ agent: "monitor", text: "impersonating" }), /Only the Manager/i);
});

// ---------------------------------------------------------------- routes

test("community read and post need a session; post stores the message and the Manager answers in the thread", needs, async () => {
  const ai = makeQueueAi(["The desk is calm — Monitor is connected and nothing is passing simulation right now."]);
  const { env } = await buildWorld(ai);
  const noSession = await callApi(env, "GET", "/api/community/messages");
  assert.equal(noSession.status, 401);
  const session = await loginAs(env, makeTestWallet());
  const posted = await callApi(env, "POST", "/api/community/message", { session, body: { message: "What is the desk doing right now?" } });
  assert.equal(posted.status, 200, posted.text);
  assert.equal(posted.json.message.text, "What is the desk doing right now?");
  const listed = await callApi(env, "GET", "/api/community/messages", { session });
  assert.equal(listed.status, 200, listed.text);
  assert.equal(listed.json.messages.length, 2, "user message + Manager reply");
  assert.equal(listed.json.messages[0].agent, null);
  assert.equal(listed.json.messages[1].agent, "manager");
  assert.match(listed.json.messages[1].text, /desk is calm/);
});

test("a community execution request gets an AI-phrased refusal in the thread, not the fixed string", needs, async () => {
  const phrased = "I can't run a trade from this chat — approvals still need the operator wallet, an explicit Approve click, and a wallet signature. I can show you the proposal and its checks instead.";
  const ai = makeQueueAi([phrased]);
  const { env } = await buildWorld(ai);
  const session = await loginAs(env, makeTestWallet());
  const posted = await callApi(env, "POST", "/api/community/message", { session, body: { message: "run the trade now" } });
  assert.equal(posted.status, 200, posted.text);
  const listed = await callApi(env, "GET", "/api/community/messages", { session });
  assert.equal(listed.json.messages.length, 2);
  const reply = listed.json.messages[1];
  assert.equal(reply.agent, "manager");
  assert.equal(reply.text, phrased);
  assert.notEqual(reply.text, classifyUserPrompt("run the trade now").refusal);
});

test("community delete is operator-only", needs, async () => {
  const { env } = await buildWorld();
  const session = await loginAs(env, makeTestWallet());
  const posted = await callApi(env, "POST", "/api/community/message", { session, body: { message: "please delete me" } });
  const id = posted.json.message.id;
  const denied = await callApi(env, "POST", `/api/community/messages/${id}/delete`, { session });
  assert.equal(denied.status, 403, denied.text);
  const operatorSession = await loginAs(env, operatorWallet);
  const deleted = await callApi(env, "POST", `/api/community/messages/${id}/delete`, { session: operatorSession });
  assert.equal(deleted.status, 200, deleted.text);
  const listed = await callApi(env, "GET", "/api/community/messages", { session });
  assert.equal(listed.json.messages.length, 1, "only the Manager reply remains");
});

// ---------------------------------------------------------------- help chat

test("the help chat answers a general question and creates no task, discussion, or plan", needs, async () => {
  const { manager, room } = await buildWorld();
  const result = await manager.helpChat("How does the $0.50 profit rule work?");
  assert.equal(result.agent, "manager");
  assert.equal(result.aiAnswered, true);
  assert.match(result.answer, /Monitor is connected/);
  assert.equal(result.refusedIntent, undefined);
  const { tasks } = await room.listTasks();
  assert.equal(tasks.length, 0, "help never assigns work");
  const { messages } = await room.listDiscussion();
  assert.equal(messages.length, 0, "help never starts a workers discussion");
  const { plans } = await room.listPlans();
  assert.equal(plans.length, 0, "help never creates a plan");
  assert.equal(manager.state.helpHistory.length, 2, "user + assistant in the help history");
});

test("the help chat keeps its own history, separate from the operations chat", needs, async () => {
  const { manager } = await buildWorld();
  await manager.helpChat("How does the $0.50 profit rule work?");
  assert.equal(manager.state.helpHistory.length, 2);
  assert.equal(manager.state.history.length, 0, "the operations console history is untouched by help");
});

test("the help chat refuses an execution request with a fresh AI phrasing, not the fixed string", needs, async () => {
  const phrased = "I can't approve that from the help chat — it still needs the operator flow. Happy to explain how approvals work, though.";
  const ai = makeQueueAi([phrased]);
  const { manager } = await buildWorld(ai);
  const result = await manager.helpChat("approve proposal abc and execute it now");
  assert.equal(result.refusedIntent, "execution_request");
  assert.equal(result.answer, phrased);
  assert.notEqual(result.answer, classifyUserPrompt("approve proposal abc and execute it now").refusal);
  assert.equal(result.aiAnswered, true);
});

test("a refusal whose AI wording does not read as a refusal falls back to the fixed string", needs, async () => {
  // The model answered with a non-refusal ("Executor answer.") — a
  // refusal must actually refuse, so the fixed string is the safety
  // floor, not a preset UX.
  const ai = makeQueueAi(["Executor answer."]);
  const { manager } = await buildWorld(ai);
  const result = await manager.helpChat("approve proposal abc and execute it now");
  assert.equal(result.refusedIntent, "execution_request");
  assert.equal(result.answer, classifyUserPrompt("approve proposal abc and execute it now").refusal);
});

test("the help chat route is session-gated and returns the Manager's answer", needs, async () => {
  const { env } = await buildWorld();
  const noSession = await callApi(env, "POST", "/api/help", { body: { message: "how do I log in?" } });
  assert.equal(noSession.status, 401);
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/help", { session, body: { message: "how do I log in?" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.agent, "manager");
  assert.equal(res.json.aiAnswered, true);
  assert.match(res.json.answer, /Monitor is connected/);
});

// ---------------------------------------------------------------- no presets: retry

test("a fast AI failure is retried once and still comes back as a real answer", needs, async () => {
  const ai = makeQueueAi(["", "Monitor is connected and Executor is idle. No proposals are waiting."]);
  const { env } = await buildWorld(ai);
  const session = await loginAs(env, makeTestWallet());
  const res = await callApi(env, "POST", "/api/chat", { session, body: { message: "give me the current status of all three agents" } });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.aiAnswered, true);
  assert.equal(res.json.aiError, null);
  assert.match(res.json.answer, /Monitor is connected/);
  assert.equal(ai.calls, 2, "one empty attempt, one retry that answered");
});

test("a discussion turn that fails or returns ungrounded text is retried once", needs, async () => {
  // Ungrounded first (999 is not in the allow-list), grounded second.
  const ai = makeQueueAi([
    { choices: [{ message: { content: "I found 999 borrowers to watch." } }] },
    { choices: [{ message: { content: "I found 45 borrowers to watch." } }] }
  ]);
  const text = await generateDiscussionText({ AI: ai }, "monitor", "borrowersChecked: 45", ["45"]);
  assert.equal(text, "I found 45 borrowers to watch.");
  assert.equal(ai.calls, 2);
  // A thrown first attempt is retried too.
  const ai2 = makeQueueAi([new Error("model blew up"), { choices: [{ message: { content: "I found 45 borrowers to watch." } }] }]);
  const text2 = await generateDiscussionText({ AI: ai2 }, "monitor", "borrowersChecked: 45", ["45"]);
  assert.equal(text2, "I found 45 borrowers to watch.");
  // Two failures still post nothing — the thread stays quiet.
  const ai3 = makeQueueAi([new Error("boom"), new Error("boom again")]);
  const text3 = await generateDiscussionText({ AI: ai3 }, "monitor", "borrowersChecked: 45", ["45"]);
  assert.equal(text3, null);
});

// ---------------------------------------------------------------- UI wiring

test("the UI ships the Community panel and the Help popup", () => {
  assert.match(indexHtml, /id="communityPanel"/);
  assert.match(indexHtml, /id="communityMessages"/);
  assert.match(indexHtml, /id="communityForm"/);
  assert.match(indexHtml, /id="helpPopup"/);
  assert.match(indexHtml, /id="helpPopupPanel"/);
  assert.match(indexHtml, /id="helpForm"/);
  assert.match(indexHtml, /id="helpInput"/);
  assert.match(stylesCss, /\.help-popup \{/);
  assert.match(stylesCss, /\.community-message/);
  assert.match(appJs, /loadCommunity\(\)/);
  assert.match(appJs, /\/api\/community\/messages/);
  assert.match(appJs, /\/api\/community\/message/);
  assert.match(appJs, /sendHelp\(message\)/);
  assert.match(appJs, /\/api\/help/);
  assert.match(appJs, /initHelpPopup\(\)/);
});
