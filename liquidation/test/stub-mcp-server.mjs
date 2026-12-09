// Test-only replacement for Cloudflare Agents SDK MCP handler.
// Route tests exercise API behavior; MCP protocol integration is covered
// by the production Workers runtime and the SDK's own handler implementation.
export function createMcpHandler() {
  return async () => new Response("MCP handler stub", { status: 200 });
}
