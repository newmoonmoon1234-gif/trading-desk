import {
  JsonRpcProvider,
  Contract,
  formatUnits,
  parseUnits,
  isAddress
} from "ethers";

import {
  beginCycle,
  updateDashboard,
  finishCycle,
  failCycle,
  setDashboardStatus,
  logDashboardEvent,
  getSnapshot,
  setScannerNote
} from "./dashboard.mjs";
import {
  loadBorrowers as loadOnchainBorrowers,
  savePriorityChecks
} from "./indexer.mjs";
import {
  computeCandidateId,
  nextCycleId,
  getBorrowersWithOpenProposals,
  getOpenProposals,
  updateProposalStatus,
  prepareProposal,
  signAndBroadcastApprovedTx
} from "./prepare.mjs";
import {
  pushSnapshot,
  pushPrepare,
  submitTx,
  getProposalStatus,
  pollScanRequest,
  claimScanRequest,
  claimAutoKey,
  saveLocalKey,
  dropLocalKey,
  hasLocalKey,
  clampTuning,
  startHealthServer
} from "./adapter.mjs";
import { discoverArbitrage, arbConfigFromEnv } from "./arbitrage.mjs";
import { runMorphoDiscovery, morphoConfigFromEnv } from "./morpho.mjs";
import {
  createRunCoordinator,
  withTimeout,
  SCANNER_JOBS
} from "./schedule.mjs";
import { recordCycleHistory } from "./history.mjs";
const RPC = process.env.BASE_RPC_URL || "https://base.nodely.dev";
const OWNER = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";
const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";

const POOL = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
const PROVIDER = "0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D";
const ORACLE = "0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156";

const QUOTER = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";
const WETH = "0x4200000000000000000000000000000000000006";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDBC = "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA";

const DEBUG_BORROWER = (process.env.DEBUG_BORROWER || "").trim();

const MAX_USERS = Number(process.env.MAX_USERS || 1000);
const CONCURRENCY = Math.max(1, Number(process.env.SCANNER_CONCURRENCY || 1));
const MAX_INDEX_LAG = Number(process.env.MAX_INDEX_LAG || 300);
const WATCH_HF = parseUnits(process.env.WATCH_HF || "1.15", 18);
const SLIPPAGE_BPS = 50n;
const GAS_BUFFER_BPS = 12000n;
const WATCH_MODE = process.argv.includes("--watch");

// --- Manager live control plane: runtime tuning ----------------------
// The Manager (Worker) adjusts ONLY these operational parameters at
// runtime; the scanner reads the current tuning from the Worker (via
// the scan-request poll/claim responses) and applies it within clamped
// bounds. Safeguards, addresses, chain, execution gating, and
// LIVE_EXECUTION_ENABLED are code-level constants and are never
// touched here. Env vars (SCANNER_CONCURRENCY / WATCH_HF) set the
// initial values; the Manager's tuning overrides them when present.
let runtimeTuning = clampTuning({
  scanBatchSize: CONCURRENCY,
  cycleIntervalMs: 30000,
  prioritizeSegments: "all",
  watchHfBand: { min: 1.0, max: Number(formatUnits(WATCH_HF, 18)) },
  retryBackoffMs: 30000
});

function applyTuning(tuning) {
  if (!tuning || typeof tuning !== "object") return false;
  const next = clampTuning(tuning);
  const changed = JSON.stringify(next) !== JSON.stringify(runtimeTuning);
  runtimeTuning = next;
  if (changed) {
    console.log(`[TUNING] Manager tuning applied: batch=${next.scanBatchSize} interval=${next.cycleIntervalMs}ms prioritize=${next.prioritizeSegments} watchBand=[${next.watchHfBand.min}, ${next.watchHfBand.max}] retryBackoff=${next.retryBackoffMs}ms`);
  }
  return changed;
}

// Previous cycle's debt per borrower (for "largest-debt-first"
// prioritization — the indexer does not carry debt, so the last
// cycle's account data is the best available ordering).
const lastDebtByBorrower = new Map();

// Morpho discovery cache (Phase 4/5): the Morpho Read API is polled
// at most once per morphoMarketRefreshMs; between polls the last
// fetched opportunities are re-pushed so the Monitor keeps seeing
// them (status "cached"). A failed poll keeps the cache too, with
// status "error" so the staleness is visible, never silent.
let lastMorphoRunAt = 0;
let lastMorphoOpportunities = [];
let lastMorphoResult = null;

// Operating schedule (Phase 11, scanner/schedule.mjs): per-strategy
// cadences — Aave + arb discovery run every watch cycle, Morpho
// refreshes at most once per morphoMarketRefreshMs, and every pass
// is bounded by a timeout. The cycle coordinator below is the single
// point that prevents overlapping scan cycles: the watch loop is
// sequential, but a second trigger (or a crashed cycle that never
// released) can never start a cycle on top of a live one.
// Priority never disables discovery: every enabled strategy runs
// every cycle it is due for, whatever the Director recommended.
const cycleCoordinator = createRunCoordinator();

// Scanner-side strategy history (Phase 8, scanner/history.mjs):
// the working record of discovered/evaluated opportunities for this
// process (the Worker Durable Object holds the durable ledger).
// Recorded once per finished cycle, best-effort, into the JSONL
// history via logDashboardEvent.
let strategyHistory = [];

// Discovery pass timeouts (bounded: a slow venue/API can never stall
// the cycle loop). Env-overridable; defaults from SCANNER_JOBS.
const ARB_DISCOVERY_TIMEOUT_MS = Math.max(1000, Number(process.env.SCANNER_ARB_TIMEOUT_MS || SCANNER_JOBS.arb_discovery.timeoutMs));
const MORPHO_DISCOVERY_TIMEOUT_MS = Math.max(1000, Number(process.env.SCANNER_MORPHO_TIMEOUT_MS || SCANNER_JOBS.morpho_refresh.timeoutMs));

const ZERO = "0x0000000000000000000000000000000000000000";
const BPS = 10000n;

const provider = new JsonRpcProvider(RPC, 8453, {
  batchMaxCount: 1,
  batchStallTime: 0
});

const pool = new Contract(POOL, [
  "function getUserAccountData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256)",
  "function getUserConfiguration(address) view returns (uint256)",
  "function getReservesList() view returns (address[])",
  "function getConfiguration(address) view returns (uint256)",
  "function getReserveAToken(address) view returns (address)",
  "function getReserveVariableDebtToken(address) view returns (address)",
  "function getUserEMode(address) view returns (uint256)",
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)"
], provider);

const addressesProvider = new Contract(PROVIDER, [
  "function getPool() view returns (address)"
], provider);

const oracle = new Contract(ORACLE, [
  "function getAssetPrice(address) view returns (uint256)",
  "function BASE_CURRENCY_UNIT() view returns (uint256)"
], provider);

const quoter = new Contract(QUOTER, [
  "function quoteExactInput(bytes,uint256) returns (uint256,uint160[],uint32[],uint256)"
], provider);

const sniper = new Contract(SNIPER, [
  "function owner() view returns (address)",
  "function POOL() view returns (address)",
  "function executeSnipe(address,address,address,uint256,uint256,uint256,bytes)"
], provider);

const erc20ABI = [
  "function balanceOf(address) view returns (uint256)"
];

const tokenContracts = new Map();
const assetConfigs = new Map();
const reserveTokenCache = new Map();

async function getReserveTokenAddresses(asset) {
  const key = asset.toLowerCase();

  if (!reserveTokenCache.has(key)) {
    const request = Promise.all([
      pool.getReserveAToken(asset),
      pool.getReserveVariableDebtToken(asset)
    ]).then(([aToken, variableDebtToken]) => {
      if (
        aToken.toLowerCase() === ZERO.toLowerCase() ||
        variableDebtToken.toLowerCase() === ZERO.toLowerCase()
      ) {
        throw new Error(`Invalid Aave reserve token addresses: ${asset}`);
      }

      return { aToken, variableDebtToken };
    });

    reserveTokenCache.set(key, request);
  }

  return reserveTokenCache.get(key);
}

function token(address) {
  if (!isAddress(address) || address.toLowerCase() === ZERO) {
    throw new Error(`Invalid token address: ${address}`);
  }

  const key = address.toLowerCase();

  if (!tokenContracts.has(key)) {
    tokenContracts.set(key, new Contract(address, erc20ABI, provider));
  }

  return tokenContracts.get(key);
}

async function balanceOf(address, account) {
  if (!address || address.toLowerCase() === ZERO) return 0n;
  return BigInt(await token(address).balanceOf(account));
}

async function assetInfo(address) {
  const key = address.toLowerCase();

  if (assetConfigs.has(key)) {
    return assetConfigs.get(key);
  }

  const [rawConfig, price] = await Promise.all([
    pool.getConfiguration(address),
    oracle.getAssetPrice(address)
  ]);

  const word = BigInt(rawConfig);

  const info = {
    address,
    decimals: Number((word >> 48n) & 0xffn),
    liquidationBonus: (word >> 32n) & 0xffffn,
    protocolFee: (word >> 152n) & 0xffffn,
    active: ((word >> 56n) & 1n) === 1n,
    frozen: ((word >> 57n) & 1n) === 1n,
    paused: ((word >> 60n) & 1n) === 1n,
    flashLoaningEnabled: ((word >> 63n) & 1n) === 1n,
    price: BigInt(price)
  };

  if (!info.decimals || !info.price) {
    throw new Error(`Missing reserve configuration or price: ${address}`);
  }

  assetConfigs.set(key, info);
  return info;
}

async function mapLimit(items, limit, fn) {
  const output = new Array(items.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= items.length) return;
        output[index] = await fn(items[index]);
      }
    })
  );

  return output;
}

async function currentPositions(user, reserveRows, reserveIndices) {
  const mask = BigInt(await pool.getUserConfiguration(user));
  const result = [];

  for (const row of reserveRows) {
    const reserve = row.reserve;
    const asset = reserve.underlyingAsset;
    const index = reserveIndices.get(asset.toLowerCase());

    if (index === undefined) continue;

    const borrowBit = (mask >> BigInt(index * 2)) & 1n;
    const collateralBit = (mask >> BigInt(index * 2 + 1)) & 1n;

    // Ignore reserves that are neither enabled as collateral
    // nor enabled for borrowing by this account.
    if (!borrowBit && !collateralBit) continue;

    // Retrieve token addresses from Aave itself, not the subgraph.
    const tokenAddresses = await getReserveTokenAddresses(asset);

    const [collateral, variableDebt] = await Promise.all([
      collateralBit ? balanceOf(tokenAddresses.aToken, user) : 0n,
      borrowBit ? balanceOf(tokenAddresses.variableDebtToken, user) : 0n
    ]);

    // Base reserve debt is read from the live variable debt token.
    const debt = variableDebt;

    if (collateral > 0n || debt > 0n) {
      result.push({
        asset,
        symbol: reserve.symbol,
        aToken: tokenAddresses.aToken,
        collateral,
        debt
      });
    }
  }

  return result;
}


function liquidationAmounts(
  repay,
  debtInfo,
  collateralInfo,
  availableCollateral
) {
  const debtScale = 10n ** BigInt(debtInfo.decimals);
  const collateralScale = 10n ** BigInt(collateralInfo.decimals);

  const percentMulFloor = (value, percentage) =>
    value * percentage / BPS;

  const percentMulCeil = (value, percentage) =>
    (value * percentage + BPS - 1n) / BPS;

  const percentDivFloor = (value, percentage) => {
    if (percentage <= 0n) {
      throw new Error("Invalid liquidation bonus");
    }
    return value * BPS / percentage;
  };

  const percentDivCeil = (value, percentage) => {
    if (percentage <= 0n) {
      throw new Error("Invalid liquidation bonus");
    }
    return (
      value * BPS + percentage - 1n
    ) / percentage;
  };

  const baseCollateral =
    debtInfo.price * repay * collateralScale /
    (collateralInfo.price * debtScale);

  let grossCollateral = percentMulFloor(
    baseCollateral,
    collateralInfo.liquidationBonus
  );

  let actualRepay = repay;

  if (grossCollateral > availableCollateral) {
    grossCollateral = availableCollateral;

    const baseForAvailable =
      collateralInfo.price *
      grossCollateral *
      debtScale /
      (debtInfo.price * collateralScale);

    actualRepay = percentDivCeil(
      baseForAvailable,
      collateralInfo.liquidationBonus
    );
  }

  const bonusPart =
    grossCollateral -
    percentDivFloor(
      grossCollateral,
      collateralInfo.liquidationBonus
    );

  const fee = percentMulCeil(
    bonusPart,
    collateralInfo.protocolFee
  );

  return {
    repay: actualRepay,
    baseCollateral,
    grossCollateral,
    bonusPart,
    fee,
    received: grossCollateral - fee
  };
}


function encodePath(tokens, fees) {
  let path = "0x" + tokens[0].slice(2).toLowerCase();

  for (let i = 0; i < fees.length; i++) {
    path += fees[i].toString(16).padStart(6, "0");
    path += tokens[i + 1].slice(2).toLowerCase();
  }

  return path;
}

async function bestSwapQuote(input, output, amountIn) {
  const tiers = [100, 500, 3000, 10000];
  const hubs = [WETH, USDC, USDBC];
  const routes = [];

  for (const fee of tiers) {
    routes.push({
      tokens: [input, output],
      fees: [fee]
    });
  }

  for (const hub of hubs) {
    if (
      hub.toLowerCase() === input.toLowerCase() ||
      hub.toLowerCase() === output.toLowerCase()
    ) continue;

    for (const firstFee of tiers) {
      for (const secondFee of tiers) {
        routes.push({
          tokens: [input, hub, output],
          fees: [firstFee, secondFee]
        });
      }
    }
  }

  let best = null;

  for (const route of routes) {
    const path = encodePath(route.tokens, route.fees);

    try {
      const response = await quoter.quoteExactInput.staticCall(
        path,
        amountIn,
        { gasLimit: 2500000 }
      );

      const amountOut = BigInt(response[0]);

      if (amountOut > 0n && (!best || amountOut > best.amountOut)) {
        best = { ...route, path, amountOut };
      }
    } catch {
      // An uninitialized or unavailable pool is not a usable route.
    }
  }

  return best;
}


function safeErrorDetails(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value).slice(0, 1200);
  if (depth > 5) return "[depth limit]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  const keys = [
    "name", "code", "shortMessage", "message", "reason", "data",
    "errorName", "errorSignature", "args", "action", "transaction",
    "invocation", "revert", "info", "error", "cause", "value",
    "method", "to", "from"
  ];

  const out = {};
  for (const key of keys) {
    try {
      if (key in value && value[key] !== undefined) {
        out[key] = safeErrorDetails(value[key], depth + 1, seen);
      }
    } catch {
      // Ignore properties that cannot be safely read.
    }
  }

  if (!Object.keys(out).length) {
    return String(value).slice(0, 1200);
  }
  return out;
}

function formatEstimateError(error) {
  try {
    return JSON.stringify(safeErrorDetails(error)).slice(0, 5000);
  } catch {
    return String(error?.message || error).slice(0, 1500);
  }
}


async function analyzePair(
  borrower,
  collateral,
  debt,
  healthFactor,
  totalDebtBase,
  flashPremiumBps,
  baseUnit,
  wethPrice,
  feePrice
) {
  const [collInfo, debtInfo] = await Promise.all([
    assetInfo(collateral.asset),
    assetInfo(debt.asset)
  ]);

  if (
    !collInfo.active || collInfo.paused ||
    !debtInfo.active || debtInfo.paused ||
    !debtInfo.flashLoaningEnabled ||
    collInfo.liquidationBonus <= BPS
  ) return null;

  const debtScale = 10n ** BigInt(debtInfo.decimals);
  const collateralScale = 10n ** BigInt(collInfo.decimals);

  // Reserve debt value rounds up; collateral value rounds down.
  const minCloseFactorBase = 2000n * BigInt(baseUnit);

  const reserveDebtValueBase =
    (debt.debt * debtInfo.price + debtScale - 1n) /
    debtScale;

  const reserveCollateralValueBase =
    collateral.collateral * collInfo.price /
    collateralScale;

  // Default: the entire individual debt reserve is liquidatable.
  let maxRepay = debt.debt;
  let closeFactor = BPS;

  // Above HF 0.95, Aave may limit repayment to 50% of
  // total account debt, not 50% of this reserve's debt.
  if (
    healthFactor > 950000000000000000n &&
    reserveDebtValueBase >= minCloseFactorBase &&
    reserveCollateralValueBase >= minCloseFactorBase
  ) {
    const halfTotalDebtBase =
      (totalDebtBase * 5000n + BPS / 2n) / BPS;

    if (reserveDebtValueBase > halfTotalDebtBase) {
      maxRepay =
        halfTotalDebtBase * debtScale / debtInfo.price;

      closeFactor =
        debt.debt > 0n
          ? maxRepay * BPS / debt.debt
          : 0n;
    }
  }

  // Do not request more than the Aave reserve can flash-loan.
  const flashLiquidity = await balanceOf(
    debt.asset,
    debt.aToken
  ).catch(() => 0n);

  if (flashLiquidity < maxRepay) {
    maxRepay = flashLiquidity;
  }

  if (maxRepay <= 0n) return null;

  const sizeFactors = [
    10000n,
    7500n,
    5000n,
    2500n,
    1000n
  ];

  const successes = [];
  const failures = [];
  const attempts = [];
  const usedRepayments = new Set();

  const percentMul = (value, percentage) =>
    (value * percentage + BPS / 2n) / BPS;

  for (const sizeBps of sizeFactors) {
    const requested = maxRepay * sizeBps / BPS;
    if (requested <= 0n) continue;

    const liquidation = liquidationAmounts(
      requested,
      debtInfo,
      collInfo,
      collateral.collateral
    );

    const repay = liquidation.repay;
    if (repay <= 0n || repay > debt.debt) continue;

    const minLeftoverBase = 1000n * BigInt(baseUnit);

    // The dust rule applies only if neither reserve position
    // is completely consumed.
    const leavesDebt = repay < debt.debt;
    const leavesCollateral =
      liquidation.grossCollateral < collateral.collateral;

    if (leavesDebt && leavesCollateral) {
      const remainingDebtBase =
        ((debt.debt - repay) * debtInfo.price +
          debtScale - 1n) / debtScale;

      const remainingCollateral =
        collateral.collateral - liquidation.grossCollateral;

      const remainingCollateralBase =
        remainingCollateral * collInfo.price /
        collateralScale;

      if (
        remainingDebtBase < minLeftoverBase ||
        remainingCollateralBase < minLeftoverBase
      ) {
        attempts.push({
          sizeBps: Number(sizeBps),
          repay: repay.toString(),
          result: "AAVE_DUST_FILTER",
          remainingDebtBase: remainingDebtBase.toString(),
          remainingCollateralBase:
            remainingCollateralBase.toString()
        });
        continue;
      }
    }

    // Avoid repeating the same rounded liquidation amount.
    if (usedRepayments.has(repay.toString())) continue;
    usedRepayments.add(repay.toString());

    if (repay > flashLiquidity) continue;

    const quote = await bestSwapQuote(
      collateral.asset,
      debt.asset,
      liquidation.received
    );

    if (!quote) {
      attempts.push({
        sizeBps: Number(sizeBps),
        repay: repay.toString(),
        result: "NO_SWAP_QUOTE"
      });
      continue;
    }

    const premium = percentMul(repay, flashPremiumBps);
    const grossDebtProfit = quote.amountOut - repay - premium;

    const minDebtOut =
      quote.amountOut * (BPS - SLIPPAGE_BPS) / BPS;

    if (grossDebtProfit <= 0n) {
      attempts.push({
        sizeBps: Number(sizeBps),
        repay: repay.toString(),
        result: "NON_POSITIVE_GROSS_PROFIT"
      });
      continue;
    }

    let gasEstimate = null;
    let simulationError = null;

    try {
      gasEstimate = BigInt(
        await sniper.executeSnipe.estimateGas(
          borrower,
          debt.asset,
          collateral.asset,
          repay,
          minDebtOut,
          0n,
          quote.path,
          { from: OWNER }
        )
      );
    } catch (error) {
      simulationError = formatEstimateError(error);
    }

    if (gasEstimate === null) {
      const failed = {
        borrower,
        collateral,
        debt,
        healthFactor,
        debtDecimals: debtInfo.decimals,
        repay,
        quote,
        premium,
        grossDebtProfit,
        minDebtOut,
        liquidation,
        sizeBps,
        simulationError
      };

      failures.push(failed);

      attempts.push({
        sizeBps: Number(sizeBps),
        repay: repay.toString(),
        result: "SIMULATION_FAILED",
        error: simulationError
      });

      continue;
    }

    // Existing buffer covers L2 gas only; the live executor
    // separately measures the Base L1 fee.
    const gasCostWei =
      gasEstimate * feePrice * GAS_BUFFER_BPS / BPS;

    const gasCostDebt =
      (gasCostWei * wethPrice * debtScale +
        (10n ** 18n) * debtInfo.price - 1n) /
      ((10n ** 18n) * debtInfo.price);

    const netDebtProfit = grossDebtProfit - gasCostDebt;

    const grossUsd =
      Number(formatUnits(grossDebtProfit, debtInfo.decimals)) *
      Number(debtInfo.price) / Number(baseUnit);

    const gasUsd =
      Number(formatUnits(gasCostWei, 18)) *
      Number(wethPrice) / Number(baseUnit);

    const candidate = {
      borrower,
      collateral,
      debt,
      healthFactor,
      debtDecimals: debtInfo.decimals,
      repay,
      quote,
      premium,
      grossDebtProfit,
      gasEstimate,
      gasCostWei,
      gasCostDebt,
      netDebtProfit,
      grossUsd,
      gasUsd,
      netUsd: grossUsd - gasUsd,
      recommendedMinProfit: gasCostDebt,
      minDebtOut,
      liquidation,
      sizeBps,
      simulationError: null
    };

    successes.push(candidate);

    attempts.push({
      sizeBps: Number(sizeBps),
      repay: repay.toString(),
      collateralReceived: liquidation.received.toString(),
      bonusCollateral: liquidation.bonusPart.toString(),
      protocolFee: liquidation.fee.toString(),
      grossUsd,
      gasUsd,
      netUsd: grossUsd - gasUsd,
      result: "SIMULATION_PASSED"
    });
  }

  // Choose the highest estimated net result among successful sizes.
  successes.sort((a, b) => b.netUsd - a.netUsd);

  const selected = successes[0] || failures.sort(
    (a, b) =>
      (b.grossDebtProfit || 0n) > (a.grossDebtProfit || 0n) ? 1 : -1
  )[0];

  if (!selected) return null;

  selected.sizeSweep = attempts;
  selected.closeFactorBps = Number(closeFactor);

  return selected;
}


async function scanCycle() {
  // Persisted cycle sequence (survives restarts) + pruning of old
  // proposals happens here, before the cycle id is minted.
  const cycleId = await nextCycleId();

  // Best-effort: learn verified outcomes for still-open proposals so
  // the durable record (and the borrower filter below) stays current.
  await syncOpenProposalOutcomes();

  const adapterMode =
    process.env.AUTO_SIGNING_ENABLED === "true"
      ? "AUTO"
      : "ADAPTER / BROWSER-WALLET APPROVAL";

  await beginCycle({
    discoveryMode: DEBUG_BORROWER
      ? "DIRECT RPC DEBUG (single borrower)"
      : "AAVE ON-CHAIN EVENT INDEXER",
    cycleId,
    adapterMode
  });

  const network = await provider.getNetwork();
  if (network.chainId !== 8453n) throw new Error("Wrong chain");

  const [resolvedPool, owner, sniperPool, routerCode, quoterCode] =
    await Promise.all([
      addressesProvider.getPool(),
      sniper.owner(),
      sniper.getFunction("POOL").staticCall(),
      provider.getCode("0x2626664c2603336E57B271c5C0b26F421741e481"),
      provider.getCode(QUOTER)
    ]);

  if (resolvedPool.toLowerCase() !== POOL.toLowerCase()) {
    throw new Error("Aave Pool address mismatch");
  }

  if (sniperPool.toLowerCase() !== POOL.toLowerCase()) {
    throw new Error("Deployed contract Pool mismatch");
  }

  if (owner.toLowerCase() !== OWNER.toLowerCase()) {
    throw new Error("Deployed contract owner mismatch");
  }

  if (routerCode === "0x" || quoterCode === "0x") {
    throw new Error("Uniswap router or Quoter is not deployed");
  }

  const [latestBlock, baseUnit, flashPremium, feeData, operatorBalance] = await Promise.all([
    provider.getBlockNumber(),
    oracle.BASE_CURRENCY_UNIT(),
    pool.FLASHLOAN_PREMIUM_TOTAL(),
    provider.getFeeData(),
    provider.getBalance(OWNER)
  ]);

  const rpcHead = await provider.getBlockNumber();
  const reserveList = await pool.getReservesList();

  let indexed;

  if (DEBUG_BORROWER) {
    if (
      !isAddress(DEBUG_BORROWER) ||
      DEBUG_BORROWER.toLowerCase() === ZERO.toLowerCase()
    ) {
      throw new Error("DEBUG_BORROWER is not a valid nonzero address.");
    }


    const reserveRows = await mapLimit(
      reserveList,
      4,
      async asset => {
        let symbol = `${asset.slice(0, 6)}...${asset.slice(-4)}`;

        try {
          const metadata = new Contract(
            asset,
            ["function symbol() view returns (string)"],
            provider
          );
          symbol = await metadata.symbol();
        } catch {
          // A symbol lookup failure must not prevent balance discovery.
        }

        return {
          reserve: {
            underlyingAsset: asset,
            symbol
          }
        };
      }
    );

    indexed = {
      users: [{
        id: DEBUG_BORROWER,
        reserves: reserveRows
      }],
      indexedBlock: rpcHead,
      totalBorrowers: 1,
      totalDiscovered: 1
    };
  } else {
    indexed = await loadOnchainBorrowers({
      onProgress: p => {
        if (p.chunks === 1 || p.chunks % 10 === 0) {
          console.log(
            `[AAVE INDEX] ${p.toBlock.toLocaleString()} / ` +
            `${p.head.toLocaleString()} | ` +
            `${p.borrowerCandidates.toLocaleString()} borrower candidates | ` +
            `${p.totalEvents.toLocaleString()} events`
          );
        }
      }
    });

    // Supply the reserve shape expected by currentPositions().
    const reserveRows = await mapLimit(
      reserveList,
      4,
      async asset => {
        let symbol = `${asset.slice(0, 6)}...${asset.slice(-4)}`;

        try {
          const metadata = new Contract(
            asset,
            ["function symbol() view returns (string)"],
            provider
          );
          symbol = await metadata.symbol();
        } catch {
          // Symbol metadata is optional.
        }

        return {
          reserve: {
            underlyingAsset: asset,
            symbol
          }
        };
      }
    );

    indexed.users = indexed.users.map(user => ({
      ...user,
      reserves: reserveRows
    }));
  }

  // Defense in depth: never re-scan/re-propose a borrower with a
  // non-terminal proposal outcome for the current cycle window. The
  // fresh HF/debt check would normally drop them anyway.
  const blockedBorrowers = await getBorrowersWithOpenProposals();
  if (blockedBorrowers.size && indexed.users.length) {
    const before = indexed.users.length;
    indexed.users = indexed.users.filter(
      (user) => !blockedBorrowers.has(user.id.toLowerCase())
    );
    if (indexed.users.length !== before) {
      await logDashboardEvent("proposal_locked_borrowers_skipped", {
        message:
          `${before - indexed.users.length} borrower(s) skipped: ` +
          "non-terminal proposal outcome on record."
      });
    }
  }

  if (!DEBUG_BORROWER) {
    const lag = rpcHead - indexed.indexedBlock;
    if (Math.abs(lag) > MAX_INDEX_LAG) {
      throw new Error(
        `Aave subgraph is too far behind or ahead (${lag} blocks). ` +
        "Refusing to treat stale discovery data as current."
      );
    }
  }

  updateDashboard({
    block: rpcHead,
    borrowersLoaded: indexed.users.length,
    discoveryMode: DEBUG_BORROWER
      ? "DIRECT RPC DEBUG (single borrower)"
      : `AAVE ON-CHAIN EVENT INDEXER (indexed block ${indexed.indexedBlock})`,
    operatorEth: formatUnits(operatorBalance, 18)
  }, true);

  if (
    !DEBUG_BORROWER &&
    indexed.totalBorrowers > indexed.users.length
  ) {
    await logDashboardEvent("discovery_batch", {
      message:
        `Rotating batch: ${indexed.users.length} of ` +
        `${indexed.totalBorrowers} candidates; ` +
        `${indexed.batchStartAddress || "?"} through ` +
        `${indexed.batchEndAddress || "?"}`
    });
  }

  const reserveIndices = new Map(
    reserveList.map((address, index) => [
      address.toLowerCase(),
      index
    ])
  );

  const wethPrice = BigInt(await oracle.getAssetPrice(WETH));
  const unit = BigInt(baseUnit);
  const premiumBps = BigInt(flashPremium);

  const feePrice = BigInt(
    feeData.maxFeePerGas ??
    feeData.gasPrice ??
    await provider.send("eth_gasPrice", [])
  );

  let checked = 0;
  let near = 0;
  let eModeSkipped = 0;
  const results = [];

  // Per-borrower account data, captured when the borrower is read, so
  // candidates can carry debtUsd / collateralUsd without re-querying.
  const accountDataByBorrower = new Map();
  const priorityChecks = [];
  const priorityRemovals = new Set();

  // Manager runtime tuning for this cycle: the watch band replaces the
  // static WATCH_HF, and the batch size replaces CONCURRENCY.
  const watchMin = parseUnits(String(runtimeTuning.watchHfBand.min), 18);
  const watchMax = parseUnits(String(runtimeTuning.watchHfBand.max), 18);

  // Borrower prioritization (Manager tuning): near-first puts the
  // previous cycle's watch borrowers first; largest-debt-first orders
  // by the previous cycle's known debt; "all" keeps index order.
  // Preserve the indexer's health-factor-ranked priority prefix.
  // Manager tuning applies only to the normal rotating borrower group.
  const priorityCount = Number.isSafeInteger(indexed.priorityCount)
    ? Math.max(0, Math.min(indexed.priorityCount, indexed.users.length))
    : 0;

  const priorityUsers = indexed.users.slice(0, priorityCount);
  let rotatingUsers = indexed.users.slice(priorityCount);

  if (runtimeTuning.prioritizeSegments === "near-first") {
    const prevWatch = new Set(
      (getSnapshot()?.candidates || [])
        .filter((c) => c.simulationStatus === "watch")
        .map((c) => String(c.borrower).toLowerCase())
    );
    rotatingUsers = [...rotatingUsers].sort((a, b) =>
      (prevWatch.has(String(b.id).toLowerCase()) ? 1 : 0) - (prevWatch.has(String(a.id).toLowerCase()) ? 1 : 0));
  } else if (runtimeTuning.prioritizeSegments === "largest-debt-first") {
    rotatingUsers = [...rotatingUsers].sort((a, b) =>
      Number((lastDebtByBorrower.get(String(b.id).toLowerCase()) || 0n) - (lastDebtByBorrower.get(String(a.id).toLowerCase()) || 0n)));
  }

  const users = [...priorityUsers, ...rotatingUsers];

  await mapLimit(users, runtimeTuning.scanBatchSize, async user => {
    checked++;
    updateDashboard({ checked, near }, false);

    try {
      const data = await pool.getUserAccountData(user.id);

      const debtBase = BigInt(data[1]);
      const hf = BigInt(data[5]);

      if (debtBase === 0n || hf > watchMax) {
        priorityRemovals.add(user.id.toLowerCase());
        return;
      }

      accountDataByBorrower.set(user.id.toLowerCase(), {
        totalCollateralBase: BigInt(data[0]),
        totalDebtBase: debtBase,
        healthFactor: hf
      });

      const eModeCategory = BigInt(
        await pool.getUserEMode(user.id)
      );

      if (eModeCategory !== 0n) {
        priorityRemovals.add(user.id.toLowerCase());
        eModeSkipped++;
        await logDashboardEvent("emode_candidate_skipped", {
          borrower: user.id,
          eModeCategory: eModeCategory.toString(),
          message:
            "Skipped until category-specific liquidation handling is implemented."
        });
        return;
      }

      priorityChecks.push({
        address: user.id,
        totalDebtBase: debtBase.toString(),
        healthFactor: hf.toString()
      });

      const positions = await currentPositions(
        user.id,
        user.reserves,
        reserveIndices
      );

      const collateralPositions =
        positions.filter(p => p.collateral > 0n);

      const debtPositions =
        positions.filter(p => p.debt > 0n);

      if (hf >= 1000000000000000000n) {
        // HF >= 1.0: not liquidatable. Only watch it when it sits
        // inside the Manager's watch band [min, max]; a borrower
        // above 1.0 but below the band min is neither liquidatable
        // nor watched.
        if (hf < watchMin) return;
        // nearLiquidation is HF in [watchMin, watchMax): liquidatable
        // borrowers (HF < 1.0) are counted separately as pairs.
        near++;
        updateDashboard({ checked, near }, false);
        results.push({
          type: "WATCH",
          borrower: user.id,
          hf,
          debtPositions,
          collateralPositions
        });
        return;
      }

      for (const collateral of collateralPositions) {
        for (const debt of debtPositions) {
          if (
            collateral.asset.toLowerCase() === debt.asset.toLowerCase()
          ) continue;

          try {
            const result = await analyzePair(
              user.id,
              collateral,
              debt,
              hf,
              debtBase,
              premiumBps,
              unit,
              wethPrice,
              feePrice
            );

            if (result) results.push({ type: "LIQUIDATION", ...result });
          } catch (error) {
            await logDashboardEvent("pair_check_failed", {
              borrower: user.id,
              message: String(error.shortMessage || error.message).slice(0, 160)
            });
          }
        }
      }
    } catch (error) {
      await logDashboardEvent("borrower_check_failed", {
        borrower: user.id,
        message: String(error.shortMessage || error.message).slice(0, 120)
      });
    }
  });

  results.sort((a, b) => {
    if (a.type !== b.type) return a.type === "LIQUIDATION" ? -1 : 1;
    return (b.netUsd || 0) - (a.netUsd || 0);
  });

  const liquidationResults = results.filter(
    result => result.type === "LIQUIDATION"
  );

  const simulationPassed = liquidationResults.filter(
    result => result.gasEstimate != null && !result.simulationError
  );

  const simulationFailed = liquidationResults.length - simulationPassed.length;

  const ranked = [...liquidationResults].sort((a, b) => {
    const aNet = Number.isFinite(a.netUsd) ? a.netUsd : -Infinity;
    const bNet = Number.isFinite(b.netUsd) ? b.netUsd : -Infinity;
    return bNet - aNet;
  });

  const best = ranked.find(result => Number.isFinite(result.netUsd)) || null;

  const candidates = ranked
    .filter((result) => !blockedBorrowers.has(result.borrower.toLowerCase()))
    .slice(0, 10)
    .map(result => {
      const account = accountDataByBorrower.get(result.borrower.toLowerCase());
      const baseUnitNumber = Number(unit);
      return {
        id: computeCandidateId(
          result.borrower,
          result.debt.asset,
          result.collateral.asset,
          result.repay
        ),
        borrower: result.borrower,
        collateral: result.collateral.symbol,
        collateralAsset: result.collateral.asset,
        debt: result.debt.symbol,
        debtAsset: result.debt.asset,
        // Numeric health factor for the adapter snapshot; the string
        // form is kept for TTY display.
        healthFactor: Number(formatUnits(result.healthFactor, 18)),
        healthFactorString: formatUnits(result.healthFactor, 18),
        debtUsd: account
          ? Number(account.totalDebtBase) / baseUnitNumber
          : null,
        collateralUsd: account
          ? Number(account.totalCollateralBase) / baseUnitNumber
          : null,
        repayAmount: result.repay.toString(),
        quoteAmountOut: result.quote.amountOut.toString(),
        minDebtOut: (
          result.quote.amountOut * (BPS - SLIPPAGE_BPS) / BPS
        ).toString(),
        flashPremium: result.premium.toString(),
        debtDecimals: result.debtDecimals,
        swapPath: result.quote.path,
        swapTokens: result.quote.tokens,
        swapFees: result.quote.fees,
        netUsd: Number.isFinite(result.netUsd) ? result.netUsd : null,
        grossUsd: Number.isFinite(result.grossUsd) ? result.grossUsd : null,
        gasUsd: Number.isFinite(result.gasUsd) ? result.gasUsd : null,
        gasEstimate: result.gasEstimate?.toString() || null,
        // Phase 8: gas ETH cost where computable — the monitor-stage
        // gas estimate priced at the cycle's live gas price. An
        // estimate (like the gas estimate itself), never a measured
        // execution cost; null when no estimate exists.
        gasEth: result.gasEstimate != null ? Number(result.gasEstimate) * Number(feePrice) / 1e18 : null,
        simulationPassed: result.gasEstimate != null && !result.simulationError,
        simulationError: result.simulationError || null,
        sourceBlock: rpcHead,
        updatedAt: new Date().toISOString()
      };
    });

  // Near-liquidation (watch) borrowers are included in the snapshot so
  // the dashboard can show them as a watchlist. They are NOT liquidation
  // candidates: simulationStatus "watch", no swap/quote, no profit.
  // debtUsd/collateralUsd fall back to 0 (never null) so a watch entry
  // can never fail the Worker's snapshot validation.
  const watchCandidates = results
    .filter((result) => result.type === "WATCH")
    .filter((result) => !blockedBorrowers.has(result.borrower.toLowerCase()))
    .map((result) => {
      const account = accountDataByBorrower.get(result.borrower.toLowerCase());
      const baseUnitNumber = Number(unit);
      const debt = result.debtPositions?.[0] ?? null;
      const collateral = result.collateralPositions?.[0] ?? null;
      return {
        id: result.borrower.toLowerCase(),
        borrower: result.borrower,
        collateral: collateral?.symbol ?? null,
        collateralAsset: collateral?.asset ?? null,
        debt: debt?.symbol ?? null,
        debtAsset: debt?.asset ?? null,
        healthFactor: Number(formatUnits(result.hf, 18)),
        healthFactorString: formatUnits(result.hf, 18),
        debtUsd: account ? Number(account.totalDebtBase) / baseUnitNumber : 0,
        collateralUsd: account ? Number(account.totalCollateralBase) / baseUnitNumber : 0,
        repayAmount: null,
        quoteAmountOut: null,
        minDebtOut: null,
        flashPremium: null,
        debtDecimals: null,
        swapPath: null,
        swapTokens: null,
        swapFees: null,
        netUsd: null,
        grossUsd: null,
        gasUsd: null,
        gasEstimate: null,
        simulationPassed: false,
        simulationStatus: "watch",
        simulationError: null,
        sourceBlock: rpcHead,
        updatedAt: new Date().toISOString()
      };
    });
  candidates.push(...watchCandidates);

  // --- DEX arbitrage discovery (Phase 2, parallel cycle) ------------
  // Read-only quoter calls across the verified venues. Failure
  // isolation: any error here is recorded on the snapshot
  // (arbStatus / arbError) and the Aave cycle completes and pushes
  // exactly as before. Disabled only by an explicit
  // DEX_ARBITRAGE_ENABLED=false. Discovery never prepares or
  // executes anything (those gates stay false). The whole pass is
  // bounded by ARB_DISCOVERY_TIMEOUT_MS (Phase 11): a slow venue
  // can never stall the cycle loop.
  let arbResult = { status: "not_run", candidates: [], evaluated: 0, rejected: 0, venuesChecked: 0, routesChecked: 0, errors: [] };
  if (process.env.DEX_ARBITRAGE_ENABLED !== "false") {
    try {
      const arbConfig = arbConfigFromEnv(process.env);
      arbConfig.maxPairsPerCycle = runtimeTuning.dexArbitrageMaxPairsPerCycle;
      arbResult = await withTimeout(
        discoverArbitrage({ provider, config: arbConfig }),
        ARB_DISCOVERY_TIMEOUT_MS,
        "arb_discovery"
      );
      if (Array.isArray(arbResult.candidates) && arbResult.candidates.length) {
        candidates.push(...arbResult.candidates);
      }
      console.log(
        `[ARB] status=${arbResult.status} evaluated=${arbResult.evaluated} ` +
        `candidates=${arbResult.candidates.length} rejected=${arbResult.rejected} ` +
        `venuesChecked=${arbResult.venuesChecked ?? 0} routesChecked=${arbResult.routesChecked ?? 0} ` +
        `ethPriceUsd=${arbResult.ethPriceUsd ?? "n/a"}`
      );
    } catch (error) {
      arbResult = { status: "error", candidates: [], evaluated: 0, rejected: 0, venuesChecked: 0, routesChecked: 0, errors: [String(error?.message || error).slice(0, 300)] };
      console.error("[ARB] Discovery failed (Aave cycle unaffected):", String(error?.message || error).slice(0, 200));
      try {
        await logDashboardEvent("arb_discovery_failed", {
          cycleId,
          message: String(error?.message || error).slice(0, 200)
        });
      } catch {}
    }
  } else {
    arbResult = { status: "disabled", candidates: [], evaluated: 0, rejected: 0, venuesChecked: 0, routesChecked: 0, errors: [] };
  }

  // --- Morpho Blue lending discovery (Phase 4/5, parallel cycle) ---
  // Read-only public Read API calls, ranked by scanner/morpho.mjs.
  // Failure isolation: any error here is recorded on the snapshot
  // (morphoStatus / morphoError) and the Aave + arb cycles complete
  // and push exactly as before. Disabled only by an explicit
  // MORPHO_ENABLED=false (kill-switch). Discovery never prepares or
  // executes anything (those gates stay false). The API is polled at
  // most once per morphoMarketRefreshMs; between polls the last
  // fetched opportunities are re-pushed (status "cached").
  // USD figures are reference-size estimates: the sustainable /
  // realized APY applied to the max-supply reference principal over
  // the holding period — estimates for ranking, never realized profit.
  let morphoResult = { status: "not_run", opportunities: [], marketsMonitored: 0, errors: [] };
  if (process.env.MORPHO_ENABLED !== "false") {
    const morphoConfig = morphoConfigFromEnv(process.env);
    morphoConfig.maxMarketsPerCycle = runtimeTuning.morphoMaxMarketsPerCycle;
    morphoConfig.refreshIntervalMs = runtimeTuning.morphoMarketRefreshMs;
    const morphoDue = !lastMorphoRunAt || (Date.now() - lastMorphoRunAt >= morphoConfig.refreshIntervalMs);
    if (morphoDue) {
      try {
        // Bounded by MORPHO_DISCOVERY_TIMEOUT_MS (Phase 11) on top
        // of the Read API client's own per-request timeout + retries.
        morphoResult = await withTimeout(
          runMorphoDiscovery(globalThis.fetch, morphoConfig),
          MORPHO_DISCOVERY_TIMEOUT_MS,
          "morpho_refresh"
        );
        lastMorphoRunAt = Date.now();
        lastMorphoResult = morphoResult;
        if (morphoResult.status === "ok") {
          lastMorphoOpportunities = Array.isArray(morphoResult.opportunities) ? morphoResult.opportunities : [];
        }
        console.log(
          `[MORPHO] status=${morphoResult.status} marketsMonitored=${morphoResult.marketsMonitored || 0} ` +
          `opportunities=${(morphoResult.opportunities || []).length}`
        );
      } catch (error) {
        morphoResult = { status: "error", opportunities: lastMorphoOpportunities, marketsMonitored: lastMorphoResult?.marketsMonitored || 0, errors: [String(error?.message || error).slice(0, 300)] };
        console.error("[MORPHO] Discovery failed (Aave cycle unaffected):", String(error?.message || error).slice(0, 200));
        try {
          await logDashboardEvent("morpho_discovery_failed", {
            cycleId,
            message: String(error?.message || error).slice(0, 200)
          });
        } catch {}
      }
    } else {
      morphoResult = { status: "cached", opportunities: lastMorphoOpportunities, marketsMonitored: lastMorphoResult?.marketsMonitored || 0, errors: [] };
    }
    const principalUsd = Number(morphoConfig.maxSupplyUsd || 10000);
    for (const opportunity of Array.isArray(morphoResult.opportunities) ? morphoResult.opportunities : []) {
      const days = Number(opportunity.holdingPeriodDays || 30);
      const yearFraction = days / 365;
      const grossUsd = Number.isFinite(Number(opportunity.sustainableSupplyApy))
        ? Number(opportunity.sustainableSupplyApy) * principalUsd * yearFraction : 0;
      const netUsd = Number.isFinite(Number(opportunity.estimatedRealizedYieldApy))
        ? Number(opportunity.estimatedRealizedYieldApy) * principalUsd * yearFraction : 0;
      candidates.push({
        ...opportunity,
        grossProfitUsd: grossUsd,
        netProfitUsd: netUsd,
        sourceBlock: rpcHead,
        updatedAt: new Date().toISOString()
      });
    }
  } else {
    morphoResult = { status: "disabled", opportunities: [], marketsMonitored: 0, errors: [] };
  }


  // Execution no longer happens here. The old private-key path
  // (EXECUTION_ENABLED / EXECUTION_DRY_RUN + maybeExecuteOne) is gone:
  // after the cycle completes, the snapshot is pushed to the Command
  // Center and — only when PREPARE_ENABLED=true — the top candidate
  // is prepared via buildProposal and pushed for Worker approval.
  // With PREPARE_ENABLED unset, execution stays DISABLED.
  await finishCycle({
    cycleId,
    block: rpcHead,
    indexedBlock: indexed.indexedBlock,
    totalBorrowers: indexed.totalBorrowers ?? indexed.users.length,
    totalDiscovered: indexed.totalDiscovered ?? indexed.users.length,
    borrowersLoaded: indexed.users.length,
    checked,
    near,
    pairs: liquidationResults.length,
    simPassed: simulationPassed.length,
    simFailed: simulationFailed,
    eModeSkipped,
    operatorEth: formatUnits(operatorBalance, 18),
    bestNetUsd: best ? best.netUsd : null,
    bestGrossUsd: best ? best.grossUsd : null,
    bestGasUsd: best ? best.gasUsd : null,
    arbStatus: arbResult.status,
    arbCandidates: Array.isArray(arbResult.candidates) ? arbResult.candidates.length : 0,
    arbEvaluated: arbResult.evaluated || 0,
    arbRejected: arbResult.rejected || 0,
    arbError: Array.isArray(arbResult.errors) && arbResult.errors.length ? arbResult.errors[0] : null,
    arbVenuesChecked: arbResult.venuesChecked ?? null,
    arbRoutesChecked: arbResult.routesChecked ?? null,
    morphoStatus: morphoResult.status,
    morphoCandidates: Array.isArray(morphoResult.opportunities) ? morphoResult.opportunities.length : 0,
    morphoMarketsMonitored: morphoResult.marketsMonitored || 0,
    morphoError: Array.isArray(morphoResult.errors) && morphoResult.errors.length ? morphoResult.errors[0] : null,
    candidates
  });

  // Strategy history (Phase 8): record this cycle's opportunities
  // (discovered -> evaluated where the monitor-stage estimate
  // passed) into the scanner's working history + JSONL lines.
  // Best-effort: a history failure never fails the scan cycle.
  try {
    const recorded = recordCycleHistory(strategyHistory, candidates, { cycleId, updatedAt: new Date().toISOString() });
    strategyHistory = recorded.list;
    for (const line of recorded.lines) {
      await logDashboardEvent("strategy_history", line);
    }
  } catch {}

  // Remember this cycle's debt per borrower for the next cycle's
  // "largest-debt-first" prioritization.
  for (const [borrower, account] of accountDataByBorrower) {
    lastDebtByBorrower.set(borrower, account.totalDebtBase);
  }

  // Persist fresh watch-band observations. Queue errors must not fail
  // an otherwise completed scan cycle.
  try {
    const priorityResult = await savePriorityChecks(priorityChecks, {
      removeAddresses: [...priorityRemovals]
    });

    console.log(
      `[PRIORITY] ${priorityResult.count} queued | ` +
      `${priorityChecks.length} refreshed | ` +
      `${priorityRemovals.size} removed`
    );
  } catch (error) {
    const message = String(error?.message || error).slice(0, 200);
    console.error("[PRIORITY] Queue update failed:", message);

    try {
      await logDashboardEvent("priority_store_failed", {
        cycleId,
        message
      });
    } catch {}
  }

  if (typeof indexed.commitBatch === "function") {
    await indexed.commitBatch();
  }

  // Push the completed cycle's snapshot (best-effort: a failed push
  // never fails the scan cycle).
  try {
    await pushSnapshot(getSnapshot());
  } catch (error) {
    console.error(
      "[ADAPTER] Snapshot push failed:",
      String(error?.message || error).slice(0, 200)
    );
    await logDashboardEvent("snapshot_push_failed", {
      cycleId,
      message: String(error?.message || error).slice(0, 200)
    });
  }

  // Optional preparation of the top candidate for Worker approval.
  if (process.env.PREPARE_ENABLED === "true") {
    await maybePrepareTopCandidate({ ranked, cycleId });
  }
}

// Poll the Worker for verified outcomes of still-open proposals and
// update the durable record (SUBMITTED + txHash, CONFIRMED/REVERTED +
// blockNumber/receiptStatus, UNKNOWN -> locked). Best-effort: the
// scanner keeps scanning even if the Command Center is unreachable.
async function syncOpenProposalOutcomes() {
  if (!process.env.COMMAND_CENTER_URL) return;

  let open = [];
  try {
    open = await getOpenProposals();
  } catch {
    return;
  }

  for (const proposal of open) {
    try {
      const outcome = await getProposalStatus(proposal.proposalId);
      // The Worker returns its own proposal status vocabulary; map it
      // onto the scanner record's statuses. Awaiting-approval states
      // (AWAITING_HUMAN_APPROVAL / BROWSER_WALLET_APPROVAL_REQUIRED /
      // AUTO_APPROVED) are still open — skip them. RECONCILED and
      // REJECTED are terminal on the Worker and unlock the borrower.
      const WORKER_STATUS_MAP = {
        TX_SUBMITTED: "SUBMITTED",
        VERIFIED_SUCCESS: "CONFIRMED",
        VERIFIED_FAILED: "REVERTED",
        RECONCILED: "RECONCILED",
        REJECTED: "REJECTED"
      };
      const status = WORKER_STATUS_MAP[String(outcome?.status || "").toUpperCase()] || null;
      if (!status) {
        continue;
      }
      const receipt = outcome.receipt && typeof outcome.receipt === "object" ? outcome.receipt : null;
      await updateProposalStatus(proposal.proposalId, status, {
        txHash: outcome.txHash ?? proposal.txHash ?? null,
        blockNumber: outcome.blockNumber ?? receipt?.blockNumber ?? null,
        receiptStatus: outcome.receiptStatus ?? receipt?.status ?? null
      });
    } catch {
      // Unreachable Worker or unknown proposal: leave the record as-is.
    }
  }
}

// Build + push a proposal for the top-ranked candidate, then act on
// the Worker's answer. Manual: the proposal stays PREPARED and waits
// for browser-wallet approval. Auto: an { status: "approved" } answer
// is verified field-for-field and only then signed locally (gated by
// AUTO_SIGNING_ENABLED) and submitted via submitTx.
async function maybePrepareTopCandidate({ ranked, cycleId }) {
  const top = ranked?.[0];
  if (!top) return;

  try {
    const proposal = await prepareProposal({
      candidate: top,
      provider,
      bestSwapQuote,
      cycleId
    });

    const response = await pushPrepare(proposal);

    if (response?.status === "approved" && response.transaction) {
      const txHash = await signAndBroadcastApprovedTx({
        approvedTx: response.transaction,
        preparedTx: proposal.transaction,
        proposalId: proposal.proposalId,
        provider
      });
      await submitTx(proposal.proposalId, txHash);
      await updateProposalStatus(proposal.proposalId, "SUBMITTED", {
        txHash
      });
      console.log("[AUTO] Broadcast approved tx:", txHash);
      await logDashboardEvent("auto_tx_submitted", {
        cycleId,
        proposalId: proposal.proposalId,
        txHash
      });
    } else if (response?.status === "auto_blocked") {
      console.log(
        `[PREPARE] Auto blocked (${response.reason || "unknown reason"}); ` +
          "proposal stays available for manual approval."
      );
    } else {
      console.log(
        `[PREPARE] Proposal ${proposal.proposalId} awaiting approval.`
      );
    }
  } catch (error) {
    const code = error?.code ? ` [${error.code}]` : "";
    const message = String(error?.message || error).slice(0, 300);
    console.error(`[PREPARE] Skipped${code}: ${message}`);
    await logDashboardEvent("prepare_failed", {
      cycleId,
      code: error?.code || null,
      message
    });
  }
}

// Claim a pending rerun-scan request (docs/SCANNER-ADAPTER.md §7) if
// one exists. Returns true when a request was claimed — the cycle that
// follows is the requested scan. Best-effort: any failure (old Worker
// without the endpoints, unreachable Worker, missing token) just
// returns false and the normal cycle runs on schedule.
// The poll/claim responses also carry the Manager's current runtime
// tuning; it is applied (clamped) for the cycle that follows.
async function claimPendingScanRequest() {
  const pending = await pollScanRequest();
  if (pending?.tuning) applyTuning(pending.tuning);
  if (!pending?.requested) return false;
  const claimed = await claimScanRequest();
  if (claimed?.tuning) applyTuning(claimed.tuning);
  if (!claimed?.requested) return false;
  await logDashboardEvent("scan_request_claimed", {
    requestedAt: claimed.requestedAt,
    message: `Rerun requested at ${claimed.requestedAt} — starting cycle now.`
  });
  return true;
}

// Auto-mode key claim (owner's design): while the scanner holds no
// local key, poll the Worker's single-use claim endpoint. On success
// the key is persisted to the runtime .env (OWNER_PRIVATE_KEY, 0600)
// and held in memory; the Worker's copy is deleted by the claim. On a
// revocation the local copy is dropped. Throttled to one attempt per
// 30s and best-effort: any failure just returns false and the next
// poll retries. The key is never logged.
let lastAutoKeyClaimAttempt = 0;
async function claimAutoKeyIfNeeded() {
  // Never retrieve an operator key unless local auto-signing has been explicitly enabled.
  // The production Cloudflare Container runs discovery-only by default.
  if (process.env.AUTO_SIGNING_ENABLED !== "true") return false;
  if (hasLocalKey()) return false;
  const now = Date.now();
  if (now - lastAutoKeyClaimAttempt < 30000) return false;
  lastAutoKeyClaimAttempt = now;
  const claim = await claimAutoKey();
  if (!claim) return false;
  if (claim.revoked === true) {
    dropLocalKey();
    await logDashboardEvent("auto_key_revoked", {
      message: "Operator removed the auto key; local copy dropped."
    });
    return false;
  }
  if (typeof claim.key === "string" && claim.key) {
    try {
      saveLocalKey(claim.key);
    } catch (error) {
      console.error("[ADAPTER] Auto key claim failed to persist:", String(error?.message || error).slice(0, 200));
      return false;
    }
    await logDashboardEvent("auto_key_claimed", {
      message: "Auto key claimed once from the Command Center and stored locally; the Worker's copy is deleted."
    });
    return true;
  }
  return false;
}

async function main() {
  // Optional loopback health endpoint for local checks (127.0.0.1
  // only). Started only when ADAPTER_PORT is set.
  if (process.env.ADAPTER_PORT) {
    startHealthServer({ getSnapshot });
  }

  // Optional strategy note for the workers' discussion (env hook;
  // the scanner agent sets a new note when it changes strategy and
  // clears it when the strategy reverts). Rides the next snapshot.
  setScannerNote(process.env.SCANNER_NOTE || null);

  // A request left pending from before startup is claimed up front;
  // the first cycle that follows is the requested scan.
  await claimPendingScanRequest();

  // Claim a handed-off auto key (if the operator entered one) before
  // the first cycle, so auto can fire from the first cycle on.
  await claimAutoKeyIfNeeded();

  let lastCycleFailed = false;
  do {
    // Single coordination point (Phase 11): a scan cycle never
    // starts on top of a live one. The watch loop is sequential,
    // so this normally always acquires — it exists so a second
    // trigger (or a crashed cycle) can never overlap a live cycle
    // and double-query every RPC/venue.
    if (!cycleCoordinator.acquire("scanCycle", SCANNER_JOBS.aave_scan.timeoutMs)) {
      console.log("[SCHEDULE] Skipping cycle: a scan cycle is already running.");
      await logDashboardEvent("cycle_skipped_overlapping", { message: "A scan cycle was already running; the new trigger was skipped." });
    } else {
      try {
        await scanCycle();
        lastCycleFailed = false;
      } catch (error) {
        lastCycleFailed = true;
        await failCycle(error);
      } finally {
        cycleCoordinator.release("scanCycle");
      }
    }

    if (WATCH_MODE) {
      // Cycle interval from the Manager's tuning; after a failed
      // cycle the retry/backoff interval applies instead.
      const waitMs = lastCycleFailed ? runtimeTuning.retryBackoffMs : runtimeTuning.cycleIntervalMs;
      await setDashboardStatus(
        "WAITING",
        `Next scan in ${Math.round(waitMs / 1000)} seconds`
      );
      // Poll for a rerun request during the wait; a claimed request
      // cuts the wait short so the requested cycle runs promptly.
      // The auto-key claim is polled here too (throttled to one
      // attempt per 30s) so a handed-off key is picked up promptly.
      for (let waited = 0; waited < waitMs; waited += 5000) {
        await new Promise(resolve => setTimeout(resolve, 5000));
        if (await claimPendingScanRequest()) break;
        await claimAutoKeyIfNeeded();
      }
    }
  } while (WATCH_MODE);
}

main().catch(async error => {
  await failCycle(error);
  process.exitCode = 1;
});
