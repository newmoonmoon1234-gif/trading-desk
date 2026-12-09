// Venue quote adapter tests (Phase 2). All RPC is mocked — these
// tests prove adapter logic (best-tier selection, path encoding,
// failure handling), never live profitability.
import test from "node:test";
import assert from "node:assert/strict";
import {
  TOKENS,
  VENUES,
  getVenue,
  listQuotingVenues,
  encodeClPath,
  quoteClVenue,
  quoteV2Venue,
  quoteCurvePool,
  quoteVenue,
  bestQuoteAcrossVenues,
  verifyVenueDeployments
} from "../venues.mjs";

const WETH = TOKENS.WETH.address;
const USDC = TOKENS.USDC.address;
const USDBC = TOKENS.USDbC.address;

// Fake quoter: quoteExactInput returns amountOut by fee/tick segment
// encoded in the path (last fee bytes), or reverts for segments in
// `revertSegments`. Returns [amountOut, [], [], gasEstimate].
function fakeClQuoter(outBySegment, revertSegments = new Set()) {
  return {
    quoteExactInput: {
      async staticCall(path, amountIn) {
        const segmentHex = path.slice(-46, -40);
        const segment = parseInt(segmentHex, 16);
        if (revertSegments.has(segment)) throw new Error("revert: no pool");
        const out = outBySegment[segment];
        if (out === undefined) throw new Error("revert: no pool");
        return [BigInt(out), [], [], 70000n];
      }
    }
  };
}

function makeContractFor(map) {
  return (address, abi, provider) => {
    const entry = map[String(address).toLowerCase()];
    if (!entry) throw new Error(`unexpected contract ${address}`);
    return entry;
  };
}

test("venue table: quoting venues have quoter+factory, curve allowlist is empty", () => {
  const quoting = listQuotingVenues();
  assert.deepEqual(quoting.map((v) => v.id), [
    "uniswap_v3",
    "pancakeswap_v3",
    "aerodrome_slipstream",
    "aerodrome_v2"
  ]);
  for (const venue of quoting) {
    assert.ok(venue.factory, `${venue.id} needs a factory`);
    if (venue.kind === "cl-quoter") assert.ok(venue.quoter, `${venue.id} needs a quoter`);
    if (venue.kind === "v2-router") assert.ok(venue.router, `${venue.id} needs a router`);
  }
  assert.equal(getVenue("curve").status, "excluded");
  assert.deepEqual(getVenue("curve").pools, []);
  assert.equal(getVenue("aerodrome_slipstream").pathKind, "tickSpacing");
  assert.deepEqual(getVenue("pancakeswap_v3").pathSegments, [100, 500, 2500, 10000]);
});

test("encodeClPath encodes fee and tickSpacing segments as 3-byte hex", () => {
  assert.equal(
    encodeClPath([WETH, USDC], [500]),
    `0x${WETH.slice(2).toLowerCase()}0001f4${USDC.slice(2).toLowerCase()}`
  );
  assert.equal(
    encodeClPath([WETH, USDC], [1]),
    `0x${WETH.slice(2).toLowerCase()}000001${USDC.slice(2).toLowerCase()}`
  );
  assert.throws(() => encodeClPath([WETH], [500]), /at least two tokens/);
  assert.throws(() => encodeClPath([WETH, USDC], [500, 3000]), /one segment per hop/);
});

test("quoteClVenue picks the best fee tier and skips reverted tiers", async () => {
  const venue = getVenue("uniswap_v3");
  const quoter = fakeClQuoter({ 100: 1000n, 500: 1640n, 3000: 1630n }, new Set([10000]));
  const deps = { makeContract: makeContractFor({ [venue.quoter.toLowerCase()]: quoter }) };
  const quote = await quoteClVenue(venue, {}, WETH, USDC, 100n, deps);
  assert.equal(quote.venueId, "uniswap_v3");
  assert.equal(quote.amountOut, 1640n);
  assert.equal(quote.segment, 500);
  assert.equal(quote.segmentKind, "fee");
  assert.equal(quote.gasEstimate, 70000n);
  assert.ok(quote.path.startsWith("0x"));
});

test("quoteClVenue returns null when every tier reverts or quotes zero", async () => {
  const venue = getVenue("uniswap_v3");
  const allRevert = fakeClQuoter({}, new Set([100, 500, 3000, 10000]));
  const deps = { makeContract: makeContractFor({ [venue.quoter.toLowerCase()]: allRevert }) };
  assert.equal(await quoteClVenue(venue, {}, WETH, USDC, 100n, deps), null);
  const zeroOut = fakeClQuoter({ 100: 0n, 500: 0n, 3000: 0n, 10000: 0n });
  const deps2 = { makeContract: makeContractFor({ [venue.quoter.toLowerCase()]: zeroOut }) };
  assert.equal(await quoteClVenue(venue, {}, WETH, USDC, 100n, deps2), null);
  assert.equal(await quoteClVenue(venue, {}, WETH, USDC, 0n, deps), null);
});

test("quoteClVenue uses tickSpacing segments for Slipstream", async () => {
  const venue = getVenue("aerodrome_slipstream");
  const quoter = fakeClQuoter({ 1: 1626n, 10: 31n, 200: 0n });
  const deps = { makeContract: makeContractFor({ [venue.quoter.toLowerCase()]: quoter }) };
  const quote = await quoteClVenue(venue, {}, WETH, USDC, 100n, deps);
  assert.equal(quote.amountOut, 1626n);
  assert.equal(quote.segment, 1);
  assert.equal(quote.segmentKind, "tickSpacing");
  // A fee-encoded path (500) must NOT be tried for Slipstream.
  assert.ok(!quote.path.includes("0001f4"));
});

test("quoteV2Venue picks the better of stable/volatile and records the pool", async () => {
  const venue = getVenue("aerodrome_v2");
  const router = {
    getAmountsOut: {
      async staticCall(amountIn, routes) {
        const stable = routes[0][2];
        return [amountIn, stable ? 1580n : 1640n];
      }
    }
  };
  const factory = {
    async getPool(a, b, stable) {
      return stable ? "0x00000000000000000000000000000000000000a1" : "0x00000000000000000000000000000000000000a2";
    }
  };
  const deps = {
    makeContract: makeContractFor({
      [venue.router.toLowerCase()]: router,
      [venue.factory.toLowerCase()]: factory
    })
  };
  const quote = await quoteV2Venue(venue, {}, WETH, USDC, 100n, deps);
  assert.equal(quote.amountOut, 1640n);
  assert.equal(quote.stable, false);
  assert.equal(quote.pool, "0x00000000000000000000000000000000000000a2");
});

test("quoteV2Venue returns null when both pool types are missing or revert", async () => {
  const venue = getVenue("aerodrome_v2");
  const router = { getAmountsOut: { async staticCall() { throw new Error("revert"); } } };
  const factory = { async getPool() { return "0x0000000000000000000000000000000000000000"; } };
  const deps = {
    makeContract: makeContractFor({
      [venue.router.toLowerCase()]: router,
      [venue.factory.toLowerCase()]: factory
    })
  };
  assert.equal(await quoteV2Venue(venue, {}, WETH, USDC, 100n, deps), null);
});

test("quoteCurvePool resolves coin indices per pool and quotes get_dy", async () => {
  const pool = { address: "0x00000000000000000000000000000000000000c1", name: "USDbC/USDC", type: "stableswap-ng" };
  const contract = {
    async coins(i) {
      return [USDBC, USDC][i] || "0x0000000000000000000000000000000000000000";
    },
    async get_dy(i, j, dx) {
      assert.ok((i === 0 && j === 1) || (i === 1 && j === 0));
      assert.equal(dx, 1000n);
      return 999n;
    },
    async fee() { return 4000000n; }
  };
  const deps = { makeContract: makeContractFor({ [pool.address]: contract }) };
  const quote = await quoteCurvePool(pool, {}, USDBC, USDC, 1000n, deps);
  assert.equal(quote.amountOut, 999n);
  assert.equal(quote.pool, pool.address);
  assert.equal(quote.curveFee, 4000000n);
  // Reverse direction uses swapped indices.
  const reverse = await quoteCurvePool(pool, {}, USDC, USDBC, 1000n, deps);
  assert.equal(reverse.amountOut, 999n);
  // Unknown token: no quote, never a zero.
  assert.equal(await quoteCurvePool(pool, {}, WETH, USDC, 1000n, deps), null);
});

test("quoteVenue dispatches by kind; curve with empty allowlist returns null", async () => {
  const curve = getVenue("curve");
  assert.equal(await quoteVenue(curve, {}, USDBC, USDC, 1000n, {}), null);
  assert.rejects(() => quoteVenue({ kind: "nope" }, {}, WETH, USDC, 1n, {}), /Unknown venue kind/);
  assert.rejects(() => quoteVenue(getVenue("uniswap_v3"), {}, WETH, USDC, 0n, {}), /positive amountIn/);
});

test("bestQuoteAcrossVenues isolates a failing venue and picks the best quote", async () => {
  const uni = getVenue("uniswap_v3");
  const cake = getVenue("pancakeswap_v3");
  const quoterUni = fakeClQuoter({ 500: 1640n });
  const quoterCake = { quoteExactInput: { async staticCall() { throw new Error("rpc down"); } } };
  const deps = {
    venues: [uni, cake],
    makeContract: makeContractFor({
      [uni.quoter.toLowerCase()]: quoterUni,
      [cake.quoter.toLowerCase()]: quoterCake
    })
  };
  const { best, quotes, failures } = await bestQuoteAcrossVenues({}, WETH, USDC, 100n, deps);
  assert.equal(best.venueId, "uniswap_v3");
  assert.equal(quotes.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].venueId, "pancakeswap_v3");
});

test("verifyVenueDeployments flags addresses with no code", async () => {
  const withCode = new Set([
    "0x3d4e44eb1374240ce5f1b871ab261cd16335b76a",
    "0x33128a8fc17869897dce68ed026d694621f6fdfd",
    "0x2626664c2603336e57b271c5c0b26f421741e481"
  ]);
  const deps = {
    getCode: async (address) => (withCode.has(address.toLowerCase()) ? "0x60006000" : "0x")
  };
  const result = await verifyVenueDeployments({}, deps);
  assert.equal(result.ok, false);
  assert.equal(result.venues.uniswap_v3.ok, true);
  assert.equal(result.venues.uniswap_v3.checked.length, 3);
  assert.equal(result.venues.pancakeswap_v3.ok, false);
  assert.ok(result.venues.pancakeswap_v3.missing.length > 0);
  // All-code-present case passes.
  const allCode = { getCode: async () => "0x60006000" };
  assert.equal((await verifyVenueDeployments({}, allCode)).ok, true);
});
