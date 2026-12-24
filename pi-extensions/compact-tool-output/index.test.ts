import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bash3 from "../bash3-guard/index.ts";
import { HINT } from "../bash3-guard/core.ts";
import bsd from "../bsd-guard/index.ts";
import { NOTE as bsdNote } from "../bsd-guard/core.ts";
import pipefail, { NOTE as pipefailNote } from "../pipefail-guard/index.ts";
import timeout, { note as timeoutNote } from "../timeout-guard/index.ts";
import compact from "./index.ts";

const ctx = { sessionManager: { getSessionId: () => "session" }, cwd: "/proj", model: { provider: "p", id: "m" } };
const body = "0123456789abcdef\n".repeat(1_000);
const env = [
	"PI_GUARD_LOG_DIR", "PI_COMPACT_TOOL_OUTPUT", "PI_BASH3_GUARD", "PI_BSD_GUARD",
	"PI_PIPEFAIL_GUARD", "PI_TIMEOUT_GUARD", "PI_TIMEOUT_GUARD_SECONDS",
];
let saved: Record<string, string | undefined>;
let dir: string, toolCallId: string, spillPath: string, logPath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "compact-test-"));
	toolCallId = crypto.randomUUID();
	spillPath = join(tmpdir(), "pi-compact", `${toolCallId}.txt`);
	logPath = join(dir, "compact-tool-output.jsonl");
	saved = Object.fromEntries(env.map((key) => [key, process.env[key]]));
	for (const key of env) delete process.env[key];
	process.env.PI_GUARD_LOG_DIR = dir;
});

afterEach(() => {
	for (const key of env) saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]);
	rmSync(spillPath, { force: true });
	rmSync(dir, { recursive: true, force: true });
});

type Content = { type: "text"; text: string }[];
type Call = { toolName: string; toolCallId: string; input: { command?: string; pattern?: string; timeout?: number } };
type Result = Call & { content: Content; parentToolCallId?: string; details?: { fullOutputPath: string }; isError?: boolean };
type Handler = (event: Result, context: typeof ctx) => Promise<{ content: Content } | undefined>;

// 只模拟 pi 的事件注册和顺序分发；输入原地改写，结果补丁逐个传给下游。
function load(...extensions: (typeof compact)[]) {
	const handlers: Record<string, Handler[]> = { tool_call: [], tool_result: [] };
	const on = (name: string, handler: Handler) => { handlers[name].push(handler); };
	for (const ext of extensions) ext({ on } as unknown as Parameters<typeof compact>[0]);
	return handlers;
}

function result(text: string): Result {
	return { toolName: "bash", toolCallId, input: { command: "run" }, content: [{ type: "text", text }] };
}

test("短输出、恰到上限、嵌套调用和其他工具不改写、不落盘、不记日志", async () => {
	const [handle] = load(compact).tool_result;
	for (const event of [
		result("ok"), result("x".repeat(400)), result("abc\n".repeat(3_000)),
		{ ...result(body), parentToolCallId: "parent" }, { ...result(body), toolName: "read" },
	]) expect(await handle(event, ctx)).toBeUndefined();
	expect(existsSync(spillPath)).toBe(false);
	expect(existsSync(logPath)).toBe(false);
});

test("PI_COMPACT_TOOL_OUTPUT=0 不注册处理器", () => {
	process.env.PI_COMPACT_TOOL_OUTPUT = "0";
	expect(load(compact).tool_result).toHaveLength(0);
});

test("先行截：单行原本超过总量，行截后只附行截说明，落盘仍是原文", async () => {
	const original = `${"x".repeat(20_000)}\nCommand exited with code 3`;
	const patch = await load(compact).tool_result[0](result(original), ctx);
	expect(patch?.content[0].text).toBe(
		`${"x".repeat(400)}…[+19600 chars]\nCommand exited with code 3\n\n` +
		`[compact-tool-output: 1 line(s) over 400 chars were cut. Full output: ${spillPath} — read tool (offset/limit) for full lines; don't re-run.]`,
	);
	expect(readFileSync(spillPath, "utf8")).toBe(original);
});

test("grep 行截后仍超限：中间标明省略和路径，保留首尾，日志与原文、回传结果一致", async () => {
	const tail = Array.from({ length: 6 }, (_, i) => `${i}:${"末".repeat(398)}`).join("\n") + "\n";
	const original = `FIRST\n${"x".repeat(500)}\n${body}MIDDLE\n${body}${tail}`;
	const pattern = "p".repeat(150);
	const event = { ...result(original), toolName: "grep", input: { pattern } };
	const patch = await load(compact).tool_result[0](event, ctx);
	const text = patch?.content[0].text ?? "";
	expect(text.length).toBeLessThanOrEqual(13_000);
	expect(text).toStartWith(`FIRST\n${"x".repeat(400)}…[+100 chars]\n`);
	expect(text).not.toContain("MIDDLE");
	expect(text).toContain("0123456789abcdef\n\n[compact-tool-output: middle omitted");
	expect(text).toContain(`Full output: ${spillPath}`);
	expect(text).toContain("]\n\n0123456789abcdef\n");
	expect(text).toEndWith(tail);
	expect(readFileSync(spillPath, "utf8")).toBe(original);
	expect(JSON.parse(readFileSync(logPath, "utf8"))).toMatchObject({
		ts: expect.any(Number), session: "session", cwd: "/proj", model: "p/m", worker: process.env.PI_WORKER === "1",
		tool: "grep", toolCallId, cmd: pattern.slice(0, 120), before: original.length, after: text.length,
		linesCut: 1, spilled: true, spillPath,
	});
});

test("bash 刚超总量：复用宿主路径，不重复落盘或覆盖宿主全文", async () => {
	const fullOutputPath = join(dir, "host.txt");
	writeFileSync(fullOutputPath, "host full output");
	const original = "abc\n".repeat(3_000) + "Z";
	const patch = await load(compact).tool_result[0]({ ...result(original), details: { fullOutputPath } }, ctx);
	const text = patch?.content[0].text ?? "";
	expect(text).toStartWith("abc\n");
	expect(text).toContain(`Full output: ${fullOutputPath}`);
	expect(text).toEndWith("abc\nZ");
	expect(text.length).toBeLessThanOrEqual(13_000);
	expect(existsSync(spillPath)).toBe(false);
	expect(readFileSync(fullOutputPath, "utf8")).toBe("host full output");
	expect(JSON.parse(readFileSync(logPath, "utf8")).spillPath).toBe(fullOutputPath);
});

test("宿主路径很长时，缩减正文而不截断路径或突破长度上限", async () => {
	const fullOutputPath = `/${"nested/".repeat(135)}host.txt`;
	const event = { ...result(`FIRST\n${body}LAST`), details: { fullOutputPath } };
	const patch = await load(compact).tool_result[0](event, ctx);
	const text = patch?.content[0].text ?? "";
	expect(text).toStartWith("FIRST\n");
	expect(text).toContain(`Full output: ${fullOutputPath}`);
	expect(text).toEndWith("\nLAST");
	expect(text.length).toBeLessThanOrEqual(13_000);
});

// 宿主在非零退出和超时两条路径上分别追加状态行，不把两种状态拼成一次结果。
test.each(["Command exited with code 7", "Command timed out after 600 seconds"])("守卫链长输出：%s", async (status) => {
	const handlers = load(bash3, bsd, compact, pipefail, timeout);
	const error = "./script: line 4: mapfile: command not found";
	const event = result(`${body}${error}\n\n${status}`);
	event.input.command = "cat -A file; curl example.invalid; npm test | tail -1";
	event.isError = true;
	for (const call of handlers.tool_call) await call(event, ctx);
	expect(event.input.command).toStartWith("set -o pipefail; cat -vet file");
	expect(event.input.timeout).toBe(600);
	for (const handle of handlers.tool_result) Object.assign(event, await handle(event, ctx));
	const text = event.content[0].text;
	const timeoutHint = status.includes("timed out") ? timeoutNote(600) : "";
	expect(text).toContain("[compact-tool-output:");
	expect(text).toEndWith(`${error}\n\n${status}${HINT("mapfile/readarray")}${bsdNote(1)}${pipefailNote}${timeoutHint}`);
	expect(text.length).toBeLessThanOrEqual(13_000);
});
