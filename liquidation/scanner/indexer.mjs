import fs from "node:fs/promises";
import path from "node:path";
import { id } from "ethers";

const RPC = process.env.SOLIDRPC_RPC_URL ||
  "https://rpc.solidrpc.io/evm/8453";

const POOL = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
// Short-scan mode: INDEXER_START_BLOCK overrides the genesis start block
// (e.g. head - 200000) so a cycle can complete in minutes instead of the
// full historical index. Default (unset) keeps the full index from 2357134.
// Use with a fresh INDEXER_DATA_DIR; the store pins its start block.
const START_BLOCK = (() => {
  const raw = process.env.INDEXER_START_BLOCK;
  if (raw === undefined || raw === "") return 2357134;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error("INDEXER_START_BLOCK is invalid");
  }
  return n;
})();
const CHUNK_SIZE = Math.max(1, Math.min(30000,
  Number(process.env.INDEXER_CHUNK_SIZE || 30000)));
const CONFIRMATIONS = 3;
const MAX_RETRIES = 6;
const DATA_DIR = path.resolve(
  process.env.INDEXER_DATA_DIR || "data/aave-indexer"
);

const STORE_FILE = path.join(DATA_DIR, "store.json");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const BORROWERS_FILE = path.join(DATA_DIR, "borrowers.json");
const CURSOR_FILE = path.join(DATA_DIR, "scan-cursor.json");
const PRIORITY_FILE = path.join(DATA_DIR, "priority.json");

function boundedIntegerEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;

  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be an integer`);
  }

  return Math.max(min, Math.min(max, value));
}

const PRIORITY_MAX_ENTRIES = boundedIntegerEnv(
  "INDEXER_PRIORITY_MAX_ENTRIES", 5000, 1, 20000
);
const PRIORITY_TTL_MS = boundedIntegerEnv(
  "INDEXER_PRIORITY_TTL_HOURS", 24, 1, 168
) * 60 * 60 * 1000;
const PRIORITY_BATCH_SIZE = boundedIntegerEnv(
  "INDEXER_PRIORITY_BATCH_SIZE", 150, 0, 1000
);
const ZERO = "0x0000000000000000000000000000000000000000";

const EVENTS = {
  Borrow: {
    signature: "Borrow(address,address,address,uint256,uint8,uint256,uint16)",
    borrowerTopic: 2
  },
  Supply: {
    signature: "Supply(address,address,address,uint256,uint16)",
    borrowerTopic: 2
  },
  Withdraw: {
    signature: "Withdraw(address,address,address,uint256)",
    borrowerTopic: 2
  },
  Repay: {
    signature: "Repay(address,address,address,uint256,bool)",
    borrowerTopic: 2
  },
  LiquidationCall: {
    signature: "LiquidationCall(address,address,address,uint256,uint256,address,bool)",
    borrowerTopic: 3
  }
};

const TOPICS = new Map(
  Object.entries(EVENTS).map(([name, e]) => [
    id(e.signature).toLowerCase(),
    { name, borrowerTopic: e.borrowerTopic }
  ])
);

const EVENT_TOPICS = [...TOPICS.keys()];
const hex = n => "0x" + n.toString(16);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let apiKeyCache;

async function apiKey() {
  if (process.env.SOLIDRPC_API_KEY?.trim()) {
    return process.env.SOLIDRPC_API_KEY.trim();
  }
  if (apiKeyCache) return apiKeyCache;

  let contents = "";
  try {
    contents = await fs.readFile(path.resolve(".env"), "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    // Public Base RPC endpoints do not require an API key.
    return "";
  }
  const line = contents.split(/\r?\n/).find(
    s => /^\s*(?:export\s+)?SOLIDRPC_API_KEY\s*=/.test(s)
  );
  if (!line) return "";

  let key = line.slice(line.indexOf("=") + 1)
    .replace(/\s+#.*$/, "").trim();

  if (
    (key.startsWith('"') && key.endsWith('"')) ||
    (key.startsWith("'") && key.endsWith("'"))
  ) key = key.slice(1, -1);

  if (!key) throw new Error("SOLIDRPC_API_KEY is empty");

  apiKeyCache = key;
  return key;
}

async function rpc(method, params = []) {
  const key = await apiKey();
  let last;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      // Stay below the provider's documented public rate ceiling.
      await sleep(350);

      const response = await fetch(RPC, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key ? { "X-API-Key": key } : {})
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params
        }),
        signal: AbortSignal.timeout(60000)
      });

      const body = await response.text();
      let json;

      try {
        json = JSON.parse(body);
      } catch {
        const e = new Error(`${method}: invalid JSON, HTTP ${response.status}`);
        e.retryable = response.status === 429 || response.status >= 500;
        throw e;
      }

      if (!response.ok) {
        const e = new Error(`${method}: HTTP ${response.status}: ${body.slice(0, 180)}`);
        e.retryable = response.status === 429 || response.status >= 500;
        throw e;
      }

      if (json.error) {
        const message = JSON.stringify(json.error);
        const e = new Error(`${method}: ${message}`);
        e.rangeLimit = /log_range_limit|block range|too many results|response size|more than\\s+\\d+\\s+logs returned|request exceeded max allowed range|exceeds the\\s+\\d+-block limit|block limit for this plan/i.test(message);
        e.retryable = /rate limit|too many requests|temporarily unavailable/i.test(message);
        throw e;
      }

      return json.result;
    } catch (e) {
      last = e;
      if (e.rangeLimit || e.retryable === false) throw e;
      if (attempt === MAX_RETRIES) break;

      console.log(`[RPC RETRY] ${method}: ${e.message.slice(0, 150)}`);
      await sleep(Math.min(15000, 750 * (2 ** (attempt - 1))));
    }
  }

  throw new Error(`${method} failed: ${last?.message}`);
}

async function getLogs(from, to) {
  try {
    return await rpc("eth_getLogs", [{
      address: POOL,
      fromBlock: hex(from),
      toBlock: hex(to),
      topics: [EVENT_TOPICS]
    }]);
  } catch (e) {
    if (!e.rangeLimit || from >= to) throw e;

    const mid = Math.floor((from + to) / 2);
    console.log(`[RANGE SPLIT] ${from}-${to}`);

    const left = await getLogs(from, mid);
    const right = await getLogs(mid + 1, to);
    return left.concat(right);
  }
}

async function atomicJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data), {
    encoding: "utf8",
    mode: 0o600
  });
  await fs.rename(tmp, file);
}

function priorityUintString(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    return null;
  }

  try {
    const parsed = BigInt(value);
    return parsed >= 0n ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function comparePriority(a, b) {
  const aHf = BigInt(a.healthFactor);
  const bHf = BigInt(b.healthFactor);

  if (aHf < bHf) return -1;
  if (aHf > bHf) return 1;

  const aDebt = BigInt(a.totalDebtBase);
  const bDebt = BigInt(b.totalDebtBase);

  if (aDebt > bDebt) return -1;
  if (aDebt < bDebt) return 1;

  return a.address < b.address ? -1 :
    a.address > b.address ? 1 : 0;
}

export async function savePriorityChecks(checks, options = {}) {
  if (!Array.isArray(checks)) {
    throw new TypeError("Priority checks must be an array");
  }

  await fs.mkdir(DATA_DIR, { recursive: true });

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const entries = new Map();

  let existing;
  try {
    existing = JSON.parse(await fs.readFile(PRIORITY_FILE, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  if (existing !== undefined) {
    if (
      existing?.version !== 1 ||
      !Array.isArray(existing.entries)
    ) {
      throw new Error("Invalid priority store; refusing to overwrite it.");
    }

    for (const entry of existing.entries) {
      const address = String(entry?.address || "").toLowerCase();
      const debt = priorityUintString(entry?.totalDebtBase);
      const hf = priorityUintString(entry?.healthFactor);
      const checkedAt = Date.parse(entry?.checkedAt || "");
      const age = now - checkedAt;

      if (
        !/^0x[0-9a-f]{40}$/.test(address) ||
        debt === null ||
        hf === null ||
        BigInt(debt) === 0n ||
        !Number.isFinite(checkedAt) ||
        age < 0 ||
        age > PRIORITY_TTL_MS
      ) {
        continue;
      }

      entries.set(address, {
        address,
        totalDebtBase: debt,
        healthFactor: hf,
        checkedAt: entry.checkedAt
      });
    }
  }

  const removals = new Set(
    (Array.isArray(options.removeAddresses)
      ? options.removeAddresses
      : [])
      .map(value => String(value || "").toLowerCase())
      .filter(address => /^0x[0-9a-f]{40}$/.test(address))
  );

  for (const address of removals) {
    entries.delete(address);
  }

  for (const check of checks) {
    const address = String(check?.address || "").toLowerCase();
    const debt = priorityUintString(
      check?.totalDebtBase ?? check?.debtBase
    );
    const hf = priorityUintString(
      check?.healthFactor ?? check?.hf
    );

    if (
      !/^0x[0-9a-f]{40}$/.test(address) ||
      debt === null ||
      hf === null ||
      BigInt(debt) === 0n
    ) {
      continue;
    }

    entries.set(address, {
      address,
      totalDebtBase: debt,
      healthFactor: hf,
      checkedAt: nowIso
    });
  }

  const ordered = [...entries.values()]
    .sort(comparePriority)
    .slice(0, PRIORITY_MAX_ENTRIES);

  await atomicJson(PRIORITY_FILE, {
    version: 1,
    updatedAt: nowIso,
    count: ordered.length,
    entries: ordered
  });

  return {
    count: ordered.length,
    removed: removals.size,
    maxEntries: PRIORITY_MAX_ENTRIES
  };
}

async function readPriorityEntries(store) {
  if (PRIORITY_BATCH_SIZE === 0) return [];

  let data;
  try {
    data = JSON.parse(await fs.readFile(PRIORITY_FILE, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];

    console.error(
      "[AAVE PRIORITY] Cannot read priority store; using rotating batch:",
      String(error?.message || error).slice(0, 160)
    );
    return [];
  }

  if (data?.version !== 1 || !Array.isArray(data.entries)) {
    console.error(
      "[AAVE PRIORITY] Invalid priority store; using rotating batch."
    );
    return [];
  }

  const now = Date.now();
  const valid = [];

  for (const entry of data.entries) {
    const address = String(entry?.address || "").toLowerCase();
    const debt = priorityUintString(entry?.totalDebtBase);
    const hf = priorityUintString(entry?.healthFactor);
    const checkedAt = Date.parse(entry?.checkedAt || "");
    const age = now - checkedAt;

    if (
      !/^0x[0-9a-f]{40}$/.test(address) ||
      debt === null ||
      hf === null ||
      BigInt(debt) === 0n ||
      !Number.isFinite(checkedAt) ||
      age < 0 ||
      age > PRIORITY_TTL_MS
    ) {
      continue;
    }

    const borrower = store.borrowers[address];
    if (
      !borrower ||
      (
        Number(borrower.eventTypes?.Borrow || 0) <= 0 &&
        Number(borrower.eventTypes?.LiquidationCall || 0) <= 0
      )
    ) {
      continue;
    }

    valid.push({
      address,
      totalDebtBase: debt,
      healthFactor: hf
    });
  }

  return valid.sort(comparePriority).slice(0, PRIORITY_BATCH_SIZE);
}

async function initialize() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  let store;
  try {
    store = JSON.parse(await fs.readFile(STORE_FILE, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;

    store = {
      version: 1,
      startBlock: START_BLOCK,
      lastProcessedBlock: START_BLOCK - 1,
      totalEvents: 0,
      borrowers: {},
      updatedAt: new Date().toISOString()
    };
    await atomicJson(STORE_FILE, store);
  }

  if (
    store.version !== 1 ||
    store.startBlock !== START_BLOCK ||
    !Number.isSafeInteger(store.lastProcessedBlock) ||
    !store.borrowers
  ) {
    throw new Error("Invalid indexer store or checkpoint.");
  }

  return store;
}

function applyLogs(store, logs) {
  const seen = new Set();
  const eventCounts = {};
  let added = 0;

  for (const log of logs) {
    if (log.removed) continue;

    const event = TOPICS.get(String(log.topics?.[0] || "").toLowerCase());
    if (!event) continue;

    const topic = log.topics?.[event.borrowerTopic];
    if (typeof topic !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(topic)) {
      continue;
    }

    const address = "0x" + topic.slice(-40).toLowerCase();
    if (address === ZERO.toLowerCase()) continue;

    const block = Number.parseInt(log.blockNumber, 16);
    if (!Number.isSafeInteger(block)) continue;

    const logId = `${log.transactionHash || ""}:${log.logIndex || ""}`;
    if (seen.has(logId)) continue;
    seen.add(logId);

    let entry = store.borrowers[address];
    if (!entry) {
      entry = {
        address,
        firstSeenBlock: block,
        lastSeenBlock: block,
        eventCount: 0,
        eventTypes: {}
      };
      store.borrowers[address] = entry;
    }

    entry.firstSeenBlock = Math.min(entry.firstSeenBlock, block);
    entry.lastSeenBlock = Math.max(entry.lastSeenBlock, block);
    entry.eventCount++;
    entry.eventTypes[event.name] = (entry.eventTypes[event.name] || 0) + 1;

    eventCounts[event.name] = (eventCounts[event.name] || 0) + 1;
    added++;
  }

  return { added, eventCounts };
}

function candidates(store) {
  return Object.values(store.borrowers)
    .filter(x =>
      Number(x.eventTypes?.Borrow || 0) > 0 ||
      Number(x.eventTypes?.LiquidationCall || 0) > 0
    )
    .sort((a, b) =>
      a.address < b.address ? -1 :
      a.address > b.address ? 1 : 0
    );
}

export async function loadBorrowers(options = {}) {
  const store = await initialize();
  const head = Number.parseInt(await rpc("eth_blockNumber"), 16);

  if (!Number.isSafeInteger(head) || head < START_BLOCK) {
    throw new Error(`Invalid Base chain head: ${head}`);
  }

  const confirmedHead = Math.max(START_BLOCK - 1, head - CONFIRMATIONS);
  let target = confirmedHead;

  const configuredEnd = options.endBlock ?? process.env.INDEXER_END_BLOCK;
  if (configuredEnd !== undefined && configuredEnd !== "") {
    const end = Number(configuredEnd);
    if (!Number.isSafeInteger(end) || end < START_BLOCK) {
      throw new Error("INDEXER_END_BLOCK is invalid");
    }
    target = Math.min(target, end);
  }

  if (target < store.lastProcessedBlock) {
    throw new Error("Requested end block is behind the stored checkpoint; use a new INDEXER_DATA_DIR.");
  }

  let cursor = store.lastProcessedBlock + 1;
  let chunks = 0;
  let newEvents = 0;
  const newEventCounts = {};

  while (cursor <= target) {
    const end = Math.min(cursor + CHUNK_SIZE - 1, target);
    const logs = await getLogs(cursor, end);
    const result = applyLogs(store, logs);

    newEvents += result.added;
    store.totalEvents += result.added;
    for (const [name, count] of Object.entries(result.eventCounts)) {
      newEventCounts[name] = (newEventCounts[name] || 0) + count;
    }

    store.lastProcessedBlock = end;
    store.updatedAt = new Date().toISOString();

    // Store contains both registry and checkpoint. A failed request is replayed.
    await atomicJson(STORE_FILE, store);
    await atomicJson(STATE_FILE, {
      startBlock: store.startBlock,
      lastProcessedBlock: end,
      totalEvents: store.totalEvents,
      updatedAt: store.updatedAt
    });

    chunks++;
    const count = candidates(store).length;

    if (options.onProgress) {
      await options.onProgress({
        fromBlock: cursor,
        toBlock: end,
        head: target,
        events: result.added,
        totalEvents: store.totalEvents,
        borrowers: Object.keys(store.borrowers).length,
        borrowerCandidates: count,
        chunks
      });
    } else if (chunks === 1 || chunks % 10 === 0) {
      console.log(`[AAVE INDEX] ${end.toLocaleString()} / ${target.toLocaleString()} | ${count} borrower candidates | ${store.totalEvents} events`);
    }

    cursor = end + 1;
  }

  const list = candidates(store);
  const maxUsersRaw = Number(process.env.MAX_USERS || 1000);
  const maxUsers = Number.isFinite(maxUsersRaw)
    ? Math.max(1, Math.floor(maxUsersRaw))
    : 1000;

  let cursorAddress = "";
  try {
    const cursorState = JSON.parse(
      await fs.readFile(CURSOR_FILE, "utf8")
    );
    cursorAddress = String(
      cursorState.cursorAddress || ""
    ).toLowerCase();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  let startIndex = 0;

  if (cursorAddress && list.length > 0) {
    let low = 0;
    let high = list.length;

    while (low < high) {
      const mid = Math.floor((low + high) / 2);

      if (list[mid].address <= cursorAddress) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }

    startIndex = low < list.length ? low : 0;
  }

  // Keep the alphabetical rotation independent from priority scanning.
  const rotatingCount = Math.min(maxUsers, list.length);
  const rotatingSelected = [];

  for (let i = 0; i < rotatingCount; i++) {
    rotatingSelected.push(list[(startIndex + i) % list.length]);
  }

  // Fresh priority borrowers are supplemental to the rotating batch.
  const priorityEntries = await readPriorityEntries(store);
  const prioritySelected = [];
  const selectedAddresses = new Set();

  for (const entry of priorityEntries) {
    const borrower = store.borrowers[entry.address];
    if (!borrower || selectedAddresses.has(entry.address)) continue;

    prioritySelected.push(borrower);
    selectedAddresses.add(entry.address);
  }

  const selected = [...prioritySelected];

  for (const borrower of rotatingSelected) {
    if (selectedAddresses.has(borrower.address)) continue;

    selected.push(borrower);
    selectedAddresses.add(borrower.address);
  }

  // Only the rotating batch controls the cursor.
  const nextCursorAddress = rotatingSelected.length
    ? rotatingSelected[rotatingSelected.length - 1].address
    : cursorAddress;

  await atomicJson(BORROWERS_FILE, {
    updatedAt: store.updatedAt,
    indexedBlock: store.lastProcessedBlock,
    totalDiscovered: Object.keys(store.borrowers).length,
    totalBorrowers: list.length,
    borrowers: list
  });

  return {
    commitBatch: async () => {
      if (!nextCursorAddress) return;

      await atomicJson(CURSOR_FILE, {
        cursorAddress: nextCursorAddress,
        indexedBlock: store.lastProcessedBlock,
        updatedAt: new Date().toISOString()
      });
    },
    priorityCount: prioritySelected.length,
    users: selected.map(x => ({ id: x.address, reserves: [] })),
    batchSize: selected.length,
    batchStartAddress: selected[0]?.address ?? null,
    batchEndAddress: selected.at(-1)?.address ?? null,
    indexedBlock: store.lastProcessedBlock,
    chainHead: head,
    totalDiscovered: Object.keys(store.borrowers).length,
    totalBorrowers: list.length,
    newEvents,
    eventCounts: newEventCounts,
    chunks
  };
}
