// Wallet-signing tests (test/wallet-signing.test.js).
//
// What CAN be tested in node:
//   * The pure validation the Worker runs before returning a tx
//     (validateWalletTransaction in src/domain/risk.js): exact match,
//     destination, chain, tamper rejection.
//   * The guard contract the UI must satisfy before calling
//     eth_sendTransaction, verified BOTH by reading public/app.js as
//     source text (destination re-check, verbatim params, 4001
//     handling) AND by driving a mock window.ethereum through a small
//     harness that mirrors the UI guard in public/app.js:731-790.
//     The harness is labelled as a mirror, not as the UI itself.
// What CANNOT be tested in node (open item, needs a live browser):
//   * public/app.js itself: its functions close over module-level
//     `state` / `wallet` / `document` / `window.ethereum` and are not
//     exported, so no unit can import approveProposal() and call it.
//     The real eth_sendTransaction call therefore needs a
//     browser-capable agent against the B1 backend.
//   * Any real signature or broadcast.
// NOTE: importing src/domain/risk.js statically imports js-sha3.
// Until `npm install` runs, every test below is skipped except the
// loader test, which fails loudly with the import error.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

let Risk = null;
let loadError = null;
try {
  Risk = await import("../src/domain/risk.js");
} catch (error) {
  loadError = error;
}
const loaded = Risk !== null;
const needsRisk = { skip: !loaded };

test("src/domain/risk.js loads (needs js-sha3 installed)", () => {
  if (!loaded) assert.fail(`src/domain/risk.js could not be imported: ${loadError?.message}`);
  assert.equal(typeof Risk.validateWalletTransaction, "function");
});

const SNIPER = "0x9caC50F1caFB989E026424feEf8d127F195C3345";
const TX_DATA = `0xf888570b${"ab".repeat(64)}`;
// Removed-phrase fixture: the string the UI must NOT contain anymore.
const PHRASE = "EXECUTE ONE BASE LIQUIDATION";

function makeProposal() {
  return {
    borrower: "0x0000000000000000000000000000000000000001",
    chainId: 8453,
    calldataHash: Risk.computeCalldataHash(TX_DATA),
    transaction: {
      to: SNIPER,
      data: TX_DATA,
      dataHash: Risk.computeCalldataHash(TX_DATA),
      value: "0",
      gasLimit: "450000",
      maxFeePerGas: "100000000",
      maxPriorityFeePerGas: "10000000",
      chainId: 8453
    }
  };
}

test("the approve-response transaction validates exactly before any signing", needsRisk, () => {
  const proposal = makeProposal();
  const tx = { ...proposal.transaction };
  assert.deepEqual(Risk.validateWalletTransaction(tx, proposal), { eligible: true, valid: true, reasons: [] });
  assert.equal(tx.to, SNIPER);
  assert.equal(tx.chainId, 8453);
  assert.equal(tx.value, "0");
});

test("a wallet must never sign a transaction whose destination is not the sniper contract", needsRisk, () => {
  const proposal = makeProposal();
  const wrong = { ...proposal.transaction, to: "0x0000000000000000000000000000000000000002" };
  const result = Risk.validateWalletTransaction(wrong, proposal);
  assert.equal(result.eligible, false);
  assert.ok(result.reasons.includes("transaction_to_mismatch"));
});

test("a wallet must never sign a transaction for the wrong chain or with a changed value", needsRisk, () => {
  const proposal = makeProposal();
  assert.ok(Risk.validateWalletTransaction({ ...proposal.transaction, chainId: 1 }, proposal).reasons.includes("transaction_chain_mismatch"));
  assert.ok(Risk.validateWalletTransaction({ ...proposal.transaction, value: "1" }, proposal).reasons.includes("transaction_value_mismatch"));
});

test("a wallet must never sign tampered calldata or a changed gas limit", needsRisk, () => {
  const proposal = makeProposal();
  const tampered = Risk.validateWalletTransaction({ ...proposal.transaction, data: `0xf888570b${"cd".repeat(64)}` }, proposal);
  assert.ok(tampered.reasons.includes("calldata_hash_mismatch"));
  const gasChanged = Risk.validateWalletTransaction({ ...proposal.transaction, gasLimit: "999999" }, proposal);
  assert.ok(gasChanged.reasons.includes("transaction_gas_limit_mismatch"));
});

// --- Mock-ethereum harness ----------------------------------------------
// Mirrors the guard in public/app.js approveProposal() (lines ~749-766):
// refuse when there is no usable transaction, refuse when the
// destination is not the executor contract, otherwise pass the exact
// approve-response transaction object VERBATIM to eth_sendTransaction.
async function submitViaWalletGuard(tx, ethereum, executorAddress) {
  if (!tx || typeof tx !== "object" || !tx.to || tx.data == null) {
    throw new Error("Backend did not return a wallet transaction; nothing was sent to the wallet.");
  }
  if (String(tx.to).toLowerCase() !== executorAddress.toLowerCase()) {
    throw new Error("Approve response destination does not match the executor contract. Aborted — nothing was sent to the wallet.");
  }
  return ethereum.request({ method: "eth_sendTransaction", params: [tx] });
}

function mockEthereum({ hash = `0x${"d".repeat(64)}`, rejectCode = null } = {}) {
  const calls = [];
  return {
    calls,
    request: async (args) => {
      calls.push(structuredClone(args));
      if (rejectCode) {
        const error = new Error("User denied transaction signature");
        error.code = rejectCode;
        throw error;
      }
      return hash;
    }
  };
}

test("mock wallet: the approve-response transaction is passed to eth_sendTransaction verbatim, unmodified", needsRisk, async () => {
  const proposal = makeProposal();
  const tx = { ...proposal.transaction };
  const before = structuredClone(tx);
  const ethereum = mockEthereum();
  const hash = await submitViaWalletGuard(tx, ethereum, SNIPER);
  assert.equal(hash, `0x${"d".repeat(64)}`);
  assert.equal(ethereum.calls.length, 1);
  assert.equal(ethereum.calls[0].method, "eth_sendTransaction");
  assert.deepEqual(ethereum.calls[0].params, [before]);
  assert.deepEqual(tx, before, "the tx object must not be mutated before signing");
});

test("mock wallet: a wrong-destination transaction never reaches eth_sendTransaction", needsRisk, async () => {
  const proposal = makeProposal();
  const ethereum = mockEthereum();
  await assert.rejects(
    () => submitViaWalletGuard({ ...proposal.transaction, to: "0x0000000000000000000000000000000000000002" }, ethereum, SNIPER),
    /does not match the executor contract/
  );
  assert.equal(ethereum.calls.length, 0);
});

test("mock wallet: a 4001 rejection sends nothing and leaves the proposal awaiting approval", needsRisk, async () => {
  const proposal = makeProposal();
  const ethereum = mockEthereum({ rejectCode: 4001 });
  let caught = null;
  try {
    await submitViaWalletGuard({ ...proposal.transaction }, ethereum, SNIPER);
  } catch (error) {
    caught = error;
  }
  assert.ok(caught);
  assert.equal(caught.code, 4001);
  // Exactly one wallet call was attempted and it was rejected in the
  // wallet; no hash was returned, so no submit-tx may follow.
  assert.equal(ethereum.calls.length, 1);
});

// --- public/app.js source contract ---------------------------------------
// app.js is not importable as a unit (module-level state/document), so
// these assertions tie the mirror harness above to the real UI code.

test("public/app.js contains the verbatim eth_sendTransaction call, the destination guard, and 4001 handling", async () => {
  const appPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public/app.js");
  const source = await fs.readFile(appPath, "utf8");
  assert.ok(source.includes("eth_sendTransaction"), "app.js must call eth_sendTransaction");
  assert.ok(source.includes("params: [tx]"), "app.js must pass the tx verbatim as params: [tx]");
  assert.ok(source.includes("verbatim, unmodified"), "app.js must document the verbatim pass-through");
  assert.ok(source.includes('String(tx.to).toLowerCase() !== EXECUTOR_ADDRESS.toLowerCase()'), "app.js must re-check the destination before signing");
  assert.ok(source.includes("4001"), "app.js must handle wallet rejection code 4001");
  assert.ok(source.includes('const EXECUTOR_ADDRESS = "0x9caC50F1caFB989E026424feEf8d127F195C3345"'), "app.js executor address must be the sniper contract");
  // The typed approval phrase is removed (owner direction 2026-11-29):
  // the authorization is the verified operator wallet + the explicit
  // Approve click + the wallet signature — no phrase in the UI.
  assert.ok(!source.includes(PHRASE), "app.js must not contain the removed approval phrase");
  assert.ok(!source.includes("confirmationPhrase"), "app.js must not send a confirmation phrase");
  assert.ok(source.includes("isOperatorWallet"), "app.js must gate approval on the operator wallet");
  assert.ok(source.includes("0x2105"), "app.js must reference Base chain 0x2105");
  // No private-key handling anywhere in the UI: no key env var, no
  // ethers Wallet construction, no local signing call.
  assert.ok(!source.includes("OWNER_PRIVATE_KEY"), "app.js must not reference OWNER_PRIVATE_KEY");
  assert.ok(!source.includes("new Wallet("), "app.js must not construct a signing wallet");
  assert.ok(!source.includes("signTransaction"), "app.js must not sign locally (the wallet signs via eth_sendTransaction)");
});

test("no typed approval phrase anywhere in the server: the operator wallet + Approve click + wallet signature is the authorization", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const agents = await fs.readFile(path.join(root, "src/agents.js"), "utf8");
  const index = await fs.readFile(path.join(root, "src/index.js"), "utf8");
  for (const phrase of ['"EXECUTE ONE BASE LIQUIDATION"', '"ENABLE AUTO EXECUTION"']) {
    assert.ok(!agents.includes(phrase), `agents.js must not contain the removed phrase ${phrase}`);
    assert.ok(!index.includes(phrase), `src/index.js must not contain the removed phrase ${phrase}`);
  }
  assert.ok(agents.includes("requireOperatorWallet"), "agents.js must enforce the operator-wallet binding in the operator methods");
  assert.ok(index.includes("function requireOperator"), "src/index.js must gate operator actions on the operator wallet");
  assert.ok(index.includes("verifyWalletLogin"), "src/index.js must verify the signed wallet login");
});
