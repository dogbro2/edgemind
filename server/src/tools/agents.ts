/**
 * 主控臺 tools: let an agent see the other agents and hand them work.
 *   agent_list     [read]   the console's agents (name, role)
 *   agent_delegate [write]  queue tasks for other agents; when the whole batch has finished, the results come back to
 *                           this conversation as a new turn (【主控臺回報】), so the agent can end its turn right away
 *   agent_tasks    [read]   status / results of the tasks this conversation delegated
 * Unlike `subagent` (synchronous, read-only, same model), a delegated task runs as the target agent itself: its project,
 * model, tools, permissions and approvals, in the background, for as long as it needs.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import type { Tool } from "../agent/tools";
import { agents, agentTasks } from "../db/schema";
import type { Database } from "../db/client";

/** Delegation chains deeper than this are refused (a task delegating a task delegating a task …). */
export const MAX_DELEGATION_DEPTH = 3;
const MAX_BATCH = 10;

async function depthOf(database: Database, taskId: string | null): Promise<number> {
  let depth = 0;
  let id = taskId;
  while (id && depth <= MAX_DELEGATION_DEPTH + 1) {
    const [t] = await database.db.select({ parent: agentTasks.parentTaskId }).from(agentTasks).where(eq(agentTasks.id, id)).limit(1);
    if (!t) break;
    depth++;
    id = t.parent;
  }
  return depth;
}

export const agentListTool: Tool = {
  name: "agent_list",
  needsAgents: true,
  description: "列出主控臺中可以派發任務的 Agent（名稱、角色、是否啟用）。派發前先用它確認名稱。",
  parameters: { type: "object", properties: {} },
  risk: "read",
  async execute(_args, ctx) {
    const rows = await ctx.database.db.select().from(agents).orderBy(agents.name);
    return { agents: rows.map((a) => ({ name: a.name, role: a.description, kind: a.kind, enabled: a.enabled, tags: a.tags })) };
  },
};

export const agentDelegateTool: Tool = {
  name: "agent_delegate",
  needsAgents: true,
  description:
    "把任務派發給主控臺中的其他 Agent，在背景以該 Agent 自己的專案、模型、工具與權限執行。可一次派發多個，`after` 指定要等同批的哪幾個（從 1 起算）完成後才開始，前置結果會自動交給它。" +
    "整批結束後，結果會以「【主控臺回報】」新訊息送回這個對話，所以派發後可以直接結束這一輪、告訴使用者已派發。",
  parameters: {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        description: "要派發的任務（最多 10 個）",
        items: {
          type: "object",
          properties: {
            agent: { type: "string", description: "Agent 名稱（agent_list 中的名稱）" },
            title: { type: "string", description: "簡短標題" },
            task: { type: "string", description: "完整、自足的任務說明（對方看不到這個對話）" },
            after: { type: "array", items: { type: "integer" }, description: "同批中須先完成的任務序號（從 1 起算）" },
            priority: { type: "integer", description: "優先序，數字越大越先（預設 0）" },
          },
          required: ["agent", "title", "task"],
        },
      },
    },
    required: ["tasks"],
  },
  risk: "write",
  nonIdempotent: true,
  async execute(args, ctx) {
    const list = Array.isArray(args?.tasks) ? args.tasks : [];
    if (!list.length) throw new Error("tasks 不可為空");
    if (list.length > MAX_BATCH) throw new Error(`一次最多派發 ${MAX_BATCH} 個任務`);
    const db = ctx.database.db;
    // Is this conversation itself a delegated task? Then the new tasks are its children (depth-limited).
    const [self] = await db.select({ id: agentTasks.id }).from(agentTasks).where(eq(agentTasks.conversationId, ctx.conversationId)).orderBy(desc(agentTasks.createdAt)).limit(1);
    const parentTaskId = self?.id ?? null;
    if ((await depthOf(ctx.database, parentTaskId)) >= MAX_DELEGATION_DEPTH) throw new Error(`派發層數已達上限（${MAX_DELEGATION_DEPTH} 層），請自己完成這個任務`);
    const all = await db.select().from(agents);
    const byName = new Map(all.map((a) => [a.name.trim().toLowerCase(), a]));
    const resolved = list.map((t: any, i: number) => {
      const name = typeof t?.agent === "string" ? t.agent.trim().replace(/^@/, "") : "";
      const agent = byName.get(name.toLowerCase());
      if (!agent) throw new Error(`第 ${i + 1} 個任務：找不到 Agent「${name}」，可用：${all.map((a) => a.name).join("、") || "（尚未建立任何 Agent）"}`);
      if (!agent.enabled) throw new Error(`Agent「${agent.name}」已停用`);
      const title = typeof t?.title === "string" && t.title.trim() ? t.title.trim().slice(0, 200) : "";
      const task = typeof t?.task === "string" ? t.task.trim() : "";
      if (!title || !task) throw new Error(`第 ${i + 1} 個任務缺少 title 或 task`);
      if (task.length > 20_000) throw new Error(`第 ${i + 1} 個任務說明過長`);
      const after = (Array.isArray(t?.after) ? t.after : []).map(Number).filter((n: number) => Number.isInteger(n));
      for (const n of after) if (n < 1 || n > list.length || n === i + 1) throw new Error(`第 ${i + 1} 個任務的 after 序號 ${n} 無效`);
      for (const n of after) if (n > i + 1) throw new Error(`第 ${i + 1} 個任務只能等待排在它前面的任務`);
      return { agent, title, task, after, priority: Number.isInteger(t?.priority) ? Math.max(-100, Math.min(100, t.priority)) : 0 };
    });
    const ids: string[] = [];
    for (const r of resolved) {
      const [row] = await db.insert(agentTasks).values({
        title: r.title, prompt: r.task, agentId: r.agent.id, priority: r.priority, dependsOn: r.after.map((n: number) => ids[n - 1]),
        parentTaskId, origin: "agent", createdByRunId: ctx.runId, createdByConversationId: ctx.conversationId, notifyParent: true,
      }).returning({ id: agentTasks.id });
      ids.push(row.id);
    }
    return {
      queued: resolved.map((r: { title: string; agent: { name: string } }, i: number) => ({ id: ids[i], title: r.title, agent: r.agent.name })),
      note: "已排入佇列，這一輪結束後開始執行；整批完成時結果會自動送回這個對話。",
    };
  },
};

export const agentTasksTool: Tool = {
  name: "agent_tasks",
  needsAgents: true,
  description: "查詢這個對話派發出去的任務狀態與結果（可指定 id）。",
  parameters: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, description: "任務 id（省略 = 這個對話派發的全部）" } } },
  risk: "read",
  async execute(args, ctx) {
    const db = ctx.database.db;
    const ids = (Array.isArray(args?.ids) ? args.ids : []).filter((x: unknown) => typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x as string));
    const rows = await db.select().from(agentTasks)
      .where(ids.length ? and(eq(agentTasks.createdByConversationId, ctx.conversationId), inArray(agentTasks.id, ids)) : eq(agentTasks.createdByConversationId, ctx.conversationId))
      .orderBy(desc(agentTasks.createdAt)).limit(30);
    const names = new Map((await db.select({ id: agents.id, name: agents.name }).from(agents)).map((a) => [a.id, a.name]));
    return {
      tasks: rows.map((t) => ({
        id: t.id, title: t.title, agent: names.get(t.agentId) ?? null, status: t.status,
        result: t.result ? (t.result.length > 6000 ? `${t.result.slice(0, 6000)}…（已截斷）` : t.result) : null, error: t.error,
      })),
    };
  },
};

export const agentTools = [agentListTool, agentDelegateTool, agentTasksTool];
