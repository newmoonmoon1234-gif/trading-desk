// Agent blockchain tools — read-only, role-gated, fully auditable.
//
// The Manager, Monitor, and Executor agents get real blockchain
// access through these tools ONLY. The enforcement lives here, in
// the tool layer, not in prose:
//
//   * Every tool is read-only. The allowed RPC method set is an
//     explicit allow-list; any state-changing method
//     (eth_sendTransaction, eth_sendRawTransaction, eth_sign, ...)
//     is rejected before any call is made, and the rejection is
//     returned as a result (never thrown past the caller) so the
//     agent can log it.
//   * Every tool is role-gated. A tool a role may not call is
//     rejected with `tool_not_allowed_for_role`. The Manager may
//     never call a simulation or verification tool that could be
//     mistaken for authorization; the Monitor may never simulate;
//     the Executor may never quote for ranking — each role gets
//     exactly the tools its job needs.
//   * Nothing here signs, broadcasts, approves, or changes a
//     safeguard, address, gate, cap, allowlist, or code. Tools take
//     addresses and calldata as inputs; they never write them
//     anywhere. A tool result is data, never an authorization.
//   * Every call goes through runAgentTool(), which returns an audit
//     record (tool, role, method, args summary, result summary,
//     status, timestamp) that the calling agent persists to the
//     operations log. A decision can always be traced to the tool
//     calls that produced its numbers.
//
// Pure module: no network, no Durable Object access. The caller
// supplies `rpc` (async (method, params) => result), which in
// production is agents.js fetchJsonRpc bound to env.BASE_RPC_URL
// (a secret, never a var) and in tests is a mock. The module never
// sees a private key, a seed, or a bearer token.
//
// Function selectors are computed at runtime with keccak256 from
// the canonical signatures (js-sha3, already a Worker dependency),
// never typed from memory — the tests pin the three selectors that
// are universal constants (balanceOf, owner, paused) and assert the
// rest are stable 4-byte selectors.

// js-sha3 is CJS: Node's ESM->CJS named-export detection cannot see
// `keccak256`, so the named import throws at load time. The default
// import binds the CJS module.exports object; this also works under
// wrangler/esbuild, which interops CJS default imports.
import sha3 from "js-sha3";
const { keccak256 } = sha3;

// --- Role + method enforcement ---------------------------------------

// The ONLY JSON-RPC methods any agent tool may ever call. Everything
// else — above all eth_sendTransaction, eth_sendRawTransaction,
// eth_sign, eth_signTransaction, eth_signTypedData, personal_*,
// wallet_*, anvil_*, hardhat_* — is rejected by runAgentTool()
// before any network call.
export const READ_ONLY_RPC_METHODS = Object.freeze([
  "eth_blockNumber",
  "eth_chainId",
  "eth_gasPrice",
  "eth_getBalance",
  "eth_getCode",
  "eth_getTransactionCount",
  "eth_call",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash"
]);

// Explicit denylist, documented so a reviewer can see the boundary
// without reconstructing it from the allow-list. Checked first:
// a denylisted method is rejected even if it somehow appeared in
// the allow-list.
export const FORBIDDEN_RPC_METHODS = Object.freeze([
  "eth_sendTransaction",
  "eth_sendRawTransaction",
  "eth_sign",
  "eth_signTransaction",
  "eth_signTypedData",
  "eth_signTypedData_v4",
  "personal_sign",
  "personal_sendTransaction",
  "personal_unlockAccount",
  "wallet_sendTransaction",
  "anvil_setBalance",
  "anvil_impersonateAccount",
  "hardhat_setBalance",
  "hardhat_impersonateAccount"
]);

// Which tools each agent role may call. The Manager (Director host)
// reads the same live data the Monitor reads, so its recommendations
// are grounded in the same numbers; it never simulates or verifies.
// The Monitor reads and reports; it never simulates. The Executor
// simulates and verifies proposals deterministically; it never quotes
// for ranking (ranking is the Director's job, fed by the scanner).
export const AGENT_TOOL_ROLES = Object.freeze({
  monitor: Object.freeze([
    "readBlockNumber",
    "readGasPrice",
    "readTokenBalance",
    "readExecutorState",
    "readQuote",
    "readMorphoPosition",
    "readApprovedRoute"
  ]),
  manager: Object.freeze([
    "readBlockNumber",
    "readGasPrice",
    "readTokenBalance",
    "readExecutorState",
    "readQuote",
    "readMorphoPosition",
    "readApprovedRoute"
  ]),
  executor: Object.freeze([
    "readBlockNumber",
    "readGasPrice",
    "readTokenBalance",
    "readExecutorState",
    "readMorphoPosition",
    "readApprovedRoute",
    "simulateExecutorCall"
  ])
});

// The RPC method each tool uses (checked against the allow-list by
// runAgentTool() — a tool whose method is not read-only can never
// run, even if it is added to a role list by mistake).
export const AGENT_TOOL_METHODS = Object.freeze({
  readBlockNumber: "eth_blockNumber",
  readGasPrice: "eth_gasPrice",
  readTokenBalance: "eth_call",
  readExecutorState: "eth_call",
  readQuote: "eth_call",
  readMorphoPosition: "eth_call",
  readApprovedRoute: "eth_call",
  simulateExecutorCall: "eth_call"
});

// --- Addresses (verified Base deployments; public, not secrets) ------

export const MORPHO_BLUE_ADDRESS = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
export const DEX_ARBITRAGE_EXECUTOR_ADDRESS = "0xd98c528da54284c47c5df4b23879c9516b1945aa";
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// --- ABI helpers (pure) ----------------------------------------------

const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const BYTES32_RE = /^0x[a-fA-F0-9]{64}$/;

export function isAddress(value) {
  return ADDRESS_RE.test(String(value || ""));
}

export function isBytes32(value) {
  return BYTES32_RE.test(String(value || ""));
}

/** 4-byte selector for a canonical function signature, e.g. "balanceOf(address)". */
export function functionSelector(signature) {
  return `0x${keccak256(signature).slice(0, 8)}`;
}

/** ABI-encode one address as a 32-byte word (12 zero bytes + address). */
export function encodeAddressArg(address) {
  if (!isAddress(address)) throw new Error(`Invalid address for ABI encoding: ${String(address || "").slice(0, 42)}`);
  return `0x${"0".repeat(24)}${String(address).toLowerCase().slice(2)}`;
}

/** ABI-encode one uint256 as a 32-byte word. */
export function encodeUint256(value) {
  const big = BigInt(value);
  if (big < 0n) throw new Error("Cannot ABI-encode a negative uint256");
  return `0x${big.toString(16).padStart(64, "0")}`;
}

/** ABI-encode one bytes32 value (must already be 32 bytes). */
export function encodeBytes32(value) {
  if (!isBytes32(value)) throw new Error(`Invalid bytes32 value: ${String(value || "").slice(0, 66)}`);
  return String(value).toLowerCase();
}

/** Decode one uint256 from a 32-byte word at `offset` (bytes) in hex data. Returns a BigInt, or null. */
export function decodeUint256Word(data, offset = 0) {
  try {
    const hex = String(data || "").startsWith("0x") ? String(data).slice(2) : String(data || "");
    const word = hex.slice(offset * 2, offset * 2 + 64);
    if (word.length !== 64 || !/^[0-9a-fA-F]+$/.test(word)) return null;
    return BigInt(`0x${word}`);
  } catch {
    return null;
  }
}

/**
 * Decode a revert reason from eth_call return data. Handles
 * Error(string) (0x08c379a0) and Panic(uint256) (0x4e487b71);
 * anything else is reported as its 4-byte selector so the raw
 * revert is never silently dropped. Returns a short string, or null
 * when the data carries no reason.
 */
export function decodeRevertReason(data) {
  try {
    const hex = String(data || "").startsWith("0x") ? String(data).slice(2) : String(data || "");
    if (hex.length < 8) return null;
    const selector = `0x${hex.slice(0, 8)}`;
    if (selector === "0x08c379a0") {
      // Error(string): selector + offset(32) + length(32) + utf8 bytes.
      const length = decodeUint256Word(data, 36);
      if (length === null || length > 10000n) return "Error(string) (undecodable)";
      const start = 68 * 2;
      const bytesHex = hex.slice(start, start + Number(length) * 2);
      const bytes = new Uint8Array(bytesHex.match(/.{1,2}/g)?.map((b) => parseInt(b, 16)) || []);
      return new TextDecoder().decode(bytes) || "Error(string) (empty)";
    }
    if (selector === "0x4e487b71") {
      const code = decodeUint256Word(data, 4);
      return `Panic(${code === null ? "?" : code.toString()})`;
    }
    return `custom_error:${selector}`;
  } catch {
    return null;
  }
}

// Selectors, computed from the canonical signatures at load time.
export const SELECTORS = Object.freeze({
  balanceOf: functionSelector("balanceOf(address)"),
  decimals: functionSelector("decimals()"),
  owner: functionSelector("owner()"),
  profitRecipient: functionSelector("profitRecipient()"),
  paused: functionSelector("paused()"),
  maxLoanAmount: functionSelector("maxLoanAmount(address)"),
  approvedRoute: functionSelector("approvedRoute(bytes32)"),
  routerKind: functionSelector("routerKind(address)"),
  quoteExactInput: functionSelector("quoteExactInput(bytes,uint256)"),
  position: functionSelector("position(bytes32,address)")
});

// --- Tool implementations (each takes rpc, returns a plain object) ---

function requireRpc(rpc) {
  if (!rpc || typeof rpc !== "function") throw new Error("Agent tool requires an rpc function (method, params) => result");
  return rpc;
}

function requireAddress(value, name) {
  if (!isAddress(value)) throw new Error(`Agent tool ${name} requires a valid address, got ${String(value || "").slice(0, 42)}`);
  return String(value).toLowerCase();
}

/** Latest block number (decimal). */
export async function readBlockNumber(rpc) {
  requireRpc(rpc);
  const result = await rpc("eth_blockNumber", []);
  if (result === null || result === undefined) throw new Error("eth_blockNumber returned no result");
  return { blockNumber: Number(BigInt(String(result))) };
}

/** Current gas price in wei and gwei. */
export async function readGasPrice(rpc) {
  requireRpc(rpc);
  const result = await rpc("eth_gasPrice", []);
  if (result === null || result === undefined) throw new Error("eth_gasPrice returned no result");
  const wei = BigInt(String(result));
  return { gasPriceWei: wei.toString(), gasPriceGwei: Number(wei) / 1e9 };
}

/**
 * ERC20 balance of `owner` in `token`, with decimals. `decimals`
 * defaults to 18 when the caller does not supply it — the raw
 * balance is always returned alongside, so a wrong decimals value
 * can never corrupt the underlying figure.
 */
export async function readTokenBalance(rpc, { token, owner, decimals = 18 } = {}) {
  requireRpc(rpc);
  const tokenAddress = requireAddress(token, "readTokenBalance.token");
  const ownerAddress = requireAddress(owner, "readTokenBalance.owner");
  const data = `${SELECTORS.balanceOf}${encodeAddressArg(ownerAddress).slice(2)}`;
  const result = await rpc("eth_call", [{ to: tokenAddress, data }, "latest"]);
  const raw = decodeUint256Word(result, 0);
  if (raw === null) throw new Error("balanceOf call returned undecodable data");
  const places = Number(decimals);
  return {
    token: tokenAddress,
    owner: ownerAddress,
    balanceRaw: raw.toString(),
    decimals: Number.isFinite(places) ? places : 18,
    balance: Number.isFinite(places) ? Number(raw) / 10 ** places : null
  };
}

/**
 * Live state of the deployed DexArbitrageExecutor: owner,
 * profitRecipient, paused flag, and per-token loan caps. All reads
 * are view calls; nothing here can change the contract.
 */
export async function readExecutorState(rpc, { executorAddress = DEX_ARBITRAGE_EXECUTOR_ADDRESS, tokens = [] } = {}) {
  requireRpc(rpc);
  const address = requireAddress(executorAddress, "readExecutorState.executorAddress");
  const code = await rpc("eth_getCode", [address, "latest"]);
  if (!code || code === "0x" || code === "0x0") throw new Error("Executor address has no code on-chain");
  const call = async (data) => rpc("eth_call", [{ to: address, data }, "latest"]);
  const ownerRaw = await call(SELECTORS.owner);
  const recipientRaw = await call(SELECTORS.profitRecipient);
  const pausedRaw = await call(SELECTORS.paused);
  const owner = decodeUint256Word(ownerRaw, 0);
  const profitRecipient = decodeUint256Word(recipientRaw, 0);
  const paused = decodeUint256Word(pausedRaw, 0);
  if (owner === null || profitRecipient === null || paused === null) {
    throw new Error("Executor state call returned undecodable data");
  }
  const toAddress = (value) => `0x${value.toString(16).padStart(64, "0").slice(24)}`;
  const maxLoanAmount = {};
  for (const token of Array.isArray(tokens) ? tokens : []) {
    if (!isAddress(token)) continue;
    const data = `${SELECTORS.maxLoanAmount}${encodeAddressArg(token).slice(2)}`;
    const cap = decodeUint256Word(await call(data), 0);
    maxLoanAmount[String(token).toLowerCase()] = cap === null ? null : cap.toString();
  }
  return {
    executorAddress: address,
    owner: toAddress(owner),
    profitRecipient: toAddress(profitRecipient),
    paused: paused !== 0n,
    maxLoanAmount
  };
}

/** Whether one route hash is approved on the deployed executor. */
export async function readApprovedRoute(rpc, { executorAddress = DEX_ARBITRAGE_EXECUTOR_ADDRESS, routeHash } = {}) {
  requireRpc(rpc);
  const address = requireAddress(executorAddress, "readApprovedRoute.executorAddress");
  if (!isBytes32(routeHash)) throw new Error("readApprovedRoute requires a 32-byte route hash");
  const data = `${SELECTORS.approvedRoute}${encodeBytes32(routeHash).slice(2)}`;
  const result = await rpc("eth_call", [{ to: address, data }, "latest"]);
  const approved = decodeUint256Word(result, 0);
  if (approved === null) throw new Error("approvedRoute call returned undecodable data");
  return { executorAddress: address, routeHash: String(routeHash).toLowerCase(), approved: approved !== 0n };
}

/**
 * One quoter read: quoteExactInput(path, amountIn) on a CL quoter.
 * Returns the first return word (amountOut) — the only figure the
 * Monitor needs for a live quote check. A quoter revert is a failed
 * tool call with the revert reason, never a zero quote.
 */
export async function readQuote(rpc, { quoter, path, amountIn } = {}) {
  requireRpc(rpc);
  const quoterAddress = requireAddress(quoter, "readQuote.quoter");
  const amount = BigInt(amountIn ?? 0);
  if (amount <= 0n) throw new Error("readQuote requires a positive amountIn");
  const pathHex = String(path || "");
  if (!/^0x[0-9a-fA-F]+$/.test(pathHex) || pathHex.length < 10) throw new Error("readQuote requires a hex-encoded path");
  // ABI-encode quoteExactInput(bytes,uint256): selector + offset(32)
  // + amount(32) + path length(32) + path bytes (padded to 32).
  const pathBytes = pathHex.slice(2);
  const paddedLength = Math.ceil(pathBytes.length / 64) * 64;
  const data =
    SELECTORS.quoteExactInput +
    encodeUint256(32).slice(2) +
    encodeUint256(amount).slice(2) +
    encodeUint256(pathBytes.length / 2).slice(2) +
    pathBytes.padEnd(paddedLength, "0");
  let result;
  try {
    result = await rpc("eth_call", [{ to: quoterAddress, data }, "latest"]);
  } catch (error) {
    throw new Error(`Quoter call reverted: ${decodeRevertReason(error?.data) || String(error?.message || error).slice(0, 200)}`);
  }
  const amountOut = decodeUint256Word(result, 0);
  if (amountOut === null) throw new Error("quoteExactInput returned undecodable data");
  return { quoter: quoterAddress, amountIn: amount.toString(), amountOut: amountOut.toString() };
}

/**
 * Morpho Blue position for (marketId, user): supplyShares,
 * borrowShares, collateral. Read-only; used by position health
 * checks. All three words are returned raw — the caller converts
 * with the market's decimals.
 */
export async function readMorphoPosition(rpc, { marketId, user } = {}) {
  requireRpc(rpc);
  if (!isBytes32(marketId)) throw new Error("readMorphoPosition requires a 32-byte market id");
  const userAddress = requireAddress(user, "readMorphoPosition.user");
  // position(bytes32,address): selector + marketId word + address word.
  const data = `${SELECTORS.position}${encodeBytes32(marketId).slice(2)}${encodeAddressArg(userAddress).slice(2)}`;
  const result = await rpc("eth_call", [{ to: MORPHO_BLUE_ADDRESS, data }, "latest"]);
  const supplyShares = decodeUint256Word(result, 0);
  const borrowShares = decodeUint256Word(result, 32);
  const collateral = decodeUint256Word(result, 64);
  if (supplyShares === null || borrowShares === null || collateral === null) {
    throw new Error("Morpho position call returned undecodable data");
  }
  return {
    marketId: String(marketId).toLowerCase(),
    user: userAddress,
    supplyShares: supplyShares.toString(),
    borrowShares: borrowShares.toString(),
    collateral: collateral.toString()
  };
}

/**
 * Exact simulation of one executor call: a read-only eth_call of
 * the supplied calldata against the executor contract. `from` MUST
 * be the executor owner — executeArbitrage is onlyOwner, so a call
 * without from reverts with OwnableUnauthorizedAccount on a live
 * node (that revert is reported honestly, not hidden). NEVER signs,
 * NEVER broadcasts. Returns { passed, revertReason }.
 */
export async function simulateExecutorCall(rpc, { executorAddress = DEX_ARBITRAGE_EXECUTOR_ADDRESS, calldata, from } = {}) {
  requireRpc(rpc);
  const address = requireAddress(executorAddress, "simulateExecutorCall.executorAddress");
  const data = String(calldata || "");
  if (!/^0x[0-9a-fA-F]+$/.test(data) || data.length < 10) throw new Error("simulateExecutorCall requires hex calldata");
  const tx = { to: address, data };
  if (from !== undefined && from !== null) {
    if (!isAddress(from)) throw new Error("simulateExecutorCall from must be a valid address when supplied");
    tx.from = String(from).toLowerCase();
  }
  try {
    await rpc("eth_call", [tx, "latest"]);
    return { executorAddress: address, passed: true, revertReason: null, from: tx.from || null };
  } catch (error) {
    const reason = decodeRevertReason(error?.data) || String(error?.message || error).slice(0, 200);
    return { executorAddress: address, passed: false, revertReason: reason, from: tx.from || null };
  }
}

const TOOL_IMPLEMENTATIONS = Object.freeze({
  readBlockNumber,
  readGasPrice,
  readTokenBalance,
  readExecutorState,
  readQuote,
  readMorphoPosition,
  readApprovedRoute,
  simulateExecutorCall
});

/**
 * The single entry point every agent uses. Enforces, in order:
 *   1. the role exists and the tool is allowed for that role;
 *   2. the tool's RPC method is in the read-only allow-list and not
 *      in the forbidden denylist;
 *   3. the tool runs with the caller-supplied rpc function.
 * Returns an audit record the caller persists to the operations log:
 * { tool, role, method, at, status, result | error, argsSummary }.
 * A rejection is a returned record, never a throw — the agent logs
 * it and continues; a tool can never crash a cycle by being refused.
 * Args are summarized (truncated, 200 chars) so no secret-shaped
 * value can leak into a log through a tool argument.
 */
export async function runAgentTool({ role, tool, args = {}, rpc, at = null } = {}) {
  const timestamp = at || new Date().toISOString();
  const summarize = (value) => String(value ?? "").slice(0, 200);
  const argsSummary = Object.fromEntries(
    Object.entries(args && typeof args === "object" ? args : {}).map(([key, value]) => [key, summarize(value)])
  );
  const audit = { tool: String(tool || ""), role: String(role || ""), at: timestamp, argsSummary };
  const allowed = AGENT_TOOL_ROLES[String(role || "")];
  if (!allowed) return { ...audit, status: "rejected", reason: `unknown_agent_role: ${String(role || "").slice(0, 50)}` };
  if (!allowed.includes(String(tool || ""))) {
    return { ...audit, status: "rejected", reason: "tool_not_allowed_for_role" };
  }
  const method = AGENT_TOOL_METHODS[String(tool || "")];
  if (!method) return { ...audit, status: "rejected", reason: `unknown_tool: ${String(tool || "").slice(0, 50)}` };
  if (FORBIDDEN_RPC_METHODS.includes(method)) {
    return { ...audit, method, status: "rejected", reason: "tool_method_forbidden" };
  }
  if (!READ_ONLY_RPC_METHODS.includes(method)) {
    return { ...audit, method, status: "rejected", reason: "tool_method_not_read_only" };
  }
  const implementation = TOOL_IMPLEMENTATIONS[String(tool || "")];
  if (typeof implementation !== "function") {
    return { ...audit, method, status: "rejected", reason: `tool_not_implemented: ${String(tool || "").slice(0, 50)}` };
  }
  try {
    const result = await implementation(rpc, args);
    return { ...audit, method, status: "ok", result };
  } catch (error) {
    return { ...audit, method, status: "failed", reason: String(error?.message || error).slice(0, 300) };
  }
}
