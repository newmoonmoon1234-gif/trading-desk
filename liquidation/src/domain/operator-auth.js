// Operator wallet authentication — signed login challenge (SIWE-lite).
//
// The connected operator wallet + an explicit Approve click + a wallet
// signature is the authorization for every operator action. There is no
// shared operator token and no typed approval phrase anymore (removed by
// owner direction 2026-11-29). The wallet is the only key, so the binding
// between "who signed" and "who acts" must be airtight and server-side.
//
// How it works:
//   1. The client asks the server for a login challenge for an address.
//      The server returns a short-lived, single-use nonce bound to that
//      address and a message to sign.
//   2. The wallet signs the message with `personal_sign` (EIP-191).
//   3. The server recovers the signer from the signature with pure-JS
//      secp256k1 recovery (no ethers/viem in the Worker — only js-sha3),
//      and only issues a session when the recovered address equals the
//      claimed address.
//   4. The session token is the login proof for desk data. Operator
//      actions additionally require the session address to equal the
//      configured OPERATOR_ADDRESS, enforced in the router AND inside
//      the Executor/Manager methods (defense in depth).
//
// A client-supplied address with no signature is a claim, not proof —
// it is never accepted as authorization. `recordConnectedWallet` still
// records the claimed wallet for the wallet panel and Operations Room
// events, but nothing security-relevant trusts it.
//
// Entry gate: before a session is created the caller must also accept
// the Terms of Service and the Privacy Policy (both flags, recorded per
// account at login). See `acceptanceRequired` / `recordAcceptance` in
// wallet-accounts.js.

import sha3 from "js-sha3";

const { keccak256 } = sha3;

// ---------------------------------------------------------------- secp256k1
// Curve parameters (secp256k1): y^2 = x^3 + 7 over F(p).
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
};

function mod(a, m = P) {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modInv(a, m = P) {
  // Extended Euclidean algorithm. a must be non-zero mod m.
  let [oldR, r] = [mod(a, m), m];
  let [oldS, s] = [1n, 0n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  if (oldR !== 1n) return null;
  return mod(oldS, m);
}

function pointAdd(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (a.x === b.x && mod(a.y + b.y) === 0n) return null;
  let m;
  if (a.x === b.x && a.y === b.y) {
    // Point doubling: m = (3x^2) / (2y).
    const inv = modInv(mod(2n * a.y));
    if (inv === null) return null;
    m = mod(3n * a.x * a.x * inv);
  } else {
    const inv = modInv(mod(b.x - a.x));
    if (inv === null) return null;
    m = mod(mod(b.y - a.y) * inv);
  }
  const x = mod(m * m - a.x - b.x);
  const y = mod(m * (a.x - x) - a.y);
  return { x, y };
}

function pointMul(k, point = G) {
  let result = null;
  let addend = point;
  let scalar = k;
  while (scalar > 0n) {
    if (scalar & 1n) result = pointAdd(result, addend);
    addend = pointAdd(addend, addend);
    scalar >>= 1n;
  }
  return result;
}

// ---------------------------------------------------------------- hex helpers

export function hexToBytes(hex) {
  const clean = String(hex || "").replace(/^0x/, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes) {
  return `0x${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function isValidAddress(address) {
  return /^0x[0-9a-fA-F]{40}$/.test(String(address || ""));
}

export function normalizeAddress(address) {
  return isValidAddress(address) ? String(address).toLowerCase() : null;
}

export function isOperatorAddress(address, operatorAddress) {
  const a = normalizeAddress(address);
  const o = normalizeAddress(operatorAddress);
  return Boolean(a && o && a === o);
}

// ------------------------------------------------------- EIP-191 message hash

export function ethereumSignedMessageHash(message) {
  const bytes = new TextEncoder().encode(String(message));
  const prefix = `\u0019Ethereum Signed Message:\n${bytes.length}`;
  const prefixBytes = new TextEncoder().encode(prefix);
  const combined = new Uint8Array(prefixBytes.length + bytes.length);
  combined.set(prefixBytes, 0);
  combined.set(bytes, prefixBytes.length);
  return keccak256(combined);
}

// ------------------------------------------------------------- signature recovery

/**
 * Recover the signer address from an EIP-191 personal_sign signature.
 * Returns the checksummed-lowercase address, or null when the signature
 * is malformed or the recovered point is not on the curve.
 */
export function recoverSignerAddress(message, signatureHex) {
  const sig = hexToBytes(signatureHex);
  if (!sig || sig.length !== 65) return null;
  const r = BigInt(`0x${[...sig.slice(0, 32)].map((b) => b.toString(16).padStart(2, "0")).join("")}`);
  const s = BigInt(`0x${[...sig.slice(32, 64)].map((b) => b.toString(16).padStart(2, "0")).join("")}`);
  let v = sig[64];
  if (v === 27 || v === 28) v -= 27;
  if (v !== 0 && v !== 1) return null;
  if (r <= 0n || r >= N || s <= 0n || s >= N) return null;

  const hashBytes = hexToBytes(ethereumSignedMessageHash(message));
  const e = BigInt(`0x${[...hashBytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`);

  // Recover R from r and the recovery id, then Q = r^-1 (sR - eG).
  // Ethereum's v (27/28, normalized to 0/1) encodes only the parity of
  // R's y-coordinate; the x-coordinate is r itself. (The alternate
  // x = r + n case has probability ~2^-128 and Ethereum never emits it.)
  const x = r;
  if (x >= P) return null;
  // y^2 = x^3 + 7; y = alpha^((p+1)/4) mod p (p % 4 == 3).
  const alpha = mod(x * x * x + 7n);
  let y = modPow(alpha, (P + 1n) / 4n, P);
  if (mod(y * y) !== alpha) return null;
  // The recovery id selects the parity of y.
  if ((y & 1n) !== BigInt(v)) y = mod(-y);
  const R = { x, y };
  // Sanity: R must be on the curve (it is by construction) and nR = infinity.
  const rInv = modInv(r, N);
  if (rInv === null) return null;
  const sR = pointMul(s, R);
  const eG = pointMul(e, G);
  const negEG = eG ? { x: eG.x, y: mod(-eG.y) } : null;
  const Q = pointAdd(sR, negEG);
  if (!Q) return null;
  const Qr = pointMul(rInv, Q);
  if (!Qr) return null;
  // Address = last 20 bytes of keccak256(x || y), each 32 bytes big-endian.
  const xBytes = bigIntToBytes32(Qr.x);
  const yBytes = bigIntToBytes32(Qr.y);
  const pub = new Uint8Array(64);
  pub.set(xBytes, 0);
  pub.set(yBytes, 32);
  const digest = keccak256(pub);
  return `0x${digest.slice(-40)}`;
}

function bigIntToBytes32(value) {
  const hex = value.toString(16).padStart(64, "0");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function modPow(base, exp, m) {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = mod(result * b, m);
    b = mod(b * b, m);
    e >>= 1n;
  }
  return result;
}

// ------------------------------------------------------------------- challenges

export const LOGIN_MESSAGE_PREFIX = "Flashloan.Click Ops Deck login";
export const LOGIN_CHALLENGE_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const LOGIN_CHALLENGE_BYTES = 16;

/**
 * Build the exact message the wallet signs. The message binds the login
 * to one address, one nonce, and one issue time, so a signature cannot
 * be replayed for another wallet or another login.
 */
export function buildLoginMessage(address, nonce, issuedAtIso) {
  return `${LOGIN_MESSAGE_PREFIX}\n\nWallet: ${address}\nNonce: ${nonce}\nIssued: ${issuedAtIso}`;
}

export function createLoginChallenge(address, { now = Date.now(), randomBytes = null } = {}) {
  const normalized = normalizeAddress(address);
  if (!normalized) return null;
  const issuedAt = new Date(now).toISOString();
  const nonceBytes = randomBytes || crypto.getRandomValues(new Uint8Array(LOGIN_CHALLENGE_BYTES));
  const nonce = [...nonceBytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  const message = buildLoginMessage(normalized, nonce, issuedAt);
  return {
    address: normalized,
    nonce,
    message,
    issuedAt,
    expiresAt: now + LOGIN_CHALLENGE_TTL_MS,
  };
}

/**
 * Validate a presented login: the challenge must exist, match this
 * address, be unexpired and unused, and the signature must recover to
 * the claimed address. Returns { ok: true, address } or
 * { ok: false, reason }.
 */
export function verifyLoginSignature({ address, message, signature, challenge, now = Date.now() }) {
  const normalized = normalizeAddress(address);
  if (!normalized) return { ok: false, reason: "invalid_address" };
  if (!challenge || typeof challenge !== "object") return { ok: false, reason: "no_challenge" };
  if (normalizeAddress(challenge.address) !== normalized) return { ok: false, reason: "challenge_address_mismatch" };
  if (challenge.used) return { ok: false, reason: "challenge_already_used" };
  if (typeof challenge.expiresAt === "number" && now > challenge.expiresAt) {
    return { ok: false, reason: "challenge_expired" };
  }
  if (typeof message !== "string" || message !== challenge.message) {
    return { ok: false, reason: "message_mismatch" };
  }
  const recovered = recoverSignerAddress(message, signature);
  if (!recovered) return { ok: false, reason: "invalid_signature" };
  if (normalizeAddress(recovered) !== normalized) return { ok: false, reason: "signature_address_mismatch" };
  return { ok: true, address: normalized };
}
