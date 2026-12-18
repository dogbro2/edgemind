#!/usr/bin/env node
/**
 * Reports Han characters (and full-width CJK punctuation) left in web/src code outside the locale files.
 * Comments are stripped first (esbuild), so only strings / JSX text / code that can reach the UI are counted.
 *
 *   node scripts/check-i18n.mjs            # report
 *   node scripts/check-i18n.mjs --strict   # exit 1 when anything not on the allowlist is found
 *   node scripts/check-i18n.mjs --server   # also list API messages (server/src/routes) with no English entry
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

// Informational: zh-TW messages the API returns (JSON `message`, BadInput, thrown Errors in routes) that the English
// text table (web/src/i18n/locales/en.server.ts) doesn't cover. Those show in zh-TW in the English UI.
if (process.argv.includes("--server")) {
  const tableSrc = readFileSync(join(ROOT, "i18n", "locales", "en.server.ts"), "utf8");
  const { code: tableJs } = transformSync(tableSrc, { loader: "ts", format: "esm" });
  const { textTranslations } = await import(`data:text/javascript;base64,${Buffer.from(tableJs).toString("base64")}`);
  const res = Object.keys(textTranslations).map((k) => new RegExp(`^${k.split(/(\{[\w$]+\})/).map((p) => (/^\{[\w$]+\}$/.test(p) ? "[\\s\\S]*?" : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("")}$`));
  const SERVER = fileURLToPath(new URL("../server/src/routes", import.meta.url));
  const lit = /(?:message:\s*|new (?:BadInput|Error)\()("(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)/g;
  const missing = new Set();
  for (const f of files(SERVER)) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(lit)) {
      const raw = m[1];
      if (!HAN.test(raw)) continue;
      const sample = raw.startsWith("`") ? raw.slice(1, -1).replace(/\$\{[^}]*\}/g, "X") : JSON.parse(raw);
      if (!res.some((re) => re.test(sample))) missing.add(`${relative(SERVER, f)}  ${raw.slice(0, 90)}`);
    }
  }
  for (const m of missing) console.log(`SERVER ${m}`);
  console.log(`server/src/routes: ${missing.size} UI-facing zh-TW message(s) without an English entry.`);
}
if (strict && han + punct > 0) process.exit(1);
