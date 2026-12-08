import { defineHandler } from "nitro";
import { createError, readBody } from "nitro/h3";

export default defineHandler(async (event) => {
  const input = await readBody<{ url?: string }>(event);
  let target: URL;
  try {
    target = new URL(input?.url ?? "");
  } catch {
    throw createError({ statusCode: 400, statusMessage: "Enter a valid MCP endpoint." });
  }
  if (target.protocol !== "https:" || !target.hostname.includes(".") || target.username || target.password || target.hostname.endsWith(".localhost") || target.hostname === "localhost") {
    throw createError({ statusCode: 400, statusMessage: "Use a public HTTPS MCP hostname." });
  }

  try {
    const response = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "FlashEdge", version: "1.0.0" } } }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw createError({ statusCode: 502, statusMessage: `MCP endpoint returned HTTP ${response.status}.` });
    return { ok: true, message: "MCP endpoint responded to initialization." };
  } catch (error) {
    if (typeof error === "object" && error !== null && "statusCode" in error) throw error;
    throw createError({ statusCode: 502, statusMessage: "Could not reach the MCP endpoint." });
  }
});
