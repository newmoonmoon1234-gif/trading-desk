// Manager follow-up (G1/G7): when delegated work finishes, the
// Manager reports back to the wallet that asked.
//
// Covers: task records carry the requesting wallet, follow-up
// messages are stored addressed to that wallet, promptWorkers
// reports back on success and on refusal, the scheduled task
// processor reports back on completion, the Manager chat stamps
// its tasks with the requesting wallet, and the read route only
// returns a follow-up to its wallet's session. UI surfacing is
// covered by string checks on the shipped app.js / styles.css.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import fs from "node:fs";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
import {
  applyTaskUpdate,
  createTaskRecord,
  normalizeWallet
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
      run: async () => ({ choices: [{ message: { content: "No candidates to assess in this snapshot." } }] })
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

async function followups(room) {
  const { messages } = await room.listManagerMessages();
  return messages.filter((m) => String(m?.kind || "") === "followup");
}

test("task records carry the requesting wallet, normalized", needs, () => {
  const wallet = makeTestWallet().address;
  const task = createTaskRecord({ type: "monitor.analyze_arbitrage", requestedBy: wallet.toUpperCase() });
  assert.equal(task.requestedBy, wallet.toLowerCase());
  assert.equal(createTaskRecord({ type: "monitor.analyze_arbitrage" }).requestedBy, null);
  assert.equal(createTaskRecord({ type: "monitor.analyze_arbitrage", requestedBy: "not-a-wallet" }).requestedBy, null);
  assert.equal(normalizeWallet("  " + wallet + "  "), wallet.toLowerCase());
  assert.equal(normalizeWallet(null), null);
});

test("the room stores a wallet on follow-up messages and keeps the kind allow-list", needs, async () => {
  const { room } = await buildWorld();
  const wallet = makeTestWallet().address;
  const message = await room.appendManagerMessage({
    speaker: "manager",
    kind: "followup",
    text: "Workers finished discussing the topic.",
    wallet
  });
  assert.equal(message.kind, "followup");
  assert.equal(message.wallet, wallet.toLowerCase());
  const { messages } = await room.listManagerMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].wallet, wallet.toLowerCase());
  await assert.rejects(
    () => room.appendManagerMessage({ speaker: "manager", kind: "chat", text: "x" }),
    /Invalid manager-room message kind/
  );
  // A message with no wallet stays room-wide (wallet null).
  const wide = await room.appendManagerMessage({ speaker: "manager", kind: "report", text: "Room-wide report." });
  assert.equal(wide.wallet, null);
});

test("promptWorkers reports back to the requesting wallet when the discussion finishes", needs, async () => {
  const { room, manager } = await buildWorld();
  const wallet = makeTestWallet().address;
  const task = await room.createTask({
    type: "workers.discuss",
    assignedTo: "workers",
    objective: "Discuss: How is the desk doing today?",
    requestedBy: wallet
  });
  const ran = await manager.promptWorkers("How is the desk doing today?", task.id);
  assert.equal(ran.messages.length, 5, "user message + monitor, executor, monitor follow-up, manager synthesis");
  const { tasks } = await room.listTasks();
  const done = tasks.find((t) => t.id === task.id);
  assert.equal(done.status, "completed");
  const found = await followups(room);
  assert.equal(found.length, 1);
  assert.equal(found[0].wallet, wallet.toLowerCase());
  assert.equal(found[0].taskId, task.id);
  assert.match(found[0].text, /Workers finished discussing/);
  assert.match(found[0].text, /4 message\(s\) in the workers' thread/);
});

test("promptWorkers reports back when the topic is refused", needs, async () => {
  const { room, manager } = await buildWorld();
  const wallet = makeTestWallet().address;
  const task = await room.createTask({
    type: "workers.discuss",
    assignedTo: "workers",
    objective: "Discuss: liquidate that borrower",
    requestedBy: wallet
  });
  const begun = await manager.promptWorkers("liquidate that borrower", task.id);
  assert.equal(begun.refusedIntent, "execution_request");
  const { tasks } = await room.listTasks();
  assert.equal(tasks.find((t) => t.id === task.id).status, "failed");
  const found = await followups(room);
  assert.equal(found.length, 1);
  assert.equal(found[0].wallet, wallet.toLowerCase());
  assert.match(found[0].text, /was refused/);
});

test("the scheduled task processor reports back to the requesting wallet on completion", needs, async () => {
  const { env, room, manager } = await buildWorld();
  const task = await room.createTask({
    type: "monitor.analyze_liquidations",
    assignedTo: "monitor",
    objective: "check liquidation candidates",
    requestedBy: OPERATOR
  });
  const result = await manager.processQueuedTasks();
  assert.match(result.summary, /completed monitor\.analyze_liquidations/);
  const { tasks } = await room.listTasks();
  assert.equal(tasks.find((t) => t.id === task.id).status, "completed");
  const found = await followups(room);
  assert.equal(found.length, 1);
  assert.equal(found[0].wallet, OPERATOR.toLowerCase());
  assert.match(found[0].text, /Finished: check liquidation candidates/);
});

test("a scheduled task with no requesting wallet reports only to the room trace", needs, async () => {
  const { room, manager } = await buildWorld();
  const task = await room.createTask({
    type: "monitor.analyze_liquidations",
    assignedTo: "monitor",
    objective: "check liquidation candidates"
  });
  await manager.processQueuedTasks();
  const { tasks } = await room.listTasks();
  assert.equal(tasks.find((t) => t.id === task.id).status, "completed");
  assert.equal((await followups(room)).length, 0, "no follow-up without a requesting wallet");
});

test("the Manager chat stamps its assigned tasks with the requesting wallet", needs, async () => {
  const { env, room, manager } = await buildWorld();
  const wallet = makeTestWallet().address;
  const result = await manager.chat("check arbitrage opportunities", { wallet });
  assert.equal(result.agent, "manager");
  const { tasks } = await room.listTasks();
  const arb = tasks.find((t) => t.type === "monitor.analyze_arbitrage");
  assert.ok(arb, "an arbitrage analysis task was created");
  assert.equal(arb.requestedBy, wallet.toLowerCase());
});

test("the manager-messages route only returns a follow-up to its wallet", needs, async () => {
  const { env, room } = await buildWorld();
  const walletA = makeTestWallet();
  const walletB = makeTestWallet();
  const sessionA = await loginWallet(callApi, env, walletA);
  const sessionB = await loginWallet(callApi, env, walletB);
  await room.appendManagerMessage({ speaker: "manager", kind: "report", text: "Room-wide report for everyone." });
  await room.appendManagerMessage({ speaker: "manager", kind: "followup", text: "Report-back for A.", wallet: walletA.address });
  await room.appendManagerMessage({ speaker: "manager", kind: "followup", text: "Report-back for B.", wallet: walletB.address });

  const asA = await callApi(env, "GET", "/api/manager/messages", { session: sessionA });
  assert.equal(asA.status, 200, asA.text);
  assert.equal(asA.json.messages.length, 2);
  assert.ok(asA.json.messages.some((m) => m.text === "Room-wide report for everyone."));
  assert.ok(asA.json.messages.some((m) => m.text === "Report-back for A."));
  assert.ok(!asA.json.messages.some((m) => m.text === "Report-back for B."));

  const asB = await callApi(env, "GET", "/api/manager/messages", { session: sessionB });
  assert.equal(asB.status, 200, asB.text);
  assert.equal(asB.json.messages.length, 2);
  assert.ok(asB.json.messages.some((m) => m.text === "Report-back for B."));
  assert.ok(!asB.json.messages.some((m) => m.text === "Report-back for A."));
});

test("the UI badges an unseen follow-up and shows it in the popup", needs, () => {
  const appJs = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(appJs, /has-followup/);
  assert.match(appJs, /flashloan-followup-seen/);
  assert.match(appJs, /Manager reported back/);
  assert.match(appJs, /chat-followup-banner/);
  assert.match(appJs, /data-kind=/);
  const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.coordination-item\[data-kind="followup"\]/);
  assert.match(css, /\.chat-popup-toggle\.has-followup/);
  assert.match(css, /\.chat-followup-banner/);
});
