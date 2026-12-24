// auto-checkpoint：假 pi / 假 ctx，验证阈值、空闲、PI_WORKER、无配置、只发一次、压缩后再发、日志、配置解析。
import { afterAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ext, { buildCommand, DEFAULTS, loadConfig } from "./index.ts";

const home = mkdtempSync(join(tmpdir(), "auto-ckpt-"));
const agentDir = join(home, ".agent");
const saved = { AD: process.env.PI_CODING_AGENT_DIR, W: process.env.PI_WORKER };
process.env.PI_CODING_AGENT_DIR = agentDir;
beforeEach(() => {
	delete process.env.PI_WORKER; // 测试可能在 worker 会话里跑
});
afterAll(() => {
	if (saved.AD === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved.AD;
	if (saved.W === undefined) delete process.env.PI_WORKER;
	else process.env.PI_WORKER = saved.W;
	rmSync(home, { recursive: true, force: true });
});

let n = 0;
function dir(cfg?: unknown): string {
	const d = join(home, `p${n++}`);
	mkdirSync(join(d, ".pi"), { recursive: true });
	if (cfg !== undefined) writeFileSync(join(d, ".pi", "auto-checkpoint.json"), typeof cfg === "string" ? cfg : JSON.stringify(cfg));
	return d;
}

function setup(cwd: string, opts: { mode?: string } = {}) {
	const handlers: Record<string, Function[]> = {};
	const sent: { text: string; opts: unknown }[] = [];
	const notes: string[] = [];
	const pi = {
		on: (ev: string, h: Function) => {
			(handlers[ev] ??= []).push(h);
			return () => {};
		},
		sendUserMessage: (text: string, o: unknown) => sent.push({ text, opts: o }),
	};
	ext(pi as never);
	const state = { percent: 50 as number | null, idle: true, pending: false };
	const ctx = {
		cwd,
		mode: opts.mode ?? "tui",
		hasUI: true,
		isIdle: () => state.idle,
		hasPendingMessages: () => state.pending,
		getContextUsage: () => ({ tokens: state.percent === null ? null : 1000, contextWindow: 2000, percent: state.percent }),
		sessionManager: { getSessionId: () => "sess-1" },
		ui: { notify: (m: string) => notes.push(m) },
	};
	const emit = async (ev: string, e: unknown = {}) => {
		for (const h of handlers[ev] ?? []) await h(e, ctx);
	};
	const settle = (aborted = false) => emit("agent_settled", { aborted });
	return { sent, notes, state, settle, emit };
}

test("到阈值且空闲：发一次 /memo --compact --vcc，带 expandPromptTemplates", async () => {
	const t = setup(dir({}));
	await t.settle();
	expect(t.sent.length).toBe(0); // 50% < 70
	t.state.percent = 70;
	await t.settle();
	expect(t.sent).toEqual([{ text: "/memo --compact --vcc", opts: { expandPromptTemplates: true } }]);
	// 只发一次：仍高于阈值、未压缩，再 settle 多次也不发
	t.state.percent = 85;
	await t.settle();
	await t.settle();
	expect(t.sent.length).toBe(1);
});

test("阈值边界：69.9 不发，70 发", async () => {
	const t = setup(dir({ threshold: 70 }));
	t.state.percent = 69.9;
	await t.settle();
	expect(t.sent.length).toBe(0);
	t.state.percent = 70;
	await t.settle();
	expect(t.sent.length).toBe(1);
});

test("运行中不发；排队消息时不发；被中断不发", async () => {
	const t = setup(dir({}));
	t.state.percent = 90;
	t.state.idle = false;
	await t.settle();
	expect(t.sent.length).toBe(0);
	t.state.idle = true;
	t.state.pending = true;
	await t.settle();
	expect(t.sent.length).toBe(0);
	t.state.pending = false;
	await t.settle(true);
	expect(t.sent.length).toBe(0);
	await t.settle();
	expect(t.sent.length).toBe(1);
});

test("无配置不发", async () => {
	const t = setup(dir());
	t.state.percent = 99;
	await t.settle();
	expect(t.sent.length).toBe(0);
	expect(t.notes.length).toBe(0);
});

test("PI_WORKER=1 不发", async () => {
	const t = setup(dir({}));
	t.state.percent = 99;
	process.env.PI_WORKER = "1";
	await t.settle();
	expect(t.sent.length).toBe(0);
	delete process.env.PI_WORKER;
	await t.settle();
	expect(t.sent.length).toBe(1);
});

test("非 tui 模式（print/rpc/json）不发", async () => {
	for (const mode of ["print", "rpc", "json"]) {
		const t = setup(dir({}), { mode });
		t.state.percent = 99;
		await t.settle();
		expect(t.sent.length).toBe(0);
	}
});

test("压缩后（percent 变 null 再回升）才会再发", async () => {
	const t = setup(dir({}));
	t.state.percent = 80;
	await t.settle();
	expect(t.sent.length).toBe(1);
	await t.settle(); // /memo 那一轮结束，仍 80%
	expect(t.sent.length).toBe(1);
	t.state.percent = null; // 压缩完成
	await t.settle();
	expect(t.sent.length).toBe(1);
	t.state.percent = 75; // 又长回阈值以上
	await t.settle();
	expect(t.sent.length).toBe(2);
});

test("session_compact 事件解锁", async () => {
	const t = setup(dir({}));
	t.state.percent = 80;
	await t.settle();
	await t.emit("session_compact", {});
	await t.settle();
	expect(t.sent.length).toBe(2);
});

test("percent 回到阈值以下也解锁", async () => {
	const t = setup(dir({}));
	t.state.percent = 80;
	await t.settle();
	t.state.percent = 20;
	await t.settle();
	t.state.percent = 90;
	await t.settle();
	expect(t.sent.length).toBe(2);
});

test("action=handoff、vcc=false 的命令", async () => {
	const t = setup(dir({ threshold: 50, action: "handoff", vcc: false }));
	t.state.percent = 50;
	await t.settle();
	expect(t.sent.map((s) => s.text)).toEqual(["/handoff --compact"]);
	expect(buildCommand({ threshold: 1, action: "handoff", vcc: true })).toBe("/handoff --compact --vcc");
});

test("每次触发写一行 JSONL 日志", async () => {
	const f = join(agentDir, "auto-checkpoint.jsonl");
	const before = existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").length : 0;
	const cwd = dir({});
	const t = setup(cwd);
	t.state.percent = 88;
	await t.settle();
	const lines = readFileSync(f, "utf8").trim().split("\n");
	expect(lines.length).toBe(before + 1);
	const rec = JSON.parse(lines.at(-1)!);
	expect(rec).toMatchObject({ cwd, sessionId: "sess-1", percent: 88, action: "memo" });
	expect(typeof rec.time).toBe("string");
});

test("非法配置：按缺省并只提示一次", async () => {
	const t = setup(dir({ threshold: "high", action: "nap", vcc: "yes" }));
	t.state.percent = 60;
	await t.settle();
	await t.settle();
	expect(t.notes.filter((m) => m.includes("非法")).length).toBe(1);
	expect(t.sent.length).toBe(0); // 缺省 70
	t.state.percent = 70;
	await t.settle();
	expect(t.sent.map((s) => s.text)).toEqual(["/memo --compact --vcc"]);
});

test("loadConfig：缺省、坏 JSON、合法值", () => {
	expect(loadConfig(dir())).toBeNull();
	expect(loadConfig(dir({}))).toEqual({ config: DEFAULTS, errors: [] });
	const bad = loadConfig(dir("{oops"))!;
	expect(bad.config).toEqual(DEFAULTS);
	expect(bad.errors.length).toBe(1);
	expect(loadConfig(dir({ threshold: 0 }))!.errors.length).toBe(1);
	expect(loadConfig(dir({ threshold: 101 }))!.errors.length).toBe(1);
	expect(loadConfig(dir({ threshold: 40, action: "handoff", vcc: false }))).toEqual({
		config: { threshold: 40, action: "handoff", vcc: false },
		errors: [],
	});
});
