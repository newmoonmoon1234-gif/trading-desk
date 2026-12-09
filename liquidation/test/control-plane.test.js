// Manager live control plane + dynamic AI discussion tests.
//
// Covers:
//   * risk.js tuning allow-list (validateTuningPatch / clampTuning) and
//     the operator-key format check — the hard boundary: safeguards,
//     addresses, chain, execution gating, and LIVE_EXECUTION_ENABLED
//     can NEVER change at runtime.
//   * Manager setTuning / resetTuning (one change per cycle, cooldown,
//     old/new/reason logging) and decideTuning (AI-grounded, one
//     decision per cycle, failure changes nothing).
//   * Manager checkHealth self-healing (stale snapshot / repeated
//     refresh failures -> scan request + cooldown, clears when fresh).
//   * Manager proposeCodeChange (propose, never self-edit) and chat()
//     preserving control-plane state.
//   * discussion-ai.js grounding (AI may only use numbers from the
//     factual context; failure/timeout/ungrounded -> null, so the
//     caller falls back to the deterministic template).
//   * Monitor scannerNote surfacing + one discussion message per cycle.
// The agents SDK is stubbed (see test/stub-agents.mjs); Workers AI is
// a fake object on env.AI in these tests.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);
import { loginWallet, makeOperatorWallet, makeTestWallet, sessionHeaders } from "./test-wallet.mjs";
// Log a wallet in (challenge + sign + verify) and return its session.
async function loginAs(env, wallet, opts) {
  return loginWallet(callApi, env, wallet, opts);
}


let worker = null;
let Agents = null;
let Risk = null;
let DiscussionAI = null;
let loadError = null;
try {
  worker = (await import("../src/index.js")).default;
  Agents = await import("../src/agents.js");
  Risk = await import("../src/domain/risk.js");
  DiscussionAI = await import("../src/domain/discussion-ai.js");
} catch (error) {
  loadError = error;
}
const loaded = worker !== null && Agents !== null && Risk !== null && DiscussionAI !== null;
const needs = { skip: !loaded };

test("control-plane deps load", () => {
  if (!loaded) assert.fail(`could not import: ${loadError?.message}`);
  assert.equal(typeof worker.fetch, "function");
  assert.equal(typeof Agents.ManagerAgent, "function");
});

const operatorWallet = makeOperatorWallet();
const OPERATOR = operatorWallet.address;
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const BORROWER = "0x0000000000000000000000000000000000000001";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";

function snapshotCandidate(overrides = {}) {
  return {
    id: "test-candidate", borrower: BORROWER, healthFactor: 0.98,
    debtUsd: 30000, collateralUsd: 32000, grossProfitUsd: 40, netProfitUsd: 8,
    sourceBlock: 999, debtAsset: DEBT_ASSET, debtSymbol: "USDC",
    collateralAsset: COLLATERAL_ASSET, collateralSymbol: "WETH",
    simulationStatus: "passed", updatedAt: new Date().toISOString(),
    ...overrides
  };
}

async function buildWorld({ ai = undefined } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: "true",
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: "5",
    PROPOSAL_TTL_MS: "180000",
    SCANNER_PREP_TOKEN: "prep-secret",
    MONITOR_ADAPTER_TOKEN: "mon-secret",
    AI_MODEL: "@cf/zai-org/glm-4.7-flash",
    AI_REASONING_MODEL: "@cf/openai/gpt-oss-120b",
    ...(ai !== undefined ? { AI: ai } : {}),
    ASSETS: { fetch: async () => new Response("asset", { status: 200 }) }
  };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = {
    agent: "monitor", status: "connected", chainId: 8453,
    cycleId: "cycle-1000", latestBlock: 1000, indexedBlock: 999,
    updatedAt: new Date().toISOString(), lastRefreshAt: new Date().toISOString(),
    lastError: null, scanRequestedAt: null,
    counters: { borrowersChecked: 153, nearLiquidation: 9, simulationPassed: 0, simulationFailed: 0, eModeSkipped: 2 },
    candidates: [snapshotCandidate()], lastDiscussionCycleId: null, consecutiveRefreshFailures: 0
  };
  stub.__stubRegistry.set(bindings.MonitorAgent, monitor);
  const executor = new Agents.ExecutorAgent(null, env);
  executor.state = structuredClone(executor.initialState);
  stub.__stubRegistry.set(bindings.ExecutorAgent, executor);
  const manager = new Agents.ManagerAgent(null, env);
  manager.state = structuredClone(manager.initialState);
  stub.__stubRegistry.set(bindings.ManagerAgent, manager);
  return { env, bindings, room, monitor, executor, manager };
}

async function callApi(env, method, path, { token, session, body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (token) init.headers.authorization = `Bearer ${token}`;
  if (session) Object.assign(init.headers, sessionHeaders(session));
  if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body);
  const res = await worker.fetch(new Request(`https://console.example${path}`, init), env);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { status: res.status, text, data };
}

// ---------------------------------------------------------------- risk: tuning

test("validateTuningPatch accepts a valid patch and clamps out-of-range values", needs, () => {
  const current = Risk.DEFAULT_TUNING;
  const next = Risk.validateTuningPatch(current, { scanBatchSize: 4, cycleIntervalMs: 60000 });
  assert.equal(next.scanBatchSize, 4);
  assert.equal(next.cycleIntervalMs, 60000);
  assert.equal(next.prioritizeSegments, "all");
  const clamped = Risk.validateTuningPatch(current, { scanBatchSize: 99, cycleIntervalMs: 1, watchHfBand: { min: 1.05, max: 9 } });
  assert.equal(clamped.scanBatchSize, 10);
  assert.equal(clamped.cycleIntervalMs, 10000);
  assert.equal(clamped.watchHfBand.max, 2.0);
});

test("validateTuningPatch REJECTS every safeguard / address / chain / gating key", needs, () => {
  const current = Risk.DEFAULT_TUNING;
  for (const key of [
    "minGrossProfitUsd", "minNetProfitUsd", "maxSingleFeeEth", "maxAggregateFeeEth",
    "minRetainedEth", "maxTransactionsPerCycle", "maxProposalTtlMs",
    "sniperAddress", "poolAddress", "operatorAddress", "chainId",
    "liveExecutionEnabled", "LIVE_EXECUTION_ENABLED",
    "mode", "autoEnabled", "autoCaps", "maxAutoExecutionsPerDay"
  ]) {
    assert.throws(() => Risk.validateTuningPatch(current, { [key]: 1 }), /safeguard|never|not a tunable/i, key);
  }
  assert.throws(() => Risk.validateTuningPatch(current, { unknownKey: 1 }), /Unknown tuning key/);
  assert.throws(() => Risk.validateTuningPatch(current, { prioritizeSegments: "everything" }), /prioritizeSegments/);
});

test("validateTuningPatch never lets the watch band blur the HF < 1.0 liquidation line", needs, () => {
  const current = Risk.DEFAULT_TUNING;
  assert.throws(() => Risk.validateTuningPatch(current, { watchHfBand: { min: 0.9, max: 1.2 } }), /watchHfBand min/);
  assert.throws(() => Risk.validateTuningPatch(current, { watchHfBand: { min: 1.2, max: 1.1 } }), /watchHfBand max/);
  const ok = Risk.validateTuningPatch(current, { watchHfBand: { min: 1.0, max: 1.3 } });
  assert.deepEqual(ok.watchHfBand, { min: 1.0, max: 1.3 });
});

test("clampTuning defaults and clamps without throwing", needs, () => {
  assert.deepEqual(Risk.clampTuning(null), Risk.DEFAULT_TUNING);
  const clamped = Risk.clampTuning({ scanBatchSize: 0, prioritizeSegments: "bogus", watchHfBand: { min: 0.5, max: 5 } });
  assert.equal(clamped.scanBatchSize, 1);
  assert.equal(clamped.prioritizeSegments, "all");
  assert.equal(clamped.watchHfBand.min, 1.0);
  assert.equal(clamped.watchHfBand.max, 2.0);
});

test("isValidOperatorPrivateKey accepts 0x + 64 hex, rejects the rest", needs, () => {
  assert.equal(Risk.isValidOperatorPrivateKey(`0x${"ab".repeat(32)}`), true);
  assert.equal(Risk.isValidOperatorPrivateKey(`0x${"AB".repeat(32)}`), true);
  assert.equal(Risk.isValidOperatorPrivateKey("ab".repeat(32)), false);
  assert.equal(Risk.isValidOperatorPrivateKey(`0x${"00".repeat(32)}`), false);
  assert.equal(Risk.isValidOperatorPrivateKey(`0x${"ab".repeat(31)}`), false);
  assert.equal(Risk.isValidOperatorPrivateKey(null), false);
});

// ---------------------------------------------------------------- discussion AI

test("messageIsGrounded only allows numbers from the allow-list", needs, () => {
  const { messageIsGrounded } = DiscussionAI;
  assert.equal(messageIsGrounded("Checked 153 borrowers, 9 near.", ["153", "9"]), true);
  assert.equal(messageIsGrounded("Checked 999 borrowers.", ["153", "9"]), false);
  assert.equal(messageIsGrounded("No numbers here, just words.", []), true);
  assert.equal(messageIsGrounded("", ["1"]), false);
  assert.equal(messageIsGrounded("x".repeat(701), []), false);
});

test("generateDiscussionText returns grounded AI text, null on ungrounded / failure / no AI", needs, async () => {
  const { generateDiscussionText } = DiscussionAI;
  const grounded = { AI: { run: async () => "Checked 153 borrowers, 9 near liquidation." }, AI_MODEL: "m" };
  assert.equal(await generateDiscussionText(grounded, "monitor", "borrowersChecked: 153\nnearLiquidation: 9", ["153", "9"]), "Checked 153 borrowers, 9 near liquidation.");
  const inventing = { AI: { run: async () => "Found 42 liquidatable candidates worth $999." }, AI_MODEL: "m" };
  assert.equal(await generateDiscussionText(inventing, "monitor", "borrowersChecked: 153", ["153"]), null);
  const failing = { AI: { run: async () => { throw new Error("boom"); } }, AI_MODEL: "m" };
  assert.equal(await generateDiscussionText(failing, "monitor", "x", []), null);
  assert.equal(await generateDiscussionText({}, "monitor", "x", []), null);
});

// ---------------------------------------------------------------- Manager tuning

test("setTuning applies a valid patch and logs old/new/reason", needs, async () => {
  const { room, manager } = await buildWorld();
  const result = await manager.setTuning({ scanBatchSize: 4 }, "153 checked, 0 liquidatable — widen the batch");
  assert.equal(result.tuning.scanBatchSize, 4);
  assert.deepEqual(result.changed, ["scanBatchSize"]);
  assert.equal(manager.state.tuningHistory.length, 1);
  assert.equal(manager.state.tuningHistory[0].old.scanBatchSize, 1);
  assert.equal(manager.state.tuningHistory[0].next.scanBatchSize, 4);
  assert.match(manager.state.tuningHistory[0].reason, /153 checked/);
  const events = await room.listEvents(0, 500);
  assert.equal(events.events.some((e) => e.type === "tuning_changed" && JSON.stringify(e.details).includes("scanBatchSize")), true);
  const discussion = await room.listDiscussion();
  assert.equal(discussion.messages.some((m) => m.agent === "manager" && m.text.includes("scanBatchSize")), true);
});

test("setTuning rejects a safeguard patch and logs the rejection", needs, async () => {
  const { room, manager } = await buildWorld();
  await assert.rejects(() => manager.setTuning({ minGrossProfitUsd: 1 }, "trying to lower the floor"), /safeguard/);
  assert.equal(manager.state.tuning.minGrossProfitUsd, undefined);
  assert.deepEqual(manager.state.tuning, Risk.DEFAULT_TUNING);
  const events = await room.listEvents(0, 500);
  assert.equal(events.events.some((e) => e.type === "tuning_rejected"), true);
});

test("setTuning enforces one change per cycle and the cooldown", needs, async () => {
  const { manager, monitor } = await buildWorld();
  await manager.setTuning({ scanBatchSize: 3 }, "first change");
  await assert.rejects(() => manager.setTuning({ scanBatchSize: 4 }, "second change, same cycle"), /one tuning change per cycle/);
  // New cycle, but the cooldown has not elapsed.
  monitor.state = { ...monitor.state, cycleId: "cycle-1001" };
  await assert.rejects(() => manager.setTuning({ scanBatchSize: 4 }, "new cycle, still cooling down"), /cooldown/);
  // Cooldown elapsed: the change goes through.
  manager.state = { ...manager.state, lastTuningChangeAt: new Date(Date.now() - 6 * 60 * 1000).toISOString() };
  const result = await manager.setTuning({ scanBatchSize: 4 }, "cooldown elapsed");
  assert.equal(result.tuning.scanBatchSize, 4);
});

test("resetTuning restores defaults and is logged", needs, async () => {
  const { room, manager } = await buildWorld();
  await manager.setTuning({ scanBatchSize: 5, prioritizeSegments: "near-first" }, "test");
  const result = await manager.resetTuning(OPERATOR);
  assert.deepEqual(result.tuning, Risk.DEFAULT_TUNING);
  assert.equal(manager.state.tuningHistory[0].reason, "Operator reset to defaults");
  const events = await room.listEvents(0, 500);
  assert.equal(events.events.some((e) => e.type === "tuning_reset"), true);
});

test("decideTuning with no AI changes nothing and logs the skip", needs, async () => {
  const { room, manager } = await buildWorld();
  const result = await manager.decideTuning();
  assert.deepEqual(result, { decided: false, reason: "ai unavailable" });
  assert.deepEqual(manager.state.tuning, Risk.DEFAULT_TUNING);
  const events = await room.listEvents(0, 500);
  assert.equal(events.events.some((e) => e.type === "tuning_decision_skipped"), true);
});

test("decideTuning applies an AI 'set' decision and ignores a second decision for the same cycle", needs, async () => {
  const ai = { run: async () => JSON.stringify({ action: "set", patch: { prioritizeSegments: "near-first" }, reason: "9 near-liquidation borrowers to watch first" }) };
  const { manager } = await buildWorld({ ai });
  const first = await manager.decideTuning();
  assert.equal(first.decided, true);
  assert.equal(manager.state.tuning.prioritizeSegments, "near-first");
  const second = await manager.decideTuning();
  assert.deepEqual(second, { decided: false, reason: "already decided for this cycle" });
});

test("decideTuning rejects an AI decision that touches a safeguard", needs, async () => {
  const ai = { run: async () => JSON.stringify({ action: "set", patch: { minGrossProfitUsd: 5 }, reason: "lower the floor" }) };
  const { room, manager } = await buildWorld({ ai });
  const result = await manager.decideTuning();
  assert.equal(result.decided, false);
  assert.deepEqual(manager.state.tuning, Risk.DEFAULT_TUNING);
  const events = await room.listEvents(0, 500);
  assert.equal(events.events.some((e) => e.type === "tuning_rejected"), true);
});

test("decideTuning turns an AI 'propose_code' decision into a discussion + ops-log proposal", needs, async () => {
  const ai = { run: async () => JSON.stringify({ action: "propose_code", what: "Add eMode-aware liquidation handling", why: "2 borrowers skipped for eMode this cycle" }) };
  const { room, manager } = await buildWorld({ ai });
  const result = await manager.decideTuning();
  assert.equal(result.proposed, true);
  const discussion = await room.listDiscussion();
  assert.equal(discussion.messages.some((m) => m.agent === "manager" && m.text.includes("eMode-aware")), true);
  const events = await room.listEvents(0, 500);
  assert.equal(events.events.some((e) => e.type === "code_proposal"), true);
});

test("decideTuning changes nothing when the AI fails or returns garbage", needs, async () => {
  const failing = { run: async () => { throw new Error("AI down"); } };
  const world1 = await buildWorld({ ai: failing });
  assert.deepEqual(await world1.manager.decideTuning(), { decided: false, reason: "ai failed" });
  assert.deepEqual(world1.manager.state.tuning, Risk.DEFAULT_TUNING);
  const garbage = { run: async () => "not json at all" };
  const world2 = await buildWorld({ ai: garbage });
  assert.deepEqual(await world2.manager.decideTuning(), { decided: false, reason: "unusable output" });
  assert.deepEqual(world2.manager.state.tuning, Risk.DEFAULT_TUNING);
});

test("proposeCodeChange requires what + why and never changes state", needs, async () => {
  const { room, manager } = await buildWorld();
  await assert.rejects(() => manager.proposeCodeChange({ what: "", why: "x" }), /what and why/);
  const result = await manager.proposeCodeChange({ what: "Add eMode handling", why: "2 eMode skips this cycle", data: "eModeSkipped: 2" });
  assert.equal(result.proposed, true);
  assert.deepEqual(manager.state.tuning, Risk.DEFAULT_TUNING);
  const discussion = await room.listDiscussion();
  assert.equal(discussion.messages.some((m) => m.text.includes("Add eMode handling")), true);
});

// ---------------------------------------------------------------- self-healing

test("checkHealth requests a scan when the snapshot is stale, then stops retrying blindly", needs, async () => {
  const { room, monitor, manager } = await buildWorld();
  monitor.state = { ...monitor.state, updatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() };
  const first = await manager.checkHealth();
  assert.equal(first.healing, true);
  const requestedAt = monitor.state.scanRequestedAt;
  assert.ok(requestedAt, "a scan should be requested");
  const events = await room.listEvents(0, 500);
  assert.equal(events.events.some((e) => e.type === "self_healing"), true);
  const discussion = await room.listDiscussion();
  assert.equal(discussion.messages.some((m) => m.agent === "manager" && m.text.includes("fresh scan")), true);
  // Second call inside the cooldown: no new request (same timestamp).
  const second = await manager.checkHealth();
  assert.equal(second.healing, true);
  assert.equal(monitor.state.scanRequestedAt, requestedAt);
});

test("checkHealth clears the healing flag when fresh data arrives", needs, async () => {
  const { room, monitor, manager } = await buildWorld();
  monitor.state = { ...monitor.state, updatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() };
  await manager.checkHealth();
  assert.equal(manager.state.healingActive, true);
  monitor.state = { ...monitor.state, updatedAt: new Date().toISOString(), consecutiveRefreshFailures: 0 };
  const result = await manager.checkHealth();
  assert.deepEqual(result, { healing: false, recovered: true });
  assert.equal(manager.state.healingActive, false);
  const events = await room.listEvents(0, 500);
  assert.equal(events.events.some((e) => e.type === "self_healed"), true);
});

test("checkHealth fires on repeated refresh failures, not on a single one", needs, async () => {
  const { monitor, manager } = await buildWorld();
  monitor.state = { ...monitor.state, updatedAt: new Date().toISOString(), consecutiveRefreshFailures: 2 };
  assert.deepEqual(await manager.checkHealth(), { healing: false });
  monitor.state = { ...monitor.state, consecutiveRefreshFailures: 3 };
  const result = await manager.checkHealth();
  assert.equal(result.healing, true);
  assert.match(result.reason, /3 times in a row/);
});

// ---------------------------------------------------------------- chat preserves tuning

test("Manager chat never wipes control-plane state", needs, async () => {
  const ai = { run: async () => "Monitor is connected; 153 checked, 9 near." };
  const { manager, room } = await buildWorld({ ai });
  await manager.setTuning({ scanBatchSize: 6 }, "test tuning");
  const before = manager.state.tuning;
  const answer = await manager.chat("Give me the current status.");
  assert.match(answer.answer, /Monitor is connected/);
  assert.deepEqual(manager.state.tuning, before);
  assert.equal(manager.state.tuningHistory.length, 1);

  const transcript = await room.listManagerMessages();
  assert.deepEqual(
    transcript.messages.map((message) => message.speaker),
    ["user", "manager", "monitor", "executor", "manager"]
  );
  assert.equal(transcript.messages[0].text, "Give me the current status.");
  assert.equal(transcript.messages[1].kind, "task");
  assert.equal(transcript.messages[2].kind, "report");
  assert.match(transcript.messages[2].text, /status connected/);
  assert.equal(transcript.messages[3].kind, "report");
  assert.match(transcript.messages[3].text, /mode manual/);
  assert.equal(transcript.messages[4].kind, "message");
  assert.match(transcript.messages[4].text, /Monitor is connected/);
});

// ---------------------------------------------------------------- Monitor discussion

test("ingestSnapshot surfaces a scannerNote and posts one cycle exchange per cycle", needs, async () => {
  // The discussion messages are real AI thought: the mock answers from
  // the cycle facts (no AI binding would post nothing at all).
  // Ingest only claims the cycle's discussion slot (dedup) — the AI
  // calls run in the Worker entry's background context in production,
  // so the test runs it explicitly via runCycleDiscussion, mirroring
  // the /api/scanner/snapshot route.
  const { env, room, monitor } = await buildWorld({ ai: { run: async () => ({ choices: [{ message: { content: "Widening the scan to cover recently indexed borrowers. eMode skipped 2 of 153 borrowers checked." } }] }) } });
  const body = {
    chainId: 8453, cycleId: "cycle-2000", status: "connected",
    latestBlock: 2000, indexedBlock: 1999, updatedAt: new Date().toISOString(),
    counters: { borrowersChecked: 153, nearLiquidation: 9, simulationPassed: 0, simulationFailed: 0, eModeSkipped: 2 },
    scannerNote: "Widening the scan to cover borrowers indexed in the last 24h.",
    candidates: [snapshotCandidate({ simulationStatus: "watch", healthFactor: 1.08 })]
  };
  const first = await monitor.ingestSnapshot(body);
  assert.equal(first.discussionScheduled, true);
  await Agents.runCycleDiscussion(env, body);
  let discussion = await room.listDiscussion();
  assert.equal(discussion.messages.length, 4);
  assert.deepEqual(discussion.messages.map((m) => m.agent), ["monitor", "executor", "monitor", "manager"]);
  assert.match(discussion.messages[0].text, /Widening the scan/);
  assert.match(discussion.messages[0].text, /eMode/);
  // Same cycle again: no second exchange (slot already claimed).
  const again = await monitor.ingestSnapshot(body);
  assert.equal(again.discussionScheduled, false);
  discussion = await room.listDiscussion();
  assert.equal(discussion.messages.length, 4);
  // New cycle: one more exchange.
  const nextBody = { ...body, cycleId: "cycle-2001" };
  const third = await monitor.ingestSnapshot(nextBody);
  assert.equal(third.discussionScheduled, true);
  await Agents.runCycleDiscussion(env, nextBody);
  discussion = await room.listDiscussion();
  assert.equal(discussion.messages.length, 8);
});

// ---------------------------------------------------------------- routes

test("tuning routes: GET /api/monitor/tuning reads, POST /api/manager/tuning/reset resets", needs, async () => {
  const { env, manager } = await buildWorld();
  await manager.setTuning({ scanBatchSize: 7 }, "route test");
  const operatorSession = await loginAs(env, operatorWallet);
  const otherSession = await loginAs(env, makeTestWallet());
  assert.equal((await callApi(env, "GET", "/api/monitor/tuning")).status, 401);
  const read = await callApi(env, "GET", "/api/monitor/tuning", { session: otherSession });
  assert.equal(read.status, 200);
  assert.equal(read.data.tuning.scanBatchSize, 7);
  // Reset is an operator-only action.
  assert.equal((await callApi(env, "POST", "/api/manager/tuning/reset", { session: otherSession, body: {} })).status, 403);
  const reset = await callApi(env, "POST", "/api/manager/tuning/reset", { session: operatorSession, body: {} });
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.data.tuning, Risk.DEFAULT_TUNING);
});

test("GET /api/scanner/scan-request carries the Manager's current tuning", needs, async () => {
  const { env, manager } = await buildWorld();
  await manager.setTuning({ cycleIntervalMs: 45000 }, "route test");
  const poll = await callApi(env, "GET", "/api/scanner/scan-request", { token: "mon-secret" });
  assert.equal(poll.status, 200);
  assert.equal(poll.data.tuning.cycleIntervalMs, 45000);
  assert.equal(poll.data.requested, false);
});
