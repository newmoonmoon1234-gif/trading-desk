import { useState } from "react";
import { KeyRound, Link2, Plug } from "lucide-react";

export default function ConnectionPanel() {
  const [open, setOpen] = useState(false);
  const [apiUrl, setApiUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [status, setStatus] = useState("");

  return <div className="space-y-3">
    <button onClick={() => setOpen(!open)} className="flex items-center gap-2 rounded-lg border border-emerald-300/20 bg-emerald-300/[.06] px-4 py-2.5 font-mono text-[10px] tracking-wider text-emerald-100"><Plug size={14}/> API & MCP CONNECTIONS</button>
    {open && <div className="grid gap-4 rounded-xl border border-emerald-300/15 bg-[#0b1013] p-4 md:grid-cols-2">
      <div className="space-y-2"><h2 className="font-mono text-xs font-bold"><KeyRound size={14} className="mr-2 inline text-cyan-300"/>API</h2><input value={apiUrl} onChange={e => setApiUrl(e.target.value)} placeholder="https://api.example.com" className="w-full rounded border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs"/><input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder="API key (memory only)" className="w-full rounded border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs"/><button onClick={() => setStatus(apiUrl.startsWith("https://") && apiKey.trim() ? "API settings validated for this session. A server integration is required to make requests." : "Enter an HTTPS API URL and an API key.")} className="rounded bg-cyan-300 px-3 py-2 font-mono text-[9px] font-bold text-slate-950">SAVE API SETTINGS</button></div>
      <div className="space-y-2"><h2 className="font-mono text-xs font-bold"><Link2 size={14} className="mr-2 inline text-violet-300"/>MODEL CONTEXT PROTOCOL</h2><input value={mcpUrl} onChange={e => setMcpUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" className="w-full rounded border border-white/10 bg-black/20 px-3 py-2 font-mono text-xs"/><button onClick={() => setStatus(mcpUrl.startsWith("https://") ? "MCP endpoint validated. Configure a server-side MCP transport to connect." : "Enter an HTTPS MCP endpoint.")} className="rounded bg-violet-300 px-3 py-2 font-mono text-[9px] font-bold text-slate-950">SAVE MCP ENDPOINT</button></div>
      {status && <p role="status" className="md:col-span-2 font-mono text-[10px] text-emerald-200">{status}</p>}
    </div>}
  </div>;
}
