import { useCallback, useEffect, useState } from "react";
import { Copy, KeyRound, Loader2, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";

interface TokenDTO { id: string; name: string; preview: string; lastUsedAt: string | null; createdAt: string }
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("zh-TW", { hour12: false }) : "從未");

/** 設定 → Agent API: tokens that let a 主控臺 on another deployment use this one as a remote agent. */
export function AgentApiSection() {
  const [tokens, setTokens] = useState<TokenDTO[] | null>(null);
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api<{ tokens: TokenDTO[] }>("/settings/agent-api/tokens").then((r) => setTokens(r.tokens)).catch((e) => toast.error(e.message)), []);
  useEffect(() => { load(); }, [load]);
  async function create() {
    setBusy(true);
    try {
      const r = await api<TokenDTO & { token: string }>("/settings/agent-api/tokens", { method: "POST", body: { name } });
      setFresh(r.token);
      setName("");
      load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function revoke(t: TokenDTO) {
    if (!window.confirm(`撤銷「${t.name}」？使用它的主控臺會立即無法連線。`)) return;
    try { await api(`/settings/agent-api/tokens/${t.id}`, { method: "DELETE" }); load(); } catch (e) { toast.error((e as Error).message); }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><KeyRound className="h-4 w-4" /> Agent API</CardTitle>
        <CardDescription>
          讓另一個 EdgeMind 部署的主控臺把這裡當成「遠端 Agent」：派發任務、參與群組對話、批准工具呼叫。
          對方在 主控臺 → Agent → 新增 Agent 選「遠端」，填這個網站的網址與下方產生的 token。Token 只能存取它自己開啟的對話，看不到你的其他對話。
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {fresh && (
          <div className="space-y-2 rounded-md border border-amber-500 p-3 text-sm">
            <div className="font-medium">新的 token（只會顯示這一次，請立即複製）</div>
            <div className="flex gap-2">
              <Input readOnly value={fresh} className="font-mono text-xs" onFocus={(e) => e.target.select()} />
              <Button size="sm" variant="outline" onClick={() => navigator.clipboard.writeText(fresh).then(() => toast.success("已複製"))}><Copy /> 複製</Button>
            </div>
            <Button size="sm" variant="ghost" onClick={() => setFresh(null)}>我已保存</Button>
          </div>
        )}
        <div className="flex gap-2">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="用途，例如：家裡的主控臺" maxLength={60} />
          <Button onClick={create} disabled={busy}>{busy ? <Loader2 className="animate-spin" /> : <Plus />} 產生 token</Button>
        </div>
        {!tokens ? <Loader2 className="h-4 w-4 animate-spin" /> : !tokens.length ? <p className="text-sm text-muted-foreground">尚未產生任何 token。</p> : (
          <ul className="divide-y rounded-md border">
            {tokens.map((t) => (
              <li key={t.id} className="flex items-center gap-3 p-3 text-sm">
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{t.name} <span className="font-mono text-xs text-muted-foreground">{t.preview}</span></div>
                  <div className="text-xs text-muted-foreground">建立 {fmt(t.createdAt)} · 最近使用 {fmt(t.lastUsedAt)}</div>
                </div>
                <Button size="icon" variant="ghost" className="text-destructive" aria-label="撤銷" onClick={() => revoke(t)}><Trash2 /></Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
