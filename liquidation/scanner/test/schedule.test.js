// Phase 11 scanner schedule tests (scanner/schedule.mjs):
// single-run coordination, timeouts, bounded retry/backoff,
// per-strategy cadences, priority never disables discovery.
import test from "node:test";
import assert from "node:assert/strict";

import {
  STRATEGY_CADENCES,
  SCANNER_JOBS,
  discoveryAllowed,
  allocationShare,
  createRunCoordinator,
  withTimeout,
  withRetry,
  jobDue
} from "../schedule.mjs";

test("coordinator: a job never runs twice at once", () => {
  const coordinator = createRunCoordinator();
  assert.equal(coordinator.acquire("scanCycle", 300_000), true);
  assert.equal(coordinator.isRunning("scanCycle"), true);
  assert.equal(coordinator.acquire("scanCycle", 300_000), false);
  assert.deepEqual(coordinator.runningJobs(), ["scanCycle"]);
  // A different job is unaffected.
  assert.equal(coordinator.acquire("arb_discovery", 60_000), true);
  coordinator.release("scanCycle");
  assert.equal(coordinator.isRunning("scanCycle"), false);
  assert.equal(coordinator.acquire("scanCycle", 300_000), true);
  coordinator.release("scanCycle");
  coordinator.release("arb_discovery");
});

test("coordinator: a stale run (past its timeout) may be re-acquired", () => {
  let now = 1_000_000;
  const coordinator = createRunCoordinator({ now: () => now });
  assert.equal(coordinator.acquire("scanCycle", 1000), true);
  assert.equal(coordinator.acquire("scanCycle", 1000), false);
  now += 999;
  assert.equal(coordinator.acquire("scanCycle", 1000), false);
  now += 2;
  assert.equal(coordinator.acquire("scanCycle", 1000), true);
});

test("withTimeout resolves fast jobs and rejects slow ones with the job name", async () => {
  assert.equal(await withTimeout(Promise.resolve(42), 1000, "arb_discovery"), 42);
  await assert.rejects(
    () => withTimeout(new Promise((resolve) => setTimeout(() => resolve(1), 200)), 50, "arb_discovery"),
    /arb_discovery timed out after 50ms/
  );
});

test("withRetry retries with exponential backoff, then gives up within its budget", async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  let attempts = 0;
  const result = await withRetry(async (attempt) => {
    attempts += 1;
    if (attempt < 2) throw new Error("flaky");
    return "ok";
  }, { maxRetries: 2, backoffMs: 1000, sleep });
  assert.equal(result, "ok");
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 2000]);

  let exhausted = 0;
  await assert.rejects(
    () => withRetry(async () => { exhausted += 1; throw new Error("always down"); }, { maxRetries: 2, backoffMs: 500, sleep }),
    /always down/
  );
  // maxRetries + 1 attempts total — never an unbounded loop.
  assert.equal(exhausted, 3);
});

test("withRetry caps the backoff at maxBackoffMs", async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  await assert.rejects(
    () => withRetry(async () => { throw new Error("down"); }, { maxRetries: 3, backoffMs: 10_000, maxBackoffMs: 15_000, sleep }),
    /down/
  );
  assert.deepEqual(waits, [10_000, 15_000, 15_000]);
});

test("jobDue: Morpho refreshes at most once per 5 minutes, Aave/arb every cycle", () => {
  const now = Date.parse("2026-11-29T12:00:00.000Z");
  assert.equal(jobDue("morpho_refresh", null, now), true);
  assert.equal(jobDue("morpho_refresh", now - 60_000, now), false);
  assert.equal(jobDue("morpho_refresh", now - 300_000, now), true);
  assert.equal(jobDue("aave_scan", now - 30_000, now), true);
  assert.equal(jobDue("aave_scan", now - 29_000, now), false);
  assert.throws(() => jobDue("nope", null, now), /Unknown scanner job/);
});

test("cadences: Morpho is 5 minutes, arb has a 3s quote timeout and a 60s pass timeout", () => {
  assert.equal(STRATEGY_CADENCES.morpho_lending.marketRefreshMs, 300_000);
  assert.equal(STRATEGY_CADENCES.morpho_lending.discoveryIntervalMs, 300_000);
  assert.equal(STRATEGY_CADENCES.dex_arbitrage.quoteTimeoutMs, 3_000);
  assert.equal(STRATEGY_CADENCES.dex_arbitrage.simulationTimeoutMs, 60_000);
  assert.equal(SCANNER_JOBS.arb_discovery.timeoutMs, 60_000);
  assert.equal(SCANNER_JOBS.morpho_refresh.timeoutMs, 30_000);
  assert.equal(SCANNER_JOBS.performance_reconciliation.intervalMs, 900_000);
});

test("discoveryAllowed: priority never disables a strategy's discovery", () => {
  for (const recommendation of ["aave_liquidation", "dex_arbitrage", "morpho_lending", "no_action", null]) {
    assert.equal(discoveryAllowed("dex_arbitrage", { enabled: true, recommendation }), true, String(recommendation));
    assert.equal(discoveryAllowed("morpho_lending", { enabled: true, recommendation }), true, String(recommendation));
  }
  assert.equal(discoveryAllowed("dex_arbitrage", { enabled: false }), false);
});

test("allocationShare: the priority strategy gets half, the rest split the remainder — never zero", () => {
  assert.equal(allocationShare("aave_liquidation", "aave_liquidation"), 0.5);
  assert.equal(allocationShare("dex_arbitrage", "aave_liquidation"), 0.25);
  assert.ok(Math.abs(allocationShare("morpho_lending", null) - 1 / 3) < 1e-9);
});
