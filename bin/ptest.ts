import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { cpus, loadavg, tmpdir } from "node:os";

interface Job { number: number; name: string; cmd: string; }
function defaultJobs(): number {
  try { const free = cpus().length - Math.ceil(loadavg()[0] ?? 0); return Math.max(1, Math.min(4, Math.floor(free / 2))); }
  catch { return 1; }
}
function commands(input: string): Job[] {
  const out: Job[] = []; let number = 0;
  for (const raw of input.split(/\r?\n/)) {
    number += 1; const line = raw.replace(/[\r\n]+$/, "");
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const tab = line.indexOf("\t"); const name = tab < 0 ? line : line.slice(0, tab); const cmd = tab < 0 ? line : line.slice(tab + 1);
    out.push({ number, name: name.trim() || cmd, cmd });
  }
  return out;
}
function quoteShell(value: string): string { return `'${value.replace(/'/g, `'"'"'`)}'`; }
function run(directory: string, job: Job): Promise<{ code: number; log: string }> {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}.log`;
  const log = join(directory, `${String(job.number).padStart(4, "0")}-${suffix}`);
  writeFileSync(log, "");
  const command = `exec >${quoteShell(log)} 2>&1\n${job.cmd}`;
  return new Promise((resolve) => {
    let done = false;
    const child = spawn("bash", ["-c", command], { stdio: ["ignore", "ignore", "ignore"] });
    const finish = (code: number): void => { if (done) return; done = true; resolve({ code, log }); };
    child.on("error", () => finish(1));
    child.on("close", (code) => finish(code ?? 1));
  });
}
function tail(path: string): string {
  const text = readFileSync(path, "utf8");
  const bytes = new TextEncoder().encode(text); const start = Math.max(0, bytes.length - 16384);
  const output = new TextDecoder().decode(bytes.slice(start));
  return output.split(/\r?\n/).filter((line) => line.length > 0).slice(-20).join("\n");
}
async function check(directory: string, job: Job): Promise<number> {
  const start = Date.now(); let code = 1; let log = "";
  try { const result = await run(directory, job); code = result.code; log = result.log; }
  catch (error) { code = 1; log = String(error); }
  const elapsed = (Date.now() - start) / 1000;
  process.stdout.write(`${code ? "FAIL" : "ok"} ${elapsed.toFixed(2)}s ${job.name}\n`);
  if (code && log) { const output = tail(log); if (output) process.stdout.write(`${output}\n`); }
  return code;
}
async function main(): Promise<void> {
  const args = process.argv.slice(2); let jobs = defaultJobs(); let logDir: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") { process.stdout.write("用法：ptest [-j N] [--log-dir D]\n"); return; }
    if (arg === "-j") { const value = args[i + 1]; if (!value) { process.stderr.write("ptest: -j 后面要跟数值\n"); process.exit(2); } jobs = Number(value); i += 1; continue; }
    if (arg === "--log-dir") { const value = args[i + 1]; if (!value) { process.stderr.write("ptest: --log-dir 后面要跟目录\n"); process.exit(2); } logDir = value; i += 1; continue; }
    process.stderr.write(`ptest: 不认识的参数 ${arg}\n`); process.exit(2);
  }
  if (!Number.isInteger(jobs) || jobs < 1) { process.stderr.write("usage: ptest [-h] [-j N] [--log-dir D]\nptest: error: -j must be positive\n"); process.exit(2); }
  const directory = logDir || mkdtempSync(join(tmpdir(), "ptest-")); mkdirSync(directory, { recursive: true });
  process.stderr.write(`ptest logs: ${directory}\n`);
  const list = commands(readFileSync(0, "utf8")); let next = 0; const results: number[] = [];
  async function worker(): Promise<void> { while (next < list.length) { const index = next; next += 1; const job = list[index]; if (job) results.push(await check(directory, job)); } }
  await Promise.all(Array.from({ length: Math.min(jobs, Math.max(1, list.length)) }, () => worker()));
  process.exitCode = results.some((code) => code !== 0) ? 1 : 0;
}
void main();
