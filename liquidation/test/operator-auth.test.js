// Tests for the signed wallet-login challenge (operator-auth.js).
//
// The signature vector below was produced with ethers.js
// (wallet 0x0123456789abcdef...cdef, personal_sign / signMessage) and
// independently verified with ethers.verifyMessage before being frozen
// here — the Worker recovery must reproduce the same address.

import test from "node:test";
import assert from "node:assert/strict";
import {
  recoverSignerAddress,
  buildLoginMessage,
  createLoginChallenge,
  verifyLoginSignature,
  isOperatorAddress,
  normalizeAddress,
  ethereumSignedMessageHash,
} from "../src/domain/operator-auth.js";

const KNOWN = {
  address: "0xFCAd0B19bB29D4674531d6f115237E16AfCE377c",
  message:
    "Flashloan.Click Ops Deck login\n\nWallet: 0xFCAd0B19bB29D4674531d6f115237E16AfCE377c\nNonce: testnonce123\nIssued: 2026-11-29T00:00:00.000Z",
  signature:
    "0x2cc570e866a1a09dbd639597da17ac424bcf0b0bc76ba2d86881b4683b88d97137a9252245018fbba96d783298489f228f5e851c1b7f0e1a0f410d6029edc2ae1c",
};

const OPERATOR = "0x6E57597d15E7069e60b2b98F136b1e109C23cBf2";

test("recoverSignerAddress recovers the known ethers signature", () => {
  assert.equal(recoverSignerAddress(KNOWN.message, KNOWN.signature), KNOWN.address.toLowerCase());
});

test("recoverSignerAddress never recovers a tampered message to the signer", () => {
  const recovered = recoverSignerAddress(`${KNOWN.message} tampered`, KNOWN.signature);
  assert.notEqual(recovered, KNOWN.address.toLowerCase());
});

test("recoverSignerAddress never recovers a tampered signature to the signer", () => {
  const bad = `${KNOWN.signature.slice(0, 10)}00${KNOWN.signature.slice(12)}`;
  const recovered = recoverSignerAddress(KNOWN.message, bad);
  assert.notEqual(recovered, KNOWN.address.toLowerCase());
});

test("recoverSignerAddress rejects malformed signatures", () => {
  assert.equal(recoverSignerAddress(KNOWN.message, "0x1234"), null);
  assert.equal(recoverSignerAddress(KNOWN.message, "not-hex"), null);
  assert.equal(recoverSignerAddress(KNOWN.message, null), null);
});

test("recoverSignerAddress rejects a bad v value", () => {
  // v = 99 is neither 0/1 nor 27/28.
  const badV = `${KNOWN.signature.slice(0, -2)}63`;
  assert.equal(recoverSignerAddress(KNOWN.message, badV), null);
});

test("ethereumSignedMessageHash matches the EIP-191 prefix", () => {
  // ethers.hashMessage("hello") = 0x50b2c43fd39106bafbba0da34fc430e1f91e3c96ea2acee2bc34119f92b37750
  assert.equal(
    ethereumSignedMessageHash("hello"),
    "50b2c43fd39106bafbba0da34fc430e1f91e3c96ea2acee2bc34119f92b37750",
  );
});

test("buildLoginMessage binds address, nonce, and issue time", () => {
  const message = buildLoginMessage("0xabc0000000000000000000000000000000000000", "abc123", "2026-11-29T07:00:00.000Z");
  assert.match(message, /Flashloan\.Click Ops Deck login/);
  assert.match(message, /Wallet: 0xabc0000000000000000000000000000000000000/);
  assert.match(message, /Nonce: abc123/);
  assert.match(message, /Issued: 2026-11-29T07:00:00\.000Z/);
});

test("createLoginChallenge issues a challenge for a valid address", () => {
  const challenge = createLoginChallenge(KNOWN.address, {
    now: Date.parse("2026-11-29T07:00:00.000Z"),
    randomBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
  });
  assert.equal(challenge.address, KNOWN.address.toLowerCase());
  assert.equal(challenge.nonce, "0102030405060708090a0b0c0d0e0f10");
  assert.equal(challenge.message, buildLoginMessage(challenge.address, challenge.nonce, "2026-11-29T07:00:00.000Z"));
  assert.equal(challenge.expiresAt, Date.parse("2026-11-29T07:00:00.000Z") + 10 * 60 * 1000);
});

test("createLoginChallenge rejects an invalid address", () => {
  assert.equal(createLoginChallenge("not-an-address"), null);
  assert.equal(createLoginChallenge(""), null);
});

test("verifyLoginSignature accepts a matching challenge + signature", () => {
  const challenge = {
    address: KNOWN.address.toLowerCase(),
    message: KNOWN.message,
    nonce: "testnonce123",
    expiresAt: Date.parse("2026-11-29T01:00:00.000Z"),
    used: false,
  };
  const result = verifyLoginSignature({
    address: KNOWN.address,
    message: KNOWN.message,
    signature: KNOWN.signature,
    challenge,
    now: Date.parse("2026-11-29T00:30:00.000Z"),
  });
  assert.deepEqual(result, { ok: true, address: KNOWN.address.toLowerCase() });
});

test("verifyLoginSignature refuses an expired challenge", () => {
  const challenge = {
    address: KNOWN.address.toLowerCase(),
    message: KNOWN.message,
    expiresAt: Date.parse("2026-11-29T00:10:00.000Z"),
    used: false,
  };
  const result = verifyLoginSignature({
    address: KNOWN.address,
    message: KNOWN.message,
    signature: KNOWN.signature,
    challenge,
    now: Date.parse("2026-11-29T00:11:00.000Z"),
  });
  assert.deepEqual(result, { ok: false, reason: "challenge_expired" });
});

test("verifyLoginSignature refuses a used (replayed) challenge", () => {
  const challenge = {
    address: KNOWN.address.toLowerCase(),
    message: KNOWN.message,
    expiresAt: Date.parse("2026-11-29T01:00:00.000Z"),
    used: true,
  };
  const result = verifyLoginSignature({
    address: KNOWN.address,
    message: KNOWN.message,
    signature: KNOWN.signature,
    challenge,
    now: Date.parse("2026-11-29T00:30:00.000Z"),
  });
  assert.deepEqual(result, { ok: false, reason: "challenge_already_used" });
});

test("verifyLoginSignature refuses a signature that recovers to a different address", () => {
  // The challenge message is the one KNOWN.address actually signed, but
  // the claimed address is the operator — so recovery succeeds yet the
  // recovered address does not match the claim.
  const challenge = {
    address: OPERATOR.toLowerCase(),
    message: KNOWN.message,
    expiresAt: Date.parse("2026-11-29T01:00:00.000Z"),
    used: false,
  };
  const result = verifyLoginSignature({
    address: OPERATOR,
    message: KNOWN.message,
    signature: KNOWN.signature,
    challenge,
    now: Date.parse("2026-11-29T00:30:00.000Z"),
  });
  assert.deepEqual(result, { ok: false, reason: "signature_address_mismatch" });
});

test("verifyLoginSignature refuses a message that does not match the challenge", () => {
  const challenge = {
    address: KNOWN.address.toLowerCase(),
    message: KNOWN.message,
    expiresAt: Date.parse("2026-11-29T01:00:00.000Z"),
    used: false,
  };
  const result = verifyLoginSignature({
    address: KNOWN.address,
    message: `${KNOWN.message} (edited)`,
    signature: KNOWN.signature,
    challenge,
    now: Date.parse("2026-11-29T00:30:00.000Z"),
  });
  assert.deepEqual(result, { ok: false, reason: "message_mismatch" });
});

test("verifyLoginSignature refuses a missing challenge", () => {
  const result = verifyLoginSignature({
    address: KNOWN.address,
    message: KNOWN.message,
    signature: KNOWN.signature,
    challenge: null,
    now: Date.parse("2026-11-29T00:30:00.000Z"),
  });
  assert.deepEqual(result, { ok: false, reason: "no_challenge" });
});

test("isOperatorAddress compares case-insensitively and rejects non-operators", () => {
  assert.equal(isOperatorAddress(OPERATOR, OPERATOR.toLowerCase()), true);
  assert.equal(isOperatorAddress(OPERATOR.toLowerCase(), OPERATOR), true);
  assert.equal(isOperatorAddress(KNOWN.address, OPERATOR), false);
  assert.equal(isOperatorAddress(null, OPERATOR), false);
  assert.equal(isOperatorAddress(OPERATOR, null), false);
});

test("normalizeAddress lowercases valid addresses and rejects the rest", () => {
  assert.equal(normalizeAddress(OPERATOR), OPERATOR.toLowerCase());
  assert.equal(normalizeAddress("0x123"), null);
  assert.equal(normalizeAddress(null), null);
});
