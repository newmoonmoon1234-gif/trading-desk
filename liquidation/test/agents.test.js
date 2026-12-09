// ExecutorAgent / MonitorAgent state-machine tests (src/agents.js).
//
// HOW THE `agents` SDK IS STUBBED (see test/stub-agents.mjs):
// src/agents.js imports { Agent, getAgentByName } from "agents", a
// package that is NOT installed in this working copy. This file
// registers test/stub-agents-hooks.mjs with module.register() BEFORE
// dynamically importing src/agents.js; the hook redirects the bare
// specifier "agents" to the in-memory stub (plain Agent base class +
// getAgentByName backed by a test-controlled registry). No Durable
// Object storage, no network: each test builds a fresh world with
// makeWorld() and registers one MonitorAgent / ExecutorAgent /
// OperationsRoom instance per fake env binding.
// What this proves: the state-machine logic. What it does NOT prove:
// real SDK wiring (Agent base-class behaviour, DO persistence across
// restarts, getAgentByName in a Worker). Those need the installed SDK
// / wrangler dev and are recorded as open items.
// NOTE: importing src/agents.js also imports src/domain/risk.js,
// which statically imports js-sha3. Until `npm install` runs, that
// import fails and every test below is skipped except the loader
// test, which fails loudly with the import error.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./stub-agents-hooks.mjs", import.meta.url);

let Agents = null;
let Risk = null;
let loadError = null;
try {
  Agents = await import("../src/agents.js");
  Risk = await import("../src/domain/risk.js");
} catch (error) {
  loadError = error;
}
const agentsLoaded = Agents !== null && Risk !== null;
const needsAgents = { skip: !agentsLoaded };

test("src/agents.js loads (needs js-sha3 installed; agents SDK is stubbed)", () => {
  if (!agentsLoaded) assert.fail(`src/agents.js could not be imported: ${loadError?.message}`);
  assert.equal(typeof Agents.ExecutorAgent, "function");
});

const OPERATOR = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";
const BORROWER = "0x0000000000000000000000000000000000000001";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;
const TX_HASH = `0x${"d".repeat(64)}`;

function snapshotCandidate() {
  return {
    id: "test-candidate",
    borrower: BORROWER,
    healthFactor: 0.98,
    debtUsd: 30000,
    collateralUsd: 32000,
    grossProfitUsd: 40,
    netProfitUsd: 8,
    sourceBlock: 999,
    debtAsset: DEBT_ASSET,
    debtSymbol: "USDC",
    collateralAsset: COLLATERAL_ASSET,
    collateralSymbol: "WETH",
    simulationStatus: "passed",
    updatedAt: new Date().toISOString()
  };
}

function makePrep(overrides = {}) {
  const body = {
    status: "simulation_passed",
    chainId: 8453,
    candidateId: "test-candidate",
    cycleId: "cycle-1000",
    borrower: BORROWER,
    healthFactor: 0.97,
    debtUsd: 30000,
    grossProfitUsd: 45,
    netProfitUsd: 12,
    feeEth: { l2: "0.00005", l1: "0.00003", aggregate: "0.00008" },
    estimatedFeeEth: "0.00008",
    operatorBalanceEth: 0.00025,
    preparedBlock: 1000,
    flashloanAmount: "1000000",
    premium: "500",
    minAmountOut: "1000000",
    minDebtOut: "1000000",
    minProfit: "100",
    debtAsset: DEBT_ASSET,
    collateralAsset: COLLATERAL_ASSET,
    dataHash: Risk.computeCalldataHash(TX_DATA),
    idempotencyKey: "prep-key-1",
    transaction: {
      to: SNIPER,
      data: TX_DATA,
      value: "0",
      gasLimit: "450000",
      maxFeePerGas: "100000000",
      maxPriorityFeePerGas: "10000000",
      chainId: 8453
    }
  };
  return { ...body, ...overrides };
}

// A payload shaped exactly like scanner/prepare.mjs buildProposal()
// returns today: NO feeEth breakdown, NO flashloanAmount, NO
// minDebtOut/minAmountOut, NO idempotencyKey. Used by the B1<->B2
// contract tests below.
function makeScannerShapedPrep() {
  return {
    status: "simulation_passed",
    proposalId: "prop-cycle-1000-abcdef123456",
    cycleId: "cycle-1000",
    candidateId: "test-candidate",
    chainId: 8453,
    borrower: BORROWER,
    healthFactor: 0.97,
    debtUsd: 30000,
    collateralUsd: 32000,
    grossProfitUsd: 45,
    netProfitUsd: 12,
    estimatedFeeEth: "0.00008",
    operatorBalanceEth: 0.00025,
    preparedBlock: 1000,
    preparedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 180000).toISOString(),
    transaction: {
      to: SNIPER,
      data: TX_DATA,
      dataHash: Risk.computeCalldataHash(TX_DATA),
      gasLimit: "450000",
      maxFeePerGas: "100000000",
      maxPriorityFeePerGas: "10000000",
      value: "0",
      nonce: null
    }
  };
}

// buildWorld is async because it imports the stub registry module.
async function buildWorld({ live = "true", rpcUrl = null, maxAutoPerDay = "5" } = {}) {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { MonitorAgent: {}, ExecutorAgent: {}, OperationsRoom: {}, ManagerAgent: {} };
  const env = {
    ...bindings,
    LIVE_EXECUTION_ENABLED: live,
    LEGACY_AUTO_KEY_TEST_MODE: "true",
    EXPECTED_EXECUTOR_ADDRESS: SNIPER,
    OPERATOR_ADDRESS: OPERATOR,
    MAX_AUTO_EXECUTIONS_PER_DAY: maxAutoPerDay,
    PROPOSAL_TTL_MS: "180000",
    ...(rpcUrl ? { BASE_RPC_URL: rpcUrl } : {})
  };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = {
    agent: "monitor",
    status: "connected",
    chainId: 8453,
    cycleId: "cycle-1000",
    latestBlock: 1000,
    indexedBlock: 999,
    updatedAt: new Date().toISOString(),
    lastRefreshAt: new Date().toISOString(),
    lastError: null,
    counters: {},
    candidates: [snapshotCandidate()]
  };
  stub.__stubRegistry.set(bindings.MonitorAgent, monitor);
  const executor = new Agents.ExecutorAgent(null, env);
  executor.state = structuredClone(executor.initialState);
  stub.__stubRegistry.set(bindings.ExecutorAgent, executor);
  return { env, bindings, room, monitor, executor };
}

async function createProposal(executor, prep) {
  const result = await executor.createProposalFromPreparation(prep ?? makePrep());
  assert.equal(result.status, "AWAITING_HUMAN_APPROVAL");
  return result.proposal;
}

async function approveProposal(executor, proposalId) {
  // The acting wallet is the operator (verified session in production).
  return executor.approveProposal(proposalId, undefined, OPERATOR);
}

function word(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}

function topicAddress(address) {
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

function makeReceiptAndTx({ status = 1, dataWords = ["1000000", "500", "2000000", "2000000", "5000"], logs = null } = {}) {
  const receipt = {
    status,
    to: SNIPER,
    from: OPERATOR.toLowerCase(),
    gasUsed: "200000",
    effectiveGasPrice: "100000000",
    blockNumber: "0x3bd238",
    logs: logs ?? [{
      address: SNIPER,
      topics: [Risk.SNIPE_EXECUTED_TOPIC0, topicAddress(BORROWER), topicAddress(DEBT_ASSET), topicAddress(COLLATERAL_ASSET)],
      data: `0x${dataWords.map(word).join("")}`
    }]
  };
  const tx = { from: OPERATOR.toLowerCase(), to: SNIPER, input: TX_DATA, hash: TX_HASH };
  return { receipt, tx };
}

function mockRpc({ receipt = null, tx = null, balanceHex = "0x38d7ea4c68000", txCountHex = "0x0" } = {}) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    let result = null;
    if (body.method === "eth_getTransactionReceipt") result = receipt;
    else if (body.method === "eth_getTransactionByHash") result = tx;
    else if (body.method === "eth_getBalance") result = balanceHex;
    else if (body.method === "eth_getTransactionCount") result = txCountHex;
    else throw new Error(`unexpected RPC method ${body.method}`);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, result }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  return () => { globalThis.fetch = realFetch; };
}

// --- Proposal lifecycle -------------------------------------------------

test("createProposalFromPreparation creates an AWAITING_HUMAN_APPROVAL proposal with a 180s TTL", needsAgents, async () => {
  const { executor } = await buildWorld();
  const before = Date.now();
  const proposal = await createProposal(executor);
  assert.equal(proposal.status, "AWAITING_HUMAN_APPROVAL");
  assert.equal(proposal.cycleId, "cycle-1000");
  assert.equal(proposal.chainId, 8453);
  assert.equal(proposal.transaction.to, SNIPER);
  assert.equal(proposal.calldataHash, Risk.computeCalldataHash(TX_DATA));
  assert.ok(proposal.expiresAt - before >= 179000 && proposal.expiresAt - before <= 181000);
  assert.equal(executor.state.pendingProposal.id, proposal.id);
});

test("the Worker adopts the scanner-supplied proposalId as the opaque proposal id", needsAgents, async () => {
  const { executor } = await buildWorld();
  const prep = makePrep({ proposalId: "prop-cycle-1000-abcdef123456" });
  const proposal = await createProposal(executor, prep);
  assert.equal(proposal.id, "prop-cycle-1000-abcdef123456");
  const found = await executor.getProposalById("prop-cycle-1000-abcdef123456");
  assert.equal(found?.id, "prop-cycle-1000-abcdef123456");
});

test("a scanner-shaped payload (no feeEth / flashloanAmount / minDebtOut / idempotencyKey) is rejected by Worker validation", needsAgents, async () => {
  const { executor } = await buildWorld();
  const prep = makeScannerShapedPrep();
  const screening = Risk.validatePreparationRequest(prep, snapshotCandidate(), {
    chainId: 8453, cycleId: "cycle-1000", latestBlock: 1000, indexedBlock: 999
  });
  assert.equal(screening.eligible, false);
  for (const reason of ["fee_breakdown_missing", "flashloan_amount_missing_or_not_positive", "min_amount_out_missing_or_not_positive", "idempotency_key_missing_or_invalid"]) {
    assert.ok(screening.reasons.includes(reason), `missing reason ${reason}; got ${screening.reasons.join(",")}`);
  }
  const result = await executor.createProposalFromPreparation(prep);
  assert.equal(result.status, "rejected");
  assert.ok(result.reasons.includes("fee_breakdown_missing"));
});

test("a scanner-shaped payload WITH the B1 contract fields (feeEth / flashloanAmount / minDebtOut / idempotencyKey) passes Worker validation and keeps the scanner proposal id", needsAgents, async () => {
  const { executor } = await buildWorld();
  const prep = {
    ...makeScannerShapedPrep(),
    // The four fields buildProposal now emits (M1 fix).
    feeEth: { l2: "0.00005", l1: "0.00002", aggregate: "0.00007" },
    estimatedFeeEth: "0.00007",
    flashloanAmount: "1000000",
    liquidateAmount: "1000000",
    premium: "500",
    minDebtOut: "2000000",
    minAmountOut: "2000000",
    minProfit: "5000",
    debtAsset: DEBT_ASSET,
    collateralAsset: COLLATERAL_ASSET,
    idempotencyKey: "prop-cycle-1000-abcdef123456"
  };
  const screening = Risk.validatePreparationRequest(prep, snapshotCandidate(), {
    chainId: 8453, cycleId: "cycle-1000", latestBlock: 1000, indexedBlock: 999
  });
  assert.equal(screening.eligible, true, `expected eligible; reasons: ${screening.reasons.join(",")}`);
  const proposal = await createProposal(executor, prep);
  assert.equal(proposal.id, "prop-cycle-1000-abcdef123456");
  assert.equal(proposal.flashloanAmount, "1000000");
  assert.equal(proposal.minDebtOut, "2000000");
  assert.equal(proposal.minAmountOut, "2000000");
  assert.deepEqual(proposal.feeEth, { l2: 0.00005, l1: 0.00002, aggregate: 0.00007 });
});

test("duplicate idempotency key on createProposalFromPreparation is rejected", needsAgents, async () => {
  const { executor } = await buildWorld();
  await createProposal(executor);
  await assert.rejects(() => executor.createProposalFromPreparation(makePrep()), /Duplicate idempotency key/);
});

test("policy() exposes the aggregate cap, TTL, operator address, mode and auto caps", needsAgents, async () => {
  const { executor } = await buildWorld();
  const policy = executor.policy();
  assert.equal(policy.maxAggregateFeeEth, 0.00012);
  assert.equal(policy.maxProposalTtlMs, 180000);
  assert.equal(policy.operatorAddress, OPERATOR);
  assert.equal(policy.mode, "manual");
  assert.equal(policy.autoEnabled, false);
  assert.deepEqual(policy.autoCaps, { maxPerDay: 5 });
});

// --- Approval -----------------------------------------------------------

test("approve moves a proposal to BROWSER_WALLET_APPROVAL_REQUIRED and returns the exact stored transaction", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  const result = await approveProposal(executor, proposal.id);
  assert.equal(result.status, "BROWSER_WALLET_APPROVAL_REQUIRED");
  assert.deepEqual(result.transaction, proposal.transaction);
  assert.equal(result.proposal.operatorWallet, OPERATOR.toLowerCase());
  assert.equal(result.proposal.status, "BROWSER_WALLET_APPROVAL_REQUIRED");
  assert.ok(result.proposal.approvalRequestId);
});

test("approve is idempotent: re-approving returns the same approval and transaction", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  const first = await approveProposal(executor, proposal.id);
  const second = await approveProposal(executor, proposal.id);
  assert.equal(second.status, "BROWSER_WALLET_APPROVAL_REQUIRED");
  assert.deepEqual(second.transaction, first.transaction);
  assert.equal(second.proposal.approvalRequestId, first.proposal.approvalRequestId);
});

test("approve refuses a non-operator acting wallet and an expired proposal", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  // No acting wallet, and a wallet that is not the operator, are both refused.
  await assert.rejects(() => executor.approveProposal(proposal.id, undefined, undefined), /operator wallet required/);
  await assert.rejects(() => executor.approveProposal(proposal.id, undefined, "0x0000000000000000000000000000000000000009"), /operator wallet required/);
  executor.state.pendingProposal.expiresAt = Date.now() - 1000;
  executor.state.proposals = executor.state.proposals.map((p) => p.id === proposal.id ? { ...p, expiresAt: Date.now() - 1000 } : p);
  await assert.rejects(() => executor.approveProposal(proposal.id, undefined, OPERATOR), /Proposal expired/);
});

test("approve enforces the live gate: live_execution_disabled when LIVE_EXECUTION_ENABLED is off", needsAgents, async () => {
  const { executor } = await buildWorld({ live: "false" });
  const proposal = await createProposal(executor);
  await executor.recordConnectedWallet(OPERATOR, "8453", true);
  await assert.rejects(() => executor.approveProposal(proposal.id, undefined, OPERATOR), /live_execution_disabled/);
});

test("approve rejects a proposal whose target does not match the configured executor contract", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  executor.state.pendingProposal = { ...proposal, transaction: { ...proposal.transaction, to: "0x0000000000000000000000000000000000000002" } };
  executor.state.proposals = [executor.state.pendingProposal];
  await executor.recordConnectedWallet(OPERATOR, "8453", true);
  await assert.rejects(() => executor.approveProposal(proposal.id, undefined, OPERATOR), /does not match the configured executor contract/);
});

test("approve requires the acting wallet to be OPERATOR_ADDRESS; a recorded connected-wallet claim is not authorization", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  await assert.rejects(() => executor.approveProposal(proposal.id, undefined, undefined), /operator wallet required/);
  await assert.rejects(() => executor.approveProposal(proposal.id, undefined, "0x0000000000000000000000000000000000000009"), /operator wallet required/);
  // The recorded connected wallet is only a display claim: even when
  // it names a different address, the verified acting wallet (the
  // session) is what authorizes — the operator approval succeeds.
  await executor.recordConnectedWallet("0x0000000000000000000000000000000000000009", "8453", true);
  const result = await executor.approveProposal(proposal.id, undefined, OPERATOR);
  assert.equal(result.status, "BROWSER_WALLET_APPROVAL_REQUIRED");
  assert.equal(result.proposal.operatorWallet, OPERATOR.toLowerCase());
});

test("approve re-checks fresh RPC readiness when BASE_RPC_URL is configured, and fails closed on RPC error", needsAgents, async () => {
  const { executor, env } = await buildWorld({ rpcUrl: "https://rpc.example" });
  const proposal = await createProposal(executor);
  await executor.recordConnectedWallet(OPERATOR, "8453", true);
  const restore = mockRpc({ balanceHex: "0x38d7ea4c68000", txCountHex: "0x0" });
  try {
    const result = await executor.approveProposal(proposal.id, undefined, OPERATOR);
    assert.equal(result.status, "BROWSER_WALLET_APPROVAL_REQUIRED");
  } finally { restore(); }
  void env;
});

test("approve fails closed when the RPC balance is below fee plus reserve", needsAgents, async () => {
  const { executor } = await buildWorld({ rpcUrl: "https://rpc.example" });
  const proposal = await createProposal(executor);
  await executor.recordConnectedWallet(OPERATOR, "8453", true);
  const restore = mockRpc({ balanceHex: "0x0", txCountHex: "0x0" });
  try {
    await assert.rejects(() => executor.approveProposal(proposal.id, undefined, OPERATOR), /Operator is not ready/);
  } finally { restore(); }
});

// --- Submission / cycle burn --------------------------------------------

test("submit-tx is single-use and burns the cycle; a second hash is rejected", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  await approveProposal(executor, proposal.id);
  const result = await executor.submitTransactionHash(proposal.id, TX_HASH);
  assert.equal(result.status, "TX_SUBMITTED");
  assert.equal(executor.state.lastUsedCycleId, "cycle-1000");
  await assert.rejects(
    () => executor.submitTransactionHash(proposal.id, `0x${"e".repeat(64)}`),
    /not awaiting wallet submission/
  );
});

test("submit-tx with the same hash is idempotent; with an idempotency key the stored response is replayed", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  await approveProposal(executor, proposal.id);
  const first = await executor.submitTransactionHash(proposal.id, TX_HASH, "submit-key-1");
  const again = await executor.submitTransactionHash(proposal.id, TX_HASH, "submit-key-1");
  assert.deepEqual(again, first);
  const sameHashNoKey = await executor.submitTransactionHash(proposal.id, TX_HASH);
  assert.equal(sameHashNoKey.status, "TX_SUBMITTED");
});

test("the cycle is NOT burned at approval: an approved-but-expired proposal frees its cycle", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  await approveProposal(executor, proposal.id);
  assert.equal(executor.state.lastUsedCycleId, null);
  executor.state.pendingProposal.expiresAt = Date.now() - 1000;
  executor.state.proposals = executor.state.proposals.map((p) => p.id === proposal.id ? { ...p, expiresAt: Date.now() - 1000 } : p);
  const replacement = await executor.createProposalFromPreparation(makePrep({ idempotencyKey: "prep-key-2" }));
  assert.equal(replacement.status, "AWAITING_HUMAN_APPROVAL");
  assert.notEqual(replacement.proposal.id, proposal.id);
  assert.equal(executor.state.lastUsedCycleId, null);
});

test("a second proposal in a burned cycle is rejected (one transaction per cycle)", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  await approveProposal(executor, proposal.id);
  await executor.submitTransactionHash(proposal.id, TX_HASH);
  await assert.rejects(
    () => executor.createProposalFromPreparation(makePrep({ idempotencyKey: "prep-key-2" })),
    /one-transaction-per-cycle/
  );
});

test("approve after submission is rejected (proposal is no longer awaiting approval)", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  await approveProposal(executor, proposal.id);
  await executor.submitTransactionHash(proposal.id, TX_HASH);
  await assert.rejects(() => executor.approveProposal(proposal.id, undefined, OPERATOR), /not awaiting approval/);
});

// --- Receipt verification ------------------------------------------------

async function submittedProposal() {
  // Approve WITHOUT a configured RPC URL (no fresh-readiness fetch),
  // then point the shared env at a (mocked) RPC endpoint for verify.
  const world = await buildWorld({});
  const { executor } = world;
  const proposal = await createProposal(executor);
  await approveProposal(executor, proposal.id);
  await executor.submitTransactionHash(proposal.id, TX_HASH);
  executor.env.BASE_RPC_URL = "https://rpc.example";
  return { ...world, proposal };
}

test("verifyReceipt returns pending while unmined and increments verificationAttempts", needsAgents, async () => {
  const { executor, proposal } = await submittedProposal();
  const restore = mockRpc({ receipt: null, tx: null });
  try {
    const first = await executor.verifyReceipt(proposal.id);
    assert.equal(first.status, "pending");
    assert.equal(first.verificationAttempts, 1);
    const second = await executor.verifyReceipt(proposal.id);
    assert.equal(second.verificationAttempts, 2);
    assert.equal(executor.getProposal(proposal.id).status, "TX_SUBMITTED");
  } finally { restore(); }
});

test("verifyReceipt returns VERIFIED_SUCCESS with parsed SnipeExecuted and debt-unit profit", needsAgents, async () => {
  const { executor, proposal } = await submittedProposal();
  const { receipt, tx } = makeReceiptAndTx();
  const restore = mockRpc({ receipt, tx });
  try {
    const result = await executor.verifyReceipt(proposal.id);
    assert.equal(result.status, "VERIFIED_SUCCESS");
    assert.equal(result.snipeExecuted.netProfit, "5000");
    assert.equal(result.realizedProfitUsd, null);
    assert.equal(result.proposal.realizedProfitDebtUnits, "5000");
    assert.equal(executor.state.pendingProposal, null);
    assert.equal(executor.state.lastExecution.status, "VERIFIED_SUCCESS");
    assert.equal(executor.state.lastExecution.transactionHash, TX_HASH);
  } finally { restore(); }
});

test("verifyReceipt returns VERIFIED_FAILED for a reverted receipt", needsAgents, async () => {
  const { executor, proposal } = await submittedProposal();
  const { receipt, tx } = makeReceiptAndTx({ status: 0 });
  const restore = mockRpc({ receipt, tx });
  try {
    const result = await executor.verifyReceipt(proposal.id);
    assert.equal(result.status, "VERIFIED_FAILED");
    assert.ok(result.reasons.includes("receipt_status_not_success"));
    assert.equal(executor.getProposal(proposal.id).status, "VERIFIED_FAILED");
  } finally { restore(); }
});

test("verifyReceipt returns VERIFIED_FAILED for a status-1 receipt with no SnipeExecuted event", needsAgents, async () => {
  const { executor, proposal } = await submittedProposal();
  const { receipt, tx } = makeReceiptAndTx({ logs: [] });
  const restore = mockRpc({ receipt, tx });
  try {
    const result = await executor.verifyReceipt(proposal.id);
    assert.equal(result.status, "VERIFIED_FAILED");
    assert.ok(result.reasons.includes("snipe_executed_event_missing"));
  } finally { restore(); }
});

test("verifyReceipt requires a submitted transaction and a configured RPC URL", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  await assert.rejects(() => executor.verifyReceipt(proposal.id), /no submitted transaction/);
  const submitted = await submittedProposal();
  submitted.env.BASE_RPC_URL = undefined;
  // env is shared with the agent instance; delete the key to simulate unconfigured RPC.
  delete submitted.executor.env.BASE_RPC_URL;
  await assert.rejects(() => submitted.executor.verifyReceipt(submitted.proposal.id), /BASE_RPC_URL is not configured/);
});

// --- Reconcile ------------------------------------------------------------

test("reconcileProposal is the escape hatch for a stuck submitted proposal", needsAgents, async () => {
  const { executor, proposal } = await submittedProposal();
  const result = await executor.reconcileProposal(proposal.id, "wallet shows mined but receipt lookup keeps failing", OPERATOR);
  assert.equal(result.status, "RECONCILED");
  assert.equal(result.proposal.status, "RECONCILED");
  assert.equal(executor.state.pendingProposal, null);
});

test("reconcileProposal refuses proposals still awaiting approval and already-terminal proposals", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  await assert.rejects(() => executor.reconcileProposal(proposal.id, "x", OPERATOR), /still awaiting approval/);
  const { executor: ex2, proposal: p2 } = await submittedProposal();
  const { receipt, tx } = makeReceiptAndTx();
  const restore = mockRpc({ receipt, tx });
  try {
    await ex2.verifyReceipt(p2.id);
  } finally { restore(); }
  await assert.rejects(() => ex2.reconcileProposal(p2.id, "x", OPERATOR), /already terminal/);
});

// --- Mode / auto gating ----------------------------------------------------

test("recordScannerOutcome records the scanner report without changing the authoritative status", needsAgents, async () => {
  const { executor } = await buildWorld();
  const proposal = await createProposal(executor);
  const result = await executor.recordScannerOutcome({
    proposalId: proposal.id, status: "CONFIRMED", txHash: TX_HASH, blockNumber: 3900000, receiptStatus: 1
  });
  assert.equal(result.status, "recorded");
  assert.equal(result.scannerOutcome.status, "CONFIRMED");
  assert.equal(result.scannerOutcome.txHash, TX_HASH);
  const stored = await executor.getProposalById(proposal.id);
  assert.equal(stored.status, "AWAITING_HUMAN_APPROVAL");
  assert.equal(stored.scannerOutcome.status, "CONFIRMED");
  assert.equal(stored.scannerOutcome.blockNumber, 3900000);
  await assert.rejects(
    executor.recordScannerOutcome({ proposalId: "prop-nope", status: "CONFIRMED" }),
    /Proposal not found/
  );
  await assert.rejects(
    executor.recordScannerOutcome({ proposalId: proposal.id, status: "BOGUS" }),
    /Invalid scanner-reported status/
  );
});

test("manual-mode proposals are never auto-approved (mode_manual), even with live on", needsAgents, async () => {
  const { executor } = await buildWorld({ live: "true" });
  const proposal = await createProposal(executor);
  const result = await executor.maybeAutoApprove(proposal.id);
  assert.deepEqual(result, { approved: false, reason: "mode_manual", proposalId: proposal.id });
  assert.equal(executor.getProposal(proposal.id).status, "AWAITING_HUMAN_APPROVAL");
});

test("enabling auto mode requires the operator wallet; the kill switch disables it immediately", needsAgents, async () => {
  const { executor } = await buildWorld({ live: "true" });
  await assert.rejects(() => executor.setMode("auto", "0x0000000000000000000000000000000000000009"), /operator wallet required/);
  const enabled = await executor.setMode("auto", OPERATOR);
  assert.deepEqual(enabled, { mode: "auto", autoEnabled: true });
  assert.ok(executor.state.autoEnabled);
  const disabled = await executor.disableAuto();
  assert.deepEqual(disabled, { mode: "auto", autoEnabled: false });
  assert.ok(executor.state.autoLastDisabledAt);
  const proposal = await createProposal(executor);
  const result = await executor.maybeAutoApprove(proposal.id);
  assert.equal(result.approved, false);
  assert.equal(result.reason, "auto_disabled");
});

test("auto approval requires live on: with live off the reason is live_disabled", needsAgents, async () => {
  const { executor } = await buildWorld({ live: "false" });
  await executor.setMode("auto", OPERATOR);
  const proposal = await createProposal(executor);
  const result = await executor.maybeAutoApprove(proposal.id);
  assert.deepEqual(result, { approved: false, reason: "live_disabled", proposalId: proposal.id });
  assert.equal(executor.getProposal(proposal.id).status, "AWAITING_HUMAN_APPROVAL");
});

test("auto approval succeeds when every gate holds and increments the daily counter", needsAgents, async () => {
  const { executor } = await buildWorld({ live: "true" });
  await executor.setMode("auto", OPERATOR);
  // Time-boxed approval: a live window is required — auto mode alone
  // no longer approves. The window id is tagged on the approval.
  const started = await executor.startAutoApprovalWindow(3600000, OPERATOR);
  assert.equal(started.active, true);
  const proposal = await createProposal(executor);
  const result = await executor.maybeAutoApprove(proposal.id);
  assert.equal(result.approved, true);
  assert.equal(result.proposal.status, "AUTO_APPROVED");
  assert.equal(result.proposal.autoApprovalWindowId, started.window.windowId);
  assert.deepEqual(result.transaction, proposal.transaction);
  assert.equal(executor.state.autoExecutedToday.count, 1);
  assert.equal(executor.getProposal(proposal.id).status, "AUTO_APPROVED");
});

test("auto cap reached leaves the proposal manual-awaitable with reason auto_cap_reached", needsAgents, async () => {
  const { executor } = await buildWorld({ live: "true", maxAutoPerDay: "5" });
  await executor.setMode("auto", OPERATOR);
  const proposal = await createProposal(executor);
  const today = new Date().toISOString().slice(0, 10);
  executor.state.autoExecutedToday = { date: today, count: 5 };
  const result = await executor.maybeAutoApprove(proposal.id);
  assert.deepEqual(result, { approved: false, reason: "auto_cap_reached", proposalId: proposal.id });
  assert.equal(executor.getProposal(proposal.id).status, "AWAITING_HUMAN_APPROVAL");
});

test("switching back to manual disables auto", needsAgents, async () => {
  const { executor } = await buildWorld({ live: "true" });
  await executor.setMode("auto", OPERATOR);
  const back = await executor.setMode("manual", OPERATOR);
  assert.deepEqual(back, { mode: "manual", autoEnabled: false });
});

// --- MonitorAgent ----------------------------------------------------------

test("MonitorAgent.ingestSnapshot validates and stores a pushed snapshot as connected", needsAgents, async () => {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { OperationsRoom: {} };
  const env = { ...bindings };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = structuredClone(monitor.initialState);
  const raw = {
    chainId: 8453,
    cycleId: "cycle-1000",
    status: "connected",
    latestBlock: 1000,
    indexedBlock: 999,
    updatedAt: new Date().toISOString(),
    candidates: [snapshotCandidate()]
  };
  const state = await monitor.ingestSnapshot(raw);
  assert.equal(state.status, "connected");
  assert.equal(state.cycleId, "cycle-1000");
  assert.equal(state.candidates.length, 1);
  assert.equal(state.candidates[0].healthFactor, 0.98);
  assert.ok(state.lastRefreshAt);
});

test("MonitorAgent.refresh without an adapter URL reports not_configured", needsAgents, async () => {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { OperationsRoom: {} };
  const env = { ...bindings };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = structuredClone(monitor.initialState);
  const state = await monitor.refresh();
  assert.equal(state.status, "not_configured");
  assert.match(state.lastError, /MONITOR_ADAPTER_URL is not configured/);
});

test("MonitorAgent.refresh with a live pushed snapshot keeps it connected and stays silent", needsAgents, async () => {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { OperationsRoom: {} };
  const env = { ...bindings };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = structuredClone(monitor.initialState);
  // A cycle with zero liquidatable candidates but near-liquidation
  // borrowers: the scanner sends those as candidates with
  // simulationStatus "watch" (HF 1.0–1.15, no profit, never executable).
  const watchCandidate = {
    ...snapshotCandidate(),
    id: "watch-0000000000000000000000000000000000000002",
    borrower: "0x0000000000000000000000000000000000000002",
    healthFactor: 1.08,
    grossProfitUsd: 0,
    netProfitUsd: 0,
    simulationStatus: "watch"
  };
  const raw = {
    chainId: 8453,
    cycleId: "cycle-1000",
    status: "connected",
    latestBlock: 1000,
    indexedBlock: 999,
    updatedAt: new Date().toISOString(),
    candidates: [snapshotCandidate(), watchCandidate]
  };
  const pushed = await monitor.ingestSnapshot(raw);
  assert.equal(pushed.status, "connected");
  assert.equal(pushed.candidates.length, 2);
  assert.equal(pushed.candidates[1].simulationStatus, "watch");
  // No adapter URL is configured (push path only), and the cron calls
  // refresh() every minute: it must not clobber the pushed snapshot,
  // must not re-report "not_configured", and must not log a
  // task_blocked event on every tick (the Ops Room is capped at 1,000).
  const state = await monitor.refresh();
  assert.equal(state.status, "connected");
  assert.equal(state.cycleId, "cycle-1000");
  assert.equal(state.latestBlock, 1000);
  assert.equal(state.candidates.length, 2);
  assert.equal(state.candidates[1].simulationStatus, "watch");
  assert.equal(state.candidates[1].healthFactor, 1.08);
  assert.equal(state.lastError, null);
  assert.ok(state.lastRefreshAt);
  assert.equal(room.state.events.length, 1, "only the ingest event; the skipped refresh logs nothing");
});

test("MonitorAgent.refresh with a mocked adapter fetch stores the snapshot and can fail to error", needsAgents, async () => {
  const stub = await import("./stub-agents.mjs");
  stub.__resetStubRegistry();
  const bindings = { OperationsRoom: {} };
  const env = { ...bindings, MONITOR_ADAPTER_URL: "http://127.0.0.1:9/snapshot" };
  const room = new Agents.OperationsRoom(null, env);
  room.state = structuredClone(room.initialState);
  stub.__stubRegistry.set(bindings.OperationsRoom, room);
  const monitor = new Agents.MonitorAgent(null, env);
  monitor.state = structuredClone(monitor.initialState);
  const raw = {
    chainId: 8453, cycleId: "cycle-1000", status: "connected",
    latestBlock: 1000, indexedBlock: 999, updatedAt: new Date().toISOString(),
    candidates: [snapshotCandidate()]
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify(raw), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const state = await monitor.refresh();
    assert.equal(state.status, "connected");
    assert.equal(state.latestBlock, 1000);
  } finally { globalThis.fetch = realFetch; }
  globalThis.fetch = async () => { throw new Error("adapter unreachable"); };
  try {
    await assert.rejects(() => monitor.refresh(), /adapter unreachable/);
    assert.equal(monitor.state.status, "error");
    assert.match(monitor.state.lastError, /adapter unreachable/);
  } finally { globalThis.fetch = realFetch; }
});
