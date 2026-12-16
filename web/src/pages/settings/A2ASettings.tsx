import { useCallback, useEffect, useState } from "react";
import { Copy, KeyRound, Loader2, Network, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { useWorkspace } from "@/lib/workspace";

interface TokenDTO { id: string; name: string; preview: string; lastUsedAt: string | null; createdAt: string }
interface A2ASettingsDTO {
  enabled: boolean; name: string; description: string; defaultProjectId: string | null; projectIds: string[] | null; agentApiEnabled: boolean;
  endpoints: { rpc: string; rest: string; card: string; agentApi: string };
}
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString("zh-TW", { hour12: false }) : "從未");
const copy = (s: string) => navigator.clipboard.writeText(s).then(() => toast.success("已複製"));

/** 設定 → A2A: this deployment as an A2A agent (any A2A client, another EdgeMind's 主控臺 included). */
export function A2ASection() {
  const { projects } = useWorkspace();
  const [s, setS] = useState<A2ASettingsDTO | null>(null);
  const [tokens, setTokens] = useState<TokenDTO[] | null>(null);
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    api<A2ASettingsDTO>("/settings/a2a").then(setS).catch((e) => toast.error(e.message));
    api<{ tokens: TokenDTO[] }>("/settings/a2a/tokens").then((r) => setTokens(r.tokens)).catch((e) => toast.error(e.message));
  }, []);
  useEffect(() => { load(); }, [load]);
  async function save(patch: Partial<A2ASettingsDTO>) {
    try { setS(await api<A2ASettingsDTO>("/settings/a2a", { method: "PUT", body: patch })); } catch (e) { toast.error((e as Error).message); }
  }
  async function create() {
    setBusy(true);
    try {
      const r = await api<TokenDTO & { token: string }>("/settings/a2a/tokens", { method: "POST", body: { name } });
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
    if (!window.confirm(`撤銷「${t.name}」？使用它的用戶端會立即無法連線。`)) return;
    try { await api(`/settings/a2a/tokens/${t.id}`, { method: "DELETE" }); load(); } catch (e) { toast.error((e as Error).message); }
  }
  if (!s) return <Loader2 className="h-4 w-4 animate-spin" />;
  const exposed = s.projectIds;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Network className="h-4 w-4" /> A2A 伺服器</CardTitle>
          <CardDescription>
            開啟後，這個部署就是一個標準 A2A（Agent2Agent，1.0 與 0.3）agent：任何支援 A2A 的用戶端（包括另一個 EdgeMind 的主控臺）都能派任務給它。
            每個專案是一個 skill；需要批准的工具呼叫會以 input-required 狀態交給對方決定。用戶端只看得到它自己開啟的對話。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <label className="flex items-center gap-2 text-sm"><Switch checked={s.enabled} onCheckedChange={(v) => save({ enabled: v })} aria-label="啟用 A2A" /> 啟用 A2A</label>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1"><Label>Agent 名稱</Label><Input defaultValue={s.name} maxLength={80} onBlur={(e) => e.target.value !== s.name && save({ name: e.target.value })} /></div>
            <div className="space-y-1"><Label>沒指定 skill 時使用的專案</Label>
              <NativeSelect value={s.defaultProjectId ?? ""} onChange={(e) => save({ defaultProjectId: e.target.value || null })}>
                <option value="">不屬於任何專案</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </NativeSelect></div>
          </div>
          <div className="space-y-1"><Label>描述（顯示在 Agent Card）</Label><Input defaultValue={s.description} maxLength={500} onBlur={(e) => e.target.value !== s.description && save({ description: e.target.value })} /></div>
          <div className="space-y-1">
            <Label>公開為 skill 的專案</Label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={exposed === null} onChange={(e) => save({ projectIds: e.target.checked ? null : projects.map((p) => p.id) })} /> 全部專案</label>
            {exposed !== null && (
              <div className="flex flex-wrap gap-3 text-sm">
                {projects.map((p) => (
                  <label key={p.id} className="flex items-center gap-1">
                    <input type="checkbox" checked={exposed.includes(p.id)} onChange={(e) => save({ projectIds: e.target.checked ? [...exposed, p.id] : exposed.filter((x) => x !== p.id) })} /> {p.name}
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="space-y-1 text-sm">
            <Label>給對方的網址</Label>
            {[["Agent Card", s.endpoints.card], ["JSON-RPC（1.0、0.3）", s.endpoints.rpc], ["HTTP+JSON（1.0）", s.endpoints.rest]].map(([k, v]) => (
              <div key={k} className="flex items-center gap-2"><span className="w-40 shrink-0 text-muted-foreground">{k}</span><code className="truncate text-xs">{v}</code>
                <Button size="icon" variant="ghost" aria-label={`複製 ${k}`} onClick={() => copy(v)}><Copy /></Button></div>
            ))}
            <p className="text-xs text-muted-foreground">對方通常只需要網站網址或 Agent Card 網址，加上下方的 token（以 Bearer 送出）。不支援串流與推送通知，對方以輪詢取得結果。</p>
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Network className="h-4 w-4" /> EdgeMind Agent API（舊版）</CardTitle>
          <CardDescription>
            舊版的 EdgeMind 專用協定（/api/agent-api/v1），讓還沒改用 A2A 的 EdgeMind 主控臺繼續把這裡當遠端 Agent 使用。與 A2A 各自開關、共用下方的 token。建議新的連線改用 A2A。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <label className="flex items-center gap-2 text-sm"><Switch checked={s.agentApiEnabled} onCheckedChange={(v) => save({ agentApiEnabled: v })} aria-label="啟用 EdgeMind Agent API" /> 啟用 EdgeMind Agent API</label>
          <div className="flex items-center gap-2 text-sm"><span className="w-40 shrink-0 text-muted-foreground">Agent API</span><code className="truncate text-xs">{s.endpoints.agentApi}</code>
            <Button size="icon" variant="ghost" aria-label="複製 Agent API" onClick={() => copy(s.endpoints.agentApi)}><Copy /></Button></div>
          <p className="text-xs text-muted-foreground">對方的主控臺填這個部署的網站網址（不含 /api）與下方的 token 即可。</p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><KeyRound className="h-4 w-4" /> 存取 token</CardTitle>
          <CardDescription>每個用戶端一個 token，只存雜湊、只顯示一次，可隨時撤銷。A2A 與 EdgeMind Agent API 共用同一組 token。</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {fresh && (
            <div className="space-y-2 rounded-md border border-amber-500 p-3 text-sm">
              <div className="font-medium">新的 token（只會顯示這一次，請立即複製）</div>
              <div className="flex gap-2">
                <Input readOnly value={fresh} className="font-mono text-xs" onFocus={(e) => e.target.select()} />
                <Button size="sm" variant="outline" onClick={() => copy(fresh)}><Copy /> 複製</Button>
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
    </div>
  );
}
