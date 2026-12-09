// scanner/live-executor.mjs
//
// RETIRED as an executor. The old maybeExecuteOne() signed and
// broadcast with the operator private key and could never reach broadcast
// anyway (A2/A3 R1: it used SLIPPAGE_BPS without defining it).
//
// The preserved logic lives in scanner/prepare.mjs:
//   * buildProposal / prepareProposal — fresh re-validation, fresh
//     quote, 5-pass minProfit/L1-fee fixed-point solve, all safeguard
//     checks, exact eth_call, post-simulation HF re-check.
//   * signAndBroadcastApprovedTx — auto-mode ONLY: signs locally after
//     the Worker returns { status: "approved" } for that exact
//     proposalId, gated by AUTO_SIGNING_ENABLED === "true", after a
//     field-for-field check of the returned tx. The key never leaves
//     this process.
//   * parseSnipeExecutedFromReceipt — SnipeExecuted receipt parsing.
//
// maybeExecuteOne is intentionally NOT exported anymore: anything
// still importing it fails loudly at import time instead of silently
// running the old private-key path. There is exactly one executor
// now — prepare.mjs — and index.mjs no longer calls it directly;
// execution goes through prep + Worker approval (see index.mjs).

export {
  buildProposal,
  prepareProposal,
  signAndBroadcastApprovedTx,
  parseSnipeExecutedFromReceipt,
  computeCandidateId,
  computeProposalId,
  computeMinDebtOut,
  requiredProfit,
  SLIPPAGE_BPS,
  SNIPE_EXECUTED_TOPIC0
} from "./prepare.mjs";
