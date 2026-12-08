import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RISK_POLICY,
  SNIPER_ADDRESS,
  SNIPE_EXECUTED_TOPIC0,
  computeCalldataHash,
  evaluateCandidate,
  validateExecutionPreparation,
  validateMonitorSnapshot,
  validateOperatorReadiness,
  validatePreparationRequest,
  validateReceipt,
  validateWalletTransaction
} from "../src/domain/risk.js";

const borrower = "0x0000000000000000000000000000000000000001";
const snapshot = {
  chainId: 8453,
  latestBlock: 1000,
  indexedBlock: 999,
  cycleId: "cycle-1000",
  updatedAt: new Date().toISOString(),
  candidates: []
};
const candidate = {
  id: "test-candidate",
  borrower,
  healthFactor: 0.98,
  debtUsd: 30000,
  collateralUsd: 32000,
  grossProfitUsd: 40,
  netProfitUsd: 8,
  sourceBlock: 999,
  simulationStatus: "passed"
};

test("accepts only a current Base liquidation candidate above both profit floors", () => {
  assert.deepEqual(evaluateCandidate(candidate, snapshot), { eligible: true, reasons: [] });
});

test("rejects a healthy account", () => {
  const result = evaluateCandidate({ ...candidate, healthFactor: 1.001 }, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("borrower_not_liquidatable"));
});

test("rejects gross or net profit below configured floors", () => {
  const result = evaluateCandidate({ ...candidate, grossProfitUsd: -1, netProfitUsd: 0 }, snapshot);
  assert.ok(result.reasons.includes("gross_profit_below_floor"));
  assert.ok(result.reasons.includes("net_profit_below_floor"));
});

test("rejects stale candidates", () => {
  const result = evaluateCandidate({ ...candidate, sourceBlock: 990 }, snapshot);
  assert.ok(result.reasons.includes("candidate_data_stale"));
});

test("rejects snapshots on a chain other than Base", () => {
  assert.throws(() => validateMonitorSnapshot({ ...snapshot, chainId: 1 }), /chain ID/);
});

test("normalizes a valid monitor snapshot", () => {
  const normalized = validateMonitorSnapshot({ ...snapshot, candidates: [candidate] });
  assert.equal(normalized.chainId, 8453);
  assert.equal(normalized.candidates[0].borrower, borrower);
});

test("rejects monitor candidates with malformed addresses", () => {
  assert.throws(() => validateMonitorSnapshot({ ...snapshot, candidates: [{ ...candidate, borrower: "not-an-address" }] }), /EVM address/);
});

test("validates exact preparation, chain, profit, fee cap, reserve and contract target", () => {
  const response = {
    status: "simulation_passed",
    chainId: 8453,
    candidateId: candidate.id,
    cycleId: snapshot.cycleId,
    borrower,
    healthFactor: 0.97,
    grossProfitUsd: 45,
    netProfitUsd: 12,
    estimatedFeeEth: 0.00004,
    operatorBalanceEth: 0.00025,
    preparedBlock: 1000,
    transaction: {
      to: "0x0000000000000000000000000000000000000002",
      dataHash: `0x${"a".repeat(64)}`,
      gasLimit: "450000",
      nonce: 0
    }
  };
  assert.deepEqual(validateExecutionPreparation(response, candidate), { eligible: true, reasons: [] });
});

test("rejects a preparation that breaches fee or reserve limits", () => {
  const response = {
    status: "simulation_passed",
    chainId: 8453,
    candidateId: candidate.id,
    cycleId: snapshot.cycleId,
    borrower,
    healthFactor: 0.97,
    grossProfitUsd: 45,
    netProfitUsd: 12,
    estimatedFeeEth: DEFAULT_RISK_POLICY.maxSingleFeeEth + 0.00001,
    operatorBalanceEth: 0.00016,
    preparedBlock: 1000,
    transaction: { to: "0x0000000000000000000000000000000000000002", dataHash: `0x${"a".repeat(64)}`, gasLimit: "450000", nonce: 0 }
  };
  const result = validateExecutionPreparation(response, candidate);
  assert.ok(result.reasons.includes("fee_cap_exceeded_or_missing"));
  assert.ok(result.reasons.includes("wallet_reserve_would_be_breached_or_missing"));
});

// --- B4 extensions: validatePreparationRequest / validateReceipt /
// validateWalletTransaction / validateOperatorReadiness ---------------

const OPERATOR = "0x6e57597d15e7069e60b2b98f136b1e109c23cbf2";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;
const TX_HASH = `0x${"c".repeat(64)}`;

function makePrepBody(overrides = {}) {
  const body = {
    status: "simulation_passed",
    chainId: 8453,
    candidateId: candidate.id,
    cycleId: snapshot.cycleId,
    borrower,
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
    dataHash: computeCalldataHash(TX_DATA), // always the ORIGINAL calldata: a tampered tx.data must mismatch
    idempotencyKey: "prep-key-1",
    transaction: {
      to: SNIPER_ADDRESS,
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

function prepWithFee(l2, l1, aggregate, extra = {}) {
  return makePrepBody({
    feeEth: { l2, l1, aggregate },
    estimatedFeeEth: aggregate,
    operatorBalanceEth: 0.0003,
    ...extra
  });
}

test("accepts a complete scanner preparation against the snapshot", () => {
  const result = validatePreparationRequest(makePrepBody(), candidate, snapshot);
  assert.deepEqual(result, { eligible: true, reasons: [] });
});

test("rejects an aggregate fee above the 0.00012 ETH cap", () => {
  const result = validatePreparationRequest(prepWithFee("0.0001", "0.00003", "0.00013"), candidate, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("aggregate_fee_cap_exceeded"));
});

test("rejects an L1/L2 fee breakdown whose parts do not sum to the aggregate", () => {
  // l2 + l1 = 0.00008 but aggregate claims 0.00009 (diff 0.00001 >> 1e-12 tolerance).
  const result = validatePreparationRequest(prepWithFee("0.00005", "0.00003", "0.00009"), candidate, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("fee_breakdown_mismatch"));
});

test("rejects an L2 fee above the 0.00008 ETH single-fee cap", () => {
  const result = validatePreparationRequest(prepWithFee("0.00009", "0.00001", "0.0001"), candidate, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("fee_cap_exceeded_or_missing"));
});

test("rejects a preparation whose operator balance breaches the retained reserve", () => {
  const result = validatePreparationRequest(makePrepBody({ operatorBalanceEth: 0.0002 }), candidate, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("wallet_reserve_would_be_breached_or_missing"));
});

test("rejects a transaction to an address other than the sniper contract", () => {
  const result = validatePreparationRequest(
    makePrepBody({ transaction: { to: "0x0000000000000000000000000000000000000002", data: TX_DATA, value: "0", gasLimit: "450000", maxFeePerGas: "100000000", maxPriorityFeePerGas: "10000000", chainId: 8453 } }),
    candidate, snapshot
  );
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("transaction_target_not_sniper_contract"));
});

test("rejects a calldata hash that does not match the supplied calldata", () => {
  const tamperedData = `0xf888570b${"cd".repeat(64)}`;
  const result = validatePreparationRequest(
    makePrepBody({ transaction: { to: SNIPER_ADDRESS, data: tamperedData, value: "0", gasLimit: "450000", maxFeePerGas: "100000000", maxPriorityFeePerGas: "10000000", chainId: 8453 } }),
    candidate, snapshot
  );
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("calldata_hash_mismatch"));
});

test("rejects a preparation from a stale cycle", () => {
  const result = validatePreparationRequest(makePrepBody({ cycleId: "cycle-999" }), candidate, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("cycle_id_mismatch"));
});

test("rejects a preparation whose simulation did not pass", () => {
  const result = validatePreparationRequest(makePrepBody({ status: "simulation_failed" }), candidate, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("exact_simulation_not_passed"));
});

test("rejects a preparation for the wrong chain", () => {
  const result = validatePreparationRequest(makePrepBody({ chainId: 1 }), candidate, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("wrong_chain"));
});

test("rejects a candidate whose monitor simulation did not pass", () => {
  const result = evaluateCandidate({ ...candidate, simulationStatus: "failed" }, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("monitor_simulation_not_passed"));
});

test("rejects a candidate from a future block", () => {
  const result = evaluateCandidate({ ...candidate, sourceBlock: 1001 }, snapshot);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("candidate_from_future_block"));
});

test("rejects a deprecated preparation whose simulation did not pass or chain is wrong", () => {
  const base = {
    status: "simulation_passed", chainId: 8453, candidateId: candidate.id, cycleId: snapshot.cycleId,
    borrower, healthFactor: 0.97, grossProfitUsd: 45, netProfitUsd: 12,
    estimatedFeeEth: 0.00004, operatorBalanceEth: 0.00025, preparedBlock: 1000,
    transaction: { to: "0x0000000000000000000000000000000000000002", dataHash: `0x${"a".repeat(64)}`, gasLimit: "450000", nonce: 0 }
  };
  assert.ok(validateExecutionPreparation({ ...base, status: "simulation_failed" }, candidate).reasons.includes("exact_simulation_not_passed"));
  assert.ok(validateExecutionPreparation({ ...base, chainId: 1 }, candidate).reasons.includes("wrong_chain"));
});

test("preparation validation does NOT enforce the 180s TTL (expiry lives in ExecutorAgent)", () => {
  // Documented behaviour, not a pass-through: an expired expiresAt is
  // ignored here; ExecutorAgent.approveProposal enforces expiresAt.
  const result = validatePreparationRequest(
    makePrepBody({ expiresAt: new Date(Date.now() - 60000).toISOString() }),
    candidate, snapshot
  );
  assert.equal(result.eligible, true);
});

test("preparation validation is stateless on idempotency keys (dedupe lives in ExecutorAgent)", () => {
  const body = makePrepBody();
  assert.equal(validatePreparationRequest(body, candidate, snapshot).eligible, true);
  assert.equal(validatePreparationRequest(body, candidate, snapshot).eligible, true);
});

test("rejects snapshots with a missing cycleId, non-array candidates, or non-finite numbers", () => {
  assert.throws(() => validateMonitorSnapshot({ ...snapshot, cycleId: "" }), /cycleId/);
  assert.throws(() => validateMonitorSnapshot({ ...snapshot, candidates: {} }), /array/);
  assert.throws(
    () => validateMonitorSnapshot({ ...snapshot, candidates: [{ ...candidate, healthFactor: Number.NaN }] }),
    /finite/
  );
});

// --- validateWalletTransaction ----------------------------------------

function makeProposal() {
  return {
    borrower,
    chainId: 8453,
    calldataHash: computeCalldataHash(TX_DATA),
    transaction: {
      to: SNIPER_ADDRESS,
      data: TX_DATA,
      dataHash: computeCalldataHash(TX_DATA),
      value: "0",
      gasLimit: "450000",
      maxFeePerGas: "100000000",
      maxPriorityFeePerGas: "10000000",
      chainId: 8453
    }
  };
}

test("validateWalletTransaction accepts the exact stored transaction", () => {
  const proposal = makeProposal();
  assert.deepEqual(validateWalletTransaction({ ...proposal.transaction }, proposal), { eligible: true, valid: true, reasons: [] });
});

test("validateWalletTransaction rejects tampered calldata", () => {
  const proposal = makeProposal();
  const result = validateWalletTransaction({ ...proposal.transaction, data: `0xf888570b${"cd".repeat(64)}` }, proposal);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("calldata_hash_mismatch"));
});

test("validateWalletTransaction rejects a wrong destination and a wrong chain", () => {
  const proposal = makeProposal();
  const wrongTo = validateWalletTransaction({ ...proposal.transaction, to: "0x0000000000000000000000000000000000000002" }, proposal);
  assert.ok(wrongTo.reasons.includes("transaction_to_mismatch"));
  const wrongChain = validateWalletTransaction({ ...proposal.transaction, chainId: 1 }, proposal);
  assert.ok(wrongChain.reasons.includes("transaction_chain_mismatch"));
});

// --- validateReceipt (A3 §3) ------------------------------------------

function word(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}

function topicAddress(address) {
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

function makeReceiptAndTx(overrides = {}) {
  const receiptOverrides = overrides.receipt || {};
  const txOverrides = overrides.tx || {};
  const logOverrides = overrides.log || {};
  const dataWords = overrides.dataWords || ["1000000", "500", "2000000", "2000000", "5000"];
  const receipt = {
    status: 1,
    to: SNIPER_ADDRESS,
    from: OPERATOR,
    gasUsed: "200000",
    effectiveGasPrice: "100000000",
    logs: [{
      address: SNIPER_ADDRESS,
      topics: [SNIPE_EXECUTED_TOPIC0, topicAddress(borrower), topicAddress(DEBT_ASSET), topicAddress(COLLATERAL_ASSET)],
      data: `0x${dataWords.map(word).join("")}`,
      ...logOverrides
    }],
    ...receiptOverrides
  };
  if (overrides.logs !== undefined) receipt.logs = overrides.logs;
  const tx = { from: OPERATOR, to: SNIPER_ADDRESS, input: TX_DATA, hash: TX_HASH, ...txOverrides };
  const proposal = {
    borrower,
    flashloanAmount: "1000000",
    premium: "500",
    minDebtOut: "1000000",
    minProfit: "100",
    calldataHash: computeCalldataHash(TX_DATA),
    operatorWallet: OPERATOR,
    txHash: TX_HASH,
    debtAsset: DEBT_ASSET,
    collateralAsset: COLLATERAL_ASSET,
    transaction: { dataHash: computeCalldataHash(TX_DATA) },
    ...(overrides.proposal || {})
  };
  return { receipt, tx, proposal };
}

test("validateReceipt accepts a status-1 receipt with a matching SnipeExecuted event", () => {
  const { receipt, tx, proposal } = makeReceiptAndTx();
  const result = validateReceipt(receipt, tx, proposal);
  assert.equal(result.eligible, true);
  assert.equal(result.snipeExecuted.borrower, borrower);
  assert.equal(result.snipeExecuted.flashLoanAmount, "1000000");
  assert.equal(result.snipeExecuted.premium, "500");
  assert.equal(result.snipeExecuted.netProfit, "5000");
});

test("validateReceipt rejects a reverted receipt (status 0)", () => {
  const { receipt, tx, proposal } = makeReceiptAndTx({ receipt: { status: 0 } });
  const result = validateReceipt(receipt, tx, proposal);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("receipt_status_not_success"));
});

test("validateReceipt rejects a receipt to the wrong contract", () => {
  const { receipt, tx, proposal } = makeReceiptAndTx({ receipt: { to: "0x0000000000000000000000000000000000000002" } });
  const result = validateReceipt(receipt, tx, proposal);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("receipt_to_not_sniper_contract"));
});

test("validateReceipt rejects a receipt from a wallet other than the operator", () => {
  const { receipt, tx, proposal } = makeReceiptAndTx({ receipt: { from: "0x0000000000000000000000000000000000000003" } });
  const result = validateReceipt(receipt, tx, proposal);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("receipt_from_not_operator_wallet"));
});

test("validateReceipt rejects a status-1 receipt with no SnipeExecuted event", () => {
  const { receipt, tx, proposal } = makeReceiptAndTx({ logs: [] });
  const result = validateReceipt(receipt, tx, proposal);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("snipe_executed_event_missing"));
});

test("validateReceipt rejects a SnipeExecuted event for the wrong borrower", () => {
  const { receipt, tx, proposal } = makeReceiptAndTx({
    log: { topics: [SNIPE_EXECUTED_TOPIC0, topicAddress("0x0000000000000000000000000000000000000009"), topicAddress(DEBT_ASSET), topicAddress(COLLATERAL_ASSET)] }
  });
  const result = validateReceipt(receipt, tx, proposal);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("snipe_executed_borrower_mismatch"));
});

test("validateReceipt rejects debt received below minDebtOut and zero net profit", () => {
  const belowMin = makeReceiptAndTx({ dataWords: ["1000000", "500", "2000000", "999999", "5000"] });
  assert.ok(validateReceipt(belowMin.receipt, belowMin.tx, belowMin.proposal).reasons.includes("snipe_executed_debt_received_below_minimum"));
  const zeroProfit = makeReceiptAndTx({ dataWords: ["1000000", "500", "2000000", "2000000", "0"] });
  assert.ok(validateReceipt(zeroProfit.receipt, zeroProfit.tx, zeroProfit.proposal).reasons.includes("snipe_executed_no_net_profit"));
});

// --- validateOperatorReadiness ----------------------------------------

test("validateOperatorReadiness blocks on a pending transaction and on a fee over the aggregate cap", () => {
  const pending = validateOperatorReadiness({ balanceEth: 0.001, pendingTxCount: 1, feeEth: 0.00008 });
  assert.ok(pending.reasons.includes("operator_has_pending_transaction"));
  const overCap = validateOperatorReadiness({ balanceEth: 0.001, pendingTxCount: 0, feeEth: 0.00013 });
  assert.ok(overCap.reasons.includes("aggregate_fee_cap_exceeded"));
  assert.deepEqual(validateOperatorReadiness({ balanceEth: 0.001, pendingTxCount: 0, feeEth: 0.00008 }), { eligible: true, reasons: [] });
});
