#!/usr/bin/env bun
/** Judge whether pi --mode json event streams completed successfully. */

interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  releaseLock(): void;
}
interface ByteStream {
  getReader(): ByteReader;
}
interface BunProcess {
  stdout: ByteStream;
  exited: Promise<number>;
}
import { existsSync, realpathSync } from "node:fs";

declare const Bun: {
  stdin: { stream(): ByteStream };
  file(path: string): { arrayBuffer(): Promise<ArrayBuffer>; stream(): ByteStream };
  gunzipSync(bytes: Uint8Array): Uint8Array;
  spawn(command: string[], options: { stdout: "pipe"; stderr: "ignore" }): BunProcess;
};
declare const console: { log(...values: unknown[]): void; error(...values: unknown[]): void };
declare const process: { argv: string[]; exit(code: number): never };
declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean });
  decode(input?: Uint8Array, options?: { stream?: boolean }): string;
}

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
interface JsonObject { [key: string]: JsonValue; }
interface JudgeResult {
  verdict: string;
  stopReason: JsonValue | null;
  error: string | null;
  settled: boolean;
  aborted: boolean | null;
}
interface Report extends JudgeResult { file: string; }
interface Options {
  files: string[];
  expect: bigint | null;
  json: boolean;
  acceptAgentEnd: boolean;
  quiet: boolean;
}

function isObject(value: JsonValue | unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(object: JsonObject, name: string): JsonValue | undefined {
  return object[name];
}

function pythonTruthy(value: JsonValue | undefined): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return true;
}

function pythonWhitespace(codePoint: number): boolean {
  return (codePoint >= 0x09 && codePoint <= 0x0d) ||
    (codePoint >= 0x1c && codePoint <= 0x20) ||
    codePoint === 0x85 || codePoint === 0xa0 || codePoint === 0x1680 ||
    (codePoint >= 0x2000 && codePoint <= 0x200a) ||
    codePoint === 0x2028 || codePoint === 0x2029 || codePoint === 0x202f ||
    codePoint === 0x205f || codePoint === 0x3000;
}

function pythonHasNonWhitespace(text: string): boolean {
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && !pythonWhitespace(codePoint)) return true;
  }
  return false;
}

function pythonString(value: JsonValue): string {
  if (typeof value === "string") return value;
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return `[${value.map(pythonRepr).join(", ")}]`;
  return `{${Object.entries(value).map(([key, item]) => `${pythonRepr(key)}: ${pythonRepr(item)}`).join(", ")}}`;
}

function pythonRepr(value: JsonValue): string {
  if (typeof value === "string") {
    return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n").replaceAll("\r", "\\r")}'`;
  }
  return pythonString(value);
}

function truncateError(value: JsonValue | undefined): string | null {
  if (!pythonTruthy(value)) return null;
  if (value === undefined) return null;
  return Array.from(pythonString(value)).slice(0, 200).join("");
}

async function* readableChunks(stream: ByteStream): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    while (true) {
      const next = await reader.read();
      if (next.done || next.value === undefined) return;
      yield next.value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function* singleChunk(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

async function* linesFromChunks(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let buffer = "";
  let pendingCarriageReturn = false;

  for await (const chunk of chunks) {
    let text = decoder.decode(chunk, { stream: true });
    if (pendingCarriageReturn) {
      if (text.startsWith("\n")) text = text.slice(1);
      pendingCarriageReturn = false;
    }
    buffer += text;
    while (true) {
      const newline = buffer.search(/[\r\n]/);
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      const delimiter = buffer[newline];
      buffer = buffer.slice(newline + 1);
      if (delimiter === "\r") {
        if (buffer.startsWith("\n")) buffer = buffer.slice(1);
        else if (buffer.length === 0) pendingCarriageReturn = true;
      }
      yield line;
    }
  }

  const tail = decoder.decode();
  if (pendingCarriageReturn && tail.startsWith("\n")) {
    buffer += tail.slice(1);
  } else {
    buffer += tail;
  }
  if (buffer.length > 0) yield buffer;
}

async function judge(chunks: AsyncIterable<Uint8Array>, acceptAgentEnd: boolean): Promise<JudgeResult> {
  let settled = false;
  let aborted: boolean | null = null;
  let ended = false;
  let last: JsonObject | null = null;
  let n = 0;

  for await (const line of linesFromChunks(chunks)) {
    const interesting = line.includes('"agent_settled"') || line.includes('"message_end"') || line.includes('"agent_end"');
    if (!interesting) {
      if (pythonHasNonWhitespace(line)) n += 1;
      continue;
    }
    n += 1;
    let parsed: JsonValue;
    try {
      const unknownValue: unknown = JSON.parse(line);
      if (!isObject(unknownValue)) continue;
      parsed = unknownValue;
    } catch {
      continue;
    }
    const event = parsed as JsonObject;
    const type = field(event, "type");
    if (type === "agent_end") {
      ended = true;
    } else if (type === "agent_settled") {
      settled = true;
      aborted = pythonTruthy(field(event, "aborted"));
    } else if (type === "message_end") {
      const message = field(event, "message");
      if (isObject(message) && field(message, "role") === "assistant") last = message;
    }
  }

  const stopReason = last === null ? null : (field(last, "stopReason") ?? null);
  const errorValue = last === null ? undefined : field(last, "errorMessage");
  const error = truncateError(errorValue);
  let verdict: string;
  if (n === 0) verdict = "empty";
  else if (!settled && !(acceptAgentEnd && ended)) verdict = "unsettled";
  else if (aborted) verdict = "aborted";
  else if (stopReason === "stop") verdict = "ok";
  else if (stopReason === "length") verdict = "length";
  else verdict = "error";
  return { verdict, stopReason, error, settled, aborted };
}

function pythonBytesRepr(bytes: Uint8Array): string {
  let result = "b'";
  for (const byte of bytes) {
    if (byte === 0x27) result += "\\'";
    else if (byte === 0x5c) result += "\\\\";
    else if (byte >= 0x20 && byte <= 0x7e) result += String.fromCharCode(byte);
    else if (byte === 0x09) result += "\\t";
    else if (byte === 0x0a) result += "\\n";
    else if (byte === 0x0d) result += "\\r";
    else result += `\\x${byte.toString(16).padStart(2, "0")}`;
  }
  return `${result}'`;
}

function normalizedError(error: unknown, file: string, zstdFailure = false): string {
  const message = error instanceof Error ? error.message : String(error);
  if (zstdFailure && (message.includes("zstd") || message.includes("spawn"))) {
    return "[Errno 2] No such file or directory: 'zstd'";
  }
  const missing = message.match(/^ENOENT: no such file or directory, open '(.+)'$/);
  if (missing) return `[Errno 2] No such file or directory: '${missing[1]}'`;
  if (message.startsWith("EISDIR:")) return `[Errno 21] Is a directory: '${file}'`;
  if (message.startsWith("EACCES:")) return `[Errno 13] Permission denied: '${file}'`;
  return message;
}

async function judgeFile(file: string, acceptAgentEnd: boolean): Promise<JudgeResult> {
  try {
    if (file === "-") return await judge(readableChunks(Bun.stdin.stream()), acceptAgentEnd);
    if (file.endsWith(".zst")) {
      let process: BunProcess;
      try {
        process = Bun.spawn(["zstd", "-dcq", file], { stdout: "pipe", stderr: "ignore" });
      } catch (error) {
        throw new Error(normalizedError(error, file, true));
      }
      const result = await judge(readableChunks(process.stdout), acceptAgentEnd);
      const exitCode = await process.exited;
      if (exitCode !== 0) throw new Error(`zstd 解压失败 rc=${exitCode}`);
      return result;
    }
    if (!file.endsWith(".gz")) return await judge(readableChunks(Bun.file(file).stream()), acceptAgentEnd);
    const bytes = new Uint8Array(await Bun.file(file).arrayBuffer());
    if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
      throw new Error(`Not a gzipped file (${pythonBytesRepr(bytes.slice(0, 2))})`);
    }
    return await judge(singleChunk(Bun.gunzipSync(bytes)), acceptAgentEnd);
  } catch (error) {
    const message = error instanceof Error ? error.message : normalizedError(error, file);
    const normalized = message.startsWith("[Errno ") || message.startsWith("Not a gzipped file") || message.startsWith("zstd 解压失败")
      ? message : normalizedError(error, file);
    return { verdict: "unreadable", stopReason: null, error: Array.from(normalized).slice(0, 200).join(""), settled: false, aborted: null };
  }
}

function usage(): string {
  return "usage: pi-ok [--expect N] [--json] [--accept-agent-end] [-q|--quiet] FILE...";
}

function parseOptions(argv: string[]): Options | null {
  const files: string[] = [];
  let expect: bigint | null = null;
  let json = false;
  let acceptAgentEnd = false;
  let quiet = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string; // i < argv.length，必有值
    if (arg === "-h" || arg === "--help") {
      console.log(usage());
      process.exit(0);
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--accept-agent-end") {
      acceptAgentEnd = true;
    } else if (arg === "-q" || arg === "--quiet") {
      quiet = true;
    } else if (arg === "--expect") {
      const value = argv[++i];
      if (value === undefined || !/^[+-]?\d+$/.test(value)) return null;
      try { expect = BigInt(value); } catch { return null; }
    } else if (arg.startsWith("--expect=")) {
      const value = arg.slice("--expect=".length);
      if (!/^[+-]?\d+$/.test(value)) return null;
      try { expect = BigInt(value); } catch { return null; }
    } else if (arg === "--") {
      files.push(...argv.slice(i + 1));
      break;
    } else if (arg === "-") {
      files.push(arg);
    } else if (arg.startsWith("-")) {
      return null;
    } else {
      files.push(arg);
    }
  }
  return { files, expect, json, acceptAgentEnd, quiet };
}

function jsonReport(report: Report): string {
  return `{"file": ${JSON.stringify(report.file)}, "verdict": ${JSON.stringify(report.verdict)}, "stopReason": ${JSON.stringify(report.stopReason)}, "error": ${JSON.stringify(report.error)}, "settled": ${JSON.stringify(report.settled)}, "aborted": ${JSON.stringify(report.aborted)}}`;
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  if (options === null || (options.files.length === 0 && options.expect === null)) {
    console.error(usage());
    return 2;
  }

  const counts = new Map<string, number>();
  const bad: Report[] = [];
  for (const file of options.files) {
    const result = await judgeFile(file, options.acceptAgentEnd);
    const report: Report = { file, ...result };
    counts.set(report.verdict, (counts.get(report.verdict) ?? 0) + 1);
    if (options.json) console.log(jsonReport(report));
    else if (report.verdict !== "ok") bad.push(report);
  }

  if (!options.json && !options.quiet) {
    for (const report of bad.slice(0, 50)) {
      const reason = report.stopReason !== null && report.stopReason !== "stop" ? `  stopReason=${pythonString(report.stopReason)}` : "";
      const error = report.error ? `  ${report.error}` : "";
      console.error(`  ${report.verdict.padEnd(10)} ${report.file}${reason}${error}`);
    }
    if (bad.length > 50) console.error(`  …另有 ${bad.length - 50} 个失败`);
  }

  const n = BigInt(options.files.length);
  const ok = BigInt(counts.get("ok") ?? 0);
  const distinct = BigInt(new Set(options.files.map((file) => (existsSync(file) ? realpathSync(file) : file))).size);
  // 期望 0 个多半是任务清单读空了；同一个文件给两次不能凑数
  const countOk = options.expect === null || (n === options.expect && distinct === n && n > 0n);
  let summary = `pi-ok ${ok === n && countOk ? "PASS" : "FAIL"}: ok ${ok}/${n}`;
  if (options.expect !== null) {
    let suffix = "";
    if (n !== options.expect) suffix = options.expect > n ? `，缺 ${options.expect - n}` : `，多 ${n - options.expect}`;
    else if (n === 0n) suffix = "，一个文件都没有，先查任务清单是不是空的";
    else if (distinct !== n) suffix = `，有 ${n - distinct} 个是重复给的`;
    summary += `（期望 ${options.expect} 个文件${suffix}）`;
  }
  if (ok !== n) {
    const other = [...counts.entries()].filter(([key]) => key !== "ok").sort(([a], [b]) => a.localeCompare(b));
    if (other.length > 0) summary += `  ${other.map(([key, value]) => `${key}=${value}`).join(" ")}`;
  }
  if (options.json) console.error(summary);
  else console.log(summary);
  return ok === n && countOk ? 0 : 1;
}

process.exit(await main());

export {}; // 顶层 await 要求本文件是模块；也让上面的 declare 只在本文件内生效
