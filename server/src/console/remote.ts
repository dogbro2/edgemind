/**
 * Remote agents: another EdgeMind deployment driven through its Agent API (routes/agent-api.ts) with a Bearer token.
 * The token is stored AES-GCM encrypted (AAD `agent:{id}:token`). Remote runs have no completion callback here, so
 * their state is polled by the orchestrator's passes (cron ticks, console page polling).
 */
import type { Hono } from "hono";
import { eq } from "drizzle-orm";
import type { InboxItemDTO, RunStatus } from "../../../shared/src/index";
import type { AppDeps, Ctx, HonoEnv } from "../context";
import { agents } from "../db/schema";
import { BadInput } from "../lib/errors";
import { decryptSecret, encryptSecret } from "../lib/crypto";
import type { ConsoleHooks } from "../routes/console";
import type { AgentRow, Runner, RunState } from "./runners";

const TIMEOUT_MS = 20_000;
export const tokenAad = (agentId: string) => `agent:${agentId}:token`;

/** https://host[/base] (http only for localhost, for development); no credentials, query or fragment. */
export function normalizeRemoteUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new BadInput("請輸入遠端網址");
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new BadInput("遠端網址格式錯誤");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new BadInput("遠端網址必須是 https://");
  if (u.username || u.password) throw new BadInput("遠端網址不可包含帳號密碼");
  const path = u.pathname.replace(/\/+$/, "").replace(/\/api$/, "");
  return `${u.protocol}//${u.host}${path}`;
}

export class RemoteError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function remoteClient(deps: AppDeps) {
  const f = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));

  async function token(c: Ctx, agent: AgentRow): Promise<string> {
    if (!agent.remoteTokenEnc) throw new Error(`遠端 Agent「${agent.name}」沒有設定 token`);
    return decryptSecret(agent.remoteTokenEnc, c.get("encKey"), tokenAad(agent.id));
  }

  async function call<T>(base: string, tok: string, method: string, path: string, body?: unknown): Promise<T> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await f(`${base}/api/agent-api/v1${path}`, {
        method, signal: ctl.signal,
        headers: { authorization: `Bearer ${tok}`, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data: any;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        data = undefined;
      }
      if (!res.ok) throw new RemoteError(res.status, data?.message ?? `遠端回應 HTTP ${res.status}`);
      return data as T;
    } catch (e) {
      if (e instanceof RemoteError) throw e;
      throw new RemoteError(0, (e as Error).name === "AbortError" ? "遠端逾時" : `無法連線遠端：${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  const agentCall = async <T>(c: Ctx, agent: AgentRow, method: string, path: string, body?: unknown) =>
    call<T>(agent.remoteUrl ?? "", await token(c, agent), method, path, body);

  const runner: Runner = {
    async start(c, agent, a) {
      try {
        const r = await agentCall<{ runId: string; conversationId: string }>(c, agent, "POST", "/runs", {
          prompt: a.prompt, title: a.title, ...(a.conversationId ? { conversationId: a.conversationId } : { projectId: agent.remoteProjectId || undefined }),
        });
        return r;
      } catch (e) {
        if (e instanceof RemoteError && e.status === 409) return { busy: true };
        throw e;
      }
    },
    async state(c, agent, runId): Promise<RunState> {
      try {
        const r = await agentCall<{ status: RunStatus; finalText: string | null; error: string | null; pendingApprovals: number }>(c, agent, "GET", `/runs/${encodeURIComponent(runId)}`);
        return { status: r.status, finalText: r.finalText, error: r.error, pendingApprovals: r.pendingApprovals ?? 0 };
      } catch (e) {
        if (e instanceof RemoteError && e.status === 404) return { status: "missing", finalText: null, error: "遠端找不到這個執行", pendingApprovals: 0 };
        throw e;
      }
    },
    async stop(c, agent, runId) {
      await agentCall(c, agent, "POST", `/runs/${encodeURIComponent(runId)}/stop`, {}).catch(() => {});
    },
  };

  return { runner, call, agentCall, token };
}

/** Hooks for mountConsole + the remote-approvals proxy route. */
export function mountRemoteAgents(app: Hono<HonoEnv>, deps: AppDeps): ConsoleHooks {
  const client = remoteClient(deps);

  const remoteFields: ConsoleHooks["remoteFields"] = async (c, body, existing) => {
    const out: Record<string, unknown> = {};
    const url = body.remoteUrl !== undefined || !existing ? normalizeRemoteUrl(body.remoteUrl) : existing.remoteUrl!;
    out.remoteUrl = url;
    if (body.remoteProjectId !== undefined) {
      const p = body.remoteProjectId === null ? "" : String(body.remoteProjectId).trim();
      if (p && !/^[0-9a-f-]{36}$/i.test(p)) throw new BadInput("對方的專案 ID 格式錯誤");
      out.remoteProjectId = p || null;
    }
    const newToken = typeof body.remoteToken === "string" && body.remoteToken.trim() ? body.remoteToken.trim() : null;
    if (!existing && !newToken) throw new BadInput("請輸入遠端的 Agent API token");
    // verify reachability + token before saving
    const tok = newToken ?? (await client.token(c, existing!));
    let info: { projects?: { id: string; name: string }[] };
    try {
      info = await client.call(url, tok, "GET", "/info");
    } catch (e) {
      throw new BadInput(`無法使用遠端 Agent API：${(e as Error).message}`);
    }
    const proj = (out.remoteProjectId ?? existing?.remoteProjectId) as string | null | undefined;
    if (proj && !info.projects?.some((p) => p.id === proj)) throw new BadInput("遠端沒有這個專案 ID");
    if (newToken) {
      const id = existing?.id ?? crypto.randomUUID();
      if (!existing) out.id = id;
      out.remoteTokenEnc = await encryptSecret(newToken, c.get("encKey"), tokenAad(id));
      out.remoteTokenPreview = `${newToken.slice(0, 3)}…${newToken.slice(-4)}`;
    }
    // local-only settings do not apply to a remote agent
    out.projectId = null;
    out.modelId = null;
    out.permissionMode = null;
    return out;
  };

  const remoteInbox: ConsoleHooks["remoteInbox"] = async (c, list) => {
    const all = await Promise.all(list.map(async (a) => {
      try {
        const r = await client.agentCall<{ approvals: any[] }>(c, a, "GET", "/approvals");
        return r.approvals.map((x): InboxItemDTO => ({
          id: `${a.id}:${x.id}`, runId: x.runId, conversationId: x.conversationId, conversationTitle: x.conversationTitle ?? null, toolCallId: x.toolCallId,
          toolName: x.toolName, args: x.args, kind: x.kind, risk: "remote", createdAt: x.createdAt, agentId: a.id, source: "task", remote: true,
        }));
      } catch {
        return [];
      }
    }));
    return all.flat();
  };

  app.post("/console/remote-approvals", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.agentId !== "string") throw new BadInput("缺少 agentId");
    const [a] = await c.get("database").db.select().from(agents).where(eq(agents.id, body.agentId)).limit(1);
    if (!a || a.kind !== "remote") throw new BadInput("找不到遠端 Agent");
    if (typeof body.runId !== "string" || typeof body.toolCallId !== "string") throw new BadInput("缺少 runId 或 toolCallId");
    const payload = typeof body.answer === "string" ? { toolCallId: body.toolCallId, answer: body.answer } : { toolCallId: body.toolCallId, decision: body.decision };
    try {
      return c.json(await client.agentCall(c, a, "POST", `/runs/${encodeURIComponent(body.runId)}/approvals`, payload));
    } catch (e) {
      throw new BadInput((e as Error).message);
    }
  });

  return { remote: client.runner, remoteFields, remoteInbox };
}
