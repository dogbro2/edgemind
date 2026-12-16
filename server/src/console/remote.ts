/**
 * Remote agents: any agent that speaks A2A (another EdgeMind deployment, or anything else with an Agent Card), or
 * another EdgeMind deployment through its legacy Agent API (./remote-legacy.ts). Each agent's remote_protocol
 * ('a2a' | 'edgemind') picks the client; saving with "auto" reads the Agent Card first and falls back to the Agent API.
 * Agents saved before A2A are 'edgemind' and stay on the Agent API (their card is never read behind their back).
 *
 * Saving one reads its card (a2a/client.ts), keeps the interface and auth scheme it declares, and checks the
 * credential. The credential is stored AES-GCM encrypted (AAD `agent:{id}:token`). A task is an A2A task; a group
 * member keeps one A2A context (contextId) across its turns. A2A has no completion callback here, so tasks are polled
 * with GetTask by the orchestrator's passes (cron ticks, console page polling).
 * An input-required task shows up in the approvals inbox: as tool approvals when the agent uses the EdgeMind approvals
 * extension, otherwise as a question whose answer goes back as a message on the task.
 */
import type { Hono } from "hono";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import type { ApprovalDecision, InboxItemDTO } from "../../../shared/src/index";
import type { AppDeps, Ctx, HonoEnv } from "../context";
import { agents, agentTasks, groupTurns } from "../db/schema";
import { BadInput } from "../lib/errors";
import { decryptSecret, encryptSecret } from "../lib/crypto";
import type { ConsoleHooks } from "../routes/console";
import { A2AClient, discover, normalizeAgentUrl, type A2AAuth, type A2AInterface, type Discovery, type Fetch } from "../a2a/client";
import { A2AError, APPROVALS_EXTENSION, ERR, resultText, textOf, type Task, type TaskState } from "../a2a/protocol";
import { protocolOf, type AgentRow, type RemoteProtocol, type Runner, type RunState } from "./runners";
import { legacyRemoteClient, normalizeRemoteUrl, tokenAad } from "./remote-legacy";

export { normalizeRemoteUrl, RemoteError } from "./remote-legacy";
export { tokenAad };

export { protocolOf, type RemoteProtocol };
/** A task that finished inside SendMessage (or a direct Message reply): its result rides in the id, nothing to poll. */
const INLINE = "inline:";

const b64e = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64d = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0)));

function runStateOf(t: Task): RunState {
  const st: TaskState = t.status.state;
  const msg = textOf(t.status.message?.parts);
  switch (st) {
    case "TASK_STATE_COMPLETED": return { status: "completed", finalText: resultText(t), error: null, pendingApprovals: 0 };
    case "TASK_STATE_FAILED": case "TASK_STATE_REJECTED":
      return { status: "failed", finalText: null, error: msg || (st === "TASK_STATE_REJECTED" ? "對方拒絕了這個任務" : "對方回報失敗"), pendingApprovals: 0 };
    case "TASK_STATE_CANCELED": return { status: "stopped", finalText: null, error: msg || "已取消", pendingApprovals: 0 };
    case "TASK_STATE_INPUT_REQUIRED": case "TASK_STATE_AUTH_REQUIRED": {
      const approvals = approvalsOf(t);
      return { status: "waiting_approval", finalText: null, error: null, pendingApprovals: approvals.length || 1 };
    }
    case "TASK_STATE_SUBMITTED": return { status: "pending", finalText: null, error: null, pendingApprovals: 0 };
    default: return { status: "running", finalText: null, error: null, pendingApprovals: 0 };
  }
}

/** Tool approvals an EdgeMind peer attached to its input-required status (approvals extension). */
function approvalsOf(t: Task): { toolCallId: string; toolName: string; kind: "approval" | "question"; args: unknown }[] {
  for (const p of t.status.message?.parts ?? []) {
    const d = p.data as { approvals?: unknown } | undefined;
    if (d && Array.isArray(d.approvals)) {
      return d.approvals.flatMap((a: any) => (typeof a?.toolCallId === "string"
        ? [{ toolCallId: a.toolCallId, toolName: String(a.toolName ?? "tool"), kind: a.kind === "question" ? "question" as const : "approval" as const, args: a.args ?? {} }]
        : []));
    }
  }
  return [];
}

export function remoteClient(deps: AppDeps) {
  const f: Fetch = (deps.fetch as Fetch | undefined) ?? ((input, init) => fetch(input, init));

  async function credential(c: Ctx, agent: AgentRow): Promise<string | null> {
    if (!agent.remoteTokenEnc) return null;
    return decryptSecret(agent.remoteTokenEnc, c.get("encKey"), tokenAad(agent.id));
  }

  /** The agent's client; reads the card again when the interface is not known yet (agents saved before A2A). */
  async function clientFor(c: Ctx, agent: AgentRow): Promise<A2AClient> {
    const cred = await credential(c, agent);
    let iface = agent.a2aInterface as A2AInterface | null;
    let auth = (agent.remoteAuth as A2AAuth | null) ?? null;
    if (!iface) {
      if (!agent.remoteUrl) throw new Error(`遠端 Agent「${agent.name}」沒有網址`);
      const d = await discover(f, agent.remoteUrl, cred);
      iface = d.iface;
      auth = d.auth;
      await c.get("database").db.update(agents).set({ a2aInterface: d.iface, remoteAuth: d.auth, a2aCard: cardToStore(d) }).where(eq(agents.id, agent.id));
    }
    return new A2AClient(f, iface, auth ?? { type: cred ? "bearer" : "none" }, cred);
  }

  const a2aRunner: Runner = {
    async start(c, agent, a) {
      const client = await clientFor(c, agent);
      const send = (contextId: string | null) => client.send({ text: a.prompt, contextId, skill: agent.a2aSkill });
      let r;
      try {
        r = await send(a.conversationId ?? null);
      } catch (e) {
        if (a.conversationId && e instanceof A2AError && e.code === ERR.unsupported) return { busy: true }; // its context is still working
        if (a.conversationId && e instanceof A2AError && (e.code === ERR.invalidParams || e.code === ERR.taskNotFound)) r = await send(null); // context forgotten: start a new one
        else throw e;
      }
      if ("message" in r) {
        const contextId = r.message.contextId ?? a.conversationId ?? "";
        return { runId: INLINE + b64e(JSON.stringify({ s: "completed", t: textOf(r.message.parts) })), conversationId: contextId };
      }
      return { runId: r.task.id, conversationId: r.task.contextId ?? a.conversationId ?? "" };
    },
    async state(c, agent, runId): Promise<RunState> {
      if (runId.startsWith(INLINE)) {
        const v = JSON.parse(b64d(runId.slice(INLINE.length))) as { s: "completed"; t: string };
        return { status: v.s, finalText: v.t, error: null, pendingApprovals: 0 };
      }
      const client = await clientFor(c, agent);
      try {
        return runStateOf(await client.getTask(runId));
      } catch (e) {
        if (e instanceof A2AError && e.code === ERR.taskNotFound) return { status: "missing", finalText: null, error: "對方找不到這個任務", pendingApprovals: 0 };
        throw e;
      }
    },
    async stop(c, agent, runId) {
      if (runId.startsWith(INLINE)) return;
      await (await clientFor(c, agent)).cancelTask(runId).catch(() => {});
    },
  };

  const legacy = legacyRemoteClient(deps);
  const pick = (agent: AgentRow): Runner => (protocolOf(agent) === "edgemind" ? legacy.runner : a2aRunner);
  /** Dispatches each call to the agent's protocol. */
  const runner: Runner = {
    start: (c, agent, a) => pick(agent).start(c, agent, a),
    state: (c, agent, runId) => pick(agent).state(c, agent, runId),
    stop: (c, agent, runId) => pick(agent).stop(c, agent, runId),
  };

  return { runner, clientFor, credential, f, legacy };
}

/** What we keep of a card (shown in the console; the full card is re-read when the agent is saved again). */
function cardToStore(d: Discovery): Record<string, unknown> {
  return { ...d.summary, cardUrl: d.cardUrl };
}

/** Hooks for mountConsole, plus the discover / remote-approvals routes. */
export function mountRemoteAgents(app: Hono<HonoEnv>, deps: AppDeps): ConsoleHooks {
  const client = remoteClient(deps);

  const asBadInput = (e: unknown) => (e instanceof A2AError ? new BadInput(e.message) : e);

  app.post("/console/a2a/discover", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    try {
      const d = await discover(client.f, String(body.url ?? ""), typeof body.token === "string" && body.token.trim() ? body.token.trim() : null);
      return c.json({ cardUrl: d.cardUrl, card: d.summary, interface: d.iface, auth: d.auth, authNote: d.authNote });
    } catch (e) {
      throw asBadInput(e);
    }
  });

  const remoteFields: ConsoleHooks["remoteFields"] = async (c, body, existing) => {
    const wanted = body.remoteProtocol;
    if (wanted !== undefined && wanted !== null && !["auto", "a2a", "edgemind"].includes(wanted)) throw new BadInput("remoteProtocol 必須是 auto、a2a 或 edgemind");
    // an existing agent keeps its protocol unless one is asked for; a new one is detected unless one is asked for
    const asked: "auto" | RemoteProtocol = wanted === "a2a" || wanted === "edgemind" ? wanted : wanted === "auto" || !existing ? "auto" : protocolOf(existing);
    const rawUrl = body.remoteUrl !== undefined || !existing ? body.remoteUrl : existing.remoteUrl;
    const newToken = typeof body.remoteToken === "string" && body.remoteToken.trim() ? body.remoteToken.trim() : null;
    const cred = newToken ?? (existing ? await client.credential(c, existing) : null);

    let out: Record<string, unknown>;
    if (asked === "edgemind") out = await legacyFields(body, existing, rawUrl, cred);
    else if (asked === "a2a") out = await a2aFields(body, existing, rawUrl, cred);
    else {
      // auto: the Agent Card first; an agent without one (404, not JSON…) may still be an EdgeMind with the Agent API
      let url: string;
      try {
        url = normalizeAgentUrl(rawUrl, "Agent 網址");
      } catch (e) {
        throw asBadInput(e);
      }
      let found: Discovery | null = null;
      let cardError = "";
      try {
        found = await discover(client.f, url, cred);
      } catch (e) {
        cardError = (e as Error).message;
      }
      if (found) out = await a2aFields(body, existing, rawUrl, cred, found);
      else {
        try {
          out = await legacyFields(body, existing, rawUrl, cred);
        } catch (e) {
          throw new BadInput(`無法讀取對方的 Agent Card（${cardError}），也無法使用 EdgeMind Agent API：${(e as Error).message.replace(/^無法使用遠端 Agent API：/, "")}`);
        }
      }
    }
    if (newToken) {
      const id = existing?.id ?? crypto.randomUUID();
      if (!existing) out.id = id;
      out.remoteTokenEnc = await encryptSecret(newToken, c.get("encKey"), tokenAad(id));
      out.remoteTokenPreview = newToken.length > 10 ? `${newToken.slice(0, 3)}…${newToken.slice(-4)}` : "…";
    } else if (out.remoteProtocol === "a2a" && (out.remoteAuth as A2AAuth).type === "none" && body.remoteToken === "") {
      out.remoteTokenEnc = null;
      out.remoteTokenPreview = null;
    }
    // local-only settings do not apply to a remote agent
    out.projectId = null;
    out.modelId = null;
    out.permissionMode = null;
    return out;
  };

  /** Columns of an A2A agent: reads its card (unless already read), checks the credential, the skill. */
  async function a2aFields(body: any, existing: AgentRow | undefined, rawUrl: unknown, cred: string | null, found?: Discovery): Promise<Record<string, unknown>> {
    let url: string;
    try {
      url = normalizeAgentUrl(rawUrl, "Agent 網址");
    } catch (e) {
      throw asBadInput(e);
    }
    let d: Discovery;
    if (found) d = found;
    else {
      try {
        d = await discover(client.f, url, cred);
      } catch (e) {
        throw new BadInput(`無法讀取對方的 Agent Card：${(e as Error).message}`);
      }
    }
    if (d.auth.type !== "none" && !cred) throw new BadInput("對方要求認證，請輸入 token / API key");
    try {
      await new A2AClient(client.f, d.iface, d.auth, cred).verify();
    } catch (e) {
      throw new BadInput(`無法連線對方的 A2A 端點：${(e as Error).message}`);
    }
    const skill = body.a2aSkill !== undefined ? (body.a2aSkill === null ? "" : String(body.a2aSkill).trim()) : (existing?.a2aSkill ?? "");
    if (skill && d.summary.skills.length && !d.summary.skills.some((s) => s.id === skill)) throw new BadInput(`對方的 Agent Card 沒有這個 skill：${skill}`);
    return {
      remoteUrl: url, remoteProtocol: "a2a", a2aSkill: skill || null, a2aCard: cardToStore(d), a2aInterface: d.iface, remoteAuth: d.auth, remoteProjectId: null,
    };
  }

  /** Columns of an EdgeMind Agent API agent: checks the token with GET /info, and the peer's project. */
  async function legacyFields(body: any, existing: AgentRow | undefined, rawUrl: unknown, cred: string | null): Promise<Record<string, unknown>> {
    const url = normalizeRemoteUrl(rawUrl);
    let proj: string | null = existing?.remoteProjectId ?? null;
    if (body.remoteProjectId !== undefined) {
      const p = body.remoteProjectId === null ? "" : String(body.remoteProjectId).trim();
      if (p && !/^[0-9a-f-]{36}$/i.test(p)) throw new BadInput("對方的專案 ID 格式錯誤");
      proj = p || null;
    }
    if (!cred) throw new BadInput("請輸入遠端的 Agent API token");
    let info;
    try {
      info = await client.legacy.info(url, cred);
    } catch (e) {
      throw new BadInput(`無法使用遠端 Agent API：${(e as Error).message}`);
    }
    if (proj && !info.projects?.some((p) => p.id === proj)) throw new BadInput("遠端沒有這個專案 ID");
    return { remoteUrl: url, remoteProtocol: "edgemind", remoteProjectId: proj, a2aSkill: null, a2aCard: null, a2aInterface: null, remoteAuth: null };
  }

  /** Remote tasks of these agents that may be waiting on the owner. */
  async function waitingRemote(c: Ctx, list: AgentRow[]) {
    const db = c.get("database").db;
    const ids = list.map((a) => a.id);
    const tasks = await db.select({ agentId: agentTasks.agentId, runId: agentTasks.remoteRunId }).from(agentTasks)
      .where(and(inArray(agentTasks.agentId, ids), eq(agentTasks.status, "waiting_approval"), isNotNull(agentTasks.remoteRunId)));
    const turns = await db.select({ agentId: groupTurns.currentAgentId, runId: groupTurns.currentRunId }).from(groupTurns)
      .where(and(eq(groupTurns.status, "active"), inArray(groupTurns.currentAgentId, ids), isNotNull(groupTurns.currentRunId)));
    return [
      ...tasks.map((t) => ({ agentId: t.agentId, runId: t.runId!, source: "task" as const })),
      ...turns.map((t) => ({ agentId: t.agentId!, runId: t.runId!, source: "group" as const })),
    ].filter((x) => !x.runId.startsWith(INLINE)).slice(0, 25);
  }

  const remoteInbox: ConsoleHooks["remoteInbox"] = async (c, all) => {
    const legacyItems = Promise.all(all.filter((a) => protocolOf(a) === "edgemind").map((a) => client.legacy.inbox(c, a)));
    const list = all.filter((a) => protocolOf(a) === "a2a");
    if (!list.length) return (await legacyItems).flat();
    const byId = new Map(list.map((a) => [a.id, a]));
    const items = await Promise.all((await waitingRemote(c, list)).map(async (w) => {
      const a = byId.get(w.agentId)!;
      try {
        const t = await (await client.clientFor(c, a)).getTask(w.runId);
        if (t.status.state !== "TASK_STATE_INPUT_REQUIRED" && t.status.state !== "TASK_STATE_AUTH_REQUIRED") return [];
        const at = t.status.timestamp ?? new Date().toISOString();
        const base = { runId: t.id, conversationId: t.contextId ?? "", conversationTitle: null, createdAt: at, agentId: a.id, source: w.source, remote: true, risk: "remote" };
        const approvals = approvalsOf(t);
        if (approvals.length) {
          return approvals.map((x): InboxItemDTO => ({ ...base, id: `${a.id}:${t.id}:${x.toolCallId}`, toolCallId: x.toolCallId, toolName: x.toolName, args: x.args, kind: x.kind }));
        }
        const said = textOf(t.status.message?.parts);
        const question = t.status.state === "TASK_STATE_AUTH_REQUIRED" ? `對方需要授權：${said || "請依對方的指示完成授權後回覆"}` : said || "對方需要更多資訊才能繼續";
        return [{ ...base, id: `${a.id}:${t.id}:`, toolCallId: "", toolName: "a2a_input", args: { question }, kind: "question" } as InboxItemDTO];
      } catch {
        return [];
      }
    }));
    return [...(await legacyItems).flat(), ...items.flat()];
  };

  app.post("/console/remote-approvals", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.agentId !== "string") throw new BadInput("缺少 agentId");
    const [a] = await c.get("database").db.select().from(agents).where(eq(agents.id, body.agentId)).limit(1);
    if (!a || a.kind !== "remote") throw new BadInput("找不到遠端 Agent");
    if (typeof body.runId !== "string" || !body.runId) throw new BadInput("缺少 runId");
    const answer = typeof body.answer === "string" ? body.answer.trim() : "";
    const decision = body.decision as ApprovalDecision | undefined;
    if (!answer && !["allow_once", "allow_conversation", "deny"].includes(decision as string)) throw new BadInput("請提供 answer 或 decision");
    const word = decision === "allow_conversation" ? "approve_conversation" : decision === "deny" ? "deny" : "approve";
    if (protocolOf(a) === "edgemind") {
      if (typeof body.toolCallId !== "string" || !body.toolCallId) throw new BadInput("缺少 runId 或 toolCallId");
      try {
        return c.json(await client.legacy.decide(c, a, body.runId, body.toolCallId, answer ? { answer } : { decision }));
      } catch (e) {
        throw new BadInput((e as Error).message);
      }
    }
    try {
      const cl = await client.clientFor(c, a);
      const t = await cl.getTask(body.runId, 0);
      const toolCallId = typeof body.toolCallId === "string" ? body.toolCallId : "";
      const structured = toolCallId && approvalsOf(t).some((x) => x.toolCallId === toolCallId);
      await cl.send({
        text: answer || word, taskId: t.id, contextId: t.contextId ?? null,
        data: structured ? [{ approvals: [{ toolCallId, ...(answer ? { answer } : { decision: word }) }], extension: APPROVALS_EXTENSION }] : undefined,
      });
      return c.json({ ok: true });
    } catch (e) {
      throw new BadInput((e as Error).message);
    }
  });

  return { remote: client.runner, remoteFields, remoteInbox };
}
