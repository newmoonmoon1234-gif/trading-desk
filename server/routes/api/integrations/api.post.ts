import { defineHandler } from "nitro";
import { createError, readBody } from "nitro/h3";

export default defineHandler(async (event) => {
  const input = await readBody<{ url?: string; key?: string }>(event);
  let target: URL;
  try {
    target = new URL(input?.url ?? "");
  } catch {
    throw createError({ statusCode: 400, statusMessage: "Enter a valid API URL." });
  }
  if (target.protocol !== "https:" || !target.hostname.includes(".") || target.username || target.password || target.hostname.endsWith(".localhost") || target.hostname === "localhost") {
    throw createError({ statusCode: 400, statusMessage: "Use a public HTTPS API hostname." });
  }
  if (!input?.key?.trim()) throw createError({ statusCode: 400, statusMessage: "API key is required." });

  try {
    const response = await fetch(target, {
      method: "GET",
      headers: { Authorization: `Bearer ${input.key.trim()}`, Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    return { ok: response.ok, status: response.status, message: response.ok ? "API responded successfully." : `API returned HTTP ${response.status}.` };
  } catch {
    throw createError({ statusCode: 502, statusMessage: "Could not reach the API endpoint." });
  }
});
