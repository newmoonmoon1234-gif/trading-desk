import { useState } from "react";
import RpcHealthCheck from "@/components/RpcHealthCheck";
import { KeyRound, Link2, Plug } from "lucide-react";

type Result = { ok: boolean; message: string };

export default function ConnectionPanel() {
  const [open, setOpen] = useState(false);
  const [apiUrl, setApiUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);

  const connect = async (kind: "api" | "mcp") => {
    setBusy(true);
    setStatus("");
    try {
      const response = await fetch(`/api/integrations/${kind}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(kind === "api" ? { url: apiUrl, key: apiKey } : { url: mcpUrl }),
      });
      const result = await response.json() as Result & { statusMessage?: string };
      if (!response.ok) throw new Error(result.message || result.statusMessage || "Connection failed.");
      setStatus(result.message);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Connection failed.");
    } finally {
      setBusy(false);
    }
  };

  return <div className="space-y-3"><RpcHealthCheck />
    <button onClick={() => setOpen(!open)} className="flex items-center gap-2 rounded-lg border border-emerald-300/20 bg-emerald-300/[.06] px-4 py-2.5 font-mono text-[10px] tracking-wider text-emerald-100"><Plug size={14}/> API & MCP CONNECTIONS</button>
    {open && <div className="grid gap-4 rounded-xl border border-emerald-300/15 bg-[#0b1013] p-4 md:grid-cols-2">
      <div className="space-y-2"><h2 className="font-mono text-xs font-bold"><KeyRound size={14} className="mr-2 inline text-cyan-300"/>API CONNECTION</h2><input type="url" value={apiUrl} onChange={e => setApiUrl(e.target.value)} placeholder="https://api.example.com" className="w-full rounded border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs"/><input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder="Bearer API key" autoComplete="off" className="w-full rounded border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs"/><button disabled={busy} onClick={() => void connect("api")} className="rounded bg-cyan-300 px-3 py-2 font-mono text-[9px] font-bold text-slate-950 disabled:opacity-50">{busy ? "CONNECTING…" : "TEST API CONNECTION"}</button></div>
      <div className="space-y-2"><h2 className="font-mono text-xs font-bold"><Link2 size={14} className="mr-2 inline text-violet-300"/>MODEL CONTEXT PROTOCOL</h2><input type="url" value={mcpUrl} onChange={e => setMcpUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" className="w-full rounded border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs"/><button disabled={busy} onClick={() => void connect("mcp")} className="rounded bg-violet-300 px-3 py-2 font-mono text-[9px] font-bold text-slate-950 disabled:opacity-50">{busy ? "CONNECTING…" : "TEST MCP CONNECTION"}</button></div>
      {status && <p role="status" className="md:col-span-2 font-mono text-[10px] text-emerald-200">{status}</p>}
      <p className="md:col-span-2 text-[10px] leading-relaxed text-slate-500">Requests are relayed by the Cloudflare-backed server. API keys are used only for the connection test and are not stored.</p>
    </div>}
  </div>;
}
