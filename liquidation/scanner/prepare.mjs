// scanner/prepare.mjs
//
// Preparation builder for the Base Aave liquidation scanner.
//
// This file replaces the old private-key executors (live-executor.mjs /
// executor.mjs — both removed). It builds an EXACT, fully simulated
// transaction proposal and hands it to the Command Center Worker for
// validation; it never broadcasts by itself.
//
// Two execution paths, both gated by the Worker:
//   * Manual (default): buildProposal -> pushPrepare -> Worker returns
//     { status: "awaiting_approval" }; the operator approves that one
//     transaction in their browser wallet. The scanner never signs.
//   * Auto (opt-in): the Worker returns { status: "approved", ... } for
//     that exact proposalId AND env AUTO_SIGNING_ENABLED === "true".
//     Only then does signAndBroadcastApprovedTx sign LOCALLY with
//     OWNER_PRIVATE_KEY (read from process.env, only inside that
//     function, never logged, never transmitted, never displayed) and
//     broadcast. The returned tx is verified field-for-field against
//     the prepared tx before signing.
//
// Fixes A2/A3 R1 at its root: SLIPPAGE_BPS is defined HERE (50n). The
// old live-executor.mjs used it without defining it, so live execution
// could never reach broadcast.
//
// Required env (see also adapter.mjs):
//   COMMAND_CENTER_URL, SCANNER_PREP_TOKEN, MONITOR_ADAPTER_TOKEN,
//   AUTO_SIGNING_ENABLED ("true" to allow auto-mode local signing;
//   default false), PREPARE_ENABLED ("true" to let index.mjs prepare
//   the top candidate after each cycle; default false — execution
//   stays DISABLED until explicitly enabled).
//   OWNER_PRIVATE_KEY — read ONLY by signAndBroadcastApprovedTx.
//   INDEXER_DATA_DIR — proposal store location (same default as
//   indexer.mjs: data/aave-indexer, relative to the process CWD).
//
// Pure helpers (computeCandidateId, computeProposalId,
// computeMinDebtOut, requiredProfit, formatCycleId) and the proposal
// store (loadProposalStore, nextCycleId, ...) import NO ethers, so
// they can be unit-tested without any dependency installed. ethers is
// loaded with a dynamic import only inside buildProposal /
// signAndBroadcastApprovedTx / parseSnipeExecutedFromReceipt.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const CHAIN_ID = 8453n;
export const OWNER = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";
export const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
export const POOL = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
export const ORACLE = "0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156";
export const L1_ORACLE = "0x420000000000000000000000000000000000000F";
export const WETH = "0x4200000000000000000000000000000000000006";

// R1 fix: the slippage constant the old live executor used without
// defining. 50 bps = 0.5%.
export const SLIPPAGE_BPS = 50n;
export const BPS = 10000n;
export const WAD = 10n ** 18n;

// Safeguards (locked policy, same values as the old executors).
export const MAX_SINGLE_FEE_WEI = 80000000000000n; // 0.00008 ETH
export const MAX_TOTAL_FEE_WEI = 120000000000000n; // 0.00012 ETH
export const MIN_RETAINED_WEI = 150000000000000n; // 0.00015 ETH
// Integer cents keep the one-cent minimum exact in token base units.
export const MIN_GROSS_PROFIT_USD = 1n;
export const MIN_NET_PROFIT_USD = 1n;

// Proposal lifetime. The Worker proposal TTL is 180s (auto-mode-design
// §8); the scanner's expiresAt matches it.
export const PROPOSAL_TTL_SECONDS = 180;
export const PREPARED_BLOCK_FRESHNESS = 5; // blocks, for idempotent replay
export const PROPOSAL_PRUNE_AFTER_MS = 24 * 60 * 60 * 1000; // ~24h

export const SNIPE_EXECUTED_TOPIC0 =
  "0xd7ef262d77cd9f1778edb5c4ad79257dbf2267cd6a999712bcf788c87842e094";

const SNIPER_ABI = [
  "function owner() view returns(address)",
  "function POOL() view returns(address)",
  "function executeSnipe(address,address,address,uint256,uint256,uint256,bytes)",
  "event SnipeExecuted(address indexed borrower,address indexed debtAsset,address indexed collateralAsset,uint256 flashLoanAmount,uint256 premium,uint256 collateralSeized,uint256 debtReceived,uint256 netProfit)"
];

const POOL_ABI = [
  "function getUserAccountData(address) view returns(uint256,uint256,uint256,uint256,uint256,uint256)",
  "function FLASHLOAN_PREMIUM_TOTAL() view returns(uint128)"
];

const ORACLE_ABI = [
  "function BASE_CURRENCY_UNIT() view returns(uint256)",
  "function getAssetPrice(address) view returns(uint256)"
];

const FEE_ABI = [
  "function getL1Fee(bytes) view returns(uint256)",
  "function getOperatorFee(uint256) view returns(uint256)"
];

const DATA_DIR = path.resolve(
  process.env.INDEXER_DATA_DIR || "data/aave-indexer"
);
const PROPOSALS_FILE = path.join(DATA_DIR, "prepared-proposals.json");

// --- Pure helpers (no ethers) ---------------------------------------

export const ceilDiv = (a, b) => {
  if (b <= 0n) throw new Error("Invalid divisor");
  return (a + b - 1n) / b;
};

export const percentMul = (value, percentage) =>
  (value * percentage + BPS / 2n) / BPS;

export function formatCycleId(date, seq) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  return (
    `scan-${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}` +
    `-${pad(seq, 2)}`
  );
}

// Stable candidate id: sha256 of borrower + debtAsset + collateralAsset
// + repay, truncated to 12 hex chars. Deterministic within and across
// cycles, so the Worker can reference a monitor candidate in prepare.
export function computeCandidateId(borrower, debtAsset, collateralAsset, repay) {
  const input = [borrower, debtAsset, collateralAsset, String(repay)]
    .map((value) => String(value).toLowerCase())
    .join("|");
  return `cand-${createHash("sha256").update(input).digest("hex").slice(0, 12)}`;
}

// Deterministic proposal id from cycleId + candidateId, so a repeated
// prepare for the same candidate in the same cycle replays the same
// proposal instead of minting a second one.
export function computeProposalId(cycleId, candidateId) {
  return (
    `prop-${cycleId}-` +
    createHash("sha256").update(String(candidateId)).digest("hex").slice(0, 12)
  );
}

// minDebtOut = max(0.5% slippage floor, repay + premium + $0.01 gross in
// debt-token units). Profit constants are integer cents.
export function computeMinDebtOut({
  quoteAmountOut,
  repay,
  premium,
  debtPrice,
  decimals,
  baseUnit
}) {
  const output = BigInt(quoteAmountOut);
  const repayValue = BigInt(repay);
  const premiumValue = BigInt(premium);
  const price = BigInt(debtPrice);
  const unit = BigInt(baseUnit);

  if (price <= 0n || unit <= 0n) {
    throw new Error("Invalid oracle price or base currency unit.");
  }

  const slippageFloor = (output * (BPS - SLIPPAGE_BPS)) / BPS;

  const minimumGrossProfit = ceilDiv(
    MIN_GROSS_PROFIT_USD * unit * 10n ** BigInt(decimals),
    100n * price
  );

  const grossProfitFloor = repayValue + premiumValue + minimumGrossProfit;

  return slippageFloor > grossProfitFloor ? slippageFloor : grossProfitFloor;
}

// Contract minProfit for a given total fee: fees converted to debt
// units, plus the $0.01 net-profit minimum.
export function requiredProfit(totalFeeWei, wethPrice, baseUnit, debtPrice, decimals) {
  const feeInBase = ceilDiv(BigInt(totalFeeWei) * BigInt(wethPrice), WAD);
  const profitInBase = ceilDiv(MIN_NET_PROFIT_USD * BigInt(baseUnit), 100n);
  return ceilDiv(
    (feeInBase + profitInBase) * 10n ** BigInt(decimals),
    BigInt(debtPrice)
  );
}

export function createPrepareError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// --- Durable proposal / cycle record --------------------------------
// File: <INDEXER_DATA_DIR>/prepared-proposals.json
//   { version, cycleId, cycleSeq, proposals: [...] }
// Atomic write, mode 0o600 — same pattern as indexer.mjs atomicJson.
// The file lives in the gitignored indexer data dir (scanner/.gitignore
// covers data/).

function emptyStore() {
  return { version: 1, cycleId: null, cycleSeq: 0, proposals: [] };
}

export async function loadProposalStore() {
  try {
    const parsed = JSON.parse(await fs.readFile(PROPOSALS_FILE, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray(parsed.proposals)
    ) {
      return emptyStore();
    }
    return {
      version: 1,
      cycleId: typeof parsed.cycleId === "string" ? parsed.cycleId : null,
      cycleSeq: Number.isSafeInteger(parsed.cycleSeq) ? parsed.cycleSeq : 0,
      proposals: parsed.proposals
    };
  } catch (error) {
    if (error.code === "ENOENT") return emptyStore();
    throw error;
  }
}

async function saveProposalStore(store) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${PROPOSALS_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(store), {
    encoding: "utf8",
    mode: 0o600
  });
  await fs.rename(tmp, PROPOSALS_FILE);
}

export function isTerminalStatus(status) {
  // RECONCILED (operator escape hatch) and REJECTED (operator refused
  // the proposal) are Worker-terminal states; both unlock the borrower.
  return (
    status === "CONFIRMED" ||
    status === "REVERTED" ||
    status === "EXPIRED" ||
    status === "RECONCILED" ||
    status === "REJECTED"
  );
}

export function isProposalExpired(proposal, now = Date.now()) {
  return (
    Boolean(proposal.expiresAt) && Date.parse(proposal.expiresAt) <= now
  );
}

// Marks expired PREPARED proposals EXPIRED and drops terminal/expired
// proposals older than ~24h. Returns true when anything changed.
// NOTE: a proposal the Worker recorded as APPROVED stays locked past
// its expiry until a terminal outcome arrives — only PREPARED (never
// approved) proposals expire out of the lock.
export function pruneProposals(store, now = Date.now()) {
  let changed = false;

  for (const proposal of store.proposals) {
    if (proposal.status === "PREPARED" && isProposalExpired(proposal, now)) {
      proposal.status = "EXPIRED";
      changed = true;
    }
  }

  const cutoff = now - PROPOSAL_PRUNE_AFTER_MS;
  const before = store.proposals.length;
  store.proposals = store.proposals.filter((proposal) => {
    const stamp = Date.parse(
      proposal.createdAt || proposal.expiresAt || ""
    );
    return !(
      isTerminalStatus(proposal.status) &&
      Number.isSafeInteger(stamp) &&
      stamp < cutoff
    );
  });

  return changed || store.proposals.length !== before;
}

// Next cycle id, with the sequence persisted so it survives restarts.
export async function nextCycleId(now = new Date()) {
  const store = await loadProposalStore();
  pruneProposals(store, now.getTime());
  store.cycleSeq = (store.cycleSeq || 0) + 1;
  const cycleId = formatCycleId(now, store.cycleSeq);
  store.cycleId = cycleId;
  await saveProposalStore(store);
  return cycleId;
}

// A live (non-expired, non-terminal) proposal for a cycle, if any.
// At most one live proposal may exist per cycle.
export function findLiveProposalForCycle(store, cycleId, now = Date.now()) {
  return (
    store.proposals.find(
      (proposal) =>
        proposal.cycleId === cycleId &&
        !isTerminalStatus(proposal.status) &&
        !(
          proposal.status === "PREPARED" &&
          isProposalExpired(proposal, now)
        )
    ) || null
  );
}

export async function getOpenProposals() {
  const store = await loadProposalStore();
  const now = Date.now();
  return store.proposals.filter(
    (proposal) =>
      !isTerminalStatus(proposal.status) &&
      !(
        proposal.status === "PREPARED" && isProposalExpired(proposal, now)
      )
  );
}

// Borrowers with a non-terminal proposal outcome — the scanner must
// not re-propose them until a terminal outcome (or operator reset)
// arrives. APPROVED stays locked past expiry; PREPARED expires out.
export async function getBorrowersWithOpenProposals() {
  const open = await getOpenProposals();
  return new Set(
    open.map((proposal) => String(proposal.borrower || "").toLowerCase())
  );
}

export async function recordProposal(record) {
  const store = await loadProposalStore();
  const index = store.proposals.findIndex(
    (proposal) => proposal.proposalId === record.proposalId
  );
  if (index >= 0) store.proposals[index] = record;
  else store.proposals.push(record);
  await saveProposalStore(store);
  return record;
}

export async function updateProposalStatus(proposalId, status, extra = {}) {
  const store = await loadProposalStore();
  const proposal = store.proposals.find(
    (item) => item.proposalId === proposalId
  );
  if (!proposal) return null;
  proposal.status = status;
  Object.assign(proposal, extra);
  await saveProposalStore(store);
  return proposal;
}

// --- Proposal preparation -------------------------------------------
//
// prepareProposal is the single entry point for minting a proposal:
// it enforces one-live-proposal-per-cycle and idempotent replay, then
// delegates the on-chain work to buildProposal.

export async function prepareProposal({
  candidate,
  provider,
  bestSwapQuote,
  cycleId
}) {
  if (!candidate?.borrower || !provider || typeof bestSwapQuote !== "function") {
    throw createPrepareError(
      "INVALID_CANDIDATE",
      "prepareProposal requires a candidate, provider and bestSwapQuote."
    );
  }
  if (!cycleId) {
    throw createPrepareError("STALE_CYCLE", "No cycleId supplied.");
  }

  const candidateId = computeCandidateId(
    candidate.borrower,
    candidate.debt.asset,
    candidate.collateral.asset,
    candidate.repay
  );
  const proposalId = computeProposalId(cycleId, candidateId);

  const store = await loadProposalStore();
  pruneProposals(store);
  const live = findLiveProposalForCycle(store, cycleId);

  if (live) {
    if (
      live.candidateId === candidateId &&
      live.status === "PREPARED" &&
      live.payload
    ) {
      // Idempotent replay: same stored payload, but only while the
      // prepared block is still fresh (within 5 blocks).
      const currentBlock = Number(await provider.getBlockNumber());
      if (currentBlock - Number(live.preparedBlock) <= PREPARED_BLOCK_FRESHNESS) {
        return live.payload;
      }
      throw createPrepareError(
        "STALE_PROPOSAL",
        "Stored proposal is older than 5 blocks; wait for a fresh cycle."
      );
    }
    throw createPrepareError(
      "CYCLE_ALREADY_HAS_PROPOSAL",
      `Cycle ${cycleId} already has a live proposal (${live.proposalId}).`
    );
  }

  const proposal = await buildProposal({
    candidate,
    provider,
    bestSwapQuote,
    cycleId,
    candidateId,
    proposalId
  });

  // Persist BEFORE the payload leaves this process, so a crash after
  // pushing to the Worker cannot mint a second proposal for the cycle.
  await recordProposal({
    cycleId,
    proposalId,
    candidateId,
    borrower: candidate.borrower,
    dataHash: proposal.transaction.dataHash,
    gasLimit: proposal.transaction.gasLimit,
    estimatedFeeEth: proposal.estimatedFeeEth,
    status: "PREPARED",
    txHash: null,
    createdAt: proposal.preparedAt,
    expiresAt: proposal.expiresAt,
    preparedBlock: proposal.preparedBlock,
    payload: proposal
  });

  return proposal;
}

// buildProposal: fresh re-validation + exact simulation. No Wallet, no
// signing, no broadcast, no OWNER_PRIVATE_KEY read anywhere in here.
// Throws a coded error (error.code) on any safeguard failure:
//   NOT_LIQUIDATABLE, SIMULATION_FAILED, FEE_CAP_EXCEEDED,
//   INSUFFICIENT_RESERVE, PROFIT_FLOOR_FAILED, INVALID_CANDIDATE.
export async function buildProposal({
  candidate,
  provider,
  bestSwapQuote,
  cycleId,
  candidateId: givenCandidateId,
  proposalId: givenProposalId,
  aggregateFeesUsed = 0n
}) {
  const { Contract, Interface, Transaction, formatUnits, keccak256 } =
    await import("ethers");

  if (!candidate?.borrower || !candidate.debt?.asset || !candidate.collateral?.asset) {
    throw createPrepareError("INVALID_CANDIDATE", "Candidate is missing borrower or assets.");
  }
  if (!cycleId) {
    throw createPrepareError("STALE_CYCLE", "No cycleId supplied.");
  }

  const borrower = candidate.borrower;
  const debtAsset = candidate.debt.asset;
  const collateralAsset = candidate.collateral.asset;
  const repay = BigInt(candidate.repay);
  const decimals = Number(candidate.debtDecimals);
  const received = BigInt(candidate.liquidation?.received ?? 0n);

  if (
    repay <= 0n ||
    received <= 0n ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 36
  ) {
    throw createPrepareError("INVALID_CANDIDATE", "Candidate has invalid repay/received/decimals.");
  }

  const candidateId =
    givenCandidateId ||
    computeCandidateId(borrower, debtAsset, collateralAsset, repay);
  const proposalId =
    givenProposalId || computeProposalId(cycleId, candidateId);

  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) {
    throw createPrepareError("WRONG_CHAIN", "Refusing to prepare outside Base mainnet.");
  }

  const sniper = new Contract(SNIPER, SNIPER_ABI, provider);
  const pool = new Contract(POOL, POOL_ABI, provider);
  const oracle = new Contract(ORACLE, ORACLE_ABI, provider);
  const feeOracle = new Contract(L1_ORACLE, FEE_ABI, provider);
  const iface = new Interface(SNIPER_ABI);

  const [contractOwner, sniperPool, code] = await Promise.all([
    sniper.owner(),
    sniper.POOL(),
    provider.getCode(SNIPER)
  ]);

  if (
    contractOwner.toLowerCase() !== OWNER.toLowerCase() ||
    sniperPool.toLowerCase() !== POOL.toLowerCase() ||
    code === "0x"
  ) {
    throw createPrepareError(
      "SIMULATION_FAILED",
      "Sniper contract owner, Pool or deployment verification failed."
    );
  }

  // 1. Fresh on-chain state — never trust the monitor snapshot.
  const [account, debtPriceRaw, baseUnitRaw, wethPriceRaw, premiumRaw, feeData] =
    await Promise.all([
      pool.getUserAccountData(borrower),
      oracle.getAssetPrice(debtAsset),
      oracle.BASE_CURRENCY_UNIT(),
      oracle.getAssetPrice(WETH),
      pool.FLASHLOAN_PREMIUM_TOTAL(),
      provider.getFeeData()
    ]);

  const totalCollateralBase = BigInt(account[0]);
  const totalDebtBase = BigInt(account[1]);
  const currentDebt = totalDebtBase;
  const currentHF = BigInt(account[5]);

  if (currentDebt === 0n || currentHF >= WAD) {
    throw createPrepareError(
      "NOT_LIQUIDATABLE",
      `Borrower no longer liquidatable (HF ${formatUnits(currentHF, 18)}).`
    );
  }

  const baseUnit = BigInt(baseUnitRaw);
  const wethPrice = BigInt(wethPriceRaw);
  const premiumBps = BigInt(premiumRaw);
  const debtPrice = BigInt(debtPriceRaw);

  if (debtPrice <= 0n || wethPrice <= 0n || baseUnit <= 0n) {
    throw createPrepareError("SIMULATION_FAILED", "Invalid oracle price.");
  }

  const maxFeePerGas = BigInt(
    feeData.maxFeePerGas ??
      feeData.gasPrice ??
      (await provider.send("eth_gasPrice", []))
  );
  const priorityFee = BigInt(feeData.maxPriorityFeePerGas ?? 0n);

  // 2. Fresh swap quote for the SAME collateral/debt pair.
  const quote = await bestSwapQuote(collateralAsset, debtAsset, received);
  if (!quote || BigInt(quote.amountOut) <= 0n) {
    throw createPrepareError("SIMULATION_FAILED", "No fresh swap quote.");
  }

  const premium = percentMul(repay, premiumBps);
  const quoteOutput = BigInt(quote.amountOut);
  const minDebtOut = computeMinDebtOut({
    quoteAmountOut: quoteOutput,
    repay,
    premium,
    debtPrice,
    decimals,
    baseUnit
  });

  if (quoteOutput < minDebtOut) {
    throw createPrepareError(
      "PROFIT_FLOOR_FAILED",
      "Quote cannot guarantee the $0.01 gross-profit floor."
    );
  }

  const grossDebtProfit = quoteOutput - repay - premium;
  if (grossDebtProfit <= 0n) {
    throw createPrepareError(
      "PROFIT_FLOOR_FAILED",
      "No positive gross profit after flash premium."
    );
  }

  // 3. Five-pass minProfit / L1-fee fixed-point solve. minProfit
  // changes calldata, which changes the L1 fee — iterate to a fixpoint.
  // The pending nonce is used ONLY to serialize the unsigned tx for
  // the L1-fee estimate; the returned transaction carries nonce: null
  // (the signing wallet assigns it).
  let minProfit = 0n;
  let finalRequest = null;
  let finalTotalFee = 0n;
  let finalL1Fee = 0n;
  let finalOperatorFee = 0n;
  let stable = false;

  for (let pass = 0; pass < 5; pass++) {
    const args = [
      borrower,
      debtAsset,
      collateralAsset,
      repay,
      minDebtOut,
      minProfit,
      quote.path
    ];

    const gasEstimate = BigInt(
      await sniper.executeSnipe.estimateGas(...args, { from: OWNER })
    );
    const gasLimit = ceilDiv(gasEstimate * 125n, 100n);
    const nonceForFeeEstimate = await provider.getTransactionCount(
      OWNER,
      "pending"
    );

    const request = {
      type: 2,
      chainId: 8453,
      nonce: nonceForFeeEstimate,
      to: SNIPER,
      data: iface.encodeFunctionData("executeSnipe", args),
      value: 0n,
      gasLimit,
      maxFeePerGas,
      maxPriorityFeePerGas: priorityFee
    };

    const [l1FeeRaw, operatorFeeRaw] = await Promise.all([
      feeOracle.getL1Fee(Transaction.from(request).unsignedSerialized),
      feeOracle.getOperatorFee(gasLimit)
    ]);

    const totalFee =
      gasLimit * maxFeePerGas + BigInt(l1FeeRaw) + BigInt(operatorFeeRaw);

    const nextMinProfit = requiredProfit(
      totalFee,
      wethPrice,
      baseUnit,
      debtPrice,
      decimals
    );

    if (nextMinProfit === minProfit) {
      finalRequest = request;
      finalTotalFee = totalFee;
      finalL1Fee = BigInt(l1FeeRaw);
      finalOperatorFee = BigInt(operatorFeeRaw);
      stable = true;
      break;
    }

    minProfit = nextMinProfit;
  }

  if (!stable || !finalRequest) {
    throw createPrepareError(
      "SIMULATION_FAILED",
      "Fee/minimum-profit calculation did not stabilize."
    );
  }

  // 4. Safeguards on the fresh numbers.
  const conservativeGrossProfit = minDebtOut - repay - premium;
  if (conservativeGrossProfit < minProfit) {
    throw createPrepareError(
      "PROFIT_FLOOR_FAILED",
      "Conservative profit is below fees plus the $0.01 net minimum."
    );
  }

  if (finalTotalFee > MAX_SINGLE_FEE_WEI) {
    throw createPrepareError(
      "FEE_CAP_EXCEEDED",
      "Single-transaction fee cap (0.00008 ETH) exceeded."
    );
  }

  if (BigInt(aggregateFeesUsed) + finalTotalFee > MAX_TOTAL_FEE_WEI) {
    throw createPrepareError(
      "FEE_CAP_EXCEEDED",
      "Aggregate fee budget (0.00012 ETH) exceeded."
    );
  }

  const balance = await provider.getBalance(OWNER);
  if (balance < finalTotalFee + MIN_RETAINED_WEI) {
    throw createPrepareError(
      "INSUFFICIENT_RESERVE",
      "Operator balance would breach the 0.00015 ETH retained reserve."
    );
  }

  // 5. Exact eth_call of the final calldata, then an immediate
  // health-factor re-check.
  await provider.call({ ...finalRequest, from: OWNER });

  const latest = await pool.getUserAccountData(borrower);
  if (BigInt(latest[5]) >= WAD || BigInt(latest[1]) === 0n) {
    throw createPrepareError(
      "NOT_LIQUIDATABLE",
      "State changed after simulation; borrower no longer liquidatable."
    );
  }

  const preparedBlock = Number(await provider.getBlockNumber());
  const preparedAt = new Date();
  const expiresAt = new Date(preparedAt.getTime() + PROPOSAL_TTL_SECONDS * 1000);

  const data = finalRequest.data;
  const dataHash = keccak256(data);

  // Economics in USD (base currency, 8dp via BASE_CURRENCY_UNIT).
  const grossUsdBase = (grossDebtProfit * debtPrice) / 10n ** BigInt(decimals);
  const grossProfitUsd = Number(grossUsdBase) / Number(baseUnit);
  const feeUsdBase = (finalTotalFee * wethPrice) / WAD;
  const netProfitUsd = grossProfitUsd - Number(feeUsdBase) / Number(baseUnit);

  if (grossProfitUsd < 25) {
    throw createPrepareError(
      "PROFIT_FLOOR_FAILED",
      "Gross profit below the $25 floor."
    );
  }
  if (netProfitUsd < 1) {
    throw createPrepareError(
      "PROFIT_FLOOR_FAILED",
      "Net profit below the $1 floor."
    );
  }

  return {
    status: "simulation_passed",
    proposalId,
    cycleId,
    candidateId,
    chainId: 8453,
    borrower,
    healthFactor: Number(formatUnits(currentHF, 18)),
    debtUsd: Number(totalDebtBase) / Number(baseUnit),
    collateralUsd: Number(totalCollateralBase) / Number(baseUnit),
    grossProfitUsd,
    netProfitUsd,
    // Worker contract (src/domain/risk.js validatePreparationRequest):
    // feeEth is ETH decimals — l2 (execution + operator fee) + l1
    // (L1 data fee) == aggregate (the total fee), exactly. The
    // flash-loan amount is the repay amount; minDebtOut is the
    // minimum debt-token output the swap must return. The
    // idempotency key is the proposal id itself (deterministic per
    // cycle+candidate), so a re-push of the same proposal dedupes.
    feeEth: {
      l2: formatUnits(finalRequest.gasLimit * maxFeePerGas + finalOperatorFee, 18),
      l1: formatUnits(finalL1Fee, 18),
      aggregate: formatUnits(finalTotalFee, 18)
    },
    flashloanAmount: repay.toString(),
    liquidateAmount: repay.toString(),
    premium: premium.toString(),
    minDebtOut: minDebtOut.toString(),
    minAmountOut: minDebtOut.toString(),
    minProfit: minProfit.toString(),
    debtAsset,
    collateralAsset,
    idempotencyKey: proposalId,
    estimatedFeeEth: formatUnits(finalTotalFee, 18),
    operatorBalanceEth: formatUnits(balance, 18),
    preparedBlock,
    preparedAt: preparedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    transaction: {
      to: SNIPER,
      data,
      dataHash,
      chainId: 8453,
      gasLimit: finalRequest.gasLimit.toString(),
      maxFeePerGas: finalRequest.maxFeePerGas.toString(),
      maxPriorityFeePerGas: finalRequest.maxPriorityFeePerGas.toString(),
      value: "0",
      nonce: null
    }
  };
}

// --- Auto-mode local signing ----------------------------------------
// ONLY runs when env AUTO_SIGNING_ENABLED === "true" AND the caller
// passes an approvedTx the Worker returned with { status: "approved" }
// for this exact proposalId. The returned tx is verified field-for-
// field against the prepared tx before any signing. The key is read
// from process.env ONLY here, never logged, never transmitted, never
// displayed, and never leaves this process.
export async function signAndBroadcastApprovedTx({
  approvedTx,
  preparedTx,
  proposalId,
  provider
}) {
  if (process.env.AUTO_SIGNING_ENABLED !== "true") {
    throw new Error(
      "AUTO_SIGNING_ENABLED is not true; refusing to sign. " +
        "Auto mode is opt-in and off by default."
    );
  }
  if (!approvedTx || !preparedTx || !proposalId || !provider) {
    throw new Error("signAndBroadcastApprovedTx needs approvedTx, preparedTx, proposalId and provider.");
  }

  const { Wallet, keccak256 } = await import("ethers");

  // Field-for-field verification: the Worker must return the EXACT tx
  // this scanner prepared. Any difference is a refusal, not a retry.
  const sameBigInt = (a, b) => {
    try {
      return BigInt(a) === BigInt(b);
    } catch {
      return String(a) === String(b);
    }
  };

  const mismatches = [];
  if (String(approvedTx.to || "").toLowerCase() !== String(preparedTx.to || "").toLowerCase()) {
    mismatches.push("to");
  }
  if (
    keccak256(approvedTx.data) !== keccak256(preparedTx.data) ||
    keccak256(approvedTx.data) !== preparedTx.dataHash
  ) {
    mismatches.push("data");
  }
  if (!sameBigInt(approvedTx.gasLimit, preparedTx.gasLimit)) mismatches.push("gasLimit");
  if (!sameBigInt(approvedTx.maxFeePerGas, preparedTx.maxFeePerGas)) {
    mismatches.push("maxFeePerGas");
  }
  if (
    !sameBigInt(
      approvedTx.maxPriorityFeePerGas,
      preparedTx.maxPriorityFeePerGas
    )
  ) {
    mismatches.push("maxPriorityFeePerGas");
  }
  if (!sameBigInt(approvedTx.value ?? 0, preparedTx.value ?? 0)) {
    mismatches.push("value");
  }

  if (mismatches.length) {
    throw new Error(
      `Approved transaction for ${proposalId} does not match the prepared transaction (${mismatches.join(", ")}); refusing to sign.`
    );
  }

  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) {
    throw new Error("Refusing to sign outside Base mainnet.");
  }

  const key = process.env.OWNER_PRIVATE_KEY;
  if (!key) throw new Error("OWNER_PRIVATE_KEY is missing.");

  const signer = new Wallet(key, provider);
  if (signer.address.toLowerCase() !== OWNER.toLowerCase()) {
    throw new Error("Signing address does not match sniper owner.");
  }

  // No nonce supplied: the wallet assigns it. No key material, token
  // or calldata is logged here — only the resulting hash, which is
  // public once broadcast.
  const signed = await signer.signTransaction({
    type: 2,
    chainId: 8453,
    to: preparedTx.to,
    data: preparedTx.data,
    value: 0n,
    gasLimit: BigInt(preparedTx.gasLimit),
    maxFeePerGas: BigInt(preparedTx.maxFeePerGas),
    maxPriorityFeePerGas: BigInt(preparedTx.maxPriorityFeePerGas)
  });

  const transaction = await provider.broadcastTransaction(signed);
  return transaction.hash;
}

// --- Receipt verification support -----------------------------------
// Parses a mined receipt for the SnipeExecuted event from the sniper
// contract. Returns the decoded event fields, or null when no such
// log exists (a status-1 receipt without the event is UNVERIFIED —
// never record profit from it). Kept here so the Worker-side
// verification and any scanner-side follow-up share one parser.
export async function parseSnipeExecutedFromReceipt(receipt) {
  const { Interface } = await import("ethers");
  const iface = new Interface(SNIPER_ABI);

  for (const log of receipt?.logs || []) {
    if (String(log.address || "").toLowerCase() !== SNIPER.toLowerCase()) {
      continue;
    }
    try {
      const parsed = iface.parseLog(log);
      if (parsed?.name === "SnipeExecuted") {
        return {
          borrower: parsed.args.borrower,
          debtAsset: parsed.args.debtAsset,
          collateralAsset: parsed.args.collateralAsset,
          flashLoanAmount: parsed.args.flashLoanAmount.toString(),
          premium: parsed.args.premium.toString(),
          collateralSeized: parsed.args.collateralSeized.toString(),
          debtReceived: parsed.args.debtReceived.toString(),
          netProfit: parsed.args.netProfit.toString(),
          topic0: SNIPE_EXECUTED_TOPIC0
        };
      }
    } catch {
      // Ignore unrelated logs.
    }
  }

  return null;
}
