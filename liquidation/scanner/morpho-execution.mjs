// Morpho Blue execution adapter (Phase 7) — scanner side.
//
// Scanner twin of src/domain/morpho-execution.js: the pure core
// (limits, validation, positions, reconciliation, pause, flashloan
// invariants, calldata encoding, proposal preparation) is mirrored
// verbatim here; only the keccak source differs (ethers, already a
// scanner dependency, instead of js-sha3) and this file adds the
// on-chain pieces the Worker cannot do: Morpho market/position reads,
// the quote-based loan-token USD price feed (Phase 2 venue quoters),
// and the exact eth_call simulation of a supply/withdraw call.
// If you change validation, limits, or encoding here, change it in
// src/domain/morpho-execution.js too and keep the cross-suite
// fixtures identical.
//
// Nothing here signs, sends, or broadcasts a transaction: the
// scanner builds unsigned proposals and simulates them with eth_call
// only. Actual execution goes through the Phase 5 Executor
// validation and the operator approval flow, exactly like the Aave
// path. The MORPHO_PREPARE_ENABLED / MORPHO_EXECUTION_ENABLED gates
// stay disabled (both default false).
import { Contract, keccak256, toUtf8Bytes } from "ethers";
// evaluateOpportunity / calculateNetProfit are used only inside
// function bodies (call time), never at module load, so importing
// them from ./morpho.mjs is safe even though morpho.mjs imports this
// module (factory wiring). The Morpho Blue address is NOT imported
// from there: reading it at module top level across the circular
// import would hit the TDZ. It is the same verified constant
// (docs/MORPHO.md); both test suites assert the two agree.
import {
  calculateNetProfit,
  evaluateOpportunity
} from "./morpho.mjs";
import { bestQuoteAcrossVenues, TOKENS } from "./venues.mjs";

// Verified Morpho Blue interface (Morpho docs, "Blue" reference:
// https://docs.morpho.org/developers/contracts/blue/):
//   supply(MarketParams, assets, shares, onBehalf, bytes)
//   withdraw(MarketParams, assets, shares, onBehalf, receiver)
//   market(bytes32) / position(bytes32, address)
//   idToMarketParams(bytes32) / flashLoan(address, uint256, bytes)
// Bundler3 is DEPRECATED — never used (docs/MORPHO.md).

export const STRATEGY_ID = "morpho_lending";
export const CHAIN_ID = 8453;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// --- Verified contract addresses (docs/MORPHO.md) ---
// Morpho Blue singleton on Base (8453). Same value as
// MORPHO_ADDRESSES.morphoBlue in morpho.js / morpho.mjs; see the
// import note above for why it is written out here.
export const MORPHO_BLUE_ADDRESS = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";

// --- Canonical Morpho Blue function signatures (verified, see header) ---
export const MORPHO_SUPPLY_SIGNATURE =
  "supply((address,address,address,address,uint256),uint256,uint256,address,bytes)";
export const MORPHO_WITHDRAW_SIGNATURE =
  "withdraw((address,address,address,address,uint256),uint256,uint256,address,address)";
export const MORPHO_MARKET_SIGNATURE = "market(bytes32)";
export const MORPHO_POSITION_SIGNATURE = "position(bytes32,address)";
export const MORPHO_ID_TO_MARKET_PARAMS_SIGNATURE = "idToMarketParams(bytes32)";
export const MORPHO_FLASH_LOAN_SIGNATURE = "flashLoan(address,uint256,bytes)";

function selectorOf(signature) {
  return keccak256(toUtf8Bytes(signature)).slice(0, 10);
}
export const MORPHO_SUPPLY_SELECTOR = selectorOf(MORPHO_SUPPLY_SIGNATURE);
export const MORPHO_WITHDRAW_SELECTOR = selectorOf(MORPHO_WITHDRAW_SIGNATURE);
export const MORPHO_MARKET_SELECTOR = selectorOf(MORPHO_MARKET_SIGNATURE);
export const MORPHO_POSITION_SELECTOR = selectorOf(MORPHO_POSITION_SIGNATURE);
export const MORPHO_FLASH_LOAN_SELECTOR = selectorOf(MORPHO_FLASH_LOAN_SIGNATURE);
export const MORPHO_EXECUTION_SELECTORS = Object.freeze([
  MORPHO_SUPPLY_SELECTOR,
  MORPHO_WITHDRAW_SELECTOR
]);

// --- Tokens with verified decimals (docs/DEX-VENUES.md) ---
// Only these loan tokens can be priced by the quote-based feed: the
// feed needs the token's decimals to convert a spot quote into a USD
// price, and a decimal count taken from memory is not a verification.
// Any other loan token returns no price and its supply is refused
// (price_unavailable). USDC / USDbC are the USD numeraire: price 1.
export const KNOWN_TOKEN_DECIMALS = Object.freeze({
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": 6, // USDC (native)
  "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca": 6, // USDbC (bridged)
  "0x4200000000000000000000000000000000000006": 18 // WETH
});
export const USD_NUMERAIRE_TOKENS = Object.freeze([
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca"
]);

// --- Hard limits (deterministic; enforced here + in Executor validation) ---
// Defaults are conservative and documented in docs/PHASE-7.md.
// maxCapitalPerMarketUsd mirrors STRATEGY_RISK_POLICIES.morpho_lending
// .maxSupplyUsd (10000); minRetainedWalletFundsEth mirrors
// minRetainedEth (0.00015); maxSingleFeeEth / maxAggregateFeeEth
// mirror the repo-wide fee caps. approvedAssets and the market
// allowlist both default EMPTY: nothing can execute until the
// operator explicitly approves assets and allowlists a market.
export const DEFAULT_MORPHO_EXECUTION_LIMITS = Object.freeze({
  maxTotalCapitalUsd: 50000,
  maxCapitalPerMarketUsd: 10000,
  maxOperationalExposureUsd: 50000,
  approvedAssets: Object.freeze([]),
  maxTxGasUnits: 500000,
  maxSingleFeeEth: 0.00008,
  maxAggregateFeeEth: 0.00012,
  minRetainedWalletFundsEth: 0.00015,
  minExpectedNetYieldBps: 50,
  maxUtilization: 0.95,
  minRateStability: 0.5,
  maxLltv: 0.98,
  priceMaxAgeMs: 300000,
  reconciliationToleranceBps: 100
});

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}
function isMarketId(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}
function isAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}
function toBigIntOrNull(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    try { return BigInt(value); } catch { return null; }
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return null;
}

/**
 * Validate/normalize execution-limit overrides. Unknown keys are
 * dropped; approved assets must be addresses; numeric bounds are
 * clamped. Never throws. `config` is an optional Morpho config
 * object (createMorphoConfig) whose execution keys are used as the
 * base before `overrides` are applied.
 */
export function createMorphoExecutionLimits(overrides = {}, config = {}) {
  const base = { ...DEFAULT_MORPHO_EXECUTION_LIMITS, approvedAssets: [] };
  const source = (config && typeof config === "object") ? config : {};
  if (Number.isFinite(Number(source.maxTotalCapitalUsd))) base.maxTotalCapitalUsd = Number(source.maxTotalCapitalUsd);
  if (Number.isFinite(Number(source.maxCapitalPerMarketUsd))) base.maxCapitalPerMarketUsd = Number(source.maxCapitalPerMarketUsd);
  if (Number.isFinite(Number(source.maxOperationalExposureUsd))) base.maxOperationalExposureUsd = Number(source.maxOperationalExposureUsd);
  if (Array.isArray(source.approvedAssets)) base.approvedAssets = source.approvedAssets.filter(isAddress).map((a) => a.toLowerCase());
  if (Number.isFinite(Number(source.maxTxGasUnits))) base.maxTxGasUnits = Number(source.maxTxGasUnits);
  const over = (overrides && typeof overrides === "object") ? overrides : {};
  if (Array.isArray(over.approvedAssets)) {
    base.approvedAssets = [...new Set(over.approvedAssets.filter(isAddress).map((a) => a.toLowerCase()))];
  }
  base.maxTotalCapitalUsd = clampNumber(over.maxTotalCapitalUsd, 0, 1000000000, base.maxTotalCapitalUsd);
  base.maxCapitalPerMarketUsd = clampNumber(over.maxCapitalPerMarketUsd, 0, 1000000000, base.maxCapitalPerMarketUsd);
  base.maxOperationalExposureUsd = clampNumber(over.maxOperationalExposureUsd, 0, 1000000000, base.maxOperationalExposureUsd);
  base.maxTxGasUnits = clampNumber(over.maxTxGasUnits, 50000, 2000000, base.maxTxGasUnits);
  base.maxSingleFeeEth = clampNumber(over.maxSingleFeeEth, 0, 1, base.maxSingleFeeEth);
  base.maxAggregateFeeEth = clampNumber(over.maxAggregateFeeEth, 0, 1, base.maxAggregateFeeEth);
  base.minRetainedWalletFundsEth = clampNumber(over.minRetainedWalletFundsEth, 0, 1, base.minRetainedWalletFundsEth);
  base.minExpectedNetYieldBps = clampNumber(over.minExpectedNetYieldBps, 0, 10000, base.minExpectedNetYieldBps);
  base.maxUtilization = clampNumber(over.maxUtilization, 0.5, 1, base.maxUtilization);
  base.minRateStability = clampNumber(over.minRateStability, 0, 1, base.minRateStability);
  base.maxLltv = clampNumber(over.maxLltv, 0, 1, base.maxLltv);
  base.priceMaxAgeMs = clampNumber(over.priceMaxAgeMs, 1000, 3600000, base.priceMaxAgeMs);
  base.reconciliationToleranceBps = clampNumber(over.reconciliationToleranceBps, 0, 10000, base.reconciliationToleranceBps);
  return Object.freeze({ ...base, approvedAssets: Object.freeze(base.approvedAssets) });
}

// --- Minimal ABI encoding (no ethers dependency in the Worker) ---
// Only what the Morpho calls need: addresses, uint256, bytes32,
// the 5-field MarketParams tuple, and dynamic bytes. Every word is
// 32 bytes big-endian. The scanner twin duplicates these helpers
// verbatim; scanner/test/morpho-execution.test.js cross-checks the
// output against ethers' Interface encoding byte for byte.

function hexToBytes(hex) {
  const clean = String(hex || "").startsWith("0x") ? String(hex).slice(2) : String(hex || "");
  if (clean.length % 2 !== 0) throw new Error("hex string has odd length");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function bytesToHex(bytes) {
  return `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
function wordFromBigInt(value) {
  const n = BigInt(value);
  if (n < 0n) throw new Error("negative word value");
  const out = new Uint8Array(32);
  let remaining = n;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  if (remaining !== 0n) throw new Error("word value overflows 256 bits");
  return out;
}
function wordFromAddress(address) {
  if (!isAddress(address)) throw new Error(`invalid address: ${address}`);
  const out = new Uint8Array(32);
  out.set(hexToBytes(address), 12);
  return out;
}
function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
function padToWord(bytes) {
  const padded = Math.ceil(bytes.length / 32) * 32;
  const out = new Uint8Array(padded);
  out.set(bytes, 0);
  return out;
}

/** MarketParams tuple for a normalized market record (or opportunity). */
export function marketParamsForMarket(market) {
  if (!market || typeof market !== "object") return null;
  if (!isAddress(market.loanToken) || !isAddress(market.collateralToken)) return null;
  if (!isAddress(market.oracleAddress) || !isAddress(market.irmAddress)) return null;
  const lltv = toBigIntOrNull(market.lltvWad ?? market.lltv);
  if (lltv === null && typeof market.lltv === "number" && Number.isFinite(market.lltv)) {
    // lltv as a float (e.g. 0.86) — convert to wad with rounding.
    return {
      loanToken: String(market.loanToken).toLowerCase(),
      collateralToken: String(market.collateralToken).toLowerCase(),
      oracle: String(market.oracleAddress).toLowerCase(),
      irm: String(market.irmAddress).toLowerCase(),
      lltv: String(Math.round(market.lltv * 1e18))
    };
  }
  if (lltv === null) return null;
  return {
    loanToken: String(market.loanToken).toLowerCase(),
    collateralToken: String(market.collateralToken).toLowerCase(),
    oracle: String(market.oracleAddress).toLowerCase(),
    irm: String(market.irmAddress).toLowerCase(),
    lltv: lltv.toString()
  };
}

/**
 * marketId = keccak256(abi.encode(loanToken, collateralToken, oracle,
 * irm, lltv)). Ground truth: the cbBTC/USDC market params hash to
 * 0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836
 * (Morpho docs) — asserted in both test suites.
 */
export function marketIdForParams(params) {
  if (!params || !isAddress(params.loanToken) || !isAddress(params.collateralToken)
    || !isAddress(params.oracle) || !isAddress(params.irm)) return null;
  const lltv = toBigIntOrNull(params.lltv);
  if (lltv === null) return null;
  const encoded = concatBytes([
    wordFromAddress(params.loanToken),
    wordFromAddress(params.collateralToken),
    wordFromAddress(params.oracle),
    wordFromAddress(params.irm),
    wordFromBigInt(lltv)
  ]);
  return keccak256(encoded);
}

function encodeMarketParamsWords(params) {
  return [
    wordFromAddress(params.loanToken),
    wordFromAddress(params.collateralToken),
    wordFromAddress(params.oracle),
    wordFromAddress(params.irm),
    wordFromBigInt(params.lltv)
  ];
}

/**
 * supply((address,address,address,address,uint256),uint256,uint256,
 * address,bytes). `data` is empty ("0x") for a direct supply: no
 * onMorphoSupply callback is needed. Returns 0x-prefixed calldata.
 */
export function encodeMorphoSupplyCalldata(params, assets, shares, onBehalf, data = "0x") {
  const assetsBig = toBigIntOrNull(assets);
  const sharesBig = toBigIntOrNull(shares);
  if (assetsBig === null || sharesBig === null) throw new Error("supply assets/shares must be non-negative integers");
  if (!isAddress(onBehalf)) throw new Error("supply onBehalf must be an address");
  const dataBytes = hexToBytes(data);
  // Head is 9 words (288 bytes): 5 tuple words + assets + shares +
  // onBehalf + bytes offset. The bytes tail starts right after it.
  const head = concatBytes([
    ...encodeMarketParamsWords(params),
    wordFromBigInt(assetsBig),
    wordFromBigInt(sharesBig),
    wordFromAddress(onBehalf),
    wordFromBigInt(288)
  ]);
  const tail = concatBytes([wordFromBigInt(dataBytes.length), padToWord(dataBytes)]);
  return bytesToHex(concatBytes([hexToBytes(MORPHO_SUPPLY_SELECTOR), head, tail]));
}

/**
 * withdraw((address,address,address,address,uint256),uint256,uint256,
 * address,address). All-static: 9 words, no tail.
 */
export function encodeMorphoWithdrawCalldata(params, assets, shares, onBehalf, receiver) {
  const assetsBig = toBigIntOrNull(assets);
  const sharesBig = toBigIntOrNull(shares);
  if (assetsBig === null || sharesBig === null) throw new Error("withdraw assets/shares must be non-negative integers");
  if (!isAddress(onBehalf) || !isAddress(receiver)) throw new Error("withdraw onBehalf/receiver must be addresses");
  const body = concatBytes([
    ...encodeMarketParamsWords(params),
    wordFromBigInt(assetsBig),
    wordFromBigInt(sharesBig),
    wordFromAddress(onBehalf),
    wordFromAddress(receiver)
  ]);
  return bytesToHex(concatBytes([hexToBytes(MORPHO_WITHDRAW_SELECTOR), body]));
}

export function encodeMorphoMarketCall(marketId) {
  if (!isMarketId(marketId)) throw new Error("market call needs a 32-byte market id");
  return bytesToHex(concatBytes([hexToBytes(MORPHO_MARKET_SELECTOR), hexToBytes(marketId)]));
}

export function encodeMorphoPositionCall(marketId, user) {
  if (!isMarketId(marketId)) throw new Error("position call needs a 32-byte market id");
  if (!isAddress(user)) throw new Error("position call needs a user address");
  return bytesToHex(concatBytes([
    hexToBytes(MORPHO_POSITION_SELECTOR),
    hexToBytes(marketId),
    wordFromAddress(user)
  ]));
}

function decodeWords(hex, count) {
  const bytes = hexToBytes(hex);
  if (bytes.length < count * 32) throw new Error("return data too short");
  const words = [];
  for (let i = 0; i < count; i++) {
    let n = 0n;
    for (let j = 0; j < 32; j++) n = (n << 8n) | BigInt(bytes[i * 32 + j]);
    words.push(n);
  }
  return words;
}

/** market(bytes32) -> 6 x uint128. Returns null on bad input. */
export function decodeMorphoMarketResult(hex) {
  try {
    const [supplyAssets, supplyShares, borrowAssets, borrowShares, lastUpdate, fee] = decodeWords(hex, 6);
    return {
      totalSupplyAssets: supplyAssets.toString(),
      totalSupplyShares: supplyShares.toString(),
      totalBorrowAssets: borrowAssets.toString(),
      totalBorrowShares: borrowShares.toString(),
      lastUpdate: lastUpdate.toString(),
      fee: fee.toString()
    };
  } catch {
    return null;
  }
}

/** position(bytes32, address) -> (supplyShares, borrowShares, collateral). */
export function decodeMorphoPositionResult(hex) {
  try {
    const [supplyShares, borrowShares, collateral] = decodeWords(hex, 3);
    return {
      supplyShares: supplyShares.toString(),
      borrowShares: borrowShares.toString(),
      collateral: collateral.toString()
    };
  } catch {
    return null;
  }
}

/** Unsigned supply transaction to the Morpho Blue singleton. value is always 0. */
export function buildSupplyTransaction({ market, assets, onBehalf, gasLimit, maxFeePerGas, maxPriorityFeePerGas }) {
  const params = marketParamsForMarket(market);
  if (!params) throw new Error("cannot build a supply transaction without valid market params");
  return {
    to: MORPHO_BLUE_ADDRESS.toLowerCase(),
    data: encodeMorphoSupplyCalldata(params, assets, "0", onBehalf),
    value: "0",
    gasLimit: String(gasLimit),
    maxFeePerGas: String(maxFeePerGas),
    maxPriorityFeePerGas: String(maxPriorityFeePerGas),
    chainId: CHAIN_ID,
    function: "supply",
    marketParams: params
  };
}

/** Unsigned withdraw transaction to the Morpho Blue singleton. value is always 0. */
export function buildWithdrawTransaction({ market, assets, shares, onBehalf, receiver, gasLimit, maxFeePerGas, maxPriorityFeePerGas }) {
  const params = marketParamsForMarket(market);
  if (!params) throw new Error("cannot build a withdraw transaction without valid market params");
  return {
    to: MORPHO_BLUE_ADDRESS.toLowerCase(),
    data: encodeMorphoWithdrawCalldata(params, assets, shares, onBehalf, receiver),
    value: "0",
    gasLimit: String(gasLimit),
    maxFeePerGas: String(maxFeePerGas),
    maxPriorityFeePerGas: String(maxPriorityFeePerGas),
    chainId: CHAIN_ID,
    function: "withdraw",
    marketParams: params
  };
}

// --- Quote-based USD price feed ---
//
// A loan token's USD price comes from a token -> USDC spot quote on
// the Phase 2 venue quoters (scanner/morpho-execution.mjs
// fetchLoanTokenPriceUsd). This function only EVALUATES a quote
// record — it never fetches. A quote is a quote-based estimate, not
// a market price: it is a single-direction spot quote at one block,
// so it carries its venue, block, and timestamp, and it goes stale
// after priceMaxAgeMs (default 5 minutes). If there is no liquid
// quote route, the price is null and the supply is refused — the
// USD limits cannot be enforced, so no price is guessed.

/**
 * Evaluate one token -> USDC spot quote into a USD price.
 * `quote` (from the scanner price feed) is:
 *   { token, probeAmountAssets, probeAmountUsdMinor, quotedAt,
 *     quoteBlock, venueId } — probeAmountUsdMinor is the USDC output
 *   in USDC smallest units (6 decimals). `nowMs` defaults to now.
 * USDC/USDbC are the numeraire (price exactly 1) and need no quote.
 * Returns { priceUsd, basis, enforceable, venueId, quotedAt,
 * quoteBlock, reason } — priceUsd null when not enforceable.
 */
export function evaluateTokenPrice(quote, { nowMs = Date.now(), priceMaxAgeMs = DEFAULT_MORPHO_EXECUTION_LIMITS.priceMaxAgeMs } = {}) {
  const token = String(quote?.token || "").toLowerCase();
  if (!isAddress(token)) {
    return { priceUsd: null, enforceable: false, reason: "price_token_invalid", basis: "quote-based estimate: token->USDC spot quote" };
  }
  if (USD_NUMERAIRE_TOKENS.includes(token)) {
    return { priceUsd: 1, enforceable: true, reason: null, basis: "usdc_numeraire_1_to_1", venueId: null, quotedAt: nowMs, quoteBlock: quote?.quoteBlock ?? null };
  }
  if (!quote || typeof quote !== "object") {
    return { priceUsd: null, enforceable: false, reason: "no_liquid_quote_route", basis: "quote-based estimate: token->USDC spot quote" };
  }
  const decimals = KNOWN_TOKEN_DECIMALS[token];
  if (decimals === undefined) {
    return { priceUsd: null, enforceable: false, reason: "token_decimals_unknown", basis: "quote-based estimate: token->USDC spot quote" };
  }
  const probeIn = toBigIntOrNull(quote.probeAmountAssets);
  const probeOutMinor = toBigIntOrNull(quote.probeAmountUsdMinor);
  if (probeIn === null || probeIn <= 0n || probeOutMinor === null || probeOutMinor <= 0n) {
    return { priceUsd: null, enforceable: false, reason: "no_liquid_quote_route", basis: "quote-based estimate: token->USDC spot quote" };
  }
  const quotedAt = Number(quote.quotedAt);
  if (!Number.isFinite(quotedAt)) {
    return { priceUsd: null, enforceable: false, reason: "price_quote_missing_timestamp", basis: "quote-based estimate: token->USDC spot quote" };
  }
  if (nowMs - quotedAt > priceMaxAgeMs) {
    return { priceUsd: null, enforceable: false, reason: "price_stale", basis: "quote-based estimate: token->USDC spot quote", quotedAt, quoteBlock: quote.quoteBlock ?? null };
  }
  if (quotedAt > nowMs + 60000) {
    return { priceUsd: null, enforceable: false, reason: "price_quote_from_future", basis: "quote-based estimate: token->USDC spot quote" };
  }
  const probeTokens = Number(probeIn) / 10 ** decimals;
  const probeUsd = Number(probeOutMinor) / 1e6;
  const priceUsd = probeUsd / probeTokens;
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
    return { priceUsd: null, enforceable: false, reason: "no_liquid_quote_route", basis: "quote-based estimate: token->USDC spot quote" };
  }
  return {
    priceUsd,
    enforceable: true,
    reason: null,
    basis: "quote-based estimate: token->USDC spot quote",
    venueId: quote.venueId ?? null,
    quotedAt,
    quoteBlock: quote.quoteBlock ?? null
  };
}

/** Convert a smallest-unit amount to USD with a price result. Null when unpriceable. */
export function amountToUsd(amountAssets, token, priceResult) {
  const amount = toBigIntOrNull(amountAssets);
  const decimals = KNOWN_TOKEN_DECIMALS[String(token || "").toLowerCase()];
  if (amount === null || decimals === undefined) return null;
  if (!priceResult || !Number.isFinite(priceResult.priceUsd)) return null;
  return (Number(amount) / 10 ** decimals) * priceResult.priceUsd;
}

// --- Supply entry validation (the full check set) ---
//
// Every check is deterministic and recorded in `checks`; a high APY
// is only one input among many. `input` carries pre-fetched state —
// this function never fetches, signs, or sends anything:
//   market (normalized record, required), evaluation (optional;
//     computed via evaluateOpportunity when absent), amountAssets
//     (string, smallest units), price (evaluateTokenPrice result or
//     null), wallet { loanTokenBalanceAssets, ethBalanceEth,
//     allowanceAssets }, gas { gasUnits, gasPriceGwei, ethPriceUsd,
//     l1FeeEth }, onChainMarket { exists, marketId,
//     totalSupplyAssets, totalSupplyShares, totalBorrowAssets,
//     totalBorrowShares } (null = not verified), oracleVerified
//     (boolean: the oracle address has code on-chain), positions
//     { perMarketPrincipalUsd, totalPrincipalUsd, pendingUsd },
//     paused, limits, config (Morpho config: marketAllowlist,
//     minScore, minNetYieldBps), nowMs.

export function validateSupplyEntry(input = {}) {
  const limits = createMorphoExecutionLimits(input.limits || {}, input.config || {});
  const config = input.config || {};
  const allowlist = Array.isArray(config.marketAllowlist)
    ? config.marketAllowlist.map((id) => String(id).toLowerCase())
    : [];
  const nowMs = Number(input.nowMs ?? Date.now());
  const reasons = [];
  const checks = {};
  const check = (name, passed, detail = null) => {
    checks[name] = { passed, ...(detail !== null ? { detail } : {}) };
    return passed;
  };

  const market = input.market && typeof input.market === "object" ? input.market : null;
  if (input.paused === true) {
    reasons.push("execution_paused");
    check("paused", false);
  } else {
    check("paused", true);
  }
  if (!market) {
    reasons.push("market_missing");
    check("market_present", false);
    return { eligible: false, reasons, checks, limits, amountUsd: null, estimatedNetYieldApy: null, marketParams: null };
  }
  check("market_present", true);
  const marketId = String(market.marketId || "").toLowerCase();

  // --- Allowlist (entry only; never gates a withdrawal) ---
  // Open mode (MORPHO_ALLOW_ANY_MARKET, explicit operator opt-in)
  // replaces the allowlist with the risk checks below — it does not
  // remove them. The allowlist review used to be the human check on
  // oracle/IRM/LLTV; in open mode the adapter enforces those
  // deterministically instead (oracle present + verified, known-good
  // IRM via the evaluation, LLTV ≤ max, liquidity, approved assets).
  // Approved loan/collateral tokens are still required in both
  // modes — open mode opens markets, never assets. Mirror of
  // src/domain/morpho-execution.js — keep in sync.
  const allowAnyMarket = config.allowAnyMarket === true
    || String(config.allowAnyMarket || "").toLowerCase() === "true";
  if (allowAnyMarket) {
    check("market_allowlisted", true, "open_mode_any_market");
  } else if (allowlist.length === 0) {
    reasons.push("allowlist_empty");
    check("market_allowlisted", false, "allowlist_empty");
  } else if (!allowlist.includes(marketId)) {
    reasons.push("market_not_allowlisted");
    check("market_allowlisted", false, marketId);
  } else {
    check("market_allowlisted", true, marketId);
  }

  // --- Oracle + LLTV + approved assets ---
  if (!market.oracleAddress || market.oracleAddress === ZERO_ADDRESS) {
    reasons.push("oracle_missing");
    check("oracle_present", false);
  } else {
    check("oracle_present", true, market.oracleAddress);
  }
  if (input.oracleVerified !== true) {
    reasons.push("oracle_not_verified");
    check("oracle_verified", false);
  } else {
    check("oracle_verified", true);
  }
  if (!Number.isFinite(Number(market.lltv)) || Number(market.lltv) > limits.maxLltv) {
    reasons.push("lltv_above_max");
    check("lltv_within_limits", false, market.lltv);
  } else {
    check("lltv_within_limits", true, market.lltv);
  }
  const loanToken = String(market.loanToken || "").toLowerCase();
  const collateralToken = String(market.collateralToken || "").toLowerCase();
  if (!limits.approvedAssets.includes(loanToken)) {
    reasons.push("loan_token_not_approved");
    check("loan_token_approved", false, loanToken);
  } else {
    check("loan_token_approved", true, loanToken);
  }
  if (!limits.approvedAssets.includes(collateralToken)) {
    reasons.push("collateral_token_not_approved");
    check("collateral_token_approved", false, collateralToken);
  } else {
    check("collateral_token_approved", true, collateralToken);
  }

  // --- On-chain market validation (before any supply) ---
  const params = marketParamsForMarket(market);
  const onChain = input.onChainMarket && typeof input.onChainMarket === "object" ? input.onChainMarket : null;
  if (!onChain) {
    reasons.push("onchain_market_unverified");
    check("market_exists_onchain", false);
  } else if (onChain.exists !== true) {
    reasons.push("market_not_found_onchain");
    check("market_exists_onchain", false, onChain.exists);
  } else if (params && marketIdForParams(params) !== marketId) {
    reasons.push("market_params_mismatch");
    check("market_params_match", false, marketIdForParams(params));
  } else {
    check("market_exists_onchain", true, onChain.marketId || marketId);
    check("market_params_match", true, marketId);
  }

  // --- Amount, liquidity, utilization, withdrawal conditions ---
  const amount = toBigIntOrNull(input.amountAssets);
  if (amount === null || amount <= 0n) {
    reasons.push("amount_not_positive");
    check("amount_positive", false);
    return { eligible: false, reasons, checks, limits, amountUsd: null, estimatedNetYieldApy: null, marketParams: params };
  }
  check("amount_positive", true, amount.toString());
  const totalSupply = onChain?.totalSupplyAssets != null
    ? toBigIntOrNull(onChain.totalSupplyAssets)
    : toBigIntOrNull(market.totalSupplyAssets);
  const totalBorrow = onChain?.totalBorrowAssets != null
    ? toBigIntOrNull(onChain.totalBorrowAssets)
    : toBigIntOrNull(market.totalBorrowAssets);
  const available = (totalSupply !== null && totalBorrow !== null && totalSupply >= totalBorrow)
    ? totalSupply - totalBorrow
    : toBigIntOrNull(market.availableLiquidityAssets);
  if (available === null) {
    reasons.push("liquidity_unknown");
    check("sufficient_liquidity", false);
  } else if (amount > available) {
    reasons.push("insufficient_available_liquidity");
    check("sufficient_liquidity", false, { available: available.toString(), amount: amount.toString() });
  } else {
    check("sufficient_liquidity", true, { available: available.toString(), amount: amount.toString() });
  }
  const utilization = Number(market.utilization);
  if (Number.isFinite(utilization) && utilization >= limits.maxUtilization) {
    reasons.push("utilization_too_high");
    check("utilization_within_limits", false, utilization);
  } else {
    check("utilization_within_limits", true, utilization);
  }
  // Withdrawal conditions: the supply must leave the market
  // withdrawable — the amount itself must be covered by available
  // liquidity (checked above) and current utilization must leave
  // exit room (checked above). (Supplying only lowers utilization,
  // so there is no separate post-supply utilization check: it could
  // never fail and would pretend to guard something it does not.)
  check("withdrawal_conditions", !reasons.includes("insufficient_available_liquidity") && !reasons.includes("utilization_too_high"));

  // --- Rate stability + evaluation (APY alone never qualifies) ---
  if (!Number.isFinite(Number(market.rateStability)) || Number(market.rateStability) < limits.minRateStability) {
    reasons.push("rate_unstable");
    check("rate_stable", false, market.rateStability);
  } else {
    check("rate_stable", true, market.rateStability);
  }
  const evaluation = input.evaluation && typeof input.evaluation === "object"
    ? input.evaluation
    : evaluateOpportunity(market, input.evaluationInputs || {}, config);
  if (evaluation.eligible !== true) {
    reasons.push("evaluation_not_eligible");
    check("evaluation_eligible", false, evaluation.reasons || []);
    for (const reason of evaluation.reasons || []) {
      if (!reasons.includes(reason)) reasons.push(reason);
    }
  } else {
    check("evaluation_eligible", true, evaluation.reasons || []);
  }

  // --- Price + USD limits ---
  const price = input.price && typeof input.price === "object" ? input.price : null;
  let amountUsd = null;
  if (!price || !price.enforceable || !Number.isFinite(price.priceUsd)) {
    reasons.push(price?.reason === "price_stale" ? "price_stale" : "price_unavailable");
    check("price_enforceable", false, price?.reason || "no_liquid_quote_route");
  } else {
    check("price_enforceable", true, { priceUsd: price.priceUsd, basis: price.basis, venueId: price.venueId });
    amountUsd = amountToUsd(input.amountAssets, loanToken, price);
    if (amountUsd === null || !Number.isFinite(amountUsd) || amountUsd <= 0) {
      reasons.push("price_unavailable");
      check("amount_usd_computed", false);
    } else {
      check("amount_usd_computed", true, amountUsd);
    }
  }
  const positions = input.positions && typeof input.positions === "object" ? input.positions : {};
  // perMarketPrincipalUsd may be a per-market map (from
  // positionTotals) or a plain number for this market.
  const perMarketPrincipalUsd = positions.perMarketPrincipalUsd !== null
    && typeof positions.perMarketPrincipalUsd === "object"
    ? Number(positions.perMarketPrincipalUsd[marketId] ?? 0)
    : Number(positions.perMarketPrincipalUsd ?? 0);
  const totalPrincipalUsd = Number(positions.totalPrincipalUsd ?? 0);
  const pendingUsd = Number(positions.pendingUsd ?? 0);
  if (amountUsd !== null) {
    if (amountUsd > limits.maxCapitalPerMarketUsd) {
      reasons.push("supply_above_per_market_cap");
      check("per_market_cap", false, { amountUsd, cap: limits.maxCapitalPerMarketUsd });
    } else if (perMarketPrincipalUsd + amountUsd > limits.maxCapitalPerMarketUsd) {
      reasons.push("per_market_cap_would_be_exceeded");
      check("per_market_cap", false, { perMarketPrincipalUsd, amountUsd, cap: limits.maxCapitalPerMarketUsd });
    } else {
      check("per_market_cap", true, { perMarketPrincipalUsd, amountUsd, cap: limits.maxCapitalPerMarketUsd });
    }
    if (totalPrincipalUsd + amountUsd > limits.maxTotalCapitalUsd) {
      reasons.push("supply_above_total_cap");
      check("total_cap", false, { totalPrincipalUsd, amountUsd, cap: limits.maxTotalCapitalUsd });
    } else {
      check("total_cap", true, { totalPrincipalUsd, amountUsd, cap: limits.maxTotalCapitalUsd });
    }
    if (totalPrincipalUsd + pendingUsd + amountUsd > limits.maxOperationalExposureUsd) {
      reasons.push("exposure_above_max");
      check("operational_exposure", false, { totalPrincipalUsd, pendingUsd, amountUsd, cap: limits.maxOperationalExposureUsd });
    } else {
      check("operational_exposure", true, { totalPrincipalUsd, pendingUsd, amountUsd, cap: limits.maxOperationalExposureUsd });
    }
  }

  // --- Net yield (after costs) ---
  const net = calculateNetProfit(market, {
    plannedSupply: amountUsd,
    principalUnit: "USD",
    gasPriceGwei: input.gas?.gasPriceGwei,
    ethPriceUsd: input.gas?.ethPriceUsd,
    holdingPeriodDays: input.holdingPeriodDays
  }, config);
  const netYieldApy = net.estimatedRealizedYieldApy;
  const minNetYield = limits.minExpectedNetYieldBps / 10000;
  if (netYieldApy === null || netYieldApy === undefined) {
    reasons.push("net_yield_unknown");
    check("net_yield_above_minimum", false, null);
  } else if (netYieldApy < minNetYield) {
    reasons.push("net_yield_below_minimum");
    check("net_yield_above_minimum", false, netYieldApy);
  } else {
    check("net_yield_above_minimum", true, netYieldApy);
  }

  // --- Gas + wallet ---
  const gas = input.gas && typeof input.gas === "object" ? input.gas : {};
  const gasUnits = Number(gas.gasUnits);
  if (!Number.isSafeInteger(gasUnits) || gasUnits <= 0) {
    reasons.push("gas_unknown");
    check("gas_within_limits", false, "gas_units_missing");
  } else if (gasUnits > limits.maxTxGasUnits) {
    reasons.push("gas_above_max_units");
    check("gas_within_limits", false, { gasUnits, cap: limits.maxTxGasUnits });
  } else {
    const gasPriceGwei = Number(gas.gasPriceGwei);
    const feeEth = Number.isFinite(gasPriceGwei) ? (gasUnits * gasPriceGwei) / 1e9 : null;
    const l1FeeEth = Number(gas.l1FeeEth ?? 0);
    const aggregateFeeEth = feeEth !== null ? feeEth + (Number.isFinite(l1FeeEth) ? l1FeeEth : 0) : null;
    if (feeEth === null) {
      reasons.push("gas_unknown");
      check("gas_within_limits", false, "gas_price_missing");
    } else if (feeEth > limits.maxSingleFeeEth) {
      reasons.push("fee_above_single_cap");
      check("gas_within_limits", false, { feeEth, cap: limits.maxSingleFeeEth });
    } else if (aggregateFeeEth !== null && aggregateFeeEth > limits.maxAggregateFeeEth) {
      reasons.push("fee_above_aggregate_cap");
      check("gas_within_limits", false, { aggregateFeeEth, cap: limits.maxAggregateFeeEth });
    } else {
      check("gas_within_limits", true, { gasUnits, feeEth, aggregateFeeEth });
    }
    // Wallet: loan-token balance, allowance, retained ETH.
    const wallet = input.wallet && typeof input.wallet === "object" ? input.wallet : {};
    const balance = toBigIntOrNull(wallet.loanTokenBalanceAssets);
    if (balance === null) {
      reasons.push("wallet_balance_unknown");
      check("wallet_balance_sufficient", false);
    } else if (balance < amount) {
      reasons.push("wallet_balance_insufficient");
      check("wallet_balance_sufficient", false, { balance: balance.toString(), amount: amount.toString() });
    } else {
      check("wallet_balance_sufficient", true, { balance: balance.toString(), amount: amount.toString() });
    }
    const allowance = toBigIntOrNull(wallet.allowanceAssets);
    if (allowance === null) {
      reasons.push("allowance_unknown");
      check("allowance_sufficient", false);
    } else if (allowance < amount) {
      // The operator approves Morpho Blue out-of-band (a separate
      // wallet action); preparation refuses until the allowance
      // covers the supply. The adapter never approves on its own.
      reasons.push("allowance_insufficient");
      check("allowance_sufficient", false, { allowance: allowance.toString(), amount: amount.toString() });
    } else {
      check("allowance_sufficient", true, { allowance: allowance.toString(), amount: amount.toString() });
    }
    const ethBalance = Number(wallet.ethBalanceEth);
    if (!Number.isFinite(ethBalance)) {
      reasons.push("wallet_balance_unknown");
      check("retained_funds", false);
    } else if (feeEth !== null && ethBalance - feeEth < limits.minRetainedWalletFundsEth) {
      reasons.push("retained_funds_below_minimum");
      check("retained_funds", false, { ethBalance, feeEth, retained: limits.minRetainedWalletFundsEth });
    } else {
      check("retained_funds", true, { ethBalance, feeEth, retained: limits.minRetainedWalletFundsEth });
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    checks,
    limits,
    amountUsd,
    estimatedNetYieldApy: netYieldApy ?? null,
    marketParams: params,
    evaluatedAt: new Date(nowMs).toISOString()
  };
}

// --- Withdrawal validation ---
// The market allowlist gates ENTRY only, never exit: a withdrawal
// from a de-allowlisted market is still allowed (emergency exit).
// A pause also never blocks a withdrawal. Partial withdrawals burn
// a computed share amount (rounded up so the requested assets are
// covered); a full withdrawal burns the whole position.

export function validateWithdrawal(input = {}) {
  const limits = createMorphoExecutionLimits(input.limits || {}, input.config || {});
  const reasons = [];
  const checks = {};
  const check = (name, passed, detail = null) => {
    checks[name] = { passed, ...(detail !== null ? { detail } : {}) };
    return passed;
  };
  const position = input.position && typeof input.position === "object" ? input.position : null;
  if (!position || position.status === "closed") {
    reasons.push("position_missing_or_closed");
    check("position_open", false);
    return { eligible: false, reasons, checks, limits, assets: null, shares: null, isFull: false };
  }
  check("position_open", true, position.id);
  const onChainPosition = input.onChainPosition && typeof input.onChainPosition === "object" ? input.onChainPosition : null;
  const onChainMarket = input.onChainMarket && typeof input.onChainMarket === "object" ? input.onChainMarket : null;
  if (!onChainPosition || toBigIntOrNull(onChainPosition.supplyShares) === null) {
    reasons.push("onchain_position_unverified");
    check("position_verified_onchain", false);
    return { eligible: false, reasons, checks, limits, assets: null, shares: null, isFull: false };
  }
  check("position_verified_onchain", true, onChainPosition.supplyShares);
  const totalSupplyShares = onChainMarket?.totalSupplyShares != null
    ? toBigIntOrNull(onChainMarket.totalSupplyShares)
    : toBigIntOrNull(input.market?.totalSupplyShares);
  const totalSupplyAssets = onChainMarket?.totalSupplyAssets != null
    ? toBigIntOrNull(onChainMarket.totalSupplyAssets)
    : toBigIntOrNull(input.market?.totalSupplyAssets);
  if (totalSupplyShares === null || totalSupplyShares <= 0n || totalSupplyAssets === null || totalSupplyAssets <= 0n) {
    reasons.push("market_totals_unknown");
    check("position_balance_computed", false);
    return { eligible: false, reasons, checks, limits, assets: null, shares: null, isFull: false };
  }
  const positionShares = toBigIntOrNull(onChainPosition.supplyShares);
  const balanceAssets = (positionShares * totalSupplyAssets) / totalSupplyShares;
  check("position_balance_computed", true, { balanceAssets: balanceAssets.toString(), shares: positionShares.toString() });
  const requestedAssets = input.amountAssets === null || input.amountAssets === undefined
    ? balanceAssets
    : toBigIntOrNull(input.amountAssets);
  // Withdrawing the entire balance is a full withdrawal however it
  // was specified (explicit amount or omitted): the position closes.
  const isFull = input.amountAssets === null || input.amountAssets === undefined
    || (requestedAssets !== null && requestedAssets === balanceAssets);
  if (requestedAssets === null || requestedAssets <= 0n) {
    reasons.push("amount_not_positive");
    check("amount_positive", false);
    return { eligible: false, reasons, checks, limits, assets: null, shares: null, isFull };
  }
  if (requestedAssets > balanceAssets) {
    reasons.push("withdrawal_exceeds_position");
    check("within_position", false, { requested: requestedAssets.toString(), balance: balanceAssets.toString() });
  } else {
    check("within_position", true, { requested: requestedAssets.toString(), balance: balanceAssets.toString() });
  }
  // Withdrawal needs unborrowed assets in the market.
  const totalBorrowAssets = onChainMarket?.totalBorrowAssets != null
    ? toBigIntOrNull(onChainMarket.totalBorrowAssets)
    : toBigIntOrNull(input.market?.totalBorrowAssets);
  if (totalSupplyAssets !== null && totalBorrowAssets !== null) {
    const available = totalSupplyAssets >= totalBorrowAssets ? totalSupplyAssets - totalBorrowAssets : 0n;
    if (requestedAssets > available) {
      reasons.push("insufficient_liquidity_for_withdrawal");
      check("sufficient_liquidity", false, { available: available.toString(), requested: requestedAssets.toString() });
    } else {
      check("sufficient_liquidity", true, { available: available.toString(), requested: requestedAssets.toString() });
    }
  }
  // Shares to burn: ceil(requested * totalShares / totalAssets) so
  // the requested assets are covered; a full exit burns everything.
  const shares = isFull
    ? positionShares
    : (requestedAssets * totalSupplyShares + totalSupplyAssets - 1n) / totalSupplyAssets;
  if (shares > positionShares) {
    if (!reasons.includes("withdrawal_exceeds_position")) reasons.push("withdrawal_exceeds_position");
    check("shares_within_position", false, { shares: shares.toString(), positionShares: positionShares.toString() });
  } else {
    check("shares_within_position", true, { shares: shares.toString(), positionShares: positionShares.toString() });
  }
  return {
    eligible: reasons.length === 0,
    reasons,
    checks,
    limits,
    assets: requestedAssets.toString(),
    shares: shares.toString(),
    isFull,
    balanceAssets: balanceAssets.toString()
  };
}

// --- Position store ---
// In-memory record of every Morpho position. The store is the seam:
// a durable backend (Durable Object / D1) replaces it in a later
// phase without changing the adapter's validation or reconciliation
// logic. Positions are never deleted; a fully-withdrawn position
// keeps status "closed" with its full history.

export function createPositionStore() {
  return {
    positions: new Map(),
    events: []
  };
}

function positionIdFor(marketId, txHash) {
  return `${String(marketId).toLowerCase()}:${String(txHash).toLowerCase()}`;
}

export function recordSupply(store, record) {
  const marketId = String(record?.marketId || "").toLowerCase();
  const txHash = String(record?.txHash || "").toLowerCase();
  if (!isMarketId(marketId)) return { ok: false, reason: "position_market_id_invalid" };
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) return { ok: false, reason: "position_tx_hash_invalid" };
  const principalAssets = toBigIntOrNull(record.principalAssets);
  if (principalAssets === null || principalAssets <= 0n) return { ok: false, reason: "position_principal_invalid" };
  const id = positionIdFor(marketId, txHash);
  if (store.positions.has(id)) return { ok: false, reason: "duplicate_position" };
  const position = {
    id,
    marketId,
    loanToken: String(record.loanToken || "").toLowerCase(),
    collateralToken: String(record.collateralToken || "").toLowerCase(),
    principalAssets: principalAssets.toString(),
    principalUsd: Number(record.principalUsd ?? 0),
    shares: record.shares != null ? String(record.shares) : null,
    sharesUnverified: record.shares == null,
    depositedAt: record.depositedAt || new Date().toISOString(),
    txHash,
    status: "open",
    withdrawals: [],
    reconciliationHistory: [],
    lastReconciledAt: null,
    lastReconciliationStatus: null,
    onChainBalanceAssets: null,
    kind: record.kind || "supply"
  };
  store.positions.set(id, position);
  store.events.push({ type: "supply_recorded", positionId: id, at: position.depositedAt });
  return { ok: true, position };
}

export function recordWithdrawal(store, positionId, withdrawal) {
  const position = store.positions.get(String(positionId));
  if (!position) return { ok: false, reason: "position_not_found" };
  if (position.status === "closed") return { ok: false, reason: "position_already_closed" };
  const assets = toBigIntOrNull(withdrawal?.assets);
  const shares = toBigIntOrNull(withdrawal?.shares);
  if (assets === null || assets <= 0n) return { ok: false, reason: "withdrawal_amount_invalid" };
  const principal = BigInt(position.principalAssets);
  if (assets > principal && position.shares !== null) {
    // Withdrawing accrued yield as well is legitimate; only the
    // principal tracking is capped — the record keeps the excess as
    // realized yield, it is not an error.
  }
  const newPrincipal = principal >= assets ? principal - assets : 0n;
  let newShares = position.shares;
  if (position.shares !== null && shares !== null) {
    const currentShares = BigInt(position.shares);
    newShares = currentShares >= shares ? (currentShares - shares).toString() : "0";
  }
  position.principalAssets = newPrincipal.toString();
  position.shares = newShares;
  position.withdrawals.push({
    assets: assets.toString(),
    shares: shares !== null ? shares.toString() : null,
    txHash: String(withdrawal.txHash || "").toLowerCase(),
    at: withdrawal.at || new Date().toISOString()
  });
  if (newShares === "0" || (withdrawal.isFull === true && position.shares === null)) {
    position.status = "closed";
  } else {
    position.status = "partially_withdrawn";
  }
  store.events.push({ type: "withdrawal_recorded", positionId: position.id, at: withdrawal.at || new Date().toISOString() });
  return { ok: true, position };
}

export function getPosition(store, positionId) {
  return store.positions.get(String(positionId)) || null;
}

export function listPositions(store) {
  return [...store.positions.values()];
}

export function openPositions(store) {
  return listPositions(store).filter((p) => p.status !== "closed");
}

/** On-chain asset balance of a position from its supply shares (ERC-4626-style math). */
export function positionBalanceAssets(position, onChainMarket) {
  if (!position || position.shares === null || position.shares === undefined) return null;
  const shares = toBigIntOrNull(position.shares);
  const totalShares = toBigIntOrNull(onChainMarket?.totalSupplyShares);
  const totalAssets = toBigIntOrNull(onChainMarket?.totalSupplyAssets);
  if (shares === null || totalShares === null || totalShares <= 0n || totalAssets === null) return null;
  return ((shares * totalAssets) / totalShares).toString();
}

export function positionTotals(store) {
  let totalPrincipalUsd = 0;
  const perMarketPrincipalUsd = {};
  for (const position of openPositions(store)) {
    totalPrincipalUsd += Number(position.principalUsd || 0);
    perMarketPrincipalUsd[position.marketId] = (perMarketPrincipalUsd[position.marketId] || 0) + Number(position.principalUsd || 0);
  }
  return { totalPrincipalUsd, perMarketPrincipalUsd, openCount: openPositions(store).length, totalCount: store.positions.size };
}

// --- Reconciliation ---
// Compares the Morpho position balance read from the Blue contract
// (position shares x market totals) against the recorded principal
// plus accrued yield. A mismatch is RECORDED — the position record
// is never silently corrected. The only fields a reconciliation may
// update are chain-derived metadata (shares, on-chain balance,
// last-reconciled status), via refreshPositionFromChain, and that
// function never touches principalAssets or principalUsd.

export function reconcilePosition(position, onChain, { sustainableApy = null, nowMs = Date.now(), toleranceBps = DEFAULT_MORPHO_EXECUTION_LIMITS.reconciliationToleranceBps } = {}) {
  const at = new Date(nowMs).toISOString();
  const base = { positionId: position?.id ?? null, marketId: position?.marketId ?? null, at, corrected: false, toleranceBps };
  if (!position || typeof position !== "object") {
    return { ...base, status: "insufficient_data", reason: "position_missing" };
  }
  if (!onChain || toBigIntOrNull(onChain.supplyShares) === null) {
    return { ...base, status: "insufficient_data", reason: "onchain_position_unavailable" };
  }
  const onChainAssets = positionBalanceAssets(
    { shares: String(onChain.supplyShares) },
    { totalSupplyShares: onChain.totalSupplyShares, totalSupplyAssets: onChain.totalSupplyAssets }
  );
  if (onChainAssets === null) {
    return { ...base, status: "insufficient_data", reason: "onchain_market_totals_unavailable" };
  }
  const principal = BigInt(position.principalAssets || "0");
  const depositedMs = Date.parse(position.depositedAt);
  const elapsedDays = Number.isFinite(depositedMs) ? Math.max(0, (nowMs - depositedMs) / 86400000) : 0;
  let expectedAssets = null;
  if (sustainableApy !== null && Number.isFinite(Number(sustainableApy))) {
    expectedAssets = Math.round(Number(principal) * (1 + Number(sustainableApy) * (elapsedDays / 365)));
  }
  const onChainBig = BigInt(onChainAssets);
  const reference = expectedAssets !== null ? BigInt(expectedAssets) : principal;
  const difference = onChainBig >= reference ? onChainBig - reference : reference - onChainBig;
  const differenceBps = reference > 0n ? Number((difference * 10000n) / reference) : (difference > 0n ? 10000 : 0);
  const matched = differenceBps <= toleranceBps;
  return {
    ...base,
    status: matched ? "matched" : "mismatch",
    onChainAssets,
    onChainShares: String(onChain.supplyShares),
    recordedPrincipalAssets: principal.toString(),
    expectedAssets: expectedAssets !== null ? String(expectedAssets) : null,
    elapsedDays: Math.round(elapsedDays * 100) / 100,
    sustainableApyUsed: sustainableApy,
    differenceAssets: (onChainBig >= reference ? "" : "-") + difference.toString(),
    differenceBps,
    reason: matched ? null : "onchain_balance_differs_from_record_beyond_tolerance"
  };
}

/**
 * Apply a reconciliation record to the store: appends it to the
 * position's history and refreshes ONLY chain-derived metadata
 * (shares, on-chain balance, last-reconciled status). Principal is
 * never changed here — a mismatch stays visible until a human
 * reviews it and records a correction explicitly.
 */
export function refreshPositionFromChain(store, positionId, onChain, reconciliation) {
  const position = store.positions.get(String(positionId));
  if (!position) return { ok: false, reason: "position_not_found" };
  if (reconciliation && typeof reconciliation === "object") {
    position.reconciliationHistory = [...(position.reconciliationHistory || []), reconciliation].slice(-50);
    position.lastReconciledAt = reconciliation.at;
    position.lastReconciliationStatus = reconciliation.status;
  }
  if (onChain && toBigIntOrNull(onChain.supplyShares) !== null) {
    position.shares = String(onChain.supplyShares);
    position.sharesUnverified = false;
  }
  if (reconciliation && reconciliation.onChainAssets != null) {
    position.onChainBalanceAssets = reconciliation.onChainAssets;
  }
  return { ok: true, position };
}

// --- Yield reevaluation + monitoring ---

/**
 * Recompute a position's yield from FRESH market data: sustainable
 * APY from the fresh 7d/30d averages, realized yield to date from
 * the on-chain balance when supplied. Flags the position when its
 * yield fell below the minimum — the flag is a signal for the
 * operator / Director, never an automatic exit.
 */
export function reevaluatePositionYield(position, freshMarket, { minNetYieldBps = DEFAULT_MORPHO_EXECUTION_LIMITS.minExpectedNetYieldBps, onChainAssets = null, nowMs = Date.now() } = {}) {
  const sustainable = freshMarket?.supplyApy?.sustainable ?? null;
  const minNetYield = minNetYieldBps / 10000;
  const flags = [];
  if (sustainable === null || sustainable === undefined) flags.push("sustainable_apy_unknown");
  else if (sustainable < minNetYield) flags.push("yield_below_minimum");
  if (Number(freshMarket?.rateStability) < 0.5) flags.push("rate_stability_dropped");
  if (Number(freshMarket?.utilization) >= 0.9) flags.push("utilization_high");
  let realizedYieldApy = null;
  if (onChainAssets !== null && position) {
    const principal = Number(BigInt(position.principalAssets || "0"));
    const depositedMs = Date.parse(position.depositedAt);
    const elapsedDays = Number.isFinite(depositedMs) ? Math.max(0, (nowMs - depositedMs) / 86400000) : 0;
    if (principal > 0 && elapsedDays > 0) {
      realizedYieldApy = ((Number(BigInt(onChainAssets)) / principal) - 1) / (elapsedDays / 365);
      if (realizedYieldApy < minNetYield) flags.push("realized_yield_below_minimum");
    }
  }
  return {
    positionId: position?.id ?? null,
    marketId: position?.marketId ?? freshMarket?.marketId ?? null,
    sustainableApy: sustainable,
    publishedApy: freshMarket?.supplyApy?.published ?? null,
    realizedYieldApy,
    yieldBelowMinimum: flags.includes("yield_below_minimum") || flags.includes("realized_yield_below_minimum"),
    flags,
    evaluatedAt: new Date(nowMs).toISOString()
  };
}

/**
 * Re-check every open position against fresh market data: liquidity,
 * utilization, rate, and yield. Returns one monitoring record per
 * position with machine-readable alerts. Never exits a position.
 */
export function monitorPositions(positions, freshMarketsById, { minNetYieldBps = DEFAULT_MORPHO_EXECUTION_LIMITS.minExpectedNetYieldBps, nowMs = Date.now() } = {}) {
  const list = Array.isArray(positions) ? positions : [];
  return list.map((position) => {
    const fresh = (freshMarketsById && typeof freshMarketsById === "object")
      ? freshMarketsById[position.marketId] || null
      : null;
    const alerts = [];
    if (!fresh) alerts.push("market_data_missing");
    const yieldCheck = fresh ? reevaluatePositionYield(position, fresh, { minNetYieldBps, nowMs }) : null;
    if (yieldCheck) alerts.push(...yieldCheck.flags);
    return {
      positionId: position.id,
      marketId: position.marketId,
      status: position.status,
      principalAssets: position.principalAssets,
      principalUsd: position.principalUsd,
      utilization: fresh?.utilization ?? null,
      availableLiquidityAssets: fresh?.availableLiquidityAssets ?? null,
      sustainableApy: fresh?.supplyApy?.sustainable ?? null,
      yieldBelowMinimum: yieldCheck ? yieldCheck.yieldBelowMinimum : null,
      alerts,
      checkedAt: new Date(nowMs).toISOString()
    };
  });
}

// --- Emergency pause + recovery ---
// Pause stops NEW supplies immediately. Existing positions remain
// withdrawable while paused (validateWithdrawal never checks the
// pause flag, and prepareMorphoWithdrawProposal does not refuse a
// paused state). Recovery is a deliberate operator procedure, not a
// toggle: resume requires fresh market revalidation AND a clean
// reconciliation; see docs/PHASE-7.md "Emergency pause and recovery".

export function createMorphoExecutionState(limits = {}, config = {}) {
  return {
    limits: createMorphoExecutionLimits(limits, config),
    paused: false,
    pausedAt: null,
    pauseReason: null,
    positions: createPositionStore(),
    pendingUsd: 0,
    events: []
  };
}

export function pauseMorphoExecution(state, reason = "operator_pause") {
  if (!state || typeof state !== "object") return { ok: false, reason: "execution_state_missing" };
  if (state.paused) return { ok: false, reason: "already_paused" };
  state.paused = true;
  state.pausedAt = new Date().toISOString();
  state.pauseReason = String(reason).slice(0, 400);
  state.events.push({ type: "execution_paused", at: state.pausedAt, reason: state.pauseReason });
  return { ok: true, paused: true, pausedAt: state.pausedAt, reason: state.pauseReason };
}

export function resumeMorphoExecution(state, revalidation = {}) {
  if (!state || typeof state !== "object") return { ok: false, reason: "execution_state_missing" };
  if (!state.paused) return { ok: false, reason: "not_paused" };
  if (revalidation.marketsRevalidated !== true) {
    return { ok: false, reason: "resume_requires_market_revalidation" };
  }
  if (revalidation.reconciliationClean !== true) {
    return { ok: false, reason: "resume_requires_clean_reconciliation" };
  }
  state.paused = false;
  const resumedAt = new Date().toISOString();
  state.pausedAt = null;
  state.pauseReason = null;
  state.events.push({ type: "execution_resumed", at: resumedAt, reason: String(revalidation.reason || "operator_recovery").slice(0, 400) });
  return { ok: true, paused: false, resumedAt };
}

export function getMorphoExecutionStatus(state) {
  if (!state || typeof state !== "object") return { paused: false, positions: 0, openPositions: 0, totalPrincipalUsd: 0, limits: DEFAULT_MORPHO_EXECUTION_LIMITS };
  const totals = positionTotals(state.positions);
  const mismatches = listPositions(state.positions)
    .filter((p) => p.lastReconciliationStatus === "mismatch").length;
  return {
    strategyId: STRATEGY_ID,
    paused: state.paused === true,
    pausedAt: state.pausedAt,
    pauseReason: state.pauseReason,
    positions: totals.totalCount,
    openPositions: totals.openCount,
    totalPrincipalUsd: totals.totalPrincipalUsd,
    perMarketPrincipalUsd: totals.perMarketPrincipalUsd,
    pendingUsd: Number(state.pendingUsd || 0),
    reconciliationMismatches: mismatches,
    limits: state.limits,
    recentEvents: (state.events || []).slice(-10)
  };
}

// --- Flashloan-assisted supply (design-only in Phase 7) ---
// Design (docs/MORPHO.md §8): flash-borrow the loan token (Morpho
// Blue flashLoan, 0 fee, or Aave), swap the operator's other asset
// into it on an allowlisted DEX in the same tx, supply it to Morpho,
// and repay the flash loan from the operator's own funds / the
// same-tx swap leg — NEVER from a Morpho debt position. Hard
// invariants: NO leverage, NO looping, NO Morpho borrowing.
// Why design-only: the atomic path needs a dedicated helper contract
// (flash-loan callback + swap dispatch + supply + repayment-source
// check, with pause + reentrancy guard + full Foundry tests, the
// same treatment as Phase 6). That contract is not built in this
// phase, so the execution path honestly returns not_ready. The
// invariant checks below ARE implemented and tested: a request that
// would open Morpho debt, loop, or repay from debt is rejected
// outright, not merely deferred.

export const FLASHLOAN_ASSISTED_DESIGN = Object.freeze({
  status: "design_only",
  reason: "No flashloan-assisted helper contract is built or deployed in Phase 7. Atomic flashloan-assisted supply requires a dedicated helper contract (Morpho flashLoan callback + allowlisted DEX swap + supply + repayment-source check, pause + reentrancy guard + Foundry tests); direct supply is the only live path.",
  invariants: Object.freeze([
    "no_morpho_borrow",
    "no_supply_collateral",
    "no_looping",
    "repayment_never_from_morpho_debt",
    "repayment_from_operator_funds_or_same_tx_swap_leg",
    "flashloan_token_equals_loan_token",
    "single_transaction_atomicity"
  ]),
  reference: "docs/MORPHO.md §8 and docs/PHASE-7.md (flashloan-assisted supply)"
});

/**
 * Validate a flashloan-assisted supply request against the hard
 * invariants. Returns { status, implemented, violations, ... }:
 *   - violations non-empty -> status "rejected" (a leveraged or
 *     looping attempt is refused outright).
 *   - violations empty -> status "not_ready": the request respects
 *     every invariant, but there is no helper contract to execute
 *     it, so nothing is built or sent.
 */
export function checkFlashloanAssistedRequest(request = {}) {
  const violations = [];
  if (request.borrowFromMorpho === true) violations.push("borrow_from_morpho_forbidden");
  if (request.supplyCollateral === true) violations.push("supply_collateral_forbidden");
  if (request.loop === true || Number(request.loopCount ?? 1) > 1) violations.push("looping_forbidden");
  if (request.repaymentSource === "morpho_debt" || request.repayFromDebt === true) {
    violations.push("repayment_from_debt_forbidden");
  }
  if (request.repaymentSource !== undefined
    && request.repaymentSource !== "operator_funds"
    && request.repaymentSource !== "same_tx_swap_leg") {
    violations.push("repayment_source_invalid");
  }
  if (request.flashloanToken && request.loanToken
    && String(request.flashloanToken).toLowerCase() !== String(request.loanToken).toLowerCase()) {
    violations.push("flashloan_token_mismatch");
  }
  if (request.router && !isAddress(request.router)) violations.push("router_invalid");
  if (violations.length > 0) {
    return {
      strategyId: STRATEGY_ID,
      status: "rejected",
      implemented: false,
      reason: "Flashloan-assisted supply request violates the non-leverage invariants and is rejected outright.",
      violations,
      invariants: FLASHLOAN_ASSISTED_DESIGN.invariants
    };
  }
  return {
    strategyId: STRATEGY_ID,
    status: "not_ready",
    implemented: false,
    reason: FLASHLOAN_ASSISTED_DESIGN.reason,
    violations: [],
    invariants: FLASHLOAN_ASSISTED_DESIGN.invariants,
    design: FLASHLOAN_ASSISTED_DESIGN.reference
  };
}

// --- Proposal preparation (gated) ---
// Builds the Executor-ready proposal for one supply or withdrawal.
// Never signs or sends. The proposal carries every field
// validateStrategyExecutionProposal needs (strategyId, marketId,
// loan/collateral tokens, supplyUsd, net yield, fee breakdown,
// simulation status, deadline/TTL, idempotency key, transaction).
// Preparation REFUSES while MORPHO_PREPARE_ENABLED is false, while
// the adapter is paused (supplies only), while no passed exact
// simulation is supplied, and while any validation check fails.

function feeEthStrings(gas) {
  const gasUnits = Number(gas?.gasUnits);
  const gasPriceGwei = Number(gas?.gasPriceGwei);
  const l1FeeEth = Number(gas?.l1FeeEth ?? 0);
  const l2 = Number.isFinite(gasUnits) && Number.isFinite(gasPriceGwei)
    ? (gasUnits * gasPriceGwei) / 1e9
    : 0;
  const l1 = Number.isFinite(l1FeeEth) ? l1FeeEth : 0;
  return { l2: String(l2), l1: String(l1), aggregate: String(l2 + l1) };
}

function gasLimitFor(gas, simulation, limits) {
  const estimate = Number(simulation?.gasEstimate);
  if (Number.isSafeInteger(estimate) && estimate > 0) {
    return Math.min(limits.maxTxGasUnits, Math.ceil(estimate * 1.2));
  }
  const units = Number(gas?.gasUnits);
  if (Number.isSafeInteger(units) && units > 0) return Math.min(limits.maxTxGasUnits, units);
  return limits.maxTxGasUnits;
}

export function prepareMorphoSupplyProposal(input = {}) {
  const gates = input.gates || { prepareEnabled: false, executionEnabled: false };
  const limits = createMorphoExecutionLimits(input.limits || {}, input.config || {});
  if (!gates.prepareEnabled) {
    return {
      strategyId: STRATEGY_ID,
      status: "disabled",
      implemented: false,
      reason: "Morpho preparation is disabled: MORPHO_PREPARE_ENABLED is false. No supply transaction is built.",
      gates: { prepareEnabled: false, executionEnabled: Boolean(gates.executionEnabled) }
    };
  }
  const market = input.market && typeof input.market === "object" ? input.market : null;
  if (!market || !input.amountAssets) {
    return {
      strategyId: STRATEGY_ID,
      status: "insufficient_data",
      implemented: true,
      reason: "Preparation needs a normalized market record and an amountAssets (smallest units).",
      gates: { prepareEnabled: true, executionEnabled: Boolean(gates.executionEnabled) }
    };
  }
  if (input.paused === true) {
    return {
      strategyId: STRATEGY_ID,
      status: "blocked",
      implemented: true,
      reason: "Morpho execution is paused: new supplies are stopped immediately. Existing positions remain withdrawable.",
      reasons: ["execution_paused"],
      gates: { prepareEnabled: true, executionEnabled: Boolean(gates.executionEnabled) }
    };
  }
  if (!input.simulation || input.simulation.passed !== true) {
    return {
      strategyId: STRATEGY_ID,
      status: "not_ready",
      implemented: true,
      reason: "Exact simulation is required before preparation completes: run the scanner eth_call simulation (scanner/morpho-execution.mjs simulateMorphoCall) and pass its passed result as { simulation }.",
      gates: { prepareEnabled: true, executionEnabled: Boolean(gates.executionEnabled) }
    };
  }
  const validation = validateSupplyEntry({ ...input, limits });
  if (!validation.eligible) {
    return {
      strategyId: STRATEGY_ID,
      status: "blocked",
      implemented: true,
      reason: "Supply entry validation failed; no transaction is built.",
      reasons: validation.reasons,
      checks: validation.checks,
      gates: { prepareEnabled: true, executionEnabled: Boolean(gates.executionEnabled) }
    };
  }
  const nowMs = Number(input.nowMs ?? Date.now());
  const preparedAt = new Date(nowMs).toISOString();
  const marketId = String(market.marketId).toLowerCase();
  const gas = input.gas || {};
  const gasLimit = gasLimitFor(gas, input.simulation, limits);
  const gasPriceWei = Number.isFinite(Number(gas.gasPriceGwei))
    ? String(Math.round(Number(gas.gasPriceGwei) * 1e9))
    : String(gas.maxFeePerGas ?? "0");
  const transaction = buildSupplyTransaction({
    market,
    assets: String(input.amountAssets),
    onBehalf: String(input.operatorWallet || ""),
    gasLimit,
    maxFeePerGas: String(gas.maxFeePerGas ?? gasPriceWei),
    maxPriorityFeePerGas: String(gas.maxPriorityFeePerGas ?? "0")
  });
  const feeEth = feeEthStrings({ ...gas, gasUnits: gasLimit });
  const preparedBlock = Number(input.preparedBlock ?? input.latestBlock ?? 0);
  return {
    strategyId: STRATEGY_ID,
    kind: "supply",
    status: "ok",
    implemented: true,
    id: `morpho-supply-${marketId.slice(2, 10)}-${nowMs}`,
    marketId,
    selector: `8453:${marketId}`,
    loanToken: String(market.loanToken).toLowerCase(),
    collateralToken: String(market.collateralToken).toLowerCase(),
    oracleAddress: String(market.oracleAddress || "").toLowerCase(),
    irmAddress: String(market.irmAddress || "").toLowerCase(),
    lltv: market.lltv,
    amountAssets: String(input.amountAssets),
    supplyUsd: validation.amountUsd,
    estimatedNetYieldApy: validation.estimatedNetYieldApy,
    estimatedRealizedYieldApy: validation.estimatedNetYieldApy,
    grossProfitUsd: 0,
    netProfitUsd: 0,
    feeEth,
    estimatedFeeEth: feeEth.aggregate,
    operatorBalanceEth: Number(input.wallet?.ethBalanceEth ?? 0),
    operatorWallet: String(input.operatorWallet || "").toLowerCase(),
    simulationStatus: "passed",
    simulation: input.simulation,
    preparedBlock,
    sourceBlock: preparedBlock,
    preparedAt,
    expiresAt: nowMs + 300000,
    prepIdempotencyKey: String(input.idempotencyKey || `morpho-supply-${marketId}-${input.amountAssets}-${nowMs}`),
    transaction,
    checks: validation.checks,
    price: input.price || null,
    marketParams: validation.marketParams,
    gates: { prepareEnabled: true, executionEnabled: Boolean(gates.executionEnabled) }
  };
}

export function prepareMorphoWithdrawProposal(input = {}) {
  const gates = input.gates || { prepareEnabled: false, executionEnabled: false };
  const limits = createMorphoExecutionLimits(input.limits || {}, input.config || {});
  if (!gates.prepareEnabled) {
    return {
      strategyId: STRATEGY_ID,
      status: "disabled",
      implemented: false,
      reason: "Morpho preparation is disabled: MORPHO_PREPARE_ENABLED is false. No withdraw transaction is built.",
      gates: { prepareEnabled: false, executionEnabled: Boolean(gates.executionEnabled) }
    };
  }
  const market = input.market && typeof input.market === "object" ? input.market : null;
  const position = input.position && typeof input.position === "object" ? input.position : null;
  if (!market || !position) {
    return {
      strategyId: STRATEGY_ID,
      status: "insufficient_data",
      implemented: true,
      reason: "Withdrawal preparation needs a normalized market record and a recorded position.",
      gates: { prepareEnabled: true, executionEnabled: Boolean(gates.executionEnabled) }
    };
  }
  // A pause never blocks a withdrawal (emergency exit stays open).
  if (!input.simulation || input.simulation.passed !== true) {
    return {
      strategyId: STRATEGY_ID,
      status: "not_ready",
      implemented: true,
      reason: "Exact simulation is required before preparation completes: run the scanner eth_call simulation and pass its passed result as { simulation }.",
      gates: { prepareEnabled: true, executionEnabled: Boolean(gates.executionEnabled) }
    };
  }
  const validation = validateWithdrawal({ ...input, limits });
  if (!validation.eligible) {
    return {
      strategyId: STRATEGY_ID,
      status: "blocked",
      implemented: true,
      reason: "Withdrawal validation failed; no transaction is built.",
      reasons: validation.reasons,
      checks: validation.checks,
      gates: { prepareEnabled: true, executionEnabled: Boolean(gates.executionEnabled) }
    };
  }
  const nowMs = Number(input.nowMs ?? Date.now());
  const preparedAt = new Date(nowMs).toISOString();
  const marketId = String(market.marketId).toLowerCase();
  const gas = input.gas || {};
  const gasLimit = gasLimitFor(gas, input.simulation, limits);
  const gasPriceWei = Number.isFinite(Number(gas.gasPriceGwei))
    ? String(Math.round(Number(gas.gasPriceGwei) * 1e9))
    : String(gas.maxFeePerGas ?? "0");
  const transaction = buildWithdrawTransaction({
    market,
    assets: validation.assets,
    shares: validation.shares,
    onBehalf: String(input.operatorWallet || ""),
    receiver: String(input.operatorWallet || ""),
    gasLimit,
    maxFeePerGas: String(gas.maxFeePerGas ?? gasPriceWei),
    maxPriorityFeePerGas: String(gas.maxPriorityFeePerGas ?? "0")
  });
  const feeEth = feeEthStrings({ ...gas, gasUnits: gasLimit });
  const preparedBlock = Number(input.preparedBlock ?? input.latestBlock ?? 0);
  const withdrawUsd = amountToUsd(validation.assets, String(market.loanToken).toLowerCase(), input.price || null);
  return {
    strategyId: STRATEGY_ID,
    kind: "withdraw",
    status: "ok",
    implemented: true,
    id: `morpho-withdraw-${marketId.slice(2, 10)}-${nowMs}`,
    marketId,
    selector: `8453:${marketId}`,
    loanToken: String(market.loanToken).toLowerCase(),
    collateralToken: String(market.collateralToken).toLowerCase(),
    oracleAddress: String(market.oracleAddress || "").toLowerCase(),
    irmAddress: String(market.irmAddress || "").toLowerCase(),
    lltv: market.lltv,
    positionId: position.id,
    amountAssets: validation.assets,
    shares: validation.shares,
    isFullWithdrawal: validation.isFull,
    supplyUsd: withdrawUsd,
    estimatedNetYieldApy: input.estimatedNetYieldApy ?? market.supplyApy?.sustainable ?? null,
    estimatedRealizedYieldApy: input.estimatedNetYieldApy ?? market.supplyApy?.sustainable ?? null,
    grossProfitUsd: 0,
    netProfitUsd: 0,
    feeEth,
    estimatedFeeEth: feeEth.aggregate,
    operatorBalanceEth: Number(input.wallet?.ethBalanceEth ?? 0),
    operatorWallet: String(input.operatorWallet || "").toLowerCase(),
    simulationStatus: "passed",
    simulation: input.simulation,
    preparedBlock,
    sourceBlock: preparedBlock,
    preparedAt,
    expiresAt: nowMs + 300000,
    prepIdempotencyKey: String(input.idempotencyKey || `morpho-withdraw-${marketId}-${validation.assets}-${nowMs}`),
    transaction,
    checks: validation.checks,
    price: input.price || null,
    marketParams: marketParamsForMarket(market),
    gates: { prepareEnabled: true, executionEnabled: Boolean(gates.executionEnabled) }
  };
}

// --- Receipt reconciliation ---
// Validates a Morpho receipt the way validateReceipt does for the
// sniper: status 1, target is the Morpho Blue singleton, calldata is
// a supply or withdraw call, and the input matches the proposal's
// transaction. On success it records the position (supply) or
// updates it (withdrawal) in the store. Morpho Blue emits no events,
// so the minted share count is NOT in the receipt: a new supply is
// recorded with shares null (sharesUnverified) until the first
// on-chain reconciliation fills it in from position().

export function reconcileMorphoExecution(input = {}, store = null) {
  const receipt = input.receipt && typeof input.receipt === "object" ? input.receipt : null;
  const transaction = input.transaction && typeof input.transaction === "object"
    ? input.transaction
    : (input.proposal?.transaction && typeof input.proposal.transaction === "object" ? input.proposal.transaction : null);
  const proposal = input.proposal && typeof input.proposal === "object" ? input.proposal : null;
  if (!receipt || !transaction) {
    return {
      strategyId: STRATEGY_ID,
      status: "not_applicable",
      implemented: false,
      reason: "No Morpho receipt/transaction to reconcile — nothing was executed, so there is no receipt to verify."
    };
  }
  const reasons = [];
  if (Number(receipt.status) !== 1) reasons.push("receipt_status_not_success");
  if (String(receipt.to || "").toLowerCase() !== MORPHO_BLUE_ADDRESS.toLowerCase()) {
    reasons.push("receipt_target_not_morpho_blue");
  }
  if (String(transaction.to || "").toLowerCase() !== MORPHO_BLUE_ADDRESS.toLowerCase()) {
    reasons.push("transaction_target_not_morpho_blue");
  }
  const data = String(transaction.data || "");
  const selector = data.length >= 10 ? data.slice(0, 10).toLowerCase() : "";
  const kind = selector === MORPHO_SUPPLY_SELECTOR ? "supply"
    : selector === MORPHO_WITHDRAW_SELECTOR ? "withdraw" : null;
  if (!kind) reasons.push("receipt_calldata_not_supply_or_withdraw");
  if (proposal && proposal.kind && kind && proposal.kind !== kind) reasons.push("receipt_kind_mismatch_proposal");
  if (proposal?.transaction?.data && proposal.transaction.data !== data) reasons.push("receipt_input_mismatch_proposal");
  if (reasons.length > 0) {
    return { strategyId: STRATEGY_ID, status: "rejected", implemented: true, eligible: false, reasons };
  }
  if (!store) {
    return { strategyId: STRATEGY_ID, status: "ok", implemented: true, kind, txHash: String(receipt.transactionHash || ""), note: "Receipt verified; no position store was supplied, so no position was recorded." };
  }
  const txHash = String(receipt.transactionHash || input.txHash || "");
  if (kind === "supply" && proposal) {
    const recorded = recordSupply(store, {
      marketId: proposal.marketId,
      loanToken: proposal.loanToken,
      collateralToken: proposal.collateralToken,
      principalAssets: proposal.amountAssets,
      principalUsd: proposal.supplyUsd ?? 0,
      shares: null,
      txHash,
      depositedAt: new Date().toISOString(),
      kind: "supply"
    });
    return {
      strategyId: STRATEGY_ID,
      status: recorded.ok ? "ok" : "rejected",
      implemented: true,
      eligible: recorded.ok,
      kind,
      txHash,
      position: recorded.position || null,
      reasons: recorded.ok ? [] : [recorded.reason],
      note: "Morpho Blue emits no supply events, so shares are recorded as unverified until the first on-chain reconciliation reads position()."
    };
  }
  if (kind === "withdraw" && proposal?.positionId) {
    const recorded = recordWithdrawal(store, proposal.positionId, {
      assets: proposal.amountAssets,
      shares: proposal.shares,
      txHash,
      isFull: proposal.isFullWithdrawal === true
    });
    return {
      strategyId: STRATEGY_ID,
      status: recorded.ok ? "ok" : "rejected",
      implemented: true,
      eligible: recorded.ok,
      kind,
      txHash,
      position: recorded.position || null,
      reasons: recorded.ok ? [] : [recorded.reason]
    };
  }
  return { strategyId: STRATEGY_ID, status: "ok", implemented: true, kind, txHash, note: "Receipt verified; no proposal position to update." };
}

// --- Scanner-only: on-chain reads, price feed, simulation ---
//
// Everything above is the pure core mirrored from
// src/domain/morpho-execution.js. Everything below touches the
// chain (ethers) and exists only in the scanner: the Worker never
// reads the chain directly. All of it is read-only (eth_call /
// staticCall) except nothing — these functions never sign or send.

/** Minimal Morpho Blue ABI: only the views + the two execution entry points. */
export const MORPHO_BLUE_ABI = Object.freeze([
  "function supply((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256 assetsSupplied, uint256 sharesSupplied)",
  "function withdraw((address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256 assetsWithdrawn, uint256 sharesWithdrawn)",
  "function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
  "function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)",
  "function idToMarketParams(bytes32 id) view returns (tuple(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv))"
]);

export const ERC20_MIN_ABI = Object.freeze([
  "function balanceOf(address account) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function decimals() view returns (uint8)"
]);

function defaultMakeContract(address, abi, provider) {
  return new Contract(address, abi, provider);
}

/**
 * Read one market's on-chain state from the Morpho Blue singleton:
 * idToMarketParams (existence + params) and market (totals). A
 * market whose params hash to a different id, or whose loan token
 * is the zero address, does not exist. Returns null on RPC failure
 * (the caller treats that as "unverified", never as "exists").
 */
export async function readMorphoMarket(provider, marketId, deps = {}) {
  const makeContract = deps.makeContract || defaultMakeContract;
  try {
    const morpho = makeContract(MORPHO_BLUE_ADDRESS, MORPHO_BLUE_ABI, provider);
    const params = await morpho.idToMarketParams(marketId);
    const loanToken = String(params.loanToken ?? params[0] ?? "").toLowerCase();
    if (!loanToken || loanToken === ZERO_ADDRESS) {
      return { exists: false, marketId: String(marketId).toLowerCase() };
    }
    const marketParams = {
      loanToken,
      collateralToken: String(params.collateralToken ?? params[1] ?? "").toLowerCase(),
      oracle: String(params.oracle ?? params[2] ?? "").toLowerCase(),
      irm: String(params.irm ?? params[3] ?? "").toLowerCase(),
      lltv: String(params.lltv ?? params[4] ?? "0")
    };
    if (marketIdForParams(marketParams) !== String(marketId).toLowerCase()) {
      return { exists: false, marketId: String(marketId).toLowerCase(), reason: "params_hash_mismatch" };
    }
    const market = await morpho.market(marketId);
    return {
      exists: true,
      marketId: String(marketId).toLowerCase(),
      marketParams,
      totalSupplyAssets: String(market.totalSupplyAssets ?? market[0] ?? "0"),
      totalSupplyShares: String(market.totalSupplyShares ?? market[1] ?? "0"),
      totalBorrowAssets: String(market.totalBorrowAssets ?? market[2] ?? "0"),
      totalBorrowShares: String(market.totalBorrowShares ?? market[3] ?? "0"),
      lastUpdate: String(market.lastUpdate ?? market[4] ?? "0"),
      fee: String(market.fee ?? market[5] ?? "0")
    };
  } catch (error) {
    return null;
  }
}

/**
 * Read the operator's position in one market (supply shares, borrow
 * shares, collateral). A borrowShares > 0 means the operator has a
 * Morpho debt position in this market — the supply strategy never
 * opens one, so a non-zero value is surfaced, never hidden.
 * Returns null on RPC failure.
 */
export async function readMorphoPosition(provider, marketId, operator, deps = {}) {
  const makeContract = deps.makeContract || defaultMakeContract;
  try {
    const morpho = makeContract(MORPHO_BLUE_ADDRESS, MORPHO_BLUE_ABI, provider);
    const position = await morpho.position(marketId, operator);
    return {
      marketId: String(marketId).toLowerCase(),
      operator: String(operator).toLowerCase(),
      supplyShares: String(position.supplyShares ?? position[0] ?? "0"),
      borrowShares: String(position.borrowShares ?? position[1] ?? "0"),
      collateral: String(position.collateral ?? position[2] ?? "0"),
      hasDebtPosition: BigInt(position.borrowShares ?? position[1] ?? "0") > 0n
    };
  } catch (error) {
    return null;
  }
}

/** Read an ERC20 balance + Morpho Blue allowance for the operator. Returns nulls on failure. */
export async function readWalletForSupply(provider, token, operator, deps = {}) {
  const makeContract = deps.makeContract || defaultMakeContract;
  try {
    const erc20 = makeContract(token, ERC20_MIN_ABI, provider);
    const [balance, allowance] = await Promise.all([
      erc20.balanceOf(operator),
      erc20.allowance(operator, MORPHO_BLUE_ADDRESS)
    ]);
    return {
      loanTokenBalanceAssets: String(balance),
      allowanceAssets: String(allowance)
    };
  } catch (error) {
    return { loanTokenBalanceAssets: null, allowanceAssets: null };
  }
}

/**
 * Quote-based loan-token USD price (Phase 7 price feed).
 *
 * USDC / USDbC are the numeraire (price exactly 1, no quote
 * needed). Any other loan token is priced by quoting a probe amount
 * (0.01 token) token -> USDC across the Phase 2 venue quoters
 * (bestQuoteAcrossVenues) and converting the USDC output into a
 * per-token price. The result is a quote-shaped record for
 * evaluateTokenPrice — a quote-based estimate with its venue,
 * block, and timestamp, not a market price. A token with no liquid
 * quote route, or with unknown decimals, returns
 * { priceUsd: null, enforceable: false, reason } and the supply is
 * refused rather than priced from a guess. No off-chain price API
 * is consulted. `deps.quoteFn` overrides the quoter (tests pass a
 * mock); `deps.getBlockNumber` overrides the block source.
 */
export async function fetchLoanTokenPriceUsd(provider, loanToken, deps = {}) {
  const token = String(loanToken || "").toLowerCase();
  const nowMs = Date.now();
  if (USD_NUMERAIRE_TOKENS.includes(token)) {
    return { priceUsd: 1, enforceable: true, reason: null, basis: "usdc_numeraire_1_to_1", venueId: null, quotedAt: nowMs, quoteBlock: null, token };
  }
  const decimals = KNOWN_TOKEN_DECIMALS[token];
  if (decimals === undefined) {
    return { priceUsd: null, enforceable: false, reason: "token_decimals_unknown", basis: "quote-based estimate: token->USDC spot quote", token };
  }
  const usdc = TOKENS.USDC.address;
  const probeAmount = 10n ** BigInt(decimals) / 100n; // 0.01 token
  let quoteBlock = null;
  try {
    const getBlockNumber = deps.getBlockNumber || ((p) => p.getBlockNumber());
    quoteBlock = await getBlockNumber(provider);
  } catch {
    quoteBlock = null;
  }
  let best = null;
  try {
    const quoteFn = deps.quoteFn || bestQuoteAcrossVenues;
    const result = await quoteFn(provider, token, usdc, probeAmount, deps);
    best = result?.best ?? result ?? null;
  } catch {
    best = null;
  }
  if (!best || best.amountOut === undefined || best.amountOut === null) {
    return { priceUsd: null, enforceable: false, reason: "no_liquid_quote_route", basis: "quote-based estimate: token->USDC spot quote", token, quotedAt: nowMs, quoteBlock };
  }
  let amountOutMinor;
  try {
    amountOutMinor = BigInt(best.amountOut);
  } catch {
    return { priceUsd: null, enforceable: false, reason: "no_liquid_quote_route", basis: "quote-based estimate: token->USDC spot quote", token, quotedAt: nowMs, quoteBlock };
  }
  if (amountOutMinor <= 0n) {
    return { priceUsd: null, enforceable: false, reason: "no_liquid_quote_route", basis: "quote-based estimate: token->USDC spot quote", token, quotedAt: nowMs, quoteBlock };
  }
  const quote = {
    token,
    probeAmountAssets: probeAmount.toString(),
    probeAmountUsdMinor: amountOutMinor.toString(),
    quotedAt: nowMs,
    quoteBlock,
    venueId: best.venueId ?? null
  };
  return { ...evaluateTokenPrice(quote, { nowMs }), token, quote };
}

/**
 * Exact simulation of one Morpho supply/withdraw transaction:
 * a read-only eth_call from the operator, plus a gas estimate.
 * It NEVER broadcasts and NEVER signs. The call reverts (and the
 * simulation fails) when the operator lacks the balance or the
 * Morpho allowance — that is the honest signal, exactly like the
 * arb executor's simulateArbExecutorCall. Returns
 * { method: "executor-eth_call", status, passed, gasEstimate,
 *   revertReason }.
 */
export async function simulateMorphoCall({ provider, operator, transaction, deps = {} } = {}) {
  const result = { method: "executor-eth_call", status: "failed", passed: false, gasEstimate: null, revertReason: null };
  if (!provider || !transaction || typeof transaction !== "object") {
    result.revertReason = "simulation_requires_provider_and_transaction";
    return result;
  }
  const call = {
    to: transaction.to,
    from: operator,
    data: transaction.data,
    value: transaction.value ?? "0"
  };
  try {
    await provider.call(call);
  } catch (error) {
    result.revertReason = String(error?.reason || error?.message || error).slice(0, 400);
    return result;
  }
  try {
    const estimate = await provider.estimateGas(call);
    result.gasEstimate = String(estimate);
  } catch {
    result.gasEstimate = null;
  }
  result.status = "passed";
  result.passed = true;
  return result;
}
