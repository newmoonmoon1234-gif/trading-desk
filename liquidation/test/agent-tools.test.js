// Agent-tools tests (src/domain/agent-tools.js, pure + mock RPC).
// The tool layer is the agents' blockchain access: read-only RPC,
// role-gated, no send/sign method can ever be reached, and every
// call returns an audit record. A mock RPC stands in for the chain.
import test from "node:test";
import assert from "node:assert/strict";
import sha3 from "js-sha3";
import {
  AGENT_TOOL_ROLES,
  FORBIDDEN_RPC_METHODS,
  READ_ONLY_RPC_METHODS,
  SELECTORS,
  decodeRevertReason,
  decodeUint256Word,
  encodeAddressArg,
  encodeUint256,
  runAgentTool
} from "../src/domain/agent-tools.js";

const { keccak256 } = sha3;

const EXECUTOR = "0xd98c528da54284c47c5df4b23879c9516b1945aa";
const OPERATOR = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";
const WETH = "0x4200000000000000000000000000000000000006";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const QUOTER_V2 = "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a";

const selector = (sig) => `0x${keccak256(sig).slice(0, 8)}`;
const word = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;

function encodeRevertReason(reason) {
  const bytes = Buffer.from(reason, "utf8");
  const padded = Buffer.concat([bytes, Buffer.alloc((32 - (bytes.length % 32)) % 32)]);
  return `${selector("Error(string)")}${word(32).slice(2)}${word(bytes.length).slice(2)}${padded.toString("hex")}`;
}

test("encoding helpers produce 32-byte words", () => {
  assert.equal(encodeAddressArg(OPERATOR), `0x${"0".repeat(24)}6e57597d15e7069e60b2b98f136b1e109c23cbf2`);
  assert.equal(encodeUint256(1000), `0x${"0".repeat(61)}3e8`);
  assert.equal(decodeUint256Word(word(1234567)), 1234567n);
  assert.equal(decodeUint256Word("0x"), null);
});

test("decodeRevertReason understands Error(string) and Panic(uint256)", () => {
  assert.equal(decodeRevertReason(encodeRevertReason("Route not approved")), "Route not approved");
  assert.equal(decodeRevertReason(`${selector("Panic(uint256)")}${word(17).slice(2)}`), "Panic(17)");
  assert.equal(decodeRevertReason(""), null);
  assert.equal(decodeRevertReason("boom"), null);
});

test("readBlockNumber and readGasPrice decode hex RPC results", async () => {
  const rpc = async (method) => {
    if (method === "eth_blockNumber") return "0x1e240";
    if (method === "eth_gasPrice") return "0x3b9aca00";
    throw new Error(`unexpected ${method}`);
  };
  const block = await runAgentTool({ role: "monitor", tool: "readBlockNumber", args: {}, rpc });
  assert.equal(block.status, "ok");
  assert.equal(block.result.blockNumber, 123456);
  assert.equal(block.role, "monitor");
  assert.ok(block.at);
  const gas = await runAgentTool({ role: "monitor", tool: "readGasPrice", args: {}, rpc });
  assert.equal(gas.status, "ok");
  assert.equal(gas.result.gasPriceGwei, 1);
});

test("readTokenBalance decodes balanceOf with decimals", async () => {
  const rpc = async (method, params) => {
    assert.equal(method, "eth_call");
    assert.equal(params[0].to.toLowerCase(), USDC.toLowerCase());
    return word(2500000000n);
  };
  const record = await runAgentTool({ role: "monitor", tool: "readTokenBalance", args: { token: USDC, owner: OPERATOR, decimals: 6 }, rpc });
  assert.equal(record.status, "ok");
  assert.equal(record.result.balance, 2500);
  assert.equal(record.result.balanceRaw, "2500000000");
  assert.equal(record.result.token, USDC.toLowerCase());
});

test("readExecutorState reads owner, profitRecipient, paused, and loan caps", async () => {
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return "0x60006000";
    assert.equal(method, "eth_call");
    const data = String(params[0].data);
    if (data.startsWith(SELECTORS.owner)) return `0x${"0".repeat(24)}${OPERATOR.slice(2).toLowerCase()}`;
    if (data.startsWith(SELECTORS.profitRecipient)) return `0x${"0".repeat(24)}${OPERATOR.slice(2).toLowerCase()}`;
    if (data.startsWith(SELECTORS.paused)) return word(0);
    if (data.startsWith(SELECTORS.maxLoanAmount)) return word(3000000000000000000n);
    throw new Error(`unexpected selector ${data.slice(0, 10)}`);
  };
  const record = await runAgentTool({
    role: "monitor", tool: "readExecutorState",
    args: { executorAddress: EXECUTOR, tokens: [WETH, USDC] }, rpc
  });
  assert.equal(record.status, "ok");
  assert.equal(record.result.owner, OPERATOR.toLowerCase());
  assert.equal(record.result.paused, false);
  assert.equal(record.result.maxLoanAmount[WETH.toLowerCase()], "3000000000000000000");
});

test("readApprovedRoute and readQuote decode their results", async () => {
  const routeHash = `0x${"ab".repeat(32)}`;
  // CL path WETH -> USDC, fee 500 (0x0001f4), as the scanner encodes it.
  const clPath = `${WETH}0001f4${USDC.slice(2)}`;
  const rpc = async (method, params) => {
    const data = String(params[0].data);
    if (data.startsWith(SELECTORS.approvedRoute)) return word(0);
    if (data.startsWith(SELECTORS.quoteExactInput)) return word(1234567n);
    throw new Error(`unexpected ${data.slice(0, 10)}`);
  };
  const route = await runAgentTool({ role: "monitor", tool: "readApprovedRoute", args: { executorAddress: EXECUTOR, routeHash }, rpc });
  assert.equal(route.status, "ok");
  assert.equal(route.result.approved, false);
  const quote = await runAgentTool({ role: "monitor", tool: "readQuote", args: { quoter: QUOTER_V2, path: clPath, amountIn: "1000000000000000000" }, rpc });
  assert.equal(quote.status, "ok");
  assert.equal(quote.result.amountOut, "1234567");
});

test("simulateExecutorCall passes on success and reports the revert reason on failure", async () => {
  const passRpc = async () => "0x";
  const passed = await runAgentTool({ role: "executor", tool: "simulateExecutorCall", args: { executorAddress: EXECUTOR, calldata: "0x12345678abcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcd", from: OPERATOR }, rpc: passRpc });
  assert.equal(passed.status, "ok");
  assert.equal(passed.result.passed, true);

  const revertData = encodeRevertReason("Route not approved");
  const failRpc = async () => {
    const error = new Error("call reverted");
    error.data = revertData;
    throw error;
  };
  const failed = await runAgentTool({ role: "executor", tool: "simulateExecutorCall", args: { executorAddress: EXECUTOR, calldata: "0x12345678abcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcd", from: OPERATOR }, rpc: failRpc });
  assert.equal(failed.status, "ok");
  assert.equal(failed.result.passed, false);
  assert.equal(failed.result.revertReason, "Route not approved");
});

test("role gating: monitor cannot simulate, executor cannot quote, unknown tools are rejected, RPC is never called on rejection", async () => {
  let calls = 0;
  const rpc = async () => { calls++; return "0x"; };
  const sim = await runAgentTool({ role: "monitor", tool: "simulateExecutorCall", args: { executorAddress: EXECUTOR, calldata: "0x12345678abcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcdabcd" }, rpc });
  assert.equal(sim.status, "rejected");
  assert.equal(sim.reason, "tool_not_allowed_for_role");
  const quote = await runAgentTool({ role: "executor", tool: "readQuote", args: {}, rpc });
  assert.equal(quote.status, "rejected");
  assert.equal(quote.reason, "tool_not_allowed_for_role");
  const unknown = await runAgentTool({ role: "monitor", tool: "sendTransaction", args: {}, rpc });
  assert.equal(unknown.status, "rejected");
  assert.equal(unknown.reason, "tool_not_allowed_for_role");
  const badRole = await runAgentTool({ role: "user", tool: "readBlockNumber", args: {}, rpc });
  assert.equal(badRole.status, "rejected");
  assert.match(badRole.reason, /^unknown_agent_role/);
  assert.equal(calls, 0, "a rejected call must never reach the RPC");
});

test("no send/sign method is in the read-only allow-list", () => {
  for (const method of FORBIDDEN_RPC_METHODS) {
    assert.equal(READ_ONLY_RPC_METHODS.includes(method), false, method);
  }
  assert.ok(READ_ONLY_RPC_METHODS.includes("eth_call"));
  assert.ok(!AGENT_TOOL_ROLES.monitor.includes("simulateExecutorCall"));
  assert.ok(AGENT_TOOL_ROLES.executor.includes("simulateExecutorCall"));
  assert.ok(AGENT_TOOL_ROLES.manager.includes("readQuote"));
});

test("bad addresses and amounts fail before any RPC call", async () => {
  let calls = 0;
  const rpc = async () => { calls++; return "0x"; };
  const bad = await runAgentTool({ role: "monitor", tool: "readTokenBalance", args: { token: "not-an-address", owner: OPERATOR, decimals: 6 }, rpc });
  assert.equal(bad.status, "failed");
  assert.match(bad.reason, /requires a valid address/);
  const badAmount = await runAgentTool({ role: "monitor", tool: "readQuote", args: { quoter: QUOTER_V2, path: "0x1234", amountIn: "-1" }, rpc });
  assert.equal(badAmount.status, "failed");
  assert.match(badAmount.reason, /positive amountIn/);
  assert.equal(calls, 0);
});
