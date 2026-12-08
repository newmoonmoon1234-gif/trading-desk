import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DATA_DIR = await fs.mkdtemp(
  path.join(os.tmpdir(), "base-sniper-indexer-priority-")
);

process.env.INDEXER_DATA_DIR = DATA_DIR;
process.env.INDEXER_START_BLOCK = "100";
process.env.INDEXER_PRIORITY_BATCH_SIZE = "3";
process.env.INDEXER_PRIORITY_TTL_HOURS = "24";
process.env.SOLIDRPC_API_KEY = "test";
process.env.MAX_USERS = "1";

const { loadBorrowers, savePriorityChecks } =
  await import("../indexer.mjs");

const address = n => "0x" + String(n).padStart(40, "0");
const now = () => new Date().toISOString();
const stale = () => new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

async function resetData() {
  await fs.rm(DATA_DIR, { recursive: true, force: true });
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function readPriority() {
  return JSON.parse(
    await fs.readFile(path.join(DATA_DIR, "priority.json"), "utf8")
  );
}

function priorityEntry(addressValue, debt, hf, checkedAt = now()) {
  return {
    address: addressValue,
    totalDebtBase: String(debt),
    healthFactor: String(hf),
    checkedAt
  };
}

async function writeRegistry(addresses) {
  const borrowers = Object.fromEntries(
    addresses.map(a => [
      a,
      {
        address: a,
        firstSeenBlock: 100,
        lastSeenBlock: 104,
        eventCount: 1,
        eventTypes: { Borrow: 1 }
      }
    ])
  );

  await fs.writeFile(
    path.join(DATA_DIR, "store.json"),
    JSON.stringify({
      version: 1,
      startBlock: 100,
      lastProcessedBlock: 104,
      totalEvents: addresses.length,
      borrowers,
      updatedAt: now()
    })
  );
}

test("priority store persistence and batch selection", async () => {
  try {
    // 1. Save, sort by health factor, and break ties by largest debt.
    await resetData();

    const a = address(1);
    const b = address(2);
    const c = address(3);

    const saved = await savePriorityChecks([
      { address: a, totalDebtBase: "100", healthFactor: "1050000000000000000" },
      { address: b, totalDebtBase: "100", healthFactor: "1030000000000000000" },
      { address: c, totalDebtBase: "200", healthFactor: "1030000000000000000" }
    ]);

    assert.equal(saved.count, 3);

    let queue = await readPriority();
    assert.deepEqual(
      queue.entries.map(entry => entry.address),
      [c, b, a],
      "Lowest HF must come first; larger debt breaks HF ties"
    );

    // 2. Expired entries and explicitly removed addresses must disappear.
    await fs.writeFile(
      path.join(DATA_DIR, "priority.json"),
      JSON.stringify({
        version: 1,
        updatedAt: now(),
        entries: [
          priorityEntry(a, "100", "1050000000000000000"),
          priorityEntry(b, "100", "1030000000000000000", stale()),
          priorityEntry(c, "200", "1030000000000000000")
        ]
      })
    );

    const pruned = await savePriorityChecks([], {
      removeAddresses: [c]
    });

    queue = await readPriority();

    assert.equal(pruned.count, 1);
    assert.deepEqual(
      queue.entries.map(entry => entry.address),
      [a],
      "Expired and explicitly removed entries must be pruned"
    );

    // 3. Priority selection must reject stale and unregistered addresses.
    await resetData();

    const registryAddresses = [1, 2, 3, 4, 5].map(address);
    await writeRegistry(registryAddresses);

    const unregistered = address(99);

    await fs.writeFile(
      path.join(DATA_DIR, "priority.json"),
      JSON.stringify({
        version: 1,
        updatedAt: now(),
        entries: [
          priorityEntry(address(4), "400", "1020000000000000000"),
          priorityEntry(address(3), "300", "1030000000000000000"),
          priorityEntry(address(2), "200", "1040000000000000000"),
          priorityEntry(address(5), "500", "1000000000000000000", stale()),
          priorityEntry(unregistered, "900", "990000000000000000")
        ]
      })
    );

    const originalFetch = globalThis.fetch;
    let rpcCalls = 0;

    try {
      globalThis.fetch = async (_url, options) => {
        rpcCalls++;
        const request = JSON.parse(options.body);

        assert.equal(request.method, "eth_blockNumber");

        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: "0x6b"
          }),
          { status: 200 }
        );
      };

      const batch = await loadBorrowers();
      const selected = batch.users.map(user => user.id);

      assert.deepEqual(
        selected,
        [address(4), address(3), address(2), address(1)],
        "Fresh priority entries must precede the rotating borrower"
      );

      assert.equal(new Set(selected).size, selected.length);
      assert.equal(batch.totalBorrowers, 5);
      assert.equal(batch.batchSize, 4);
      assert.equal(batch.priorityCount, 3);
      assert.equal(rpcCalls, 1);

      await batch.commitBatch();

      const cursor = JSON.parse(
        await fs.readFile(path.join(DATA_DIR, "scan-cursor.json"), "utf8")
      );

      assert.equal(
        cursor.cursorAddress,
        address(1),
        "Cursor must follow the rotating batch, not the priority batch"
      );

      // A damaged auxiliary queue must not stop the normal rotating scan.
      await fs.writeFile(
        path.join(DATA_DIR, "priority.json"),
        "{ malformed JSON"
      );

      const fallbackBatch = await loadBorrowers();

      assert.deepEqual(
        fallbackBatch.users.map(user => user.id),
        [address(2)],
        "Malformed priority data must fall back to the next rotating borrower"
      );
      assert.equal(fallbackBatch.priorityCount, 0);

      console.log("PASS: malformed priority file falls back to rotation.");
    } finally {
      globalThis.fetch = originalFetch;
    }

    console.log("PASS: priority persistence, sorting, and tie-breaking.");
    console.log("PASS: expiration and explicit address removal.");
    console.log("PASS: stale and unregistered priority entries are ignored.");
    console.log("PASS: priority-first selection and deduplication.");
    console.log("PASS: rotating cursor remains independent.");
    console.log("PASS: selection test uses only mocked RPC.");
  } finally {
    await fs.rm(DATA_DIR, { recursive: true, force: true });
  }
});
