// Scanner adapter tests (scanner/adapter.mjs).
// Node built-ins only: no ethers needed. fetch is mocked per test.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const adapter = await import("../adapter.mjs");
const { pushSnapshot, pushPrepare, submitTx, pushOutcome, getProposalStatus, startHealthServer } = adapter;

const BASE = "https://console.example";
const SNAPSHOT = { chainId: 8453, cycleId: "cycle-1", status: "connected", latestBlock: 100, indexedBlock: 99, candidates: [] };
const PREP = { proposalId: "prop-cycle-1-aaaa00000001", status: "simulation_passed" };

function mockFetch(handler) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

function okJson(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function withEnv(vars, fn) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  return (async () => {
    try { return await fn(); }
    finally {
      for (const key of Object.keys(vars)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  })();
}

test("pushSnapshot posts the snapshot with the monitor Bearer token", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, MONITOR_ADAPTER_TOKEN: "mon-secret", OWNER_PRIVATE_KEY: undefined }, async () => {
    const { calls, restore } = mockFetch(async () => okJson({ status: "connected" }));
    try {
      const res = await pushSnapshot(SNAPSHOT);
      assert.deepEqual(res, { status: "connected" });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, `${BASE}/api/scanner/snapshot`);
      assert.equal(calls[0].init.method, "POST");
      assert.equal(calls[0].init.headers.authorization, "Bearer mon-secret");
      assert.equal(calls[0].init.headers["content-type"], "application/json");
      assert.deepEqual(JSON.parse(calls[0].init.body), { ...SNAPSHOT, autoKeyPresent: false });
    } finally { restore(); }
  });
});

test("pushPrepare posts the full proposal with the prep Bearer token", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, SCANNER_PREP_TOKEN: "prep-secret" }, async () => {
    const { calls, restore } = mockFetch(async () => okJson({ status: "awaiting_approval", proposalId: PREP.proposalId }));
    try {
      const res = await pushPrepare(PREP);
      assert.equal(res.status, "awaiting_approval");
      assert.equal(calls[0].url, `${BASE}/api/scanner/prepare`);
      assert.equal(calls[0].init.headers.authorization, "Bearer prep-secret");
    } finally { restore(); }
  });
});

test("submitTx and getProposalStatus use the prep token and the right paths", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, SCANNER_PREP_TOKEN: "prep-secret" }, async () => {
    const { calls, restore } = mockFetch(async (url) => okJson(url.includes("/submit-tx") ? { status: "TX_SUBMITTED" } : { proposalId: "prop-x", status: "VERIFIED_SUCCESS" }));
    try {
      await submitTx("prop-x", `0x${"d".repeat(64)}`);
      assert.equal(calls[0].url, `${BASE}/api/scanner/submit-tx`);
      assert.deepEqual(JSON.parse(calls[0].init.body), { proposalId: "prop-x", txHash: `0x${"d".repeat(64)}` });
      const status = await getProposalStatus("prop-x");
      assert.equal(status.status, "VERIFIED_SUCCESS");
      assert.equal(calls[1].url, `${BASE}/api/scanner/proposal/prop-x`);
      assert.equal(calls[1].init.method, "GET");
      assert.equal(calls[1].init.headers.authorization, "Bearer prep-secret");
    } finally { restore(); }
  });
});

test("pushOutcome targets the implemented POST /api/scanner/outcome route", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, SCANNER_PREP_TOKEN: "prep-secret" }, async () => {
    const { calls, restore } = mockFetch(async () => new Response("Not found", { status: 404 }));
    try {
      await assert.rejects(
        pushOutcome({ proposalId: "prop-x", status: "CONFIRMED", txHash: `0x${"d".repeat(64)}` }),
        /\/api\/scanner\/outcome failed: HTTP 404/
      );
      assert.equal(calls[0].url, `${BASE}/api/scanner/outcome`);
    } finally { restore(); }
  });
});

test("push functions fail cleanly with no COMMAND_CENTER_URL and no token", async () => {
  await withEnv({ COMMAND_CENTER_URL: undefined, MONITOR_ADAPTER_TOKEN: "mon-secret", SCANNER_PREP_TOKEN: "prep-secret" }, async () => {
    await assert.rejects(() => pushSnapshot(SNAPSHOT), /COMMAND_CENTER_URL is not configured/);
  });
  await withEnv({ COMMAND_CENTER_URL: BASE, MONITOR_ADAPTER_TOKEN: undefined }, async () => {
    await assert.rejects(() => pushSnapshot(SNAPSHOT), /No adapter token configured for \/api\/scanner\/snapshot/);
  });
  await withEnv({ COMMAND_CENTER_URL: BASE, SCANNER_PREP_TOKEN: undefined }, async () => {
    await assert.rejects(() => pushPrepare(PREP), /No adapter token configured for \/api\/scanner\/prepare/);
    await assert.rejects(() => submitTx("prop-x", "0xabc"), /No adapter token configured/);
    await assert.rejects(() => getProposalStatus("prop-x"), /No adapter token configured/);
  });
});

test("push functions reject bad input before any fetch", async () => {
  await assert.rejects(() => pushSnapshot(null), /pushSnapshot requires a snapshot object/);
  await assert.rejects(() => pushPrepare(null), /pushPrepare requires a proposal payload/);
  await assert.rejects(() => submitTx("", "0xabc"), /submitTx requires proposalId and txHash/);
  await assert.rejects(() => pushOutcome({}), /pushOutcome requires proposalId and status/);
  await assert.rejects(() => getProposalStatus(""), /getProposalStatus requires a proposalId/);
});

test("a non-OK response errors with the status only — no token or calldata is ever echoed", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, SCANNER_PREP_TOKEN: "prep-secret" }, async () => {
    const { restore } = mockFetch(async () => new Response(
      JSON.stringify({ error: "leaked", token: "SECRET_TOKEN_XYZ", data: `0x${"ab".repeat(200)}` }),
      { status: 500 }
    ));
    try {
      const error = await pushPrepare(PREP).then(() => null, (e) => e);
      assert.ok(error, "expected a rejection");
      assert.match(error.message, /HTTP 500/);
      assert.ok(!error.message.includes("SECRET_TOKEN_XYZ"), "token must not appear in the error");
      assert.ok(!error.message.includes("ab".repeat(20)), "calldata must not appear in the error");
    } finally { restore(); }
  });
});

test("a non-JSON 200 response is rejected as non-JSON", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, MONITOR_ADAPTER_TOKEN: "mon-secret" }, async () => {
    const { restore } = mockFetch(async () => new Response("not json", { status: 200 }));
    try {
      await assert.rejects(() => pushSnapshot(SNAPSHOT), /returned non-JSON/);
    } finally { restore(); }
  });
});

// --- Loopback health server ---------------------------------------------------

async function getJson(url) {
  const res = await fetch(url);
  return { status: res.status, body: await res.json() };
}

test("health server serves the snapshot headline fields and computes lag; unknown paths 404", async () => {
  const server = startHealthServer({
    getSnapshot: () => ({ status: "connected", cycleId: "cycle-9", latestBlock: 100, indexedBlock: 97 }),
    port: 0,
    host: "127.0.0.1"
  });
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const port = server.address().port;
    const health = await getJson(`http://127.0.0.1:${port}/v1/health`);
    assert.equal(health.status, 200);
    assert.equal(health.body.status, "connected");
    assert.equal(health.body.cycleId, "cycle-9");
    assert.equal(health.body.latestBlock, 100);
    assert.equal(health.body.indexedBlock, 97);
    assert.equal(health.body.lag, 3);
    assert.equal(typeof health.body.uptimeSeconds, "number");
    const unknown = await getJson(`http://127.0.0.1:${port}/v1/nope`);
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, { error: "not_found" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("health server reports starting with null blocks before the first cycle", async () => {
  const server = startHealthServer({ getSnapshot: () => null, port: 0, host: "127.0.0.1" });
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const port = server.address().port;
    const health = await getJson(`http://127.0.0.1:${port}/v1/health`);
    assert.equal(health.body.status, "starting");
    assert.equal(health.body.cycleId, null);
    assert.equal(health.body.latestBlock, null);
    assert.equal(health.body.lag, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------- auto-key handoff
// The operator hands the key to the Worker once; the scanner claims it
// once (POST /api/scanner/auto-key/claim), persists it to the runtime
// .env (OWNER_PRIVATE_KEY, 0600, gitignored) and holds it in memory.
// The key is never logged and never written to any other file. The
// test key is a test-only value, never a real key.
const TEST_KEY = `0x${"c3".repeat(32)}`;

test("claimAutoKey returns the parsed Worker response with the prep token", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, SCANNER_PREP_TOKEN: "prep-secret" }, async () => {
    const { calls, restore } = mockFetch(async () => okJson({ key: TEST_KEY }));
    try {
      const result = await adapter.claimAutoKey();
      assert.deepEqual(result, { key: TEST_KEY });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, `${BASE}/api/scanner/auto-key/claim`);
      assert.equal(calls[0].init.headers.authorization, `Bearer ${process.env.SCANNER_PREP_TOKEN}`);
    } finally { restore(); }
  });
});

test("claimAutoKey returns null on any failure (best-effort, never throws)", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, SCANNER_PREP_TOKEN: "prep-secret" }, async () => {
    const { restore } = mockFetch(async () => { throw new Error("network down"); });
    try {
      assert.equal(await adapter.claimAutoKey(), null);
    } finally { restore(); }
  });
  await withEnv({ COMMAND_CENTER_URL: BASE, SCANNER_PREP_TOKEN: "prep-secret" }, async () => {
    const { restore } = mockFetch(async () => new Response("nope", { status: 500 }));
    try {
      assert.equal(await adapter.claimAutoKey(), null);
    } finally { restore(); }
  });
});

test("saveLocalKey writes the key to the runtime .env at 0600 and holds it in memory; dropLocalKey removes it", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "liq-key-"));
  const cwd = process.cwd();
  const savedKey = process.env.OWNER_PRIVATE_KEY;
  try {
    process.chdir(tmp);
    delete process.env.OWNER_PRIVATE_KEY;
    fs.writeFileSync(path.join(tmp, ".env"), "COMMAND_CENTER_URL=https://console.example\nSCANNER_PREP_TOKEN=prep-secret\n");
    assert.equal(adapter.hasLocalKey(), false);
    assert.equal(adapter.saveLocalKey(TEST_KEY), true);
    const envText = fs.readFileSync(path.join(tmp, ".env"), "utf8");
    assert.equal(envText.includes(TEST_KEY), true);
    assert.equal(envText.includes("COMMAND_CENTER_URL=https://console.example"), true);
    assert.equal(fs.statSync(path.join(tmp, ".env")).mode & 0o777, 0o600);
    assert.equal(process.env.OWNER_PRIVATE_KEY, TEST_KEY);
    assert.equal(adapter.hasLocalKey(), true);
    // A second save replaces the line rather than duplicating it.
    adapter.saveLocalKey(`0x${"d4".repeat(32)}`);
    const lines = fs.readFileSync(path.join(tmp, ".env"), "utf8").split("\n").filter((l) => l.startsWith("OWNER_PRIVATE_KEY="));
    assert.equal(lines.length, 1);
    assert.equal(adapter.dropLocalKey(), true);
    assert.equal(fs.readFileSync(path.join(tmp, ".env"), "utf8").includes("OWNER_PRIVATE_KEY="), false);
    assert.equal(process.env.OWNER_PRIVATE_KEY, undefined);
    assert.equal(adapter.hasLocalKey(), false);
  } finally {
    process.chdir(cwd);
    if (savedKey === undefined) delete process.env.OWNER_PRIVATE_KEY;
    else process.env.OWNER_PRIVATE_KEY = savedKey;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("saveLocalKey rejects an invalid key format", async () => {
  assert.throws(() => adapter.saveLocalKey("not-a-key"), /invalid format/);
  assert.throws(() => adapter.saveLocalKey(`0x${"00".repeat(32)}`), /all zeros/);
});

test("pushSnapshot reports autoKeyPresent true when the scanner holds a local key", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, MONITOR_ADAPTER_TOKEN: "mon-secret", OWNER_PRIVATE_KEY: TEST_KEY }, async () => {
    const { calls, restore } = mockFetch(async () => okJson({ status: "connected" }));
    try {
      await pushSnapshot(SNAPSHOT);
      assert.deepEqual(JSON.parse(calls[0].init.body), { ...SNAPSHOT, autoKeyPresent: true });
    } finally { restore(); }
  });
});

// ---------------------------------------------------------------- tuning clamp + passthrough

test("clampTuning mirrors the Worker's bounds: defaults, clamps, and never lets the watch band dip below HF 1.0", async () => {
  assert.deepEqual(adapter.clampTuning(null), adapter.DEFAULT_TUNING);
  const clamped = adapter.clampTuning({ scanBatchSize: 99, cycleIntervalMs: 1, prioritizeSegments: "bogus", watchHfBand: { min: 0.5, max: 9 }, retryBackoffMs: 1 });
  assert.equal(clamped.scanBatchSize, 10);
  assert.equal(clamped.cycleIntervalMs, 10000);
  assert.equal(clamped.prioritizeSegments, "all");
  assert.equal(clamped.watchHfBand.min, 1.0);
  assert.equal(clamped.watchHfBand.max, 2.0);
  assert.equal(clamped.retryBackoffMs, 5000);
  const ok = adapter.clampTuning({ scanBatchSize: 3, prioritizeSegments: "near-first", watchHfBand: { min: 1.05, max: 1.3 } });
  assert.equal(ok.scanBatchSize, 3);
  assert.equal(ok.prioritizeSegments, "near-first");
  assert.deepEqual(ok.watchHfBand, { min: 1.05, max: 1.3 });
});

test("pollScanRequest and claimScanRequest pass the Manager's tuning through", async () => {
  const tuning = { scanBatchSize: 4, cycleIntervalMs: 45000, prioritizeSegments: "near-first", watchHfBand: { min: 1.0, max: 1.2 }, retryBackoffMs: 20000 };
  await withEnv({ COMMAND_CENTER_URL: BASE, MONITOR_ADAPTER_TOKEN: "mon-secret" }, async () => {
    const { restore } = mockFetch(async () => okJson({ requested: true, requestedAt: "2026-11-27T05:00:00.000Z", tuning }));
    try {
      const polled = await adapter.pollScanRequest();
      assert.equal(polled.requested, true);
      assert.deepEqual(polled.tuning, tuning);
      const claimed = await adapter.claimScanRequest();
      assert.equal(claimed.requested, true);
      assert.deepEqual(claimed.tuning, tuning);
    } finally { restore(); }
  });
});

test("pollScanRequest returns null tuning when the Worker sends none (old build)", async () => {
  await withEnv({ COMMAND_CENTER_URL: BASE, MONITOR_ADAPTER_TOKEN: "mon-secret" }, async () => {
    const { restore } = mockFetch(async () => okJson({ requested: false, requestedAt: null }));
    try {
      const polled = await adapter.pollScanRequest();
      assert.equal(polled.requested, false);
      assert.equal(polled.tuning, null);
    } finally { restore(); }
  });
});
