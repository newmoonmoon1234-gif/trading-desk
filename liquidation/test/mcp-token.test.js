import test from "node:test";
import assert from "node:assert/strict";
import { generateMcpToken, hashMcpToken } from "../src/domain/mcp-token.js";

test("MCP tokens are high-entropy, URL-safe, and have the expected prefix", () => {
  const first = generateMcpToken();
  const second = generateMcpToken();
  assert.match(first, /^flmcp_[A-Za-z0-9_-]{40,60}$/);
  assert.match(second, /^flmcp_[A-Za-z0-9_-]{40,60}$/);
  assert.notEqual(first, second);
});

test("MCP token hashing is deterministic and never returns the plaintext", async () => {
  const token = generateMcpToken();
  const digest = await hashMcpToken(token);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.notEqual(digest, token);
  assert.equal(await hashMcpToken(token), digest);
});

test("MCP token hashing rejects malformed credentials", async () => {
  await assert.rejects(() => hashMcpToken("not-a-token"), /Invalid MCP token format/);
  await assert.rejects(() => hashMcpToken("flmcp_"), /Invalid MCP token format/);
});
