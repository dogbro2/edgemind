import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Harness, callsReply, textReply } from "./harness";
import { S3Mock } from "./s3-mock";
import { TestClient } from "./helpers";
import { normalizeRemoteUrl } from "../src/console/remote";

/** `local` runs the 主控臺; `remote` is another deployment reached at https://remote.test through its Agent API. */
const s3 = new S3Mock();
const remote = new Harness({ deps: { s3Fetch: s3.fetch } });
const local = new Harness({ deps: { s3Fetch: s3.fetch } });
local.routes.push(async (url, init) => {
  if (url.host !== "remote.test") return undefined;
  return remote.app().request(`http://localhost${url.pathname}${url.search}`, { method: init.method, headers: init.headers, body: init.body }, remote.env);
});
beforeAll(async () => {
  await remote.setup();
  await local.setup();
});
afterAll(async () => {
  await local.teardown();
  await remote.teardown();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | null | false>, what: string, tries = 150): Promise<T> {
  for (let i = 0; i < tries; i++) {
    await local.client().post("/console/advance");
    const v = await fn();
    if (v) return v as T;
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const api = (token: string) => {
  const c = new TestClient(remote.app(), remote.env);
  return (method: string, path: string, body?: unknown) => c.req(method, `/agent-api/v1${path}`, body, { headers: { authorization: `Bearer ${token}` } });
};

let token = "";
let agentId = "";

describe("Agent API (remote side)", () => {
  it("issues tokens shown once, authenticates with them and can revoke them", async () => {
    const owner = remote.client();
    const r = await owner.post("/settings/agent-api/tokens", { name: "主控臺 A" });
    expect(r.status).toBe(201);
    token = r.body.token;
    expect(token).toMatch(/^em_/);
    expect((await owner.get("/settings/agent-api/tokens")).body.tokens[0]).toMatchObject({ name: "主控臺 A", preview: `em_…${token.slice(-4)}` });
    expect(JSON.stringify((await owner.get("/settings/agent-api/tokens")).body)).not.toContain(token);
    // no cookie, no CSRF: the bearer token is the only credential
    expect((await api("em_wrong")("GET", "/info")).status).toBe(401);
    const info = await api(token)("GET", "/info");
    expect(info.status).toBe(200);
    expect(info.body).toMatchObject({ app: "EdgeMind", apiVersion: 1 });
    // a revoked token stops working
    const t2 = (await owner.post("/settings/agent-api/tokens", {})).body;
    expect((await owner.req("DELETE", `/settings/agent-api/tokens/${t2.id}`)).status).toBe(200);
    expect((await api(t2.token)("GET", "/info")).status).toBe(401);
  });

  it("only exposes conversations the API opened", async () => {
    remote.script.push(textReply("owner chat"));
    const own = await remote.chat({ content: "私人對話" });
    const ownConv = (own.events.find((e: any) => e.type === "run") as any).conversationId;
    const ownRun = (own.events.find((e: any) => e.type === "run") as any).runId;
    const call = api(token);
    expect((await call("POST", "/runs", { prompt: "插話", conversationId: ownConv })).status).toBe(404);
    expect((await call("GET", `/runs/${ownRun}`)).status).toBe(404);
    // API conversations are titled and hidden from nothing (the owner can read them), but marked as API-origin
    remote.script.push(textReply("API 回覆"));
    const r = await call("POST", "/runs", { prompt: "你好", title: "[遠端] 測試" });
    expect(r.status).toBe(201);
    let st: any;
    for (let i = 0; i < 100; i++) {
      st = (await call("GET", `/runs/${r.body.runId}`)).body;
      if (st.status === "completed") break;
      await sleep(30);
    }
    expect(st).toMatchObject({ status: "completed", finalText: "API 回覆" });
  });
});

describe("remote agents (console side)", () => {
  it("normalizes and validates the remote URL", () => {
    expect(normalizeRemoteUrl("https://x.example.com/api/")).toBe("https://x.example.com");
    expect(normalizeRemoteUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(() => normalizeRemoteUrl("http://x.example.com")).toThrow("https");
    expect(() => normalizeRemoteUrl("https://u:p@x.example.com")).toThrow("帳號密碼");
  });

  it("verifies the token on save and stores it encrypted", async () => {
    const c = local.client();
    const bad = await c.post("/agents", { name: "遠端研究員", kind: "remote", remoteUrl: "https://remote.test", remoteToken: "em_nope" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("無法使用遠端 Agent API");
    const ok = await c.post("/agents", { name: "遠端研究員", kind: "remote", remoteUrl: "https://remote.test/", remoteToken: token, description: "在另一台" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ kind: "remote", remoteUrl: "https://remote.test", remoteTokenPreview: `em_…${token.slice(-4)}`, projectId: null });
    expect(JSON.stringify(ok.body)).not.toContain(token);
    agentId = ok.body.id;
    const raw = await local.t.database.query<{ remote_token_enc: string }>("SELECT remote_token_enc FROM agents WHERE id = $1", [agentId]);
    expect(raw[0].remote_token_enc).not.toContain(token);
    // toggling does not re-verify the connection
    expect((await c.req("PATCH", `/agents/${agentId}`, { enabled: true })).status).toBe(200);
  });

  it("runs a task on the remote deployment and collects its result", async () => {
    const c = local.client();
    remote.script.push(textReply("遠端的研究結果"));
    const t = (await c.post("/agent-tasks", { agentId, title: "遠端研究", prompt: "查一下" })).body;
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "remote task done");
    expect(done).toMatchObject({ result: "遠端的研究結果", runId: null, conversationId: null });
    expect(done.remoteRunId).toBeTruthy();
    // the remote received the agent's role and the task
    const prompt = remote.llmBodies[remote.llmBodies.length - 1].messages.filter((m: any) => m.role === "user").pop().content;
    expect(JSON.stringify(prompt)).toContain("遠端研究員");
  });

  it("shows remote approvals in the inbox and decides them through the Agent API", async () => {
    const c = local.client();
    // the remote's default permission mode asks before memory_save
    remote.script.push(callsReply([{ id: "m1", name: "memory_save", args: { content: "遠端記憶" } }]), textReply("記好了"));
    const t = (await c.post("/agent-tasks", { agentId, title: "遠端記憶", prompt: "記住" })).body;
    const item = await until(async () => (await c.get("/console/overview")).body.inbox.find((i: any) => i.remote && i.agentId === agentId), "remote approval");
    expect(item).toMatchObject({ toolName: "memory_save", remote: true });
    const r = await c.post("/console/remote-approvals", { agentId, runId: item.runId, toolCallId: item.toolCallId, decision: "allow_once" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const done = await until(async () => {
      const x = (await c.get("/agent-tasks")).body.tasks.find((y: any) => y.id === t.id);
      return x.status === "done" ? x : null;
    }, "approved remote task");
    expect(done.result).toBe("記好了");
  });

  it("lets a remote agent take part in a group chat, continuing its remote thread", async () => {
    const c = local.client();
    const g = (await c.post("/groups", { title: "跨部署", memberIds: [agentId], mode: "mention" })).body;
    remote.script.push(textReply("遠端第一次"));
    await c.post(`/groups/${g.id}/messages`, { text: "@遠端研究員 你好" });
    await until(async () => (await c.get(`/groups/${g.id}`)).body.turn?.status === "done", "first remote turn");
    remote.script.push(textReply("遠端第二次"));
    await c.post(`/groups/${g.id}/messages`, { text: "再說一次" });
    const st = await until(async () => {
      const s = (await c.get(`/groups/${g.id}`)).body;
      return s.turn?.status === "done" && s.messages.length === 4 ? s : null;
    }, "second remote turn");
    expect(st.messages.filter((m: any) => m.senderType === "agent").map((m: any) => m.text)).toEqual(["遠端第一次", "遠端第二次"]);
    // the second turn continued the same remote conversation (2 user messages in its history)
    const last = remote.llmBodies[remote.llmBodies.length - 1];
    expect(last.messages.filter((m: any) => m.role === "user")).toHaveLength(2);
  });
});
