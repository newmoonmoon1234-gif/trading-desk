// Test-only wallet: a secp256k1 key + EIP-191 personal_sign.
//
// Node's crypto.sign applies SHA-256 even with algorithm null, so it
// cannot sign a raw EIP-191 digest — ECDSA signing is done manually
// here: R = kG via ECDH, s = k^-1(e + r*d) mod n, low-s normalized,
// and the recovery id is found empirically with the Worker's own
// recoverSignerAddress (which the frozen ethers vector already proves
// correct). The wallets this makes are random test keys, never real
// funds, never the operator key.
import crypto from "node:crypto";
import sha3 from "js-sha3";
import { recoverSignerAddress, ethereumSignedMessageHash } from "../src/domain/operator-auth.js";

const { keccak256 } = sha3;

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function modInv(a, m) {
  let [oldR, r] = [((a % m) + m) % m, m];
  let [oldS, s] = [1n, 0n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  return ((oldS % m) + m) % m;
}

/** Generate a random test wallet: { address, privateKey } (Buffer). */
export function makeTestWallet() {
  const privateKey = crypto.randomBytes(32);
  const ecdh = crypto.createECDH("secp256k1");
  ecdh.setPrivateKey(privateKey);
  const pub = ecdh.getPublicKey(null, "uncompressed");
  const hash = keccak256(new Uint8Array([...pub.subarray(1, 33), ...pub.subarray(33, 65)]));
  return { address: `0x${hash.slice(-40)}`, privateKey };
}

// Deterministic test operator wallet (fixed test-only key, no funds,
// never the real operator key): private key
// 0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.
// Route-level tests set env.OPERATOR_ADDRESS to this address so the
// operator can actually sign logins. The same key produced the frozen
// ethers signature vector in test/operator-auth.test.js.
export const OPERATOR_TEST_PRIVATE_KEY = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

export function makeOperatorWallet() {
  const privateKey = Buffer.from(OPERATOR_TEST_PRIVATE_KEY.slice(2), "hex");
  const ecdh = crypto.createECDH("secp256k1");
  ecdh.setPrivateKey(privateKey);
  const pub = ecdh.getPublicKey(null, "uncompressed");
  const hash = keccak256(new Uint8Array([...pub.subarray(1, 33), ...pub.subarray(33, 65)]));
  return { address: `0x${hash.slice(-40)}`, privateKey };
}

/** Headers that carry a login session (X-Wallet-Address + X-Wallet-Session). */
export function sessionHeaders(session) {
  return {
    "x-wallet-address": session.address,
    "x-wallet-session": session.sessionToken
  };
}

/**
 * Full wallet login against the route handler: challenge issuance,
 * personal_sign, verify. `callApi` is the test file's
 * (env, method, path, opts) helper. Returns
 * { address, sessionToken, account }. Throws when any step fails.
 * termsAccepted / privacyAccepted default to true (both boxes
 * checked); pass false to test the entry gate.
 */
export async function loginWallet(callApi, env, wallet, { termsAccepted = true, privacyAccepted = true } = {}) {
  const challengeRes = await callApi(env, "POST", "/api/operations/wallet", {
    body: { account: wallet.address, chainId: "8453", isBase: true }
  });
  if (challengeRes.status !== 200) {
    throw new Error(`login challenge failed (${challengeRes.status}): ${challengeRes.text}`);
  }
  // Test harnesses differ: some callApi helpers return `json`, others `data`.
  const challengeBody = challengeRes.json ?? challengeRes.data;
  const challenge = challengeBody?.challenge;
  if (!challenge?.message) throw new Error("login challenge response has no message to sign");
  const signature = signMessage(wallet, challenge.message);
  const verifyRes = await callApi(env, "POST", "/api/operations/wallet/verify", {
    body: {
      address: wallet.address,
      message: challenge.message,
      signature,
      termsAccepted,
      privacyAccepted
    }
  });
  if (verifyRes.status !== 200) {
    throw new Error(`login verify failed (${verifyRes.status}): ${verifyRes.text}`);
  }
  const verifyBody = verifyRes.json ?? verifyRes.data;
  return { address: wallet.address, sessionToken: verifyBody.sessionToken, account: verifyBody.account };
}

/** Sign an EIP-191 message with the test wallet. Returns a 0x signature. */
export function signMessage(wallet, message) {
  const d = BigInt(`0x${wallet.privateKey.toString("hex")}`);
  const e = BigInt(`0x${ethereumSignedMessageHash(message)}`);
  let r = 0n;
  let s = 0n;
  while (r === 0n || s === 0n) {
    const k = (BigInt(`0x${crypto.randomBytes(32).toString("hex")}`) % (N - 1n)) + 1n;
    const ecdh = crypto.createECDH("secp256k1");
    ecdh.setPrivateKey(Buffer.from(k.toString(16).padStart(64, "0"), "hex"));
    const R = ecdh.getPublicKey(null, "uncompressed");
    r = BigInt(`0x${R.subarray(1, 33).toString("hex")}`) % N;
    if (r === 0n) continue;
    s = (modInv(k, N) * (e + r * d)) % N;
    if (s > N / 2n) s = N - s;
  }
  const hex = (value) => value.toString(16).padStart(64, "0");
  for (const v of [0, 1]) {
    const signature = `0x${hex(r)}${hex(s)}${v.toString(16).padStart(2, "0")}`;
    if (recoverSignerAddress(message, signature) === wallet.address.toLowerCase()) return signature;
  }
  throw new Error("Could not determine the recovery id for the test signature");
}
