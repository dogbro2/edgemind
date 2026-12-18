#!/usr/bin/env node
/**
 * Reports Han characters (and full-width CJK punctuation) left in web/src code outside the locale files.
 * Comments are stripped first (esbuild), so only strings / JSX text / code that can reach the UI are counted.
 *
 *   node scripts/check-i18n.mjs            # report
 *   node scripts/check-i18n.mjs --strict   # exit 1 when anything not on the allowlist is found
 *   node scripts/check-i18n.mjs --server   # also classify Han text left in server/src + shared/src (see below)
 *
 * See docs/i18n.md.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

const ROOT = fileURLToPath(new URL("../web/src", import.meta.url));
const SKIP_DIRS = [join(ROOT, "i18n", "locales")];
const HAN = /\p{Script=Han}/u;
const CJK_PUNCT = /[\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\u30fb]/u; // 、。「」（）：；！？・…
/** Intentional leftovers: [file, literal]. Keep this short and explain each one. */
const ALLOW = [
  // sentinel compared against an Error message (lib/backup.ts throws it, BackupSettings checks it) — never shown
  ["lib/backup.ts", "已取消"],
  ["pages/settings/BackupSettings.tsx", "已取消"],
  // prefix of the server's zh-TW skip reason, used to pick the toast style
  ["components/Skills.tsx", "已匯入"],
  // written into knowledge-base chunk text (data, not UI)
  ["lib/kbparse.ts", "[圖片："],
  // runs inside a Web Worker without the i18n runtime; messages reach the model as tool output
  ["lib/pyodide.worker.ts", "儲存圖表失敗"],
  ["lib/pyodide.worker.ts", "Pyodide 載入或執行失敗"],
  // the language picker shows each language in its own name
  ["i18n/index.ts", "正體中文"],
];

function files(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (!SKIP_DIRS.includes(p)) out.push(...files(p));
    } else if (/\.(tsx?|mts)$/.test(name) && !name.endsWith(".d.ts") && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

/** String-ish runs that contain Han / CJK punctuation in comment-free code. */
function findings(code) {
  const res = [];
  const re = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
  let m;
  while ((m = re.exec(code))) {
    const s = m[0];
    if (HAN.test(s) || CJK_PUNCT.test(s)) res.push(s);
  }
  return res;
}

const strict = process.argv.includes("--strict");
let han = 0;
let punct = 0;
let allowed = 0;
const report = [];
for (const f of files(ROOT)) {
  const rel = relative(ROOT, f).split("\\").join("/");
  const src = readFileSync(f, "utf8");
  const { code } = transformSync(src, { loader: f.endsWith("x") ? "tsx" : "ts", jsx: "automatic", charset: "utf8", legalComments: "none", minifyWhitespace: false });
  const lines = src.split("\n");
  for (const s of findings(code)) {
    const body = s.slice(1, -1);
    if (ALLOW.some(([af, lit]) => af === rel && body.includes(lit))) {
      allowed++;
      continue;
    }
    const isHan = HAN.test(s);
    isHan ? han++ : punct++;
    const probe = (body.match(/[\p{Script=Han}\u3000-\u303f\uff01-\uff20\u30fb][^"`'$\\{}]{0,6}/u) ?? [body.slice(0, 6)])[0];
    const line = lines.findIndex((l) => l.includes(probe) && !/^\s*(\/\/|\*|\/\*)/.test(l)) + 1;
    report.push(`${isHan ? "HAN  " : "PUNCT"} ${rel}:${line || "?"}  ${s.length > 100 ? s.slice(0, 100) + "…" : s}`);
  }
}
for (const r of report) console.log(r);
console.log(`\nweb/src outside locales: ${han} string(s) with Han characters, ${punct} with only CJK punctuation, ${allowed} allowlisted.`);

// Informational (--server): Han text left in server/src and shared/src string literals, outside the server message
// catalogs (server/src/i18n/*). Each one is classified as
//   model   – text for the model (system prompts, tool descriptions / results): intentionally not translated;
//   table   – produced deep in the agent loop / LLM clients / shared labels, translated in the browser by
//             web/src/i18n/locales/en.server.ts (exact wording, `{param}` slots);
//   other   – neither: shows in zh-TW in the English UI (or is a regex / sentinel, see ALLOW_SERVER).
if (process.argv.includes("--server")) {
  const tableSrc = readFileSync(join(ROOT, "i18n", "locales", "en.server.ts"), "utf8");
  const { code: tableJs } = transformSync(tableSrc, { loader: "ts", format: "esm" });
  const { textTranslations } = await import(`data:text/javascript;base64,${Buffer.from(tableJs).toString("base64")}`);
  const res = Object.keys(textTranslations).map((k) => new RegExp(`^${k.split(/(\{[\w$]+\})/).map((p) => (/^\{[\w$]+\}$/.test(p) ? "[\\s\\S]*?" : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("")}$`));
  const SRC = fileURLToPath(new URL("..", import.meta.url));
  // whole files whose Chinese text is model-facing
  const MODEL_FILES = [/^server\/src\/agent\/(context|tools)\.ts$/, /^server\/src\/llm\/(prepare|types)\.ts$/, /^server\/src\/skills\/builtin\.ts$/, /^server\/src\/tools\/(?!ssrf)/, /^server\/src\/memory\/index\.ts$/, /^server\/src\/sandbox\//];
  // model-facing literals inside mixed files (prefix of the literal body)
  const MODEL_TEXT = ["你是", "你上次", "群組「", "請根據以上結果", "以下是前置任務的結果", "任務內容：", "完成後，最後一則回覆", "你上次發言後的新訊息", "身分在群組中回覆", "### ${i + 1}", "【主控臺", "【群組對話】", "其他成員：", "（沒有新訊息）", "找不到密鑰：${missing", "。請改用上列名稱", "name: my-skill", "錯誤：", "- ${", "（沒有其他成員）", "（未描述）", "（沒有文字結果）", "你負責替對話取標題", "使用者：${", "[${", "使用者", "系統", "使用者已", "[附件", "使用者取消", "只能在專案內", "未在此專案啟用", "未知的工具", "使用者略過", "權限禁止執行", "使用者拒絕", "工具執行失敗", "這個專案的「啟用的工具」", "目前的權限模式是", "權限規則禁止", "瀏覽器沒有回傳結果", "…[內容過長", "…[已截斷", "MCP 工具回報錯誤", "（MCP 工具沒有回傳內容）", "[資源", "，已省略]", "（未知文件）", "…[檔案過長", "…（已截斷）", "「設定 → 密鑰」目前沒有", "（名稱需完全相符", "；「", "已設定，可以使用", "值已存好", "使用者已在「設定", "使用方式：", "你看不到真值", "注意：本次對話", "[已遮蔽", " 等 ", "（${r.description", "[資料]"];
  // regexes / sentinels compared against zh-TW text (never shown)
  const ALLOW_SERVER = [["server/src/console/remote.ts", "^無法使用遠端 Agent API："], ["server/src/routes/workspace.ts", "'「『《"], ["server/src/llm/resolve.ts", "|~0-9A-Za-z"], ["shared/src/backup.ts", "清除並還原"],
    // a comment esbuild keeps inside the table definition
    ["server/src/db/schema.ts", "負責寫程式"], ["server/src/db/schema.ts", "研究員"],
    // SQL labels in the usage report; the browser translates them (en.server.ts)
    ["server/src/usage/index.ts", "（不屬於對話）"], ["server/src/usage/index.ts", "（無專案）"]];
  const counts = { model: 0, table: 0, other: 0, allowed: 0 };
  const others = [];
  for (const dir of ["server/src", "shared/src"]) {
    for (const f of files(join(SRC, dir))) {
      const rel = relative(SRC, f).split("\\").join("/");
      if (rel.startsWith("server/src/i18n/")) continue;
      const src = readFileSync(f, "utf8");
      const { code } = transformSync(src, { loader: "ts", charset: "utf8", legalComments: "none" });
      for (const lit of findings(code)) {
        if (!HAN.test(lit)) continue;
        const body = lit.slice(1, -1);
        if (ALLOW_SERVER.some(([af, l]) => af === rel && body.includes(l))) counts.allowed++;
        else if (MODEL_FILES.some((r) => r.test(rel)) || MODEL_TEXT.some((p) => body.startsWith(p) || body.includes(p) && p.length > 3)) counts.model++;
        else {
          const sample = lit.startsWith("`") ? body.replace(/\$\{[^}]*\}/g, "X") : body;
          if (res.some((re) => re.test(sample))) counts.table++;
          else {
            counts.other++;
            others.push(`SERVER ${rel}  ${lit.length > 100 ? lit.slice(0, 100) + "…" : lit}`);
          }
        }
      }
    }
  }
  for (const o of others) console.log(o);
  console.log(`server/src + shared/src outside catalogs: ${counts.model} model-facing (kept on purpose), ${counts.table} translated by en.server.ts in the browser, ${counts.other} other, ${counts.allowed} allowlisted.`);
}
if (strict && han + punct > 0) process.exit(1);
