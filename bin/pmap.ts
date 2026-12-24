import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, resolve } from "node:path";

const PI = process.env.PMAP_PI || "pi";
type JsonObject = { [key: string]: unknown };
type Item = { id: string; text: string };
type Usage = { [key: string]: number };
type Args = { thinking: string; model: string; timeout: number };
type Meta = { [key: string]: unknown };
type Stats = { expected: number; have: number; missing: string[]; dup: string[]; extra: string[]; badfield: string[]; corrupt: number[]; report: JsonObject };

function pyString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "boolean") return value ? "True" : "False";
  if (value === null) return "None";
  return String(value);
}
function parseFields(spec: string | undefined): Map<string, Set<string> | null> {
  const fields = new Map<string, Set<string> | null>();
  for (const part of (spec || "").split(";").filter(Boolean)) {
    const at = part.indexOf("=");
    const name = (at < 0 ? part : part.slice(0, at)).trim();
    const enumText = at < 0 ? "" : part.slice(at + 1);
    fields.set(name, enumText ? new Set(enumText.split("|")) : null);
  }
  return fields;
}
function parseJson(text: string): unknown { return JSON.parse(text) as unknown; }
function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}
function loadItems(file: string): Item[] {
  const items: Item[] = [];
  const seen = new Set<string>();
  let n = 0;
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    n += 1;
    if (!line.trim()) continue;
    const x = asObject(parseJson(line));
    if (!x || !("id" in x) || !("text" in x)) throw new Error(`pmap: 输入第 ${n} 行缺 id/text`);
    const id = pyString(x.id);
    if (seen.has(id)) { process.stderr.write(`pmap: 输入里 id 重复：${id}（第 ${n} 行）\n`); process.exit(1); }
    seen.add(id);
    items.push({ id, text: String(x.text) });
  }
  return items;
}
function sha(text: string): string { return createHash("sha256").update(text).digest("hex").slice(0, 20); }
function fullSha(text: string): string { return createHash("sha256").update(text).digest("hex").slice(0, 12); }
function callPi(args: Args, promptFile: string, body: string): { text: string | null; meta: Meta } {
  const cmd = ["-p", "--mode", "json", "-nt", "-nc", "--no-skills", "--no-session", "--thinking", args.thinking,
    "--model", args.model, "--append-system-prompt", promptFile, "--", `${body}\n\n只输出结果 JSON 行。`];
  const p = spawnSync(PI, cmd, { encoding: "utf8", timeout: args.timeout * 1000, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  if (p.error?.message && p.status === null) return { text: null, meta: { error: `timeout ${args.timeout}s` } };
  const text: string[] = [];
  let usage: Usage = {};
  let error: string | null = null;
  for (const line of p.stdout.split(/\r?\n/)) {
    let value: unknown;
    try { value = parseJson(line); } catch { continue; }
    const event = asObject(value);
    if (!event || event.type !== "message_end") continue;
    const message = asObject(event.message);
    if (!message || message.role !== "assistant") continue;
    if (typeof message.errorMessage === "string") error = message.errorMessage;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const part of content) {
      const item = asObject(part);
      if (item && item.type === "text" && typeof item.text === "string") text.push(item.text);
    }
    const u = asObject(message.usage);
    if (u) {
      for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
        const v = u[key]; if (typeof v === "number") usage[key] = (usage[key] || 0) + v;
      }
      const cost = asObject(u.cost)?.total;
      if (typeof cost === "number") usage.cost = (usage.cost || 0) + cost;
    }
  }
  const stderr = p.stderr.trim();
  if (p.status !== 0 || error || text.length === 0) return { text: null, meta: { error: error || `exit ${p.status ?? 1}: ${stderr.slice(-300)}`, usage } };
  return { text: text.join("\n"), meta: { usage } };
}
function jsonLine(value: unknown): string {
  return JSON.stringify(value);
}
function localTimestamp(): string {
  const d = new Date(); const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function runBatch(args: Args, promptFile: string, promptText: string, batch: Item[], cache: string, round: number): [string, string | null, Meta] {
  const body = batch.map((it) => `- id=${it.id}\n${it.text}`).join("\n");
  const key = sha([args.model, args.thinking, promptText, body, String(round)].join("\0"));
  const rawPath = `${cache}/${key}.jsonl`;
  const metaPath = `${cache}/${key}.meta.json`;
  if (existsSync(rawPath)) return [key, readFileSync(rawPath, "utf8"), { cached: true }];
  const got = callPi(args, promptFile, body);
  const meta: Meta = { ...got.meta, ids: batch.map((it) => it.id), model: args.model, ts: localTimestamp() };
  writeFileSync(metaPath, jsonLine(meta));
  if (got.text === null) return [key, null, meta];
  writeFileSync(`${rawPath}.tmp`, got.text);
  renameSync(`${rawPath}.tmp`, rawPath);
  return [key, got.text, meta];
}
function validate(raw: string, batchIds: Set<string>, fields: Map<string, Set<string> | null>, accepted: Map<string, JsonObject>, rejects: JsonObject[], key: string): void {
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim().replace(/^,+|,+$/g, "");
    if (!s || s.startsWith("```")) continue;
    let parsed: unknown;
    try { parsed = parseJson(s); } catch { rejects.push({ batch: key, reason: "非 JSON", line: s.slice(0, 300) }); continue; }
    const x = asObject(parsed);
    if (!x || !("id" in x)) { rejects.push({ batch: key, reason: "缺 id", line: s.slice(0, 300) }); continue; }
    const id = pyString(x.id);
    if (!batchIds.has(id)) { rejects.push({ batch: key, reason: "id 不属于本批（编造/抄错）", line: s.slice(0, 300) }); continue; }
    const bad: string[] = [];
    for (const [field, enumeration] of fields) if (!(field in x) || (enumeration && !enumeration.has(pyString(x[field])))) bad.push(field);
    if (bad.length > 0) { rejects.push({ batch: key, reason: `字段缺失或枚举越界: ${bad.join(",")}`, line: s.slice(0, 300) }); continue; }
    if (accepted.has(id)) { rejects.push({ batch: key, reason: "重复 id（保留首条）", line: s.slice(0, 300) }); continue; }
    x.id = id; accepted.set(id, x);
  }
}
function summarize(r: JsonObject): number {
  const missing = Array.isArray(r.missing) ? r.missing : [];
  const cost = asObject(r.usage)?.cost;
  const amount = typeof cost === "number" ? cost : 0;
  const ok = r.n_missing === 0;
  process.stdout.write(`pmap ${ok ? "PASS" : "FAIL"}: ${r.accepted}/${r.expected} 收齐, 缺 ${r.n_missing}, 拒收 ${r.rejected} 行, 失败批次 ${(Array.isArray(r.failed_batches) ? r.failed_batches : []).length}, 调用 ${r.calls}（缓存命中 ${r.cached_batches}）, cost $${amount.toFixed(4)}\n`);
  if (!ok) process.stdout.write(`  缺失 id（前 50）: ${JSON.stringify(missing)}\n`);
  return ok ? 0 : 1;
}
function cmdRun(args: Args & { prompt: string; input: string; out: string; fields: string; batch: number; jobs: number; rounds: number }): number {
  void args.jobs;
  mkdirSync(`${args.out}/cache`, { recursive: true });
  const promptFile = resolve(args.prompt);
  const promptText = readFileSync(promptFile, "utf8");
  const fields = parseFields(args.fields);
  const items = loadItems(args.input);
  const byId = new Map(items.map((item) => [item.id, item]));
  const accepted = new Map<string, JsonObject>();
  const rejects: JsonObject[] = [];
  const failed: JsonObject[] = [];
  const usage: Usage = {};
  let calls = 0; let cached = 0;
  let todo = items.map((it) => it.id);
  for (let round = 1; round <= args.rounds && todo.length > 0; round += 1) {
    const size = round === 1 ? args.batch : Math.max(1, Math.floor(args.batch / (2 ** (round - 1))));
    const batches: Item[][] = [];
    for (let k = 0; k < todo.length; k += size) batches.push(todo.slice(k, k + size).map((id) => byId.get(id) as Item));
    for (const batch of batches) {
      const [key, raw, meta] = runBatch(args, promptFile, promptText, batch, `${args.out}/cache`, round);
      if (meta.cached === true) cached += 1; else { calls += 1; const u = asObject(meta.usage); if (u) for (const [k, v] of Object.entries(u)) if (typeof v === "number") usage[k] = (usage[k] || 0) + v; }
      if (raw === null) failed.push({ round, batch: key, n: batch.length, error: meta.error }); else validate(raw, new Set(batch.map((it) => it.id)), fields, accepted, rejects, key);
    }
    todo = todo.filter((id) => !accepted.has(id));
    process.stderr.write(`pmap round ${round}: batches ${batches.length}, accepted ${accepted.size}/${items.length}, missing ${todo.length}\n`);
  }
  let results = "";
  for (const item of items) { const value = accepted.get(item.id); if (value) results += `${jsonLine(value)}\n`; }
  writeFileSync(`${args.out}/results.jsonl`, results);
  writeFileSync(`${args.out}/rejects.jsonl`, rejects.map(jsonLine).join("\n") + (rejects.length ? "\n" : ""));
  const report: JsonObject = { input: resolve(args.input), prompt: promptFile, prompt_sha: fullSha(promptText), model: args.model, fields: args.fields,
    expected: items.length, accepted: accepted.size, n_missing: todo.length, missing: todo.slice(0, 50), rejected: rejects.length,
    failed_batches: failed, calls, cached_batches: cached, usage, ts: localTimestamp() };
  writeFileSync(`${args.out}/report.json`, JSON.stringify(report, null, 1));
  return summarize(report);
}
function idOk(value: unknown): boolean { return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)); }
function ids(values: Iterable<string>, n = 20): string { const xs = Array.from(values); return xs.slice(0, n).join(", ") + (xs.length > n ? ` …（共 ${xs.length}）` : ""); }
function verifyStats(out: string): { stats: Stats | null; error: string | null } {
  let report: JsonObject; let fields: Map<string, Set<string> | null>; let src: string;
  try { report = asObject(parseJson(readFileSync(`${out}/report.json`, "utf8"))) as JsonObject; fields = parseFields(typeof report.fields === "string" ? report.fields : undefined); src = String(report.input); }
  catch (e) { const message = e instanceof Error && e.message.includes("ENOENT") ? `FileNotFoundError: [Errno 2] No such file or directory: '${out}/report.json'` : `${e instanceof Error ? e.name : "Error"}: ${e instanceof Error ? e.message : String(e)}`; return { stats: null, error: `report.json 不可用（${message}）` }; }
  const want: string[] = []; const seen = new Set<string>();
  try {
    let n = 0;
    for (const line of readFileSync(src, "utf8").split(/\r?\n/)) { n += 1; if (!line.trim()) continue; const x = asObject(parseJson(line)); if (!x || !idOk(x.id)) return { stats: null, error: `输入 ${src} 第 ${n} 行没有合法 id` }; const id = pyString(x.id); if (seen.has(id)) return { stats: null, error: `输入 ${src} 里 id 重复：${id}（第 ${n} 行）` }; seen.add(id); want.push(id); }
  } catch (e) { return { stats: null, error: `输入 ${src} 不可读（${e instanceof Error ? e.name : "Error"}: ${e instanceof Error ? e.message : String(e)}）` }; }
  let lines: string[];
  try { lines = readFileSync(`${out}/results.jsonl`, "utf8").split(/\r?\n/); } catch (e) { return { stats: null, error: `results.jsonl 不可读（${e instanceof Error ? e.name : "Error"}: ${e instanceof Error ? e.message : String(e)}）` }; }
  const count = new Map<string, number>(); const valid = new Set<string>(); const corrupt: number[] = []; const badfield: string[] = [];
  let n = 0;
  for (const line of lines) { n += 1; if (!line.trim()) continue; let value: unknown; try { value = parseJson(line); } catch { corrupt.push(n); continue; } const x = asObject(value); if (!x) { corrupt.push(n); continue; } if (!idOk(x.id)) { badfield.push(`第 ${n} 行（缺 id）`); continue; } const id = pyString(x.id); count.set(id, (count.get(id) || 0) + 1); const bad: string[] = []; for (const [field, enumeration] of fields) if (!(field in x) || (enumeration && !enumeration.has(pyString(x[field])))) bad.push(field); if (bad.length) badfield.push(`${id}（${bad.join(",")}）`); else valid.add(id); }
  return { stats: { expected: want.length, have: want.filter((id) => valid.has(id)).length, missing: want.filter((id) => !count.has(id)), dup: Array.from(count).filter(([, c]) => c > 1).map(([id]) => id), extra: Array.from(count.keys()).filter((id) => !seen.has(id)), badfield, corrupt, report }, error: null };
}
function cmdVerify(out: string): number {
  const result = verifyStats(out); if (!result.stats) { process.stdout.write(`pmap FAIL: 0/? 收齐, 无法核对：${result.error}\n`); return 1; }
  const st = result.stats; const ok = st.missing.length === 0 && st.dup.length === 0 && st.extra.length === 0 && st.badfield.length === 0 && st.corrupt.length === 0 && st.have === st.expected;
  process.stdout.write(`pmap ${ok ? "PASS" : "FAIL"}: ${st.have}/${st.expected} 收齐, 缺 ${st.missing.length}, 重复 ${st.dup.length}, 多余 ${st.extra.length}, 字段不合法 ${st.badfield.length} 行, 行损坏 ${st.corrupt.length} 行\n`);
  if (st.missing.length) process.stdout.write(`  缺失 ${st.missing.length} 个 id（输入里有、结果里没有）: ${ids(st.missing)}\n`);
  if (st.dup.length) process.stdout.write(`  重复 ${st.dup.length} 个 id（结果里不止一行）: ${ids(st.dup)}\n`);
  if (st.extra.length) process.stdout.write(`  多余 ${st.extra.length} 个 id（不在输入里）: ${ids(st.extra)}\n`);
  if (st.badfield.length) process.stdout.write(`  字段不合法 ${st.badfield.length} 行（缺字段或枚举越界）: ${ids(st.badfield)}\n`);
  if (st.corrupt.length) process.stdout.write(`  行损坏 ${st.corrupt.length} 行（非 JSON 或不是对象），行号: ${ids(st.corrupt.map(String))}\n`);
  return ok ? 0 : 1;
}
const PMAP_HELP = `usage: pmap [-h] {run,verify} ...

pmap —— 用 \`pi -p\` 批量跑 LLM map，验证不变量内置，"跑完"即"收齐"。

  pmap run    --prompt P.md --in items.jsonl --out DIR --model provider/id [--fields SPEC] [--batch 40] [--jobs 8] [--rounds 3]
  pmap verify DIR        # 只读复核：退出码 0 当且仅当结果 id 与输入一一对应（不缺、不多、不重复）且每行合法；适合 bgjob --check

输入 items.jsonl：每行 {"id": "...", "text": "..."}（text 为已渲染好的单条内容）。
模型须每条输出一行 JSON，至少含 "id"；--fields 'role=a|b|c;by=x|y;why' 声明必需字段（可带枚举）。

内置不变量（今天 bgjob --check 只数文件个数、漏了 8 条且混入编造 id 的教训）：
  - id 集合：结果 id == 输入 id。缺的按轮次自动补跑（--rounds），多出来的（编造/抄错的 id）进拒收区
  - schema：非 JSON、缺字段、枚举越界、重复 id → rejects.jsonl，不静默丢
  - 失败可见：pi 报错/超时/空输出的批次计入 report，补跑仍缺则退出码非 0
  - 缓存键 = sha256(模型 + 提示词 + 批内容)：改提示词或换模型不会静默复用旧结果；重跑只花缺的
  - 用量：汇总 message_end.usage（tokens/cost）
产物：DIR/results.jsonl  rejects.jsonl  report.json  cache/<key>.{jsonl,meta.json}
LLM 标签"对不对"不在此验证范围：仍需异源复标一致率 + 抽样人工（anchor-audit）。
环境：PMAP_PI 覆盖 pi 可执行文件（测试注入用）。

positional arguments:
  {run,verify}

options:
  -h, --help    show this help message and exit
`;
function main(): void {
  const a = process.argv.slice(2); const cmd = a[0];
  if (cmd === "-h" || cmd === "--help" || !cmd) { process.stdout.write(PMAP_HELP); return; }
  if (cmd === "verify") { if (!a[1]) { process.stderr.write("pmap: verify 后面要跟输出目录\n"); process.exit(2); } process.exitCode = cmdVerify(a[1]); return; }
  if (cmd !== "run") { process.stderr.write(`pmap: 不认识的子命令 ${cmd}\n`); process.exit(2); }
  const opts: Record<string, string> = {}; for (let i = 1; i < a.length; i += 1) { const key = a[i]; if (key?.startsWith("--")) { const value = a[i + 1]; if (!value) { process.stderr.write(`pmap: ${key} 后面要跟值\n`); process.exit(2); } opts[key.slice(2)] = value; i += 1; } }
  const required = ["prompt", "in", "out", "model"]; if (required.some((key) => !opts[key])) { process.stderr.write("pmap: run 缺少必需参数\n"); process.exit(2); }
  process.exitCode = cmdRun({ prompt: opts.prompt as string, input: opts.in as string, out: opts.out as string, model: opts.model as string, fields: opts.fields || "", batch: Number(opts.batch || 40), jobs: Number(opts.jobs || 8), rounds: Number(opts.rounds || 3), thinking: opts.thinking || "off", timeout: Number(opts.timeout || 300) });
}
main();
