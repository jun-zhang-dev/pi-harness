import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, join, normalize } from "node:path";

const INTERP = new Set(["bash", "sh", "zsh", "python", "python3", "node", "bun", "deno", "tsx", "ruby", "perl", "uv", "uvx"]);
const WRAP = new Set(["env", "timeout", "time", "nice", "nohup", "command", "exec"]);
const WRAP_ARG = /^(-.*|[0-9.]+[smhd]?|[A-Za-z_][A-Za-z0-9_]*=.*)$/;
const SHELLS = new Set(["bash", "sh", "zsh"]);
const SUMS = new Set(["shasum", "sha1sum", "sha256sum", "sha512sum", "md5sum"]);
const JQ = new Set(["jq", "jaq"]);
const SEP = new Set(["&&", "||", ";", "|", "&", "(", ")", ";;", "|&", "{", "}", "!"]);
const PUNCT = new Set(["(", ")", ";", "<", ">", "|", "&"]);

function lex(input: string): string[] {
  const tokens: string[] = [];
  let token = "";
  let have = false;
  let quote: "'" | '"' | null = null;
  const flush = (): void => { if (have) { tokens.push(token); token = ""; have = false; } };
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";
    if (quote === "'") { if (ch === "'") quote = null; else token += ch; have = true; continue; }
    if (quote === '"') {
      if (ch === '"') { quote = null; continue; }
      if (ch === "\\" && i + 1 < input.length) { i += 1; token += input[i] ?? ""; have = true; continue; }
      token += ch; have = true; continue;
    }
    if (ch === "'") { quote = "'"; have = true; continue; }
    if (ch === '"') { quote = '"'; have = true; continue; }
    if (ch === "\\" && i + 1 < input.length) { i += 1; token += input[i] ?? ""; have = true; continue; }
    if (/\s/u.test(ch)) { flush(); continue; }
    if (PUNCT.has(ch)) {
      flush();
      let p = ch;
      while (i + 1 < input.length && PUNCT.has(input[i + 1] ?? "")) { i += 1; p += input[i] ?? ""; }
      tokens.push(p);
      continue;
    }
    token += ch; have = true;
  }
  flush();
  return tokens;
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}
function isDir(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}
function expandUser(token: string): string {
  if (token === "~") return process.env.HOME ?? token;
  if (token.startsWith("~/")) return join(process.env.HOME ?? "~", token.slice(2));
  return token;
}
function resolveFile(base: string, token: string): string | null {
  if (!token || token.includes("$") || token.includes("`")) return null;
  const expanded = expandUser(token);
  const path = normalize(isAbsolute(expanded) ? expanded : join(base, expanded));
  return isFile(path) && !path.startsWith("/dev/") ? path : null;
}

function scan(check: string, initialBase: string, out: string[]): void {
  let base = initialBase;
  const tokens = lex(check.replace(/\n/gu, " ;\n"));
  const commands: string[][] = [];
  let current: string[] = [];
  for (const token of tokens) {
    if (SEP.has(token)) { commands.push(current); current = []; } else current.push(token);
  }
  commands.push(current);
  for (let command of commands) {
    while (command.length > 0 && (command[0] ?? "").includes("=") && !["=", "-", "/", "."].some((prefix) => (command[0] ?? "").startsWith(prefix))) command = command.slice(1);
    if (command.length === 0) continue;
    while (command.length > 0 && WRAP.has(basename(command[0] ?? ""))) {
      command = command.slice(1);
      while (command.length > 0 && WRAP_ARG.test(command[0] ?? "")) command = command.slice(1);
    }
    if (command.length === 0) continue;
    const word = command[0] ?? "";
    const args = command.slice(1);
    const name = basename(word);
    if (word === "cd") {
      const arg = args[0];
      if (arg !== undefined) {
        const expanded = expandUser(arg);
        const path = normalize(isAbsolute(expanded) ? expanded : join(base, expanded));
        if (isDir(path)) base = path;
      }
      continue;
    }
    if (word.includes("/")) {
      const path = resolveFile(base, word);
      if (path !== null) out.push(path);
    } else if (SHELLS.has(name) && args.includes("-c")) {
      const index = args.indexOf("-c");
      if (index >= 0 && index + 1 < args.length) scan(args[index + 1] ?? "", base, out);
    } else if (INTERP.has(name)) {
      for (const arg of args) {
        if (["<", ">", ">>", "2>"].includes(arg)) continue;
        const path = resolveFile(base, arg);
        if (path !== null) { out.push(path); break; }
      }
    } else if (SUMS.has(name) || JQ.has(name)) {
      const flags = SUMS.has(name) ? new Set(["-c", "--check"]) : new Set(["-f", "--from-file"]);
      for (let i = 0; i + 1 < args.length; i += 1) {
        if (flags.has(args[i] ?? "")) {
          const path = resolveFile(base, args[i + 1] ?? "");
          if (path !== null) out.push(path);
        }
      }
    }
  }
}

function main(): void {
  if (process.argv.length !== 4) { process.stderr.write("usage: bgjob-pin.py <cwd> <check>\n"); process.exitCode = 1; return; }
  const out: string[] = [];
  scan(process.argv[3] ?? "", process.argv[2] ?? "", out);
  const seen = new Set<string>();
  for (const path of out) {
    if (!seen.has(path) && existsSync(path)) { seen.add(path); process.stdout.write(`${path}\0`); }
  }
}

main();
