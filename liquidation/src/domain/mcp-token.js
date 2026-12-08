export function generateMcpToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `flmcp_${encoded}`;
}

export async function hashMcpToken(token) {
  const value = String(token || "");
  if (!/^flmcp_[A-Za-z0-9_-]{40,60}$/.test(value)) throw new Error("Invalid MCP token format");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
