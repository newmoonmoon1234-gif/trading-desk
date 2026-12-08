// Scanner pure-logic tests (scanner/prepare.mjs).
//
// These tests must run WITHOUT ethers installed: prepare.mjs has no
// static ethers import (dynamic imports only inside buildProposal /
// signAndBroadcastApprovedTx / parseSnipeExecutedFromReceipt), and
// this file asserts that claim. INDEXER_DATA_DIR is pointed at a
// fresh tmp dir BEFORE importing prepare.mjs (the store path is
// resolved at module load time).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "b4-prepare-test-"));
process.env.INDEXER_DATA_DIR = tmpDir;

const prepare = await import("../prepare.mjs");
const {
  SLIPPAGE_BPS, BPS, MAX_SINGLE_FEE_WEI, MAX_TOTAL_FEE_WEI, MIN_RETAINED_WEI,
  MIN_GROSS_PROFIT_USD, MIN_NET_PROFIT_USD, PROPOSAL_TTL_SECONDS,
  CHAIN_ID, SNIPER, OWNER, computeCandidateId, computeProposalId,
  computeMinDebtOut, requiredProfit, formatCycleId, ceilDiv, percentMul,
  createPrepareError, loadProposalStore, nextCycleId, recordProposal,
  updateProposalStatus, findLiveProposalForCycle, getOpenProposals,
  getBorrowersWithOpenProposals, pruneProposals, isTerminalStatus,
  isProposalExpired, prepareProposal, signAndBroadcastApprovedTx,
  buildProposal
} = prepare;

const BORROWER = "0x0000000000000000000000000000000000000001";
const BORROWER2 = "0x0000000000000000000000000000000000000002";
const DEBT_ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const COLLATERAL_ASSET = "0x4200000000000000000000000000000000000006";

// --- Constants / safeguards -------------------------------------------------

test("safeguard constants match the one-cent profit policy and existing fee/reserve caps", () => {
  assert.equal(SLIPPAGE_BPS, 50n, "SLIPPAGE_BPS must be defined here (A3 R1 regression)");
  assert.equal(BPS, 10000n);
  assert.equal(MAX_SINGLE_FEE_WEI, 80000000000000n);
  assert.equal(MAX_TOTAL_FEE_WEI, 120000000000000n);
  assert.equal(MIN_RETAINED_WEI, 150000000000000n);
  assert.equal(MIN_GROSS_PROFIT_USD, 1n);
  assert.equal(MIN_NET_PROFIT_USD, 1n);
  assert.equal(PROPOSAL_TTL_SECONDS, 180, "scanner TTL must match the Worker 180s TTL");
  assert.equal(CHAIN_ID, 8453n);
  assert.equal(SNIPER, "0x9caC50F1caFB989E026424feEf8d127F195C3345");
  assert.equal(OWNER, "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2");
});

test("prepare.mjs has no static ethers import (pure logic importable without ethers)", async () => {
  const source = await fs.readFile(new URL("../prepare.mjs", import.meta.url), "utf8");
  assert.ok(!/^import\s+[^;]*from\s+["']ethers["']/m.test(source), "no static ethers import allowed");
  assert.ok(!/require\(\s*["']ethers["']\s*\)/.test(source), "no ethers require allowed");
  assert.ok(source.includes('await import("ethers")'), "ethers must be loaded dynamically only");
});

// --- computeMinDebtOut REGRESSION (A3 R1: SLIPPAGE_BPS was undefined) -------

test("computeMinDebtOut: slippage floor wins when the quote is comfortably profitable", () => {
  // USDC-like debt: 6 decimals, $1.00 (8dp oracle price 1e8, base unit 1e8).
  // repay 100 USDC, premium 0.05 USDC, quote 130 USDC.
  // slippage floor = 130 * 0.995 = 129.35 USDC; it exceeds the $0.01 gross floor.
  const result = computeMinDebtOut({
    quoteAmountOut: 130000000n, repay: 100000000n, premium: 50000n,
    debtPrice: 100000000n, decimals: 6, baseUnit: 100000000n
  });
  assert.equal(result, 129350000n);
});

test("computeMinDebtOut: the one-cent gross-profit floor wins when the quote is tight", () => {
  // Same setup, quote 100.10 USDC: slippage floor is below repay + premium + $0.01.
  const result = computeMinDebtOut({
    quoteAmountOut: 100100000n, repay: 100000000n, premium: 50000n,
    debtPrice: 100000000n, decimals: 6, baseUnit: 100000000n
  });
  assert.equal(result, 100060000n);
});

test("computeMinDebtOut throws on an invalid oracle price", () => {
  assert.throws(() => computeMinDebtOut({
    quoteAmountOut: 100n, repay: 100n, premium: 0n,
    debtPrice: 0n, decimals: 6, baseUnit: 100000000n
  }), /Invalid oracle price/);
});

test("requiredProfit converts the fee to debt units plus the $0.01 net minimum", () => {
  // 0.00008 ETH fee, WETH $2000 (8dp), USDC $1 (8dp), 6 decimals:
  // feeInBase = 8e13 * 2e11 / 1e18 = 16,000,000; + $1 (1e8) = 116,000,000;
  // * 1e6 / 1e8 = 1,160,000.
  assert.equal(requiredProfit(80000000000000n, 200000000000n, 100000000n, 100000000n, 6), 170000n);
});

test("ceilDiv and percentMul behave as fixed-point helpers", () => {
  assert.equal(ceilDiv(10n, 3n), 4n);
  assert.equal(ceilDiv(9n, 3n), 3n);
  assert.throws(() => ceilDiv(1n, 0n), /Invalid divisor/);
  assert.equal(percentMul(1000000n, 5n), 500n, "5 bps of 1,000,000");
});

// --- Deterministic ids -------------------------------------------------------

test("computeCandidateId is deterministic and formatted cand-<12 hex sha256>", () => {
  const a = computeCandidateId(BORROWER, DEBT_ASSET, COLLATERAL_ASSET, "1000000");
  const b = computeCandidateId(BORROWER, DEBT_ASSET, COLLATERAL_ASSET, "1000000");
  assert.equal(a, b);
  assert.match(a, /^cand-[0-9a-f]{12}$/);
  const expected = `cand-${createHash("sha256").update(`${BORROWER}|${DEBT_ASSET}|${COLLATERAL_ASSET}|1000000`.toLowerCase()).digest("hex").slice(0, 12)}`;
  assert.equal(a, expected);
  assert.notEqual(a, computeCandidateId(BORROWER2, DEBT_ASSET, COLLATERAL_ASSET, "1000000"));
});

test("computeProposalId is deterministic per cycle+candidate (sha256, NOT keccak256)", () => {
  const cycleId = "scan-20261126-220000-01";
  const candidateId = computeCandidateId(BORROWER, DEBT_ASSET, COLLATERAL_ASSET, "1000000");
  const a = computeProposalId(cycleId, candidateId);
  assert.equal(a, computeProposalId(cycleId, candidateId));
  assert.match(a, /^prop-scan-20261126-220000-01-[0-9a-f]{12}$/);
  const expected = `prop-${cycleId}-${createHash("sha256").update(candidateId).digest("hex").slice(0, 12)}`;
  assert.equal(a, expected, "proposal id must use sha256 (B2 deviation from A2 keccak256)");
  assert.notEqual(a, computeProposalId(cycleId, computeCandidateId(BORROWER2, DEBT_ASSET, COLLATERAL_ASSET, "1000000")));
  assert.notEqual(a, computeProposalId("scan-20261126-220000-02", candidateId));
});

test("formatCycleId renders scan-YYYYMMDD-HHMMSS-seq in UTC", () => {
  assert.equal(formatCycleId(new Date("2026-11-26T22:00:00Z"), 3), "scan-20261126-220000-03");
});

// --- Proposal store ----------------------------------------------------------

test("nextCycleId persists the sequence across calls (restart-safe)", async () => {
  const first = await nextCycleId(new Date("2026-11-26T22:00:00Z"));
  const second = await nextCycleId(new Date("2026-11-26T22:00:00Z"));
  assert.equal(first, "scan-20261126-220000-01");
  assert.equal(second, "scan-20261126-220000-02");
  const store = await loadProposalStore();
  assert.equal(store.cycleSeq, 2);
  assert.equal(store.cycleId, second);
});

test("the on-disk proposal store is written mode 0o600 (key-adjacent data)", async () => {
  const stat = await fs.stat(path.join(tmpDir, "prepared-proposals.json"));
  assert.equal(stat.mode & 0o777, 0o600);
});

function storedProposal(overrides = {}) {
  const now = new Date();
  return {
    cycleId: "cycle-store-1",
    proposalId: "prop-cycle-store-1-aaaa00000001",
    candidateId: computeCandidateId(BORROWER, DEBT_ASSET, COLLATERAL_ASSET, "1000000"),
    borrower: BORROWER,
    dataHash: `0x${"a".repeat(64)}`,
    gasLimit: "450000",
    estimatedFeeEth: "0.00008",
    status: "PREPARED",
    txHash: null,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 180000).toISOString(),
    preparedBlock: 100,
    payload: { status: "simulation_passed", proposalId: "prop-cycle-store-1-aaaa00000001" },
    ...overrides
  };
}

function candidateFor(borrower = BORROWER) {
  return {
    borrower,
    debt: { asset: DEBT_ASSET },
    collateral: { asset: COLLATERAL_ASSET },
    repay: "1000000"
  };
}

test("proposal store: live proposal found per cycle, borrower locked, CONFIRMED unlocks", async () => {
  await recordProposal(storedProposal());
  const store = await loadProposalStore();
  const live = findLiveProposalForCycle(store, "cycle-store-1");
  assert.ok(live);
  assert.equal(live.proposalId, "prop-cycle-store-1-aaaa00000001");
  assert.deepEqual([...await getBorrowersWithOpenProposals()], [BORROWER.toLowerCase()]);
  assert.equal((await getOpenProposals()).length, 1);
  await updateProposalStatus("prop-cycle-store-1-aaaa00000001", "CONFIRMED", { txHash: `0x${"d".repeat(64)}` });
  const after = await loadProposalStore();
  assert.equal(findLiveProposalForCycle(after, "cycle-store-1"), null);
  assert.deepEqual([...await getBorrowersWithOpenProposals()], []);
  assert.ok(isTerminalStatus("CONFIRMED"));
  assert.ok(!isTerminalStatus("PREPARED"));
});

test("prepareProposal replays the same stored payload while PREPARED, unexpired and fresh", async () => {
  const cycleId = "cycle-replay-1";
  const proposal = storedProposal({ cycleId, proposalId: "prop-cycle-replay-1-aaaa00000001" });
  proposal.payload = { status: "simulation_passed", proposalId: proposal.proposalId, marker: "original" };
  await recordProposal(proposal);
  const provider = { getBlockNumber: async () => 100 };
  const replayed = await prepareProposal({
    candidate: candidateFor(), provider, bestSwapQuote: async () => { throw new Error("must not be called on replay"); }, cycleId
  });
  assert.deepEqual(replayed, proposal.payload);
});

test("prepareProposal rejects a stored proposal older than 5 blocks (STALE_PROPOSAL)", async () => {
  const cycleId = "cycle-replay-1";
  const provider = { getBlockNumber: async () => 106 };
  await assert.rejects(
    prepareProposal({ candidate: candidateFor(), provider, bestSwapQuote: async () => ({}), cycleId }),
    (error) => error.code === "STALE_PROPOSAL"
  );
});

test("prepareProposal rejects a different candidate in a cycle that already has a proposal", async () => {
  const cycleId = "cycle-replay-1";
  const provider = { getBlockNumber: async () => 100 };
  await assert.rejects(
    prepareProposal({ candidate: candidateFor(BORROWER2), provider, bestSwapQuote: async () => ({}), cycleId }),
    (error) => error.code === "CYCLE_ALREADY_HAS_PROPOSAL"
  );
});

test("pruneProposals expires an expired PREPARED proposal but keeps APPROVED locked past expiry", () => {
  const now = Date.now();
  const past = new Date(now - 60000).toISOString();
  const store = {
    version: 1, cycleId: "cycle-prune-1", cycleSeq: 1,
    proposals: [
      { proposalId: "p-prepared", cycleId: "cycle-prune-1", status: "PREPARED", createdAt: past, expiresAt: past },
      { proposalId: "p-approved", cycleId: "cycle-prune-1", status: "APPROVED", createdAt: past, expiresAt: past },
      { proposalId: "p-old-confirmed", cycleId: "cycle-prune-1", status: "CONFIRMED", createdAt: new Date(now - 25 * 60 * 60 * 1000).toISOString(), expiresAt: past }
    ]
  };
  assert.equal(isProposalExpired(store.proposals[0], now), true);
  const changed = pruneProposals(store, now);
  assert.equal(changed, true);
  assert.equal(store.proposals.find((p) => p.proposalId === "p-prepared").status, "EXPIRED");
  assert.equal(store.proposals.find((p) => p.proposalId === "p-approved").status, "APPROVED");
  assert.equal(store.proposals.find((p) => p.proposalId === "p-old-confirmed"), undefined, "terminal proposals older than ~24h are pruned");
  assert.ok(findLiveProposalForCycle(store, "cycle-prune-1", now));
});

test("createPrepareError carries a machine-readable code", () => {
  const error = createPrepareError("STALE_CYCLE", "No cycleId supplied.");
  assert.equal(error.code, "STALE_CYCLE");
  assert.match(error.message, /No cycleId/);
});

// --- Auto-sign gate (no ethers needed: refusal happens before import) --------

test("signAndBroadcastApprovedTx refuses before any signing when auto mode is off", async () => {
  delete process.env.AUTO_SIGNING_ENABLED;
  await assert.rejects(
    signAndBroadcastApprovedTx({ approvedTx: {}, preparedTx: {}, proposalId: "prop-x", provider: {} }),
    /AUTO_SIGNING_ENABLED is not true/
  );
});

// --- ethers-dependent paths ---------------------------------------------------

// Probe once, at load time, whether ethers is installed: the
// buildProposal test below only documents the no-ethers case.
let ethersPresent = true;
try {
  await import("ethers");
} catch {
  ethersPresent = false;
}

test("buildProposal cannot run without ethers installed (documents the missing dependency)", { skip: ethersPresent }, async () => {
  await assert.rejects(
    buildProposal({ candidate: candidateFor(), provider: {}, bestSwapQuote: async () => ({}), cycleId: "cycle-1" }),
    /Cannot find package 'ethers'/
  );
});

// --- buildProposal with a mocked Base provider (ethers present) ------------
//
// A FakeProvider (real ethers AbstractProvider subclass) answers every
// RPC call buildProposal makes, so the full preparation path — fresh
// state, quote, 5-pass minProfit/L1-fee solve, safeguard checks, exact
// eth_call, HF re-check — runs against deterministic chain data. This
// proves buildProposal emits the exact fields the Worker validator
// requires (M1) and that the emitted payload passes Worker validation.

const MOCK_POOL = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
const MOCK_ORACLE = "0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156";
const MOCK_L1_ORACLE = "0x420000000000000000000000000000000000000F";
const MOCK_BASE_UNIT = 100000000n; // 1e8, USD 8dp
const MOCK_DEBT_PRICE = 1n * MOCK_BASE_UNIT; // $1 USDC
const MOCK_WETH_PRICE = 2000n * MOCK_BASE_UNIT; // $2000 WETH
const MOCK_GAS_ESTIMATE = 400000n;
const MOCK_L1_FEE_WEI = 20000000000000n; // 0.00002 ETH
const MOCK_OPERATOR_FEE_WEI = 0n;
const MOCK_OPERATOR_BALANCE_WEI = 1000000000000000n; // 0.001 ETH
const MOCK_BLOCK = 1000;

test("buildProposal emits the Worker contract fields and its output passes Worker validation", { skip: !ethersPresent }, async (t) => {
  const ethers = await import("ethers");
  const { AbstractProvider, Network, Interface } = ethers;
  let Risk;
  try {
    Risk = await import("../../src/domain/risk.js");
  } catch {
    t.skip("js-sha3 not installed (run the root npm install first)");
    return;
  }

  const sniperIface = new Interface([
    "function owner() view returns (address)",
    "function POOL() view returns (address)"
  ]);
  const poolIface = new Interface([
    "function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)",
    "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint256)"
  ]);
  const oracleIface = new Interface([
    "function getAssetPrice(address) view returns (uint256)",
    "function BASE_CURRENCY_UNIT() view returns (uint256)"
  ]);
  const feeIface = new Interface([
    "function getL1Fee(bytes) view returns (uint256)",
    "function getOperatorFee(uint256) view returns (uint256)"
  ]);
  // Aave account data: $32,000 collateral / $30,000 debt, HF 0.97.
  const accountData = [
    32000n * MOCK_BASE_UNIT, 30000n * MOCK_BASE_UNIT, 0n, 8000n, 7500n,
    970000000000000000n
  ];
  const callResults = new Map();
  const callKey = (to, iface, fn) =>
    `${to.toLowerCase()}:${iface.getFunction(fn).selector.toLowerCase()}`;
  callResults.set(callKey(SNIPER, sniperIface, "owner"), sniperIface.encodeFunctionResult("owner", [OWNER]));
  callResults.set(callKey(SNIPER, sniperIface, "POOL"), sniperIface.encodeFunctionResult("POOL", [MOCK_POOL]));
  callResults.set(callKey(MOCK_POOL, poolIface, "getUserAccountData"), poolIface.encodeFunctionResult("getUserAccountData", accountData));
  callResults.set(callKey(MOCK_POOL, poolIface, "FLASHLOAN_PREMIUM_TOTAL"), poolIface.encodeFunctionResult("FLASHLOAN_PREMIUM_TOTAL", [5n]));
  callResults.set(callKey(MOCK_ORACLE, oracleIface, "BASE_CURRENCY_UNIT"), oracleIface.encodeFunctionResult("BASE_CURRENCY_UNIT", [MOCK_BASE_UNIT]));
  callResults.set(callKey(MOCK_L1_ORACLE, feeIface, "getL1Fee"), feeIface.encodeFunctionResult("getL1Fee", [MOCK_L1_FEE_WEI]));
  callResults.set(callKey(MOCK_L1_ORACLE, feeIface, "getOperatorFee"), feeIface.encodeFunctionResult("getOperatorFee", [MOCK_OPERATOR_FEE_WEI]));

  class FakeProvider extends AbstractProvider {
    constructor() {
      super(Network.from(8453));
    }
    // getNetwork() goes through _detectNetwork (abstract in the SDK);
    // the mock network is fixed to Base mainnet.
    async _detectNetwork() {
      return Network.from(8453);
    }
    // Dodge AbstractProvider.getFeeData's latest-block heuristic: the
    // mock returns fixed fee data directly.
    async getFeeData() {
      return { gasPrice: 100000000n, maxFeePerGas: 100000000n, maxPriorityFeePerGas: 10000000n };
    }
    async _perform(req) {
      switch (req.method) {
        case "getBlockNumber":
          return MOCK_BLOCK;
        case "getBalance":
          return MOCK_OPERATOR_BALANCE_WEI;
        case "getTransactionCount":
          return 0;
        case "getCode":
          return "0x60006000";
        case "estimateGas":
          return MOCK_GAS_ESTIMATE;
        case "call": {
          const tx = req.transaction || {};
          const to = String(tx.to || "").toLowerCase();
          const data = String(tx.data || "0x");
          const selector = data.slice(0, 10).toLowerCase();
          // getAssetPrice is per-asset: decode the address argument.
          if (
            to === MOCK_ORACLE.toLowerCase() &&
            selector === oracleIface.getFunction("getAssetPrice").selector.toLowerCase()
          ) {
            const arg = `0x${data.slice(34, 74)}`.toLowerCase();
            const price =
              arg === DEBT_ASSET.toLowerCase()
                ? MOCK_DEBT_PRICE
                : arg === COLLATERAL_ASSET.toLowerCase()
                  ? MOCK_WETH_PRICE
                  : 0n;
            return oracleIface.encodeFunctionResult("getAssetPrice", [price]);
          }
          return callResults.get(`${to}:${selector}`) || "0x";
        }
        default:
          throw new Error(`FakeProvider: unsupported method ${req.method}`);
      }
    }
  }

  const provider = new FakeProvider();
  // 100,000 USDC repay; 50 WETH received; quote returns 100,600 USDC.
  // The 0.5% conservative slippage floor must still cover the flash premium,
  // minimum gross profit, and the freshly computed fee + net-profit floor.
  const candidate = {
    borrower: BORROWER,
    debt: { asset: DEBT_ASSET },
    collateral: { asset: COLLATERAL_ASSET },
    repay: "100000000000",
    debtDecimals: 6,
    liquidation: { received: "50000000000000000000" }
  };
  const bestSwapQuote = async () => ({
    amountOut: "100600000000",
    // Uniswap V3 encoded path (bytes): WETH --0.05%--> USDC. The
    // contract's swapPath is bytes, not an address array.
    path: "0x42000000000000000000000000000000000000060001f4833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
  });
  const proposal = await buildProposal({
    candidate,
    provider,
    bestSwapQuote,
    cycleId: "cycle-1000",
    candidateId: "test-candidate"
  });

  // Shape: the B1 contract fields (M1).
  assert.equal(proposal.status, "simulation_passed");
  assert.equal(proposal.proposalId, computeProposalId("cycle-1000", "test-candidate"));
  assert.equal(proposal.idempotencyKey, proposal.proposalId);
  // Fees: gas 500,000 * 0.1 gwei = 0.00005 L2; L1 0.00002; total 0.00007.
  assert.deepEqual(proposal.feeEth, { l2: "0.00005", l1: "0.00002", aggregate: "0.00007" });
  assert.equal(proposal.estimatedFeeEth, "0.00007");
  assert.equal(proposal.flashloanAmount, "100000000000");
  assert.equal(proposal.liquidateAmount, "100000000000");
  assert.equal(proposal.premium, "50000000");
  // minDebtOut: $25 floor (100,000,000,000 + 50,000,000 + 25,000,000)
  // beats the 0.5% slippage floor (99,599,500,000).
  assert.equal(proposal.minDebtOut, "100075000000");
  assert.equal(proposal.minAmountOut, "100075000000");
  assert.equal(proposal.minProfit, "1140000");
  assert.equal(proposal.debtAsset, DEBT_ASSET);
  assert.equal(proposal.collateralAsset, COLLATERAL_ASSET);
  assert.equal(proposal.grossProfitUsd, 50);
  assert.ok(proposal.netProfitUsd > 1 && proposal.netProfitUsd < 50);
  // On-chain account data flows through (regression: totalDebtBase was
  // referenced in the return but never defined, crashing buildProposal).
  assert.equal(proposal.debtUsd, 30000);
  assert.equal(proposal.collateralUsd, 32000);
  assert.equal(proposal.transaction.to, SNIPER);
  assert.equal(proposal.transaction.chainId, 8453);
  assert.ok(proposal.transaction.data.startsWith("0xf888570b"));
  // Cross-implementation check: the scanner's ethers keccak256 must
  // equal the Worker's js-sha3 keccak256, or validation rejects the
  // prep on calldata_hash_mismatch. The hash lives in transaction.
  assert.equal(proposal.transaction.dataHash, Risk.computeCalldataHash(proposal.transaction.data));
  assert.equal(proposal.preparedBlock, MOCK_BLOCK);

  // The emitted payload passes the Worker validator end to end.
  const snapshotCandidate = {
    id: "test-candidate",
    borrower: BORROWER,
    healthFactor: proposal.healthFactor,
    debtUsd: proposal.debtUsd,
    collateralUsd: proposal.collateralUsd,
    grossProfitUsd: proposal.grossProfitUsd,
    netProfitUsd: proposal.netProfitUsd,
    sourceBlock: 999,
    simulationStatus: "passed"
  };
  const snapshot = { chainId: 8453, cycleId: "cycle-1000", latestBlock: 1000, indexedBlock: 999 };
  const check = Risk.validatePreparationRequest(proposal, snapshotCandidate, snapshot);
  assert.equal(check.eligible, true, `expected eligible; reasons: ${check.reasons.join(",")}`);
});
