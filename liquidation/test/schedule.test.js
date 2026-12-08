// Phase 11 schedule tests (pure module src/domain/schedule.js +
// ManagerAgent.runScheduledJob coordination).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);

import {
  jobDue,
  acquireJobRun,
  finishJobRun,
  discoveryAllowed,
  allocationShare,
  SCHEDULE_JOBS
} from "../src/domain/schedule.js";

const Agents = await import("../src/agents.js");

test("jobDue: a job with no run is due; after a run it waits its interval", () => {
  const now = Date.parse("2026-11-29T12:00:00.000Z");
  assert.equal(jobDue("position_health", {}, now), true);
  const runs = { position_health: { startedAt: new Date(now - 60_000).toISOString(), finishedAt: new Date(now - 60_000).toISOString(), status: "ok" } };
  assert.equal(jobDue("position_health", runs, now), false);
  assert.equal(jobDue("position_health", runs, now + 300_000), true);
  assert.throws(() => jobDue("nope", {}, now), /Unknown scheduled job/);
});

test("acquireJobRun: no overlapping runs of the same job", () => {
  const now = Date.parse("2026-11-29T12:00:00.000Z");
  const first = acquireJobRun({}, "receipt_reconciliation", now);
  assert.equal(first.acquired, true);
  assert.equal(first.reason, "due");
  const second = acquireJobRun(first.runs, "receipt_reconciliation", now + 1000);
  assert.equal(second.acquired, false);
  assert.equal(second.reason, "already_running");
  // Finishing the run does not make it due again before the interval.
  const finished = finishJobRun(first.runs, "receipt_reconciliation", now + 2000, "ok");
  const third = acquireJobRun(finished, "receipt_reconciliation", now + 3000);
  assert.equal(third.acquired, false);
  assert.equal(third.reason, "not_due");
  const fourth = acquireJobRun(finished, "receipt_reconciliation", now + 61_000);
  assert.equal(fourth.acquired, true);
});

test("acquireJobRun: a run that never finished and outlived its timeout is stale and re-acquirable", () => {
  const now = Date.parse("2026-11-29T12:00:00.000Z");
  const stale = {
    receipt_reconciliation: { startedAt: new Date(now - 120_000).toISOString(), finishedAt: null, status: "running" }
  };
  const result = acquireJobRun(stale, "receipt_reconciliation", now);
  assert.equal(result.acquired, true);
  assert.equal(result.reason, "stale_run_reacquired");
  assert.equal(result.runs.receipt_reconciliation.staleReacquired, true);
});

test("finishJobRun records ok/failed with the detail", () => {
  const now = Date.parse("2026-11-29T12:00:00.000Z");
  const started = acquireJobRun({}, "health_check", now).runs;
  const done = finishJobRun(started, "health_check", now + 1000, "failed", "boom");
  assert.equal(done.health_check.status, "failed");
  assert.equal(done.health_check.detail, "boom");
  assert.ok(done.health_check.finishedAt);
});

test("every scheduled job has an interval, timeout, and retry limit", () => {
  for (const [jobId, job] of Object.entries(SCHEDULE_JOBS)) {
    assert.ok(Number.isSafeInteger(job.intervalMs) && job.intervalMs > 0, jobId);
    assert.ok(Number.isSafeInteger(job.timeoutMs) && job.timeoutMs > 0, jobId);
    assert.ok(Number.isSafeInteger(job.maxRetries) && job.maxRetries >= 0, jobId);
    assert.ok(job.timeoutMs <= job.intervalMs, `${jobId}: timeout must not exceed interval`);
  }
  // Position health (5m) and performance reconciliation (15m) run
  // strictly less often than the 1-minute cron tick.
  assert.equal(SCHEDULE_JOBS.position_health.intervalMs, 300_000);
  assert.equal(SCHEDULE_JOBS.performance_reconciliation.intervalMs, 900_000);
});

test("discoveryAllowed: priority never disables a strategy's discovery", () => {
  for (const recommendation of ["aave_liquidation", "dex_arbitrage", "morpho_lending", "no_action", null]) {
    assert.equal(discoveryAllowed("dex_arbitrage", { enabled: true, recommendation }), true, String(recommendation));
    assert.equal(discoveryAllowed("morpho_lending", { enabled: true, recommendation }), true, String(recommendation));
    assert.equal(discoveryAllowed("aave_liquidation", { enabled: true, recommendation }), true, String(recommendation));
  }
  assert.equal(discoveryAllowed("dex_arbitrage", { enabled: false }), false);
  assert.equal(discoveryAllowed("unknown_strategy", { enabled: true }), false);
});

test("allocationShare: the priority strategy gets half, the rest split the remainder — never zero", () => {
  assert.equal(allocationShare("aave_liquidation", "aave_liquidation"), 0.5);
  assert.equal(allocationShare("dex_arbitrage", "aave_liquidation"), 0.25);
  assert.equal(allocationShare("morpho_lending", "aave_liquidation"), 0.25);
  assert.ok(Math.abs(allocationShare("dex_arbitrage", null) - 1 / 3) < 1e-9);
  assert.ok(Math.abs(allocationShare("morpho_lending", "no_action") - 1 / 3) < 1e-9);
  assert.equal(allocationShare("unknown_strategy", "aave_liquidation"), 0);
});

// --- ManagerAgent coordination -------------------------------------------

async function buildManagerWorld() {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = { ...bindings, LIVE_EXECUTION_ENABLED: "false", OPERATOR_ADDRESS: "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2" };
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

test("runScheduledJob runs a job once, then refuses until its cadence is due", async () => {
  const { manager } = await buildManagerWorld();
  const now = Date.now();
  const first = await manager.runScheduledJob("position_health", now);
  assert.equal(first.ran, true);
  assert.equal(first.result.checked, 0);
  assert.deepEqual(first.result.alerts, []);
  const second = await manager.runScheduledJob("position_health", now + 1000);
  assert.equal(second.ran, false);
  assert.equal(second.reason, "not_due");
  const runs = manager.state.jobRuns;
  assert.equal(runs.position_health.status, "ok");
  assert.ok(runs.position_health.finishedAt);
});

test("runScheduledJob rejects an unknown job", async () => {
  const { manager } = await buildManagerWorld();
  await assert.rejects(() => manager.runScheduledJob("nope"), /Unknown scheduled job/);
});

test("runScheduledJob records a failed run instead of throwing", async () => {
  const { manager, monitor } = await buildManagerWorld();
  // Break the monitor's refresh so monitor_refresh fails inside the job.
  monitor.refresh = async () => { throw new Error("rpc down"); };
  const result = await manager.runScheduledJob("monitor_refresh", Date.now());
  assert.equal(result.ran, true);
  assert.equal(result.failed, true);
  assert.match(result.reason, /rpc down/);
  assert.equal(manager.state.jobRuns.monitor_refresh.status, "failed");
});

test("checkPositionHealth alerts on a constrained open position and never exits it", async () => {
  const { manager, monitor, executor } = await buildManagerWorld();
  await executor.recordStrategyPosition({
    strategyId: "morpho_lending",
    marketId: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
    loanToken: "0x833589fcD6eDb6E08f4c7C32D4f71b54bdA02913",
    collateralToken: "0x4200000000000000000000000000000000000006",
    principalUsd: 1000,
    status: "open"
  });
  // Latest snapshot: that market is at 96% utilization with a
  // constrained exit.
  monitor.state = {
    ...monitor.state,
    candidates: [{
      id: "8453:0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
      strategyId: "morpho_lending",
      marketId: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
      utilization: 0.96,
      exitReadiness: "constrained",
      liquidityStatus: "tight"
    }]
  };
  const result = await manager.checkPositionHealth();
  assert.equal(result.checked, 1);
  assert.equal(result.alerts.length, 1);
  assert.equal(result.alerts[0].marketId, "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836");
  // The position is still open: alerts never exit anything.
  const positions = await executor.getStrategyPositions({ status: "open" });
  assert.equal(positions.length, 1);
});

test("reconcilePerformance records a fresh summary without inventing realized values", async () => {
  const { manager } = await buildManagerWorld();
  const result = await manager.reconcilePerformance();
  assert.equal(result.reconciled, true);
  assert.equal(result.performance.aave_liquidation.realizedNetPlUsd, null);
  assert.equal(result.performance.aave_liquidation.opportunitiesDiscovered, 0);
  assert.ok(manager.state.lastPerformanceReconciliationAt);
});
