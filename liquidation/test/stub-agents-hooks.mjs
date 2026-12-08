// Module-customisation hook for tests: redirects the bare specifier
// "agents" (the Cloudflare Agents SDK, not installed here) to the
// in-memory stub in ./stub-agents.mjs. Registered by test files with:
//   import { register } from "node:module";
//   register("./stub-agents-hooks.mjs", import.meta.url);
// BEFORE dynamically importing src/agents.js / src/index.js.
// Works with plain `node --test` (no --experimental flag needed).
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "agents") {
    return {
      url: new URL("./stub-agents.mjs", import.meta.url).href,
      shortCircuit: true
    };
  }
  if (specifier === "agents/mcp/server") {
    return { url: new URL("./stub-mcp-server.mjs", import.meta.url).href, shortCircuit: true };
  }
  if (specifier === "cloudflare:workers") {
    return {
      url: new URL("./stub-cloudflare-workers.mjs", import.meta.url).href,
      shortCircuit: true
    };
  }
  return nextResolve(specifier, context);
}
