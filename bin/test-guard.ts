import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";

const MARK = /(^\s*(ok|t)\s+["'])|\bassert|\bself\.assert|^\s*def\s+test_|\bexpect\(|^\s*(it|test)\(|\]\s*\|\||\]\s*&&|\bok\(/;
const EXTS = [".sh", ".py", ".ts", ".js", ".mjs", ".bash"];

type Result = { status: number | null; stdout: string; stderr: string; error?: Error };
function git(args: string[], check = true): string {
  const p: Result = spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (check && p.status !== 0) {
    const detail = p.error?.message ?? p.stderr.trim();
    process.stderr.write(`test-guard: git ${args.join(" ")} 失败：${detail}\n`);
    process.exit(2);
  }
  return p.stdout;
}
function norm(line: string): string { return line.trim().split(/\s+/).join(" "); }
function usage(): void {
  process.stdout.write("用法：test-guard --base <rev> [--allow <文件>] [路径…]\n");
}
function main(): void {
  const args = process.argv.slice(2);
  let baseArg: string | undefined;
  let allowPath: string | undefined;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "-h" || a === "--help") { usage(); return; }
    if (a === "--base" || a === "--allow") {
      const value = args[i + 1];
      if (!value) { process.stderr.write(`test-guard: ${a} 后面要跟值\n`); process.exit(2); }
      if (a === "--base") baseArg = value; else allowPath = value;
      i += 1;
    } else if (a?.startsWith("-")) {
      process.stderr.write(`test-guard: 不认识的参数 ${a}\n`); process.exit(2);
    } else if (a) paths.push(a);
  }
  if (!baseArg) { process.stderr.write("test-guard: 缺少 --base\n"); process.exit(2); }
  const top = git(["rev-parse", "--show-toplevel"]).trim();
  process.chdir(top);
  const base = git(["rev-parse", "--verify", `${baseArg}^{commit}`]).trim();
  const selected = paths.length > 0 ? paths : ["tests/"];
  const files = git(["ls-tree", "-r", "--name-only", base, "--", ...selected])
    .split("\n").filter((f) => EXTS.some((ext) => f.endsWith(ext)));
  const allow = new Set<string>();
  if (allowPath) {
    for (const line of readFileSync(allowPath, "utf8").split(/\r?\n/)) if (line.trim()) allow.add(norm(line));
  }
  const bad: Array<[string, string]> = [];
  for (const file of files) {
    const old = git(["show", `${base}:${file}`]).split(/\r?\n/);
    const marks = old.filter((line) => MARK.test(line)).map(norm);
    if (marks.length === 0) continue;
    if (!existsSync(file)) { bad.push([file, "<整个文件被删>"]); continue; }
    const current = new Set(readFileSync(file, "utf8").split(/\r?\n/).map(norm));
    for (const mark of marks) if (!current.has(mark) && !allow.has(mark)) bad.push([file, mark]);
  }
  if (bad.length > 0) {
    process.stdout.write(`test-guard: 相对基线 ${base.slice(0, 12)}，${bad.length} 条已有用例/断言被删或改写（只许增加）：\n`);
    for (const [file, mark] of bad.slice(0, 60)) process.stdout.write(`  ${file}: ${mark.slice(0, 200)}\n`);
    if (bad.length > 60) process.stdout.write(`  …另 ${bad.length - 60} 条\n`);
    process.stdout.write("→ exit 77（判不了，交主会话：确属合理就把这些行写进 --allow 文件后重验）\n");
    process.exit(77);
  }
  process.stdout.write(`test-guard: ok（基线 ${base.slice(0, 12)}，${files.length} 个测试文件，已有断言都在）\n`);
}
main();
