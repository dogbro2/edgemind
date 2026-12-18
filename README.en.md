# EdgeMind

English ｜ [正體中文](README.md)

A single-user, self-hosted, serverless AI agent workspace: chat, projects, files, knowledge base (RAG), memory, Skills, MCP, web search, code execution, scheduled tasks and a usage dashboard — with every model and search provider configurable in the web UI. The UI defaults to 正體中文 (zh-Hant-TW) and is also available in English (設定 → 外觀 → 語言 / Settings → Appearance → Language).

The full documentation is written in 正體中文; this page is a short English summary.

## Highlights

- **Primary target: Netlify** (Functions + Background Functions + Scheduled Functions); the same code also deploys to **Cloudflare Pages**.
- **Neon Postgres + pgvector**; object storage via Neon Object Storage or any S3-compatible service (Cloudflare R2, Backblaze B2, MinIO, AWS S3).
- Self-written LLM adapters on plain `fetch` (no Vercel AI SDK): OpenAI-compatible (Chat Completions / Responses), Anthropic Messages, Gemini generateContent — including reasoning signatures round-tripped across tool calls.
- Agent loop persisted step by step, ~50 s segments with automatic continuation, background mode, permission modes (Plan / Normal / Auto-edit / Full / Custom) with approvals and an audit log.
- Built-in tools: web search (Tavily, Serper, SearXNG, Jina, Google PSE) and fetch, project files with versions, knowledge-base search, memory, skills, `code_run` (server-side QuickJS JavaScript, in-browser Pyodide Python), `http_request` with a server-side secrets vault, image generation, sub-agents.
- Own native-fetch MCP client (Streamable HTTP + legacy SSE, OAuth 2.1).
- API keys, secrets and MCP credentials encrypted with AES-256-GCM.
- **Multi-agent console (主控臺)**: manage several agents (each bound to a project, inheriting its instructions, model, tools, knowledge base and memory) from one page — status cards, task dispatch with dependencies and priorities, agent-to-agent delegation (`agent_delegate`, results reported back to the delegating conversation), group chats (@mention, round-robin or moderator modes with a per-message turn cap), a unified approvals inbox, and remote agents over the open A2A (Agent2Agent) protocol, 1.0 and 0.3 — any A2A agent, other EdgeMind deployments included (the older EdgeMind Agent API, `/api/agent-api/v1`, is still supported alongside it; A2A is recommended). Each deployment can also serve A2A itself (設定 → A2A; Agent Card at `/.well-known/agent-card.json`). See [docs/console.md](docs/console.md) and [docs/a2a.md](docs/a2a.md) (正體中文).
- **Interface language**: 正體中文 (default) or English, chosen per browser under Settings → Appearance → Language. Strings live in `web/src/i18n/locales/*`; API messages and shared labels are translated on the client, so the server and database are unchanged. Adding a language is one dictionary file plus one line in `LOCALES` — see [docs/i18n.md](docs/i18n.md) (正體中文, with an English summary).
- Full backup / restore from 設定 → 備份與還原: one zip with settings, conversations (all branches), files and versions, knowledge bases, memory, skills, MCP, schedules and secrets (re-encrypted with a backup passphrase, so it restores onto a deployment with a different `ENCRYPTION_KEY`), optional Markdown of every conversation; merge or replace on restore. Paged and assembled in the browser, so it works within serverless limits. See [docs/backup.md](docs/backup.md) (正體中文).

## Environment variables

Only these come from the environment (see [`.env.example`](.env.example)); everything else lives in the database and is configured in the UI:
`DATABASE_URL`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, optional `S3_FORCE_PATH_STYLE` (default `true`),
`ENCRYPTION_KEY` (`openssl rand -base64 32`), `JWT_SECRET` (`openssl rand -base64 48`).

## Deploy

- Netlify: [docs/deploy-netlify.md](docs/deploy-netlify.md)
- Vercel: [docs/deploy-vercel.md](docs/deploy-vercel.md) — Build Output API + Fluid compute; no Vercel AI SDK, no AI Gateway.
- Cloudflare Pages: [docs/deploy-cloudflare.md](docs/deploy-cloudflare.md) — note the free plan's 10 ms CPU / 50 subrequests per request limits.
- Long-running Node server (orkestr.eu, pxxl.app, Docker, VPS; no 60 s cap): [docs/deploy-node.md](docs/deploy-node.md)
- Post-deploy checks: [docs/verification-checklist.md](docs/verification-checklist.md)
- All settings: [docs/configuration.md](docs/configuration.md)

> ⚠️ Open the site right after the first deploy and set the owner password. Until then, whoever reaches a fresh deploy first can complete the setup.

## Development

```bash
npm install
./scripts/test-db.sh          # local Postgres 17 + pgvector on :54329
cp .env.example .env          # fill in, then: set -a; . ./.env; set +a
npm run dev:api               # API on :8787
npm run dev                   # Vite, proxies /api
npm test                      # vitest against real Postgres
npm run typecheck
npm run build                 # web + Netlify/Cloudflare function bundles + smoke tests
```

## License

Released under the [MIT License](LICENSE).
