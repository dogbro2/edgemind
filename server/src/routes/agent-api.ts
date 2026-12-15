/**
 * Agent API: lets a 主控臺 on another EdgeMind deployment use this one as a remote agent.
 * Authentication: `Authorization: Bearer em_…` (a token from 設定 → Agent API; only its SHA-256 is stored).
 * The API only ever sees conversations it opened itself (conversations.origin = 'agent-api'): a token can start and
 * continue those, read their runs and decide their approvals, never touch the owner's own chats.
 *
 *   GET  /api/agent-api/v1/info                         { app, version, projects }
 *   POST /api/agent-api/v1/runs                         { prompt, title?, projectId?, conversationId? } → { runId, conversationId } | 409 busy
 *   GET  /api/agent-api/v1/runs/:id                     { status, finalText, error, pendingApprovals }
 *   POST /api/agent-api/v1/runs/:id/stop
 *   GET  /api/agent-api/v1/approvals                    pending approvals / questions of API runs
 *   POST /api/agent-api/v1/runs/:id/approvals           { toolCallId, decision } | { toolCallId, answer }
 *
 * Token management (owner, cookie-authenticated): GET|POST /api/settings/agent-api/tokens, DELETE /api/settings/agent-api/tokens/:id
 */
import type { Hono, MiddlewareHandler } from "hono";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { ApprovalDecision, RunStatus } from "../../../shared/src/index";
import { TERMINAL_RUN_STATUSES } from "../../../shared/src/index";
import type { HonoEnv } from "../context";
import { apiTokens, conversations, projects, runs, toolApprovals } from "../db/schema";
import { BadInput } from "../lib/errors";
import { randomToken, timingSafeEqual } from "../lib/crypto";
import { getRun } from "../agent/store";
import { runFinalText, stopLocalRun } from "../console/runners";
import { APP_VERSION } from "../version";
import type { ChatApi } from "./chat";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
export const API_ORIGIN = "agent-api";
export const TOKEN_PREFIX = "em_";

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function mountAgentApi(app: Hono<HonoEnv>, chat: ChatApi) {
  // ---------------------------------------------------------------- owner: token management

  app.get("/settings/agent-api/tokens", async (c) => {
    const rows = await c.get("database").db.select().from(apiTokens).where(isNull(apiTokens.revokedAt)).orderBy(desc(apiTokens.createdAt));
    return c.json({ tokens: rows.map((t) => ({ id: t.id, name: t.name, preview: t.preview, lastUsedAt: t.lastUsedAt?.toISOString() ?? null, createdAt: t.createdAt.toISOString() })) });
  });

  app.post("/settings/agent-api/tokens", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : "主控臺";
    const token = `${TOKEN_PREFIX}${randomToken(32)}`;
    const [row] = await c.get("database").db.insert(apiTokens).values({ name, tokenHash: await sha256Hex(token), preview: `${TOKEN_PREFIX}…${token.slice(-4)}` }).returning();
    // the only time the token is ever shown
    return c.json({ id: row.id, name: row.name, preview: row.preview, token, createdAt: row.createdAt.toISOString() }, 201);
  });

  app.delete("/settings/agent-api/tokens/:id", async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return c.json({ error: "not_found" }, 404);
    await c.get("database").db.update(apiTokens).set({ revokedAt: new Date() }).where(eq(apiTokens.id, id));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- Bearer-authenticated API

  const bearer: MiddlewareHandler<HonoEnv> = async (c, next) => {
    const given = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    if (!given || !given.startsWith(TOKEN_PREFIX)) return c.json({ error: "unauthorized", message: "缺少 Agent API token" }, 401);
    const hash = await sha256Hex(given);
    const [t] = await c.get("database").db.select().from(apiTokens).where(and(eq(apiTokens.tokenHash, hash), isNull(apiTokens.revokedAt))).limit(1);
    if (!t || !timingSafeEqual(t.tokenHash, hash)) return c.json({ error: "unauthorized", message: "Agent API token 無效或已撤銷" }, 401);
    if (!t.lastUsedAt || Date.now() - t.lastUsedAt.getTime() > 60_000) {
      await c.get("database").db.update(apiTokens).set({ lastUsedAt: new Date() }).where(eq(apiTokens.id, t.id));
    }
    return next();
  };
  app.use("/agent-api/*", bearer);

  /** A run the API may see: one in a conversation the API opened. */
  async function apiRun(c: Parameters<MiddlewareHandler<HonoEnv>>[0], id: string) {
    if (!isUuid(id)) return undefined;
    const database = c.get("database");
    const run = await getRun(database, id);
    if (!run) return undefined;
    const [conv] = await database.db.select({ origin: conversations.origin }).from(conversations).where(eq(conversations.id, run.conversationId)).limit(1);
    return conv?.origin === API_ORIGIN ? run : undefined;
  }

  app.get("/agent-api/v1/info", async (c) => {
    const ps = await c.get("database").db.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.archived, false)).orderBy(projects.name);
    return c.json({ app: "EdgeMind", version: APP_VERSION, apiVersion: 1, projects: ps });
  });

  app.post("/agent-api/v1/runs", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const db = c.get("database").db;
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) throw new BadInput("prompt 不可為空");
    if (prompt.length > 50_000) throw new BadInput("prompt 過長");
    if (body.conversationId !== undefined && body.conversationId !== null) {
      if (!isUuid(body.conversationId)) throw new BadInput("conversationId 格式錯誤");
      const [conv] = await db.select().from(conversations).where(eq(conversations.id, body.conversationId)).limit(1);
      if (!conv || conv.origin !== API_ORIGIN) return c.json({ error: "not_found", message: "找不到對話" }, 404);
      const r = await chat.startTurn(c, { conversationId: conv.id, prompt });
      if ("busy" in r) return c.json({ error: "run_active", message: "這個對話還有執行中的任務", runId: r.runId }, 409);
      return c.json(r, 201);
    }
    let projectId: string | null = null;
    if (body.projectId) {
      if (!isUuid(body.projectId)) throw new BadInput("projectId 格式錯誤");
      const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, body.projectId)).limit(1);
      if (!p) throw new BadInput("找不到專案");
      projectId = p.id;
    }
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 80) : "[遠端] 主控臺";
    const r = await chat.startConversationRun(c, { prompt, title, projectId, modelId: null, permissionMode: null, origin: API_ORIGIN });
    return c.json(r, 201);
  });

  app.get("/agent-api/v1/runs/:id", async (c) => {
    const run = await apiRun(c, c.req.param("id"));
    if (!run) return c.json({ error: "not_found", message: "找不到執行紀錄" }, 404);
    const status = run.status as RunStatus;
    const db = c.get("database").db;
    const pending = (await db.select({ id: toolApprovals.id }).from(toolApprovals).where(and(eq(toolApprovals.runId, run.id), eq(toolApprovals.status, "pending")))).length;
    const done = TERMINAL_RUN_STATUSES.includes(status);
    return c.json({ id: run.id, conversationId: run.conversationId, status, finalText: done ? await runFinalText(c.get("database"), run.id) : null, error: run.error, pendingApprovals: pending });
  });

  app.post("/agent-api/v1/runs/:id/stop", async (c) => {
    const run = await apiRun(c, c.req.param("id"));
    if (!run) return c.json({ error: "not_found", message: "找不到執行紀錄" }, 404);
    await stopLocalRun(c.get("database"), run.id);
    const fresh = await getRun(c.get("database"), run.id);
    return c.json({ status: fresh?.status ?? "stopping" });
  });

  app.get("/agent-api/v1/approvals", async (c) => {
    const db = c.get("database").db;
    const rows = await db.select({ a: toolApprovals, title: conversations.title }).from(toolApprovals)
      .innerJoin(conversations, eq(conversations.id, toolApprovals.conversationId))
      .where(and(eq(toolApprovals.status, "pending"), eq(conversations.origin, API_ORIGIN)))
      .orderBy(desc(toolApprovals.createdAt)).limit(100);
    // only runs still waiting (a stale pending row of a closed run is not actionable)
    const live = rows.length ? new Set((await db.select({ id: runs.id }).from(runs).where(and(inArray(runs.id, rows.map((r) => r.a.runId)), eq(runs.status, "waiting_approval")))).map((r) => r.id)) : new Set<string>();
    return c.json({
      approvals: rows.filter((r) => live.has(r.a.runId)).map(({ a, title }) => ({
        id: a.id, runId: a.runId, conversationId: a.conversationId, conversationTitle: title, toolCallId: a.toolCallId, toolName: a.toolName, args: a.args, kind: a.kind, createdAt: a.createdAt.toISOString(),
      })),
    });
  });

  app.post("/agent-api/v1/runs/:id/approvals", async (c) => {
    const run = await apiRun(c, c.req.param("id"));
    if (!run) return c.json({ error: "not_found", message: "找不到執行紀錄" }, 404);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.toolCallId !== "string") throw new BadInput("缺少 toolCallId");
    if (typeof body.answer === "string") {
      if (!body.answer.trim()) throw new BadInput("請輸入回答");
      return chat.decide(c, run.id, body.toolCallId, "allow_once", body.answer.trim().slice(0, 20_000));
    }
    const decision = body.decision as ApprovalDecision;
    if (!["allow_once", "allow_conversation", "deny"].includes(decision)) throw new BadInput("decision 必須是 allow_once、allow_conversation 或 deny");
    return chat.decide(c, run.id, body.toolCallId, decision);
  });
}
