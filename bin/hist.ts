#!/usr/bin/env bun
/** hist：给 handoff 的会话投影建 FTS5 trigram 全文索引并检索。 */

import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";

type JsonRecord = { [key: string]: unknown };
type OptionSpec = Record<string, boolean>;
type Options = Record<string, string | true>;
type Block = [number, string, string, string | null];
type StateEntry = [string, unknown];
type FileInfo = { path: string; size: number; mtimeNs: bigint };

type BlockRow = { id: number; session: string; L: number; role: string; ts: string; body: string };
type SearchRow = { session: string; L: number; role: string; ts: string; body: string };
type FileRow = { session: string; size: number; mtime_ns: number };
type MetaRow = { v: string };
type NameRow = { name: string };
type CountRow = { count: number };
type InsertResult = { lastInsertRowid: number | bigint };

const WS = /[ \t\n\r\f\v]+/g;
const DEFAULT_DBS = [join(".pi", "history", "hist.db"), "hist.db"];
let historyDir: string | null = null;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function norm(value: string): string {
  return value.replace(WS, " ");
}

function die(message: string, code = 2): never {
  process.stderr.write(`hist: ${message}\n`);
  process.exit(code);
}

function parse(argv: string[], spec: OptionSpec): { opts: Options; pos: string[] } {
  const opts: Options = {};
  const pos: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i] ?? "";
    if (arg === "--") {
      pos.push(...argv.slice(i + 1));
      break;
    }
    let key = arg;
    let value: string | undefined;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eq >= 0) {
      key = arg.slice(0, eq);
      value = arg.slice(eq + 1);
    }
    if (key in spec) {
      if (spec[key]) {
        if (value === undefined) {
          i += 1;
          value = argv[i];
          if (value === undefined) die(`${key} 缺值`);
        }
        opts[key] = value;
      } else {
        opts[key] = true;
      }
    } else {
      pos.push(arg);
    }
    i += 1;
  }
  return { opts, pos };
}

function connect(path: string | undefined): Database {
  if (!path) {
    const candidates = DEFAULT_DBS.map((item) => join(process.cwd(), item));
    path = candidates.find((item) => existsSync(item));
    if (!path) die(`找不到 ${candidates.join(" 或 ")}（先 hist build --history <投影目录>，或用 --db 指定）`);
  }
  if (!existsSync(path)) die(`找不到 ${path}`);
  const con = new Database(path, { readonly: true });
  historyDir = null;
  try {
    const row = con.query<MetaRow>("SELECT v FROM meta WHERE k = 'history_dir'").get();
    historyDir = row?.v ?? null;
  } catch {
    historyDir = null;
  }
  return con;
}

function projectionPath(session: string): string {
  if (historyDir) {
    const path = join(historyDir, `${session}.txt`);
    const rel = relative(realpathSync(process.cwd()), path);
    return rel.startsWith("..") ? path : rel;
  }
  return `history/${session}.txt`;
}

function likePattern(term: string): string {
  return `%${term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
}

function snippet(body: string, terms: string[], width = 80): string {
  const flat = norm(body).trim();
  const lower = flat.toLowerCase();
  let position = -1;
  for (const term of terms) {
    const found = lower.indexOf(term.toLowerCase());
    if (found >= 0 && (position < 0 || found < position)) position = found;
  }
  if (position < 0) position = 0;
  const start = Math.max(0, position - Math.floor(width / 4));
  const text = flat.slice(start, start + width);
  return `${start > 0 ? "…" : ""}${text}${start + width < flat.length ? "…" : ""}`;
}

function emit(rows: SearchRow[], total: number, terms: string[], note: string | null): void {
  const output: string[] = [];
  if (note) output.push(note);
  for (const row of rows) {
    output.push(`${row.session} L${row.L} [${row.role}] ${row.ts} ${projectionPath(row.session)} :: ${snippet(row.body, terms)}`);
  }
  output.push(`共 ${total} 条，显示 ${rows.length} 条`);
  process.stdout.write(`${output.join("\n")}\n`);
}

function search(argv: string[]): void {
  const { opts, pos: rawTerms } = parse(argv, {
    "--db": true, "--any": false, "--role": true, "--session": true,
    "--sort": true, "-n": true, "--limit": true,
  });
  const sortValue = opts["--sort"];
  const sort = typeof sortValue === "string" ? sortValue : "rank";
  if (sort !== "rank" && sort !== "new" && sort !== "old") die("--sort 只能是 rank|new|old");
  const limitValue = opts["-n"] ?? opts["--limit"] ?? "20";
  const n = typeof limitValue === "string" && /^[-+]?\d+$/.test(limitValue) ? Number(limitValue) : NaN;
  if (!Number.isInteger(n)) die("-n 要整数");
  const terms = rawTerms.map((term) => norm(term).trim()).filter((term) => term.length > 0);
  if (terms.length === 0) die("至少给一个检索词");
  const any = opts["--any"] === true;
  const longTerms = terms.filter((term) => [...term].length >= 3);
  const shortTerms = terms.filter((term) => [...term].length < 3);
  const db = connect(typeof opts["--db"] === "string" ? opts["--db"] : undefined);
  const joiner = any ? " OR " : " AND ";
  const params: unknown[] = [];
  const conditions: string[] = [];
  let query = "";
  if (longTerms.length > 0) {
    query = longTerms.map((term) => `"${term.replaceAll('"', '""')}"`).join(joiner);
  }
  const termConditions: string[] = [];
  if (longTerms.length > 0) {
    termConditions.push("b.id IN (SELECT rowid FROM hist WHERE hist MATCH ?)");
    params.push(query);
  }
  for (const term of shortTerms) {
    termConditions.push("b.body LIKE ? ESCAPE '\\'");
    params.push(likePattern(term));
  }
  conditions.push(`(${termConditions.join(joiner)})`);
  if ("--role" in opts) {
    conditions.push("b.role = ?");
    params.push(opts["--role"]);
  }
  if ("--session" in opts) {
    conditions.push("b.session = ?");
    params.push(opts["--session"]);
  }
  const where = conditions.join(" AND ");
  const ftsDriven = longTerms.length > 0 && (!any || shortTerms.length === 0);
  if (ftsDriven) {
    const fConditions = ["hist MATCH ?", ...shortTerms.map(() => "b.body LIKE ? ESCAPE '\\'")];
    const fParams: unknown[] = [query, ...shortTerms.map(likePattern)];
    if ("--role" in opts) {
      fConditions.push("b.role = ?");
      fParams.push(opts["--role"]);
    }
    if ("--session" in opts) {
      fConditions.push("b.session = ?");
      fParams.push(opts["--session"]);
    }
    const from = `FROM hist JOIN blocks b ON b.id = hist.rowid WHERE ${fConditions.join(" AND ")}`;
    const order = sort === "rank" ? "bm25(hist), b.ts DESC, b.id DESC" : sort === "new" ? "b.ts DESC, b.id DESC" : "b.ts ASC, b.id ASC";
    const sql = `SELECT b.session, b.L, b.role, b.ts, b.body ${from} ORDER BY ${order} LIMIT ?`;
    const totalRow = db.query<CountRow>(`SELECT count(*) AS count ${from}`).get(...fParams);
    const rows = n > 0 ? db.query<SearchRow>(sql).all(...fParams, n) : [];
    emit(rows, totalRow?.count ?? 0, terms, null);
    db.close();
    return;
  }
  let note: string | null = null;
  let sql: string;
  let sqlParams: unknown[];
  if (sort === "rank" && longTerms.length > 0) {
    sql = `SELECT b.session, b.L, b.role, b.ts, b.body FROM blocks b LEFT JOIN (SELECT rowid AS rid, bm25(hist) AS score FROM hist WHERE hist MATCH ?) r ON r.rid = b.id WHERE ${where} ORDER BY r.score IS NULL, r.score, b.ts DESC, b.id DESC LIMIT ?`;
    sqlParams = [query, ...params, n];
  } else {
    let actualSort = sort;
    if (sort === "rank") {
      note = "（所有词都不足 3 字，没有相关度，按时间新到旧排）";
      actualSort = "new";
    }
    const order = actualSort === "new" ? "b.ts DESC, b.id DESC" : "b.ts ASC, b.id ASC";
    sql = `SELECT b.session, b.L, b.role, b.ts, b.body FROM blocks b WHERE ${where} ORDER BY ${order} LIMIT ?`;
    sqlParams = [...params, n];
  }
  const totalRow = db.query<CountRow>(`SELECT count(*) AS count FROM blocks b WHERE ${where}`).get(...params);
  const rows = n > 0 ? db.query<SearchRow>(sql).all(...sqlParams) : [];
  emit(rows, totalRow?.count ?? 0, terms, note);
  db.close();
}

function show(argv: string[]): void {
  const { opts, pos } = parse(argv, { "--db": true });
  if (pos.length !== 2) die("用法：hist show [--db PATH] <会话 id> L<行号>");
  const session = pos[0] ?? "";
  const line = pos[1] ?? "";
  const match = /^L?(\d+)$/.exec(line);
  if (!match) die("行号写成 L<数字>");
  const db = connect(typeof opts["--db"] === "string" ? opts["--db"] : undefined);
  const rows = db.query<{ L: number; role: string; ts: string; body: string }>(
    "SELECT L, role, ts, body FROM blocks WHERE session = ? AND L = ? ORDER BY id",
  ).all(session, Number(match[1] ?? "0"));
  if (rows.length === 0) {
    process.stdout.write(`没有 ${session} L${match[1] ?? "0"}\n`);
    db.close();
    process.exit(1);
  }
  process.stdout.write(rows.map((row) => `=== L${row.L} [${row.role}] ${row.ts}\n${row.body}`).join(""));
  db.close();
}

const HDR = /^=== L(\d+) \[([^\]]+)\](?: (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ))?$/;
const CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const SCHEMA_VERSION = "hist-build-2";
const SCHEMA = `
CREATE TABLE blocks(id INTEGER PRIMARY KEY, session TEXT NOT NULL, L INTEGER NOT NULL, role TEXT NOT NULL, ts TEXT NOT NULL, body TEXT NOT NULL);
CREATE VIRTUAL TABLE hist USING fts5(session UNINDEXED, L UNINDEXED, role UNINDEXED, ts UNINDEXED, body, content='blocks', content_rowid='id', tokenize='trigram');
CREATE TABLE files(session TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, blocks INTEGER NOT NULL);
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
CREATE INDEX blocks_session ON blocks(session, L);
CREATE INDEX blocks_ts ON blocks(ts);
CREATE INDEX blocks_role ON blocks(role);
`;

function readText(path: string): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(readFileSync(path)).replace(CTRL, "");
}

function splitBlocks(text: string): Block[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const output: Array<[number, string, string[], string | null]> = [];
  for (const line of lines) {
    const match = HDR.exec(line);
    const lineNumber = match ? Number(match[1] ?? "0") : 0;
    if (match && (output.length === 0 || lineNumber >= (output.at(-1)?.[0] ?? 0))) {
      output.push([lineNumber, match[2] ?? "", [], match[3] ?? null]);
    } else if (output.length > 0) {
      output.at(-1)?.[2].push(`${line}\n`);
    }
  }
  return output.map(([lineNumber, role, body, timestamp]) => [lineNumber, role, body.join(""), timestamp]);
}

function isoSec(value: unknown): string | null {
  let date: Date;
  if (typeof value === "boolean" || value === null || value === undefined) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    date = new Date(value);
  } else if (typeof value === "string" && value.trim()) {
    date = new Date(value.trim());
  } else {
    return null;
  }
  if (Number.isNaN(date.getTime())) return null;
  return `${date.toISOString().slice(0, 19)}Z`;
}

function loadState(history: string): Map<string, StateEntry> {
  const output = new Map<string, StateEntry>();
  let data: unknown;
  try {
    data = JSON.parse(readText(join(history, ".state.json"))) as unknown;
  } catch {
    return output;
  }
  if (!isRecord(data)) return output;
  for (const [source, raw] of Object.entries(data)) {
    if (!isRecord(raw) || typeof raw.out !== "string" || !raw.out.endsWith(".txt")) continue;
    output.set(raw.out.slice(0, -4), [source, raw.start]);
  }
  return output;
}

const INDEX_ROW = /^- (\S+) · ([^ ·（]+)/;
function loadIndex(history: string): Map<string, string> {
  const output = new Map<string, string>();
  let text: string;
  try {
    text = readText(join(history, "INDEX.md"));
  } catch {
    return output;
  }
  for (const line of text.split("\n")) {
    const match = INDEX_ROW.exec(line);
    const timestamp = match ? isoSec(match[1]) : null;
    if (match && timestamp) output.set(match[2] ?? "", timestamp);
  }
  return output;
}

function lineTimes(source: string, wanted: Set<number>): Map<number, string> {
  const output = new Map<number, string>();
  try {
    const lines = new TextDecoder("utf-8", { fatal: false }).decode(readFileSync(source)).split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const lineNumber = i + 1;
      if (!wanted.has(lineNumber)) continue;
      let value: unknown;
      try {
        value = JSON.parse(lines[i] ?? "") as unknown;
      } catch {
        continue;
      }
      if (!isRecord(value)) continue;
      const message = value.message;
      const timestamp = isoSec(value.timestamp) ?? (isRecord(message) ? isoSec(message.timestamp) : null);
      if (timestamp) output.set(lineNumber, timestamp);
    }
  } catch {
    // A missing or unreadable source only removes the optional timestamp enrichment.
  }
  return output;
}

function openRw(path: string): Database {
  let db = new Database(path);
  let tables: Set<string>;
  let ours = false;
  let ok = false;
  try {
    tables = new Set(db.query<NameRow>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    ours = tables.size === 0 || tables.has("blocks");
    const row = tables.has("meta") ? db.query<MetaRow>("SELECT v FROM meta WHERE k = 'schema'").get() : null;
    ok = row?.v === SCHEMA_VERSION;
  } catch {
    ok = false;
    ours = false;
  }
  if (!ok) {
    db.close();
    if (existsSync(path)) {
      if (!ours) die(`${path} 不是 hist 库，不覆盖（换个 --db）`);
      unlinkSync(path);
    }
    db = new Database(path);
    db.exec(SCHEMA);
    db.run("INSERT INTO meta VALUES ('schema', ?)", SCHEMA_VERSION);
  }
  return db;
}

function dropSession(db: Database, session: string): void {
  const rows = db.query<BlockRow>("SELECT id, session, L, role, ts, body FROM blocks WHERE session = ?").all(session);
  const statement = db.prepare("INSERT INTO hist(hist, rowid, session, L, role, ts, body) VALUES ('delete', ?, ?, ?, ?, ?, ?)");
  for (const row of rows) statement.run(row.id, row.session, row.L, row.role, row.ts, norm(row.body));
  db.run("DELETE FROM blocks WHERE session = ?", session);
  db.run("DELETE FROM files WHERE session = ?", session);
}

function build(argv: string[]): void {
  const { opts, pos } = parse(argv, { "--history": true, "--db": true });
  if (pos.length > 0) die(`build 不认识的参数：${pos.join(" ")}`);
  const history = opts["--history"];
  if (typeof history !== "string" || history.length === 0) die("用法：hist build --history <投影目录> [--db PATH]");
  if (!existsSync(history) || !statSync(history, { bigint: true }).isDirectory()) die(`投影目录不存在：${history}`);
  const dbPath = typeof opts["--db"] === "string" ? opts["--db"] : join(history, "hist.db");
  const files = new Map<string, FileInfo>();
  for (const entry of readdirSync(history, { withFileTypes: true })) {
    if (!entry.name.endsWith(".txt")) continue;
    const path = join(history, entry.name);
    if (!entry.isFile()) continue;
    const stat = statSync(path, { bigint: true });
    files.set(entry.name.slice(0, -4), { path, size: Number(stat.size), mtimeNs: stat.mtimeNs });
  }
  const state = loadState(history);
  let index: Map<string, string> | null = null;
  const db = openRw(dbPath);
  let rebuilt = 0;
  let skipped = 0;
  let deleted = 0;
  try {
    db.run("BEGIN");
    db.run("INSERT OR REPLACE INTO meta VALUES ('history_dir', ?)", realpathSync(history));
    const known = new Map<string, [number, number]>();
    for (const row of db.query<FileRow>("SELECT session, size, mtime_ns FROM files").all()) known.set(row.session, [row.size, row.mtime_ns]);
    for (const session of [...known.keys()].filter((item) => !files.has(item)).sort()) {
      dropSession(db, session);
      deleted += 1;
    }
    const stale = db.query<{ session: string }>("SELECT DISTINCT session FROM blocks WHERE session NOT IN (SELECT session FROM files)").all();
    for (const row of stale) {
      if (!files.has(row.session)) dropSession(db, row.session);
    }
    for (const [session, file] of files) {
      const knownFile = known.get(session);
      const mtime = Number(file.mtimeNs);
      if (knownFile && knownFile[0] === file.size && knownFile[1] === mtime) {
        skipped += 1;
        continue;
      }
      dropSession(db, session);
      const blocks = splitBlocks(readText(file.path));
      const stateEntry = state.get(session);
      const source = stateEntry?.[0];
      const start = stateEntry?.[1];
      const wanted = new Set(blocks.filter((block) => !block[3]).map((block) => block[0]));
      const times = wanted.size > 0 && typeof source === "string" && existsSync(source) ? lineTimes(source, wanted) : new Map<number, string>();
      let fallback = isoSec(start);
      if (!fallback) {
        if (!index) index = loadIndex(history);
        fallback = isoSec(index.get(session));
      }
      if (!fallback) fallback = isoSec(Number(file.mtimeNs) / 1e6);
      if (!fallback) fallback = "1970-01-01T00:00:00Z";
      for (const [lineNumber, role, body, headerTime] of blocks) {
        const timestamp = headerTime ?? times.get(lineNumber) ?? fallback;
        const result = db.run("INSERT INTO blocks(session, L, role, ts, body) VALUES (?,?,?,?,?)", session, lineNumber, role, timestamp, body) as InsertResult;
        const id = Number(result.lastInsertRowid);
        db.run("INSERT INTO hist(rowid, session, L, role, ts, body) VALUES (?,?,?,?,?,?)", id, session, lineNumber, role, timestamp, norm(body));
      }
      db.run("INSERT INTO files VALUES (?,?,?,?)", session, file.size, mtime, blocks.length);
      rebuilt += 1;
    }
    db.run("INSERT OR REPLACE INTO meta VALUES ('built', ?)", new Date().toISOString());
    db.run("COMMIT");
  } catch (error) {
    if (db.inTransaction) db.run("ROLLBACK");
    throw error;
  }
  const total = db.query<CountRow>("SELECT count(*) AS count FROM blocks").get()?.count ?? 0;
  db.close();
  process.stdout.write(`hist build: 会话 ${files.size}，重建 ${rebuilt}，跳过 ${skipped}，删除 ${deleted}，块 ${total}\n`);
}

function help(): void {
  process.stdout.write(`hist：给 handoff 的会话投影（.pi/history/<会话 id>.txt）建 FTS5 trigram 全文索引并检索。\n\n  hist build  --history <投影目录> [--db PATH]\n  hist search [--db PATH] [--any] [--role ROLE] [--session ID] [--sort rank|new|old] [-n N] [--] 词...\n  hist show   [--db PATH] <会话 id> L<行号>\n`);
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
    help();
    if (args.length === 0) process.exit(2);
    return;
  }
  const command = args[0] ?? "";
  const rest = args.slice(1);
  if (command === "build") build(rest);
  else if (command === "search") search(rest);
  else if (command === "show") show(rest);
  else die(`未知子命令 ${command}`);
}

main();
