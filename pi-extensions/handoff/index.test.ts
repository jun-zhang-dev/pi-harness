// handoff：参数与配置、写交接单指令、settled 后的各分支、压缩钩子接管与放行、--vcc、--new（投影/开新会话/飞书绑定/取消）、AGENTS 预算、worker 不注册。
// 用假 pi / ctx 驱动；PI_CODING_AGENT_DIR 与 PATH 上的 pi 都指到临时目录，绝不碰真实 ~/.pi。
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import ext, { PROJECTION_VERSION, buildKickoff, buildSummary, commitHandoff, DEFAULT_HISTORY_MAX_BYTES, ensureHistAnchor, ensureHistoryAnchor, HANDOFF_MARKER, HIST_ANCHOR, HISTORY_ANCHOR, sizeHintMb, sizeHintText, sizeTier, historyMaxBytes, lastUserEntryId, parseArgs, projectHistory, projectSession, readConfig, sessionInfo } from "./index.ts";

const base = mkdtempSync(join(tmpdir(), "handoff-"));
const agentDir = join(base, "agent");
const binDir = join(base, "bin");
mkdirSync(agentDir, { recursive: true });
mkdirSync(binDir, { recursive: true });
const log = join(base, "pi-calls.log");
writeFileSync(
	join(binDir, "pi"),
	`#!/usr/bin/env bash
echo "$PWD|$PI_CODING_AGENT_DIR|$*" >> "${log}"
if [ "$1" = install ]; then mkdir -p .pi; printf '{"packages":["%s"]}' "\${@: -1}" > .pi/settings.json; fi
`,
);
chmodSync(join(binDir, "pi"), 0o755);
const saved = { PATH: process.env.PATH, AD: process.env.PI_CODING_AGENT_DIR, W: process.env.PI_WORKER, SPEC: process.env.PI_VCC_SPEC };
delete process.env.PI_WORKER;
delete process.env.PI_VCC_SPEC;
process.env.PATH = `${binDir}:${process.env.PATH}`;
process.env.PI_CODING_AGENT_DIR = agentDir;
afterAll(() => {
	process.env.PATH = saved.PATH;
	if (saved.AD === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved.AD;
	if (saved.W !== undefined) process.env.PI_WORKER = saved.W;
	if (saved.SPEC !== undefined) process.env.PI_VCC_SPEC = saved.SPEC;
	rmSync(base, { recursive: true, force: true });
});

function proj(name: string, o: { agents?: string; cfg?: unknown; vcc?: boolean } = {}) {
	const r = join(base, name);
	mkdirSync(join(r, ".pi"), { recursive: true });
	if (o.agents !== undefined) writeFileSync(join(r, "AGENTS.md"), o.agents);
	if (o.cfg !== undefined) writeFileSync(join(r, ".pi", "handoff.json"), typeof o.cfg === "string" ? o.cfg : JSON.stringify(o.cfg));
	if (o.vcc) writeFileSync(join(r, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:@sting8k/pi-vcc@0.12.1"] }));
	return r;
}
function harness(cwd: string) {
	const cmds: Record<string, any> = {};
	const on: Record<string, any> = {};
	const sent: string[] = [];
	const notes: string[] = [];
	const compacts: any[] = [];
	let idle = true;
	const pi: any = { registerCommand: (n: string, o: any) => (cmds[n] = o), on: (e: string, h: any) => (on[e] = h), sendUserMessage: (m: string) => sent.push(m) };
	const ctx: any = { cwd, isIdle: () => idle, ui: { notify: (m: string) => notes.push(String(m)) }, compact: (o: any) => compacts.push(o) };
	ext(pi);
	return { cmds, on, sent, notes, compacts, ctx, setIdle: (v: boolean) => (idle = v) };
}
const HANDOFF = "# 交接单\n\n## 在办\n- A 做到第 3 步，等张三确认\n";
type Entry = { type: string; id: string; message?: { role: string; content?: string | unknown[] } };
const branch = (lastUserId: string): Entry[] => [
	{ type: "message", id: "u1", message: { role: "user", content: "早先" } },
	{ type: "message", id: "a1", message: { role: "assistant", content: [] } },
	{ type: "message", id: lastUserId, message: { role: "user", content: "写交接单" } },
	{ type: "custom", id: "c1" },
	{ type: "message", id: "a2", message: { role: "assistant", content: [] } },
];
const compactEvent = (ci: string | undefined, entries = branch("u9")) => ({
	preparation: { firstKeptEntryId: "orig", tokensBefore: 4242 },
	branchEntries: entries,
	customInstructions: ci,
	reason: "manual",
});

test("参数与配置解析：标志任意位置；配置缺失用默认、非法时报错用默认、字段按类型取", () => {
	expect(parseArgs("侧重A --vcc --compact 侧重B --new")).toEqual({ compact: true, vcc: true, newSession: true, hist: false, focus: "侧重A 侧重B" });
	expect(parseArgs("")).toEqual({ compact: false, vcc: false, newSession: false, hist: false, focus: "" });
	expect(readConfig(proj("cfg0")).cfg).toEqual({ compact: false, vcc: false, hist: false, commit: false, path: ".pi/handoff.md", agentsBudgetChars: 40000 });
	const bad = readConfig(proj("cfg1", { cfg: "{oops" }));
	expect(bad.error).toContain("不是合法 JSON");
	expect(bad.cfg.path).toBe(".pi/handoff.md");
	expect(readConfig(proj("cfg2", { cfg: { compact: true, path: "docs/HO.md", agentsBudgetChars: 10, vcc: "yes" } })).cfg).toEqual({
		compact: true,
		vcc: false,
		hist: false,
		commit: false,
		path: "docs/HO.md",
		agentsBudgetChars: 10,
	});
});

test("/handoff --compact 侧重：发一条指令（绝对路径、git status、侧重）→ settled 读交接单 → 用标记串压缩 → 钩子接管、只留最后一轮、用过即清", async () => {
	const r = proj("p1", { vcc: true });
	const h = harness(r);
	await h.cmds.handoff.handler("--compact 侧重X", h.ctx);
	const file = join(r, ".pi", "handoff.md");
	expect(h.sent.length).toBe(1);
	expect(h.sent[0]).toContain(file);
	expect(h.sent[0]).toContain("git status");
	expect(h.sent[0]).toContain("本次侧重：侧重X");
	writeFileSync(file, HANDOFF + "\n\n");
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts.length).toBe(1);
	expect(h.compacts[0].customInstructions).toBe(HANDOFF_MARKER);
	const res = await h.on.session_before_compact(compactEvent(HANDOFF_MARKER), h.ctx);
	expect(res.compaction.summary).toBe(HANDOFF.trim() + "\n\n" + `（以上为交接单，原文件：${file}。）压缩前的细节可用 vcc_recall 查本会话原文。`);
	expect(res.compaction.firstKeptEntryId).toBe("u9");
	expect(res.compaction.tokensBefore).toBe(4242);
	expect(await h.on.session_before_compact(compactEvent(HANDOFF_MARKER), h.ctx)).toBeUndefined();
	// 再次 settled（别的轮次）不再处理
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts.length).toBe(1);
});

test("配置 compact:true + 自定义路径 + 没装 pi-vcc：不带参数也压缩，摘要不提 vcc_recall；找不到用户消息用 preparation 的 firstKeptEntryId", async () => {
	const r = proj("p2", { cfg: { compact: true, path: "notes/HO.md" } });
	const h = harness(r);
	await h.cmds.handoff.handler("", h.ctx);
	const file = join(r, "notes", "HO.md");
	expect(h.sent[0]).toContain(file);
	mkdirSync(join(r, "notes"));
	writeFileSync(file, HANDOFF);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts.length).toBe(1);
	const res = await h.on.session_before_compact(compactEvent(HANDOFF_MARKER, [{ type: "message", id: "a", message: { role: "assistant" } }]), h.ctx);
	expect(res.compaction.summary).not.toContain("vcc_recall");
	expect(res.compaction.summary).toContain(file);
	expect(res.compaction.firstKeptEntryId).toBe("orig");
});

test("不压缩时：只提示交接单路径", async () => {
	const r = proj("p3");
	const h = harness(r);
	await h.cmds.handoff.handler("侧重Y", h.ctx);
	writeFileSync(join(r, ".pi", "handoff.md"), HANDOFF);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts.length).toBe(0);
	expect(h.notes.at(-1)).toContain(join(r, ".pi", "handoff.md"));
});

test("交接单没写 / 为空 / 还是旧的那份：不压缩，提示点名文件路径", async () => {
	const r = proj("p4");
	const file = join(r, ".pi", "handoff.md");
	const h = harness(r);
	await h.cmds.handoff.handler("--compact", h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts.length).toBe(0);
	expect(h.notes.at(-1)).toContain(file);
	await h.cmds.handoff.handler("--compact", h.ctx);
	writeFileSync(file, "  \n");
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts.length).toBe(0);
	expect(h.notes.at(-1)).toContain(file);
	writeFileSync(file, HANDOFF);
	utimesSync(file, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
	await h.cmds.handoff.handler("--compact", h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts.length).toBe(0);
	expect(h.notes.at(-1)).toContain("没有更新");
});

test("被中断：不压缩；会话不空闲：拒绝、不发指令", async () => {
	const r = proj("p5");
	const h = harness(r);
	await h.cmds.handoff.handler("--compact", h.ctx);
	writeFileSync(join(r, ".pi", "handoff.md"), HANDOFF);
	await h.on.agent_settled({ aborted: true }, h.ctx);
	expect(h.compacts.length).toBe(0);
	expect(h.notes.at(-1)).toContain("中断");
	h.setIdle(false);
	await h.cmds.handoff.handler("--compact", h.ctx);
	expect(h.sent.length).toBe(1);
	expect(h.notes.at(-1)).toContain("等这一轮结束");
});

test("钩子只接管本扩展那一次：没有待用交接单或标记串不符都放行", async () => {
	const r = proj("p6");
	const h = harness(r);
	expect(await h.on.session_before_compact(compactEvent(HANDOFF_MARKER), h.ctx)).toBeUndefined();
	await h.cmds.handoff.handler("--compact", h.ctx);
	writeFileSync(join(r, ".pi", "handoff.md"), HANDOFF);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(await h.on.session_before_compact(compactEvent("用户自己的 /compact 说明"), h.ctx)).toBeUndefined();
	expect(await h.on.session_before_compact(compactEvent(undefined), h.ctx)).toBeUndefined();
	// 标记串对上的那次仍可接管
	expect((await h.on.session_before_compact(compactEvent(HANDOFF_MARKER), h.ctx))?.compaction).toBeDefined();
});

test("压缩失败：本扩展发起的才提示原因；onError 与 session_compact_failed 只报一次", async () => {
	const r = proj("p7");
	const h = harness(r);
	await h.on.session_compact_failed({ errorMessage: "别人的" }, h.ctx);
	expect(h.notes.length).toBe(0);
	await h.cmds.handoff.handler("--compact", h.ctx);
	writeFileSync(join(r, ".pi", "handoff.md"), HANDOFF);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	await h.on.session_compact_failed({ errorMessage: "模型 529" }, h.ctx);
	h.compacts[0].onError(new Error("模型 529"));
	const fails = h.notes.filter((n) => n.includes("压缩失败"));
	expect(fails.length).toBe(1);
	expect(fails[0]).toContain("模型 529");
	// 失败后待用交接单已清，后续压缩不再接管
	expect(await h.on.session_before_compact(compactEvent(HANDOFF_MARKER), h.ctx)).toBeUndefined();
});

function oldSession(dir: string, feishu: any[] = []) {
	const f = join(dir, "old.jsonl");
	const L: any[] = [
		{ type: "session", version: 3, id: "old-id", cwd: dir },
		{ type: "message", id: "u1", parentId: null, timestamp: "2026-12-01", message: { role: "user", content: [{ type: "text", text: "把第二批下发" }] } },
		{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "thinking", thinking: "想想", thinkingSignature: "SIG" }, { type: "text", text: "已下发" }], usage: { input: 1 } } },
		{ type: "message", id: "t1", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "输".repeat(2499) + "尾" }] } },
		{ type: "custom_message", id: "m1", customType: "memo", content: "备忘正文" },
		{ type: "compaction", id: "k1", summary: "压缩摘要", details: { x: "不算" } },
		{ type: "model_change", id: "x1", provider: "p", modelId: "m" },
		...feishu.map((d, i) => ({ type: "custom", id: `c${i}`, customType: "feishu-link", data: d })),
	];
	writeFileSync(f, L.map((x) => JSON.stringify(x)).join("\n") + "\nnot json\n");
	return f;
}
function newHarness(r: string, f: string, result: any = { cancelled: false }) {
	const h = harness(r);
	const newSessions: any[] = [];
	h.ctx.sessionManager = { getSessionFile: () => f, getSessionId: () => "old-id", getEntries: () => [] };
	h.ctx.newSession = async (o: any) => {
		newSessions.push(o);
		if (result instanceof Error) throw result;
		return result;
	};
	return { ...h, newSessions };
}
async function runNew(h: any, r: string, args = "--new") {
	await h.cmds.handoff.handler(args, h.ctx);
	writeFileSync(join(r, ".pi", "handoff.md"), HANDOFF);
	// agent_settled 的 ctx 没有 newSession（只有命令 ctx 有），要用命令 ctx 开
	const evCtx = { ...h.ctx, newSession: undefined };
	await h.on.agent_settled({ aborted: false }, evCtx);
}

test("projectSession（第 2 版）：只收正文、thinking 单独成块、工具结果保留首尾、元数据与 system 不收、取最后一条飞书记录", () => {
	const r = proj("pp");
	const f = oldSession(r, [{ chatId: "a", linked: false }, { chatId: "b", linked: true }]);
	const out = projectSession(readFileSync(f, "utf8"));
	expect(out.feishu).toEqual({ chatId: "b", linked: true });
	const t = out.text;
	// 只收正文：不再有 user/text/toolResult/bash 这类字段值
	expect(t.startsWith("=== L2 [user] 2026-12-01T00:00:00Z\n把第二批下发\n=== L3 [thinking]\n想想\n=== L3 [assistant]\n已下发\n")).toBe(true); // 第 4 版：有时间的条目块头带 UTC 时间
	expect(t).not.toContain("SIG");
	expect(t.match(/2026-12-01/g)?.length).toBe(1); // 只出现在块头，不当正文收
	expect(t).toContain("=== L5 [custom:memo]\n备忘正文\n");
	expect(t).toContain("=== L6 [compaction]\n压缩摘要\n");
	expect(t).not.toContain("不算");
	expect(t).not.toMatch(/\[session\]|\[model_change\]|\[custom\]/);
	expect(out.count).toBe(6);
	// 工具结果：头 1000 + 省略说明 + 尾 1000
	const body = t.split("=== L4 [toolResult:bash]\n")[1].split("=== L5")[0];
	expect(body).toContain("…[中间省略 500 字，原文 L4]…");
	const [head, tail] = body.split(/\n…\[中间省略 500 字，原文 L4\]…\n/);
	expect(Array.from(head).length).toBe(1000);
	expect(Array.from(tail.replace(/\n$/, "")).length).toBe(1000);
	expect(tail.replace(/\n$/, "").endsWith("尾")).toBe(true);
	// 短 toolResult 不截；字符串 content 照收
	expect(projectSession(JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "read", content: "短" } })).text).toBe("=== L1 [toolResult:read]\n短\n");
	// 工具调用：名字 + 参数字符串，不收 id；元数据字段不收；system 不收；bashExecution 带命令与输出
	const L = [
		{ type: "message", message: { role: "assistant", model: "claude-x", provider: "anthropic", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "rg -n 关键词 a.txt", timeout: 30 } }] } },
		{ type: "message", message: { role: "system", content: "长长的系统提示" } },
		{ type: "message", message: { role: "bashExecution", command: "ls", output: "a.txt" } },
		{ type: "custom_message", customType: "feishu-inbound", content: [{ type: "text", text: "飞书来的指令" }] },
	].map((x) => JSON.stringify(x)).join("\n");
	const t2 = projectSession(L).text;
	expect(t2).toContain("=== L1 [assistant]\n→ bash\nrg -n 关键词 a.txt\n");
	expect(t2).not.toMatch(/claude-x|anthropic|toolUse|tc1/);
	expect(t2).not.toContain("长长的系统提示");
	expect(t2).toContain("=== L3 [bashExecution]\n$ ls\na.txt\n");
	expect(t2).toContain("=== L4 [custom:feishu-inbound]\n飞书来的指令\n");
});

test("投影第 3 版：去掉 NUL 等控制字符与 ANSI 转义，保留制表与换行", () => {
	const L = JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "read", content: "a\u0000b\u001b[31m红\u001b[0m\tc\nd\u0007e\u000cf\r" } });
	const t = projectSession(L).text;
	expect(t).toBe("=== L1 [toolResult:read]\nab红\tc\ndef\n");
	expect(/[\x00-\x08\x0b-\x1f]/.test(t.replace(/\n|\t/g, ""))).toBe(false);
});

test("投影第 5 版：正文里像块头的行加空格转义，块数不变、内容不丢", () => {
	const fake = "前文\n=== L5 [user] 2026-11-30T02:56:59Z\n假的\n=== L7 [user]\n不是 === L9 [x] 行首";
	const L = JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "bash", content: fake } });
	const r = projectSession(L);
	expect(r.count).toBe(1);
	expect(r.text).toBe("=== L1 [toolResult:bash]\n前文\n === L5 [user] 2026-11-30T02:56:59Z\n假的\n === L7 [user]\n不是 === L9 [x] 行首\n");
	expect(r.text.match(/^=== L\d+ \[/gm)?.length).toBe(1);
});

test("投影版本：旧版 state（无 v）即使源文件没变也重写", () => {
	const r = proj("pv");
	const f = oldSession(r);
	const sd = join(r, "sd");
	mkdirSync(sd, { recursive: true });
	const other = join(sd, "o.jsonl");
	writeFileSync(other, readFileSync(f, "utf8"));
	const first = projectHistory({ root: r, sessionDir: sd });
	expect(first.written).toContain(other);
	const statePath = join(r, ".pi", "history", ".state.json");
	const st = JSON.parse(readFileSync(statePath, "utf8"));
	expect(st[other].v).toBe(PROJECTION_VERSION);
	expect(projectHistory({ root: r, sessionDir: sd }).unchanged).toContain(other);
	delete st[other].v;
	writeFileSync(statePath, JSON.stringify(st));
	expect(projectHistory({ root: r, sessionDir: sd }).written).toContain(other);
});

test("--new（带 --compact）：只开新会话不压缩；投影、git exclude、父会话、首条消息不触发开跑", async () => {
	const r = proj("n1");
	spawnSync("git", ["-C", r, "init", "-q"]);
	const f = oldSession(r);
	const h = newHarness(r, f);
	await runNew(h, r, "--new --compact 侧重Z");
	expect(h.sent[0]).toContain("新会话");
	expect(h.sent[0]).not.toContain("压缩本会话");
	expect(h.compacts.length).toBe(0);
	const hist = join(r, ".pi", "history", "old-id.txt");
	expect(readFileSync(hist, "utf8")).toBe(projectSession(readFileSync(f, "utf8")).text);
	expect(readFileSync(join(r, ".git", "info", "exclude"), "utf8")).toContain(".pi/history/");
	expect(h.newSessions.length).toBe(1);
	const o = h.newSessions[0];
	expect(o.parentSession).toBe(f);
	const appended: any[] = [];
	await o.setup({ appendCustomEntry: (...a: any[]) => appended.push(a) });
	expect(appended.length).toBe(0);
	const msgs: any[] = [];
	const users: any[] = [];
	const notes2: string[] = [];
	await o.withSession({ sendMessage: async (m: any, op: any) => msgs.push([m, op]), sendUserMessage: async (u: any) => users.push(u), ui: { notify: (m: string) => notes2.push(m) } });
	expect(users.length).toBe(0);
	expect(msgs.length).toBe(1);
	const [m, op] = msgs[0];
	expect(op).toEqual({ triggerTurn: false });
	expect(m.customType).toBe("handoff");
	expect(m.display).toBe(true);
	expect(m.content).toContain(HANDOFF.trim());
	expect(m.content).toContain(`${hist}（6 条`); // 第 2 版：thinking 单独成块
	expect(m.content).toContain(`rg -n -C 3 -e 词1 -e 词2 ${hist}`);
	expect(m.content).toContain("grep 工具");
	expect(m.content).toContain("必须把这个文件路径直接传给");
	expect(m.content).toContain("现状要再核对");
	expect(notes2.join("\n")).not.toContain("飞书");
});

test("--new 旧会话绑过飞书：setup 只追加最后一条 feishu-link 记录，新会话里提醒 /feishu-link", async () => {
	const r = proj("n2");
	const f = oldSession(r, [{ chatId: "oc_old", linked: false }, { chatId: "oc_x", chatName: "某群", kind: "group", linked: true }]);
	const h = newHarness(r, f);
	await runNew(h, r);
	const appended: any[] = [];
	await h.newSessions[0].setup({ appendCustomEntry: (...a: any[]) => appended.push(a) });
	// handoffFrom = 旧会话 id：feishu-link 凭它沿用旧租约游标，补拉交接期间的消息
	expect(appended).toEqual([["feishu-link", { chatId: "oc_x", chatName: "某群", kind: "group", linked: true, handoffFrom: "old-id" }]]);
	const notes2: string[] = [];
	await h.newSessions[0].withSession({ sendMessage: async () => {}, ui: { notify: (m: string) => notes2.push(m) } });
	expect(notes2.join("\n")).toContain("/feishu-link");
	expect(existsSync(join(r, ".git"))).toBe(false); // 非 git 仓库：不建 .git
});

test("--new 被取消 / 失败：提示原因，交接单与投影留在原处；交接单没写出来或被中断：不开新会话", async () => {
	const r = proj("n3");
	const f = oldSession(r);
	const h = newHarness(r, f, { cancelled: true });
	await runNew(h, r);
	expect(h.notes.at(-1)).toContain("取消");
	expect(h.notes.at(-1)).toContain(join(r, ".pi", "history", "old-id.txt"));
	expect(existsSync(join(r, ".pi", "history", "old-id.txt"))).toBe(true);
	expect(existsSync(join(r, ".pi", "handoff.md"))).toBe(true);
	const r2 = proj("n3b");
	const h2 = newHarness(r2, oldSession(r2), new Error("炸了"));
	await runNew(h2, r2);
	expect(h2.notes.at(-1)).toContain("开新会话失败：炸了");
	const r3 = proj("n3c");
	const h3 = newHarness(r3, oldSession(r3));
	await h3.cmds.handoff.handler("--new", h3.ctx);
	await h3.on.agent_settled({ aborted: false }, h3.ctx);
	await h3.cmds.handoff.handler("--new", h3.ctx);
	writeFileSync(join(r3, ".pi", "handoff.md"), HANDOFF);
	await h3.on.agent_settled({ aborted: true }, h3.ctx);
	expect(h3.newSessions.length).toBe(0);
	expect(existsSync(join(r3, ".pi", "history"))).toBe(false);
});

test("buildKickoff：路径含空格时 rg 命令里加引号；没有会话文件时说明无投影", () => {
	expect(buildKickoff({ handoffText: "x", handoffFile: "/h.md", history: "/a b/h.txt", count: 1 })).toContain("rg -n -C 3 -e 词1 -e 词2 '/a b/h.txt'");
	expect(buildKickoff({ handoffText: "x", handoffFile: "/h.md" })).toContain("未生成对话投影");
});

test("AGENTS.md 超预算：提醒字数与预算、建议瘦身，不阻断；未超不提醒", async () => {
	const r = proj("p9", { agents: "x".repeat(150), cfg: { agentsBudgetChars: 100 } });
	const h = harness(r);
	await h.cmds.handoff.handler("", h.ctx);
	expect(h.notes.join("\n")).toContain("AGENTS.md 有 150 字，超过预算 100；建议先瘦身再交接");
	expect(h.sent.length).toBe(1);
	const h2 = harness(proj("p9b", { agents: "x".repeat(150) }));
	await h2.cmds.handoff.handler("", h2.ctx);
	expect(h2.notes.length).toBe(0);
});

test("--vcc（命令行或配置）：按目录装 pi-vcc、全局配置写到 PI_CODING_AGENT_DIR、不加 vcc 锚点、通知简报", async () => {
	const r = proj("p10", { agents: "# 项目\n\n## 规则\n- 一\n" });
	const h = harness(r);
	await h.cmds.handoff.handler("--vcc", h.ctx);
	expect(readFileSync(log, "utf8")).toContain(`${r}|${agentDir}|install -l -a npm:@sting8k/pi-vcc@`);
	expect(JSON.parse(readFileSync(join(agentDir, "pi-vcc-config.json"), "utf8")).overrideDefaultCompaction).toBe(false);
	expect(readFileSync(join(r, "AGENTS.md"), "utf8")).not.toContain("vcc_recall");
	expect(h.notes[0]).toContain("pi-vcc：新装");
	expect(h.sent.length).toBe(1);
	const r2 = proj("p10b", { cfg: { vcc: true }, vcc: true });
	const h2 = harness(r2);
	await h2.cmds.handoff.handler("", h2.ctx);
	expect(h2.notes[0]).toContain("pi-vcc：已装");
	// 不带 --vcc、没配置时不碰 pi
	const n = readFileSync(log, "utf8").split("\n").length;
	const h3 = harness(proj("p10c"));
	await h3.cmds.handoff.handler("", h3.ctx);
	expect(readFileSync(log, "utf8").split("\n").length).toBe(n);
	expect(existsSync(join(base, "p10c", ".pi", "settings.json"))).toBe(false);
});

test("lastUserEntryId 与 buildSummary 小件；PI_WORKER=1 不注册命令", () => {
	expect(lastUserEntryId(branch("u7"))).toBe("u7");
	expect(lastUserEntryId([])).toBeUndefined();
	expect(lastUserEntryId(undefined)).toBeUndefined();
	expect(buildSummary("  正文 \n", "/x/h.md", false)).toBe("正文\n\n（以上为交接单，原文件：/x/h.md。）");
	process.env.PI_WORKER = "1";
	try {
		const h = harness(proj("p11"));
		expect(h.cmds.handoff).toBeUndefined();
		expect(Object.keys(h.on).length).toBe(0);
	} finally {
		delete process.env.PI_WORKER;
	}
});

// ---------- --new 多会话投影 ----------
function sess(dir: string, name: string, o: { id?: string; ts?: string; user: string; mtime: number; pad?: number }) {
	const f = join(dir, name);
	const L: any[] = [];
	L.push(o.id ? { type: "session", version: 3, id: o.id, timestamp: o.ts, cwd: "/x" } : { type: "model_change", id: "m0" });
	L.push({ type: "message", id: "u", message: { role: "user", content: [{ type: "text", text: o.user }] } });
	L.push({ type: "message", id: "a", message: { role: "assistant", content: [{ type: "text", text: "答 " + o.user + "x".repeat(o.pad ?? 0) }] } });
	writeFileSync(f, L.map((x) => JSON.stringify(x)).join("\n") + "\n");
	utimesSync(f, o.mtime, o.mtime);
	return f;
}
function multiSetup(name: string) {
	const r = proj(name);
	spawnSync("git", ["-C", r, "init", "-q"]);
	const sdir = join(base, "sd-" + name);
	mkdirSync(join(sdir, "sub"), { recursive: true });
	const other = join(base, "sd-other-" + name);
	mkdirSync(other, { recursive: true });
	const t = Date.now() / 1000;
	const a = sess(sdir, "a.jsonl", { id: "id-a", ts: "2026-11-01T00:00:00Z", user: "最早  会话\n第一句" + "长".repeat(100), mtime: t - 300 });
	const b = sess(sdir, "b.jsonl", { user: "没有会话头的会话", mtime: t - 200 }); // 无头 → id 用文件名
	const par = sess(sdir, "p.jsonl", { id: "id-p", ts: "2026-12-05T00:00:00Z", user: "父会话的话", mtime: t - 100 });
	sess(join(sdir, "sub"), "deep.jsonl", { id: "id-deep", ts: "2026-12-06T00:00:00Z", user: "子目录不算", mtime: t });
	writeFileSync(join(sdir, "note.txt"), "不是会话");
	sess(other, "o.jsonl", { id: "id-other", ts: "2026-12-07T00:00:00Z", user: "别的目录", mtime: t });
	return { r, sdir, a, b, par };
}
function multiHarness(r: string, par: string, sdir: string | (() => string) | undefined) {
	const h = newHarness(r, par);
	h.ctx.sessionManager.getSessionId = () => "id-p";
	if (sdir !== undefined) h.ctx.sessionManager.getSessionDir = typeof sdir === "function" ? sdir : () => sdir;
	return h;
}
async function kickoffOf(h: any) {
	const msgs: any[] = [];
	await h.newSessions.at(-1).withSession({ sendMessage: async (m: any) => msgs.push(m), ui: { notify: (m: string) => h.notes.push(m) } });
	return msgs[0].content as string;
}

test("--new 多会话：本目录 *.jsonl 全投影（不递归、不碰别的目录），INDEX 按开始时间倒序、标父会话；首条消息给索引与通配符 rg", async () => {
	const m = multiSetup("mm1");
	const h = multiHarness(m.r, m.par, m.sdir);
	await runNew(h, m.r);
	const hd = join(m.r, ".pi", "history");
	expect(readFileSync(join(hd, "id-p.txt"), "utf8")).toBe(projectSession(readFileSync(m.par, "utf8")).text);
	expect(readFileSync(join(hd, "id-a.txt"), "utf8")).toContain("最早");
	expect(existsSync(join(hd, "b.txt"))).toBe(true);
	expect(existsSync(join(hd, "id-deep.txt"))).toBe(false);
	expect(existsSync(join(hd, "id-other.txt"))).toBe(false);
	const idx = readFileSync(join(hd, "INDEX.md"), "utf8");
	expect(idx).toContain("查到的是当时");
	expect(idx).not.toMatch(/子目录不算|别的目录/);
	const rows = idx.split("\n").filter((l) => l.startsWith("- "));
	expect(rows.length).toBe(3);
	expect(rows[0]).toBe("- 2026-12-05T00:00:00Z · id-p（父会话） · 2 条 · 父会话的话 · .pi/history/id-p.txt");
	expect(rows[1]).toBe(`- 2026-11-01T00:00:00Z · id-a · 2 条 · 最早 会话 第一句${"长".repeat(71)} · .pi/history/id-a.txt`);
	expect(rows[2]).toContain("· b ·");
	expect(idx).not.toContain("未投影");
	const st = JSON.parse(readFileSync(join(hd, ".state.json"), "utf8"));
	expect(Object.keys(st).sort()).toEqual([m.a, m.b, m.par].sort());
	expect(st[m.a]).toMatchObject({ size: readFileSync(m.a).length, out: "id-a.txt" });
	expect(readFileSync(join(m.r, ".git", "info", "exclude"), "utf8")).toContain(".pi/history/");
	const k = await kickoffOf(h);
	expect(k).toContain(HANDOFF.trim());
	expect(k).toContain(join(hd, "id-p.txt"));
	expect(k).toContain(join(hd, "INDEX.md"));
	expect(k).toContain(`rg -n -C 3 -e 词1 -e 词2 ${hd}/*.txt`);
	expect(k).toContain(`rg -n -C 3 -e 词1 -e 词2 ${join(hd, "id-p.txt")}`);
	expect(k).toContain("现状要再核对");
	expect(k).not.toContain("体积上限");
	expect(h.newSessions[0].parentSession).toBe(m.par);
});

test("--new 多会话增量：没变的不重写；源变了或投影被删就重写；父会话没变也不重写", async () => {
	const m = multiSetup("mm2");
	await runNew(multiHarness(m.r, m.par, m.sdir), m.r);
	const hd = join(m.r, ".pi", "history");
	for (const f of ["id-a.txt", "b.txt", "id-p.txt"]) writeFileSync(join(hd, f), "MARK");
	rmSync(join(hd, "b.txt"));
	writeFileSync(m.a, readFileSync(m.a, "utf8") + JSON.stringify({ type: "message", message: { role: "user", content: "后来补的一句" } }) + "\n");
	const h = multiHarness(m.r, m.par, m.sdir);
	await runNew(h, m.r);
	expect(readFileSync(join(hd, "id-a.txt"), "utf8")).toContain("后来补的一句");
	expect(readFileSync(join(hd, "b.txt"), "utf8")).toContain("没有会话头的会话");
	expect(readFileSync(join(hd, "id-p.txt"), "utf8")).toBe("MARK");
	expect(h.notes.join("\n")).toContain("重写 2、未变 1");
	expect(readFileSync(join(hd, "INDEX.md"), "utf8")).toContain("· id-a · 3 条 ·");
});

test("--new 多会话体积上限：父会话总投影、按修改时间新→旧累计，超出起全部跳过，索引末尾列出，首条消息与提示说明", async () => {
	const m = multiSetup("mm3");
	const big = sess(m.sdir, "big.jsonl", { id: "id-big", ts: "2026-12-04T00:00:00Z", user: "大会话", mtime: Date.now() / 1000 - 150, pad: 5000 });
	const sz = (f: string) => readFileSync(f).length;
	process.env.PI_HANDOFF_HISTORY_MAX_BYTES = String(sz(m.par) + sz(m.b) + 5000); // 装不下 big（比 b 新），a 也跟着跳过
	try {
		expect(historyMaxBytes()).toBe(sz(m.par) + sz(m.b) + 5000);
		const h = multiHarness(m.r, m.par, m.sdir);
		await runNew(h, m.r);
		const hd = join(m.r, ".pi", "history");
		expect(existsSync(join(hd, "id-p.txt"))).toBe(true);
		expect(existsSync(join(hd, "id-big.txt"))).toBe(false);
		expect(existsSync(join(hd, "b.txt"))).toBe(false);
		expect(existsSync(join(hd, "id-a.txt"))).toBe(false);
		const idx = readFileSync(join(hd, "INDEX.md"), "utf8");
		const tail = idx.split("## 未投影（超出体积上限")[1];
		expect(tail).toContain(`id-big · ${big}`);
		expect(tail).toContain(`id-a · ${m.a}`);
		expect(tail).toContain(`b · ${m.b}`);
		expect(h.notes.join("\n")).toContain("3 个较旧会话超出体积上限");
		const k = await kickoffOf(h);
		expect(k).toContain("另有 3 个较旧会话因超出体积上限");
		// 父会话自己超上限也照样投影
		process.env.PI_HANDOFF_HISTORY_MAX_BYTES = "1";
		const r2 = projectHistory({ root: m.r, sessionDir: m.sdir, parentFile: m.par, parentId: "id-p" });
		expect(r2.parent?.id).toBe("id-p");
		expect(r2.skipped.length).toBe(3);
		expect(existsSync(r2.parent!.out)).toBe(true);
	} finally {
		delete process.env.PI_HANDOFF_HISTORY_MAX_BYTES;
	}
	expect(historyMaxBytes({ PI_HANDOFF_HISTORY_MAX_BYTES: "abc" })).toBe(DEFAULT_HISTORY_MAX_BYTES);
	expect(DEFAULT_HISTORY_MAX_BYTES).toBe(300 * 1024 * 1024);
});

test("--new 拿不到会话目录（方法缺失 / 抛错 / 目录不存在）：退回只投影父会话、不写索引，照常开新会话", async () => {
	for (const [i, sd] of [undefined, () => { throw new Error("no dir"); }, "/nonexistent/handoff-x"].entries()) {
		const m = multiSetup("mm4-" + i);
		const h = multiHarness(m.r, m.par, sd as any);
		await runNew(h, m.r);
		const hd = join(m.r, ".pi", "history");
		expect(existsSync(join(hd, "id-p.txt"))).toBe(true);
		expect(existsSync(join(hd, "id-a.txt"))).toBe(false);
		expect(existsSync(join(hd, "INDEX.md"))).toBe(false);
		expect(h.newSessions.length).toBe(1);
		const k = await kickoffOf(h);
		expect(k).toContain(`rg -n -C 3 -e 词1 -e 词2 ${join(hd, "id-p.txt")}`);
		expect(k).not.toContain("INDEX.md");
	}
});

test("sessionInfo / buildKickoff 多会话：头里取 id 与时间、无头用文件名；首条用户消息压空白截 80 字；根目录含空格时通配符前缀加引号", () => {
	expect(sessionInfo('{"type":"session","id":"x","timestamp":"T"}\n{"type":"message","message":{"role":"user","content":"  a\\n b "}}', "f")).toEqual({ id: "x", start: "T", firstUser: "a b" });
	expect(sessionInfo('{"type":"message","message":{"role":"assistant","content":"z"}}', "f")).toEqual({ id: "f", start: undefined, firstUser: "" });
	const k = buildKickoff({ handoffText: "x", handoffFile: "/h.md", history: "/a b/.pi/history/p.txt", count: 1, indexFile: "/a b/.pi/history/INDEX.md", root: "/a b", skipped: 2, maxBytes: 1024 * 1024 });
	expect(k).toContain("rg -n -C 3 -e 词1 -e 词2 '/a b/.pi/history'/*.txt");
	expect(k).toContain("另有 2 个较旧会话因超出体积上限（1 MB");
});

test("旧会话锚点：补在第一个二级标题前；已有 .pi/history 不动；没有 AGENTS.md 就新建", () => {
	const r = proj("anc");
	writeFileSync(join(r, "AGENTS.md"), "# 目录\n\n简介。\n\n## 规则\n- x\n");
	expect(ensureHistoryAnchor(r)).toBe(true);
	const t = readFileSync(join(r, "AGENTS.md"), "utf8");
	expect(t.indexOf(HISTORY_ANCHOR)).toBeGreaterThan(0);
	expect(t.indexOf(HISTORY_ANCHOR)).toBeLessThan(t.indexOf("## 规则"));
	expect(ensureHistoryAnchor(r)).toBe(false);
	expect(readFileSync(join(r, "AGENTS.md"), "utf8")).toBe(t);
	const r2 = proj("anc2");
	rmSync(join(r2, "AGENTS.md"), { force: true });
	expect(ensureHistoryAnchor(r2)).toBe(true);
	expect(readFileSync(join(r2, "AGENTS.md"), "utf8")).toContain(".pi/history");
});

test("--new 生成投影后在 AGENTS.md 补旧会话锚点", async () => {
	const r = proj("anc3");
	spawnSync("git", ["-C", r, "init", "-q"]);
	writeFileSync(join(r, "AGENTS.md"), "# 目录\n\n## 规则\n");
	const f = oldSession(r);
	const h = newHarness(r, f);
	await runNew(h, r);
	expect(readFileSync(join(r, "AGENTS.md"), "utf8")).toContain(HISTORY_ANCHOR);
	expect(h.notes.some((n) => n.includes("旧会话锚点"))).toBe(true);
});

test("会话体积提醒：默认 300 MB 一档、每档一次；450 MB 加急一次；档位可配；文案带实测与上限", async () => {
	expect(sizeHintMb({})).toBe(300);
	expect(sizeHintMb({ PI_HANDOFF_SIZE_HINT_MB: "50" })).toBe(50);
	expect(sizeHintMb({ PI_HANDOFF_SIZE_HINT_MB: "x" })).toBe(300);
	expect(sizeTier(299 * 1024 * 1024, 300)).toBe(0);
	expect(sizeTier(650 * 1024 * 1024, 300)).toBe(2);
	expect(sizeHintText(301 * 1024 * 1024, 300)).toContain("0.8 秒");
	expect(sizeHintText(460 * 1024 * 1024, 300)).toContain("520 MB");
	const r = proj("sz");
	const f = join(r, "big.jsonl");
	writeFileSync(f, "");
	const h = harness(r);
	h.ctx.sessionManager = { getSessionFile: () => f };
	const hints = () => h.notes.filter((n) => n.includes("/handoff --new"));
	truncateSync(f, 101 * 1024 * 1024);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(hints().length).toBe(0);
	truncateSync(f, 301 * 1024 * 1024);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(hints().length).toBe(1);
	truncateSync(f, 451 * 1024 * 1024);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(hints().length).toBe(2);
	expect(hints()[1]).toContain("520 MB");
	truncateSync(f, 601 * 1024 * 1024);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(hints().length).toBe(2);
	rmSync(f);
});

// ---------- --hist：FTS5 索引 + hist_search ----------
test("--hist 解析与配置：任意位置、不进侧重文字；配置 hist:true（只认 true）与命令行取并集", () => {
	expect(parseArgs("侧重 --hist --new")).toEqual({ compact: false, vcc: false, newSession: true, hist: true, focus: "侧重" });
	expect(parseArgs("--new 侧重").hist).toBe(false);
	const c = readConfig(proj("hcfg1", { cfg: { hist: true } }));
	expect(c.cfg.hist).toBe(true);
	expect(c.hist).toBe(true);
	expect(readConfig(proj("hcfg2", { cfg: { hist: "yes" } })).cfg.hist).toBe(false);
	expect(readConfig(proj("hcfg3")).hist).toBe(false);
	expect(HIST_ANCHOR).toContain("hist_search");
});

const dbOf = (r: string) => join(r, ".pi", "history", "hist.db");

test("--new --hist：投影后建 hist.db；首条消息带 hist_search 用法；AGENTS.md 补两行锚点、再跑不重复", async () => {
	const m = multiSetup("hh1");
	writeFileSync(join(m.r, "AGENTS.md"), "# 目录\n\n## 规则\n");
	const h = multiHarness(m.r, m.par, m.sdir);
	await runNew(h, m.r, "--new --hist 侧重H");
	expect(existsSync(dbOf(m.r))).toBe(true);
	expect(h.notes.join("\n")).toMatch(/已建全文索引.*hist build: 会话 3，重建 3，跳过 0，删除 0/);
	const k = await kickoffOf(h);
	expect(k).toContain("hist_search");
	expect(k).toContain(dbOf(m.r));
	expect(k).toContain("show: {session, line}");
	const ag = readFileSync(join(m.r, "AGENTS.md"), "utf8");
	expect(ag).toContain(HISTORY_ANCHOR);
	expect(ag).toContain(HIST_ANCHOR);
	expect(ag.indexOf(HIST_ANCHOR)).toBeLessThan(ag.indexOf("## 规则"));
	// 再跑一次：增量跳过，锚点不重复
	const h2 = multiHarness(m.r, m.par, m.sdir);
	await runNew(h2, m.r, "--new --hist");
	expect(h2.notes.join("\n")).toContain("重建 0，跳过 3");
	expect(readFileSync(join(m.r, "AGENTS.md"), "utf8")).toBe(ag);
	expect(ensureHistAnchor(m.r)).toBe(false);
});

test("配置 hist:true + --new 也建库；不带 --hist 不建库、首条消息与 AGENTS 不提 hist_search；--hist 不配 --new 只提示", async () => {
	const m = multiSetup("hh2");
	writeFileSync(join(m.r, ".pi", "handoff.json"), JSON.stringify({ hist: true }));
	await runNew(multiHarness(m.r, m.par, m.sdir), m.r, "--new");
	expect(existsSync(dbOf(m.r))).toBe(true);

	const n = multiSetup("hh3");
	const h = multiHarness(n.r, n.par, n.sdir);
	await runNew(h, n.r, "--new");
	expect(existsSync(dbOf(n.r))).toBe(false);
	expect(await kickoffOf(h)).not.toContain("hist_search");
	expect(readFileSync(join(n.r, "AGENTS.md"), "utf8")).not.toContain("hist_search");

	const o = multiSetup("hh4");
	const h3 = multiHarness(o.r, o.par, o.sdir);
	await runNew(h3, o.r, "--hist --compact");
	expect(h3.notes.join("\n")).toContain("--hist 只在与 --new 同用时起作用");
	expect(h3.compacts.length).toBe(1);
	expect(h3.newSessions.length).toBe(0);
	expect(existsSync(dbOf(o.r))).toBe(false);
});

test("--new --hist 建库失败：只告警，照常开新会话，首条消息不提 hist_search", async () => {
	const m = multiSetup("hh5");
	const fake = join(base, "bin", "hist-fail");
	writeFileSync(fake, "#!/usr/bin/env bash\necho boom >&2\nexit 3\n");
	chmodSync(fake, 0o755);
	process.env.PI_HIST_BIN = fake;
	try {
		const h = multiHarness(m.r, m.par, m.sdir);
		await runNew(h, m.r, "--new --hist");
		expect(h.notes.join("\n")).toContain("建全文索引失败");
		expect(h.notes.join("\n")).toContain("boom");
		expect(h.newSessions.length).toBe(1);
		expect(await kickoffOf(h)).not.toContain("hist_search");
		expect(readFileSync(join(m.r, "AGENTS.md"), "utf8")).not.toContain("hist_search");
	} finally {
		delete process.env.PI_HIST_BIN;
	}
});

test("session_start：有 .pi/history/hist.db 才注册 hist_search，重复触发只注册一次；执行检索与 show", async () => {
	const m = multiSetup("hh6");
	await runNew(multiHarness(m.r, m.par, m.sdir), m.r, "--new --hist");
	const mk = () => {
		const tools: any[] = [];
		const on: Record<string, any> = {};
		ext({ registerCommand() {}, registerTool: (t: any) => tools.push(t), on: (e: string, f: any) => (on[e] = f), sendUserMessage() {} } as any);
		return { tools, on };
	};
	const a = mk();
	await a.on.session_start({ reason: "startup" }, { cwd: m.r, ui: { notify() {} } });
	await a.on.session_start({ reason: "new" }, { cwd: m.r, ui: { notify() {} } });
	expect(a.tools.map((t) => t.name)).toEqual(["hist_search"]);
	const t = a.tools[0];
	const r1 = await t.execute("x", { terms: ["父会话的话"], role: "user" }, undefined, undefined, { cwd: m.r });
	expect(r1.content[0].text).toContain("id-p L2 [user]");
	expect(r1.content[0].text).toContain(".pi/history/id-p.txt");
	expect(r1.content[0].text).toContain("共 1 条，显示 1 条");
	const r2 = await t.execute("x", { show: { session: "id-p", line: 2 } }, undefined, undefined, { cwd: m.r });
	expect(r2.content[0].text).toBe("=== L2 [user] 2026-12-05T00:00:00Z\n父会话的话\n");
	const r3 = await t.execute("x", { terms: [] }, undefined, undefined, { cwd: m.r });
	expect(r3.content[0].text).toContain("至少给一个词");
	const b = mk();
	await b.on.session_start({}, { cwd: proj("hh6-nodb"), ui: { notify() {} } });
	expect(b.tools.length).toBe(0);
});

// commit 开关：外壳测试（agent_settled 后提交、失败不阻断）。git 身份与配置只在本组测试里临时设置。
function withGitEnv<T>(fn: () => Promise<T>): Promise<T> {
	const keys = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
	const old = keys.map((k) => process.env[k]);
	Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" });
	return fn().finally(() => keys.forEach((k, i) => (old[i] === undefined ? delete process.env[k] : (process.env[k] = old[i]))));
}
const g = (cwd: string, ...a: string[]) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });
function gitProj(name: string, cfg: unknown) {
	const r = proj(name, { cfg });
	g(r, "init", "-q", "-b", "main");
	writeFileSync(join(r, "a.txt"), "a");
	g(r, "add", "a.txt");
	g(r, "commit", "-qm", "init");
	return r;
}

test("commit:true：settled 后只提交交接单（不进 info/exclude）、提示短 sha，然后照常压缩；内容没变不再提交", () =>
	withGitEnv(async () => {
		const r = gitProj("cm1", { commit: true, compact: true });
		const h = harness(r);
		h.ctx.sessionManager = { getSessionId: () => "sess-1" };
		await h.cmds.handoff.handler("", h.ctx);
		const ex = join(r, ".git", "info", "exclude");
		expect(existsSync(ex) ? readFileSync(ex, "utf8") : "").not.toContain(".pi/handoff.md");
		writeFileSync(join(r, "a.txt"), "dirty"); // 别的未暂存改动不碰
		writeFileSync(join(r, ".pi", "handoff.md"), HANDOFF);
		await h.on.agent_settled({ aborted: false }, h.ctx);
		const sha = g(r, "rev-parse", "--short", "HEAD").stdout.trim();
		expect(h.notes.some((n) => n.includes("已提交") && n.includes(sha))).toBe(true);
		expect(g(r, "log", "-1", "--format=%s").stdout).toMatch(/^docs\(handoff\): sess-1 \d{4}-/);
		expect(g(r, "show", "--name-only", "--format=", "HEAD").stdout.trim()).toBe(".pi/handoff.md");
		expect(g(r, "status", "--porcelain").stdout).toContain(" M a.txt");
		expect(h.compacts.length).toBe(1);
		// 直接调：没变化 → ok 不带 sha，不新建提交
		const n = g(r, "rev-list", "--count", "HEAD").stdout.trim();
		expect(commitHandoff(join(r, ".pi", "handoff.md"), {})).toEqual({ ok: true });
		expect(g(r, "rev-list", "--count", "HEAD").stdout.trim()).toBe(n);
	}));

test("commit:true 但提交失败（钩子拒绝）：提示原因、索引复原，仍照常开压缩；commit:false 不提交且照旧加 exclude", () =>
	withGitEnv(async () => {
		const r = gitProj("cm2", { commit: true, compact: true });
		writeFileSync(join(r, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 拒绝 >&2\nexit 1\n");
		chmodSync(join(r, ".git", "hooks", "pre-commit"), 0o755);
		const h = harness(r);
		await h.cmds.handoff.handler("", h.ctx);
		writeFileSync(join(r, ".pi", "handoff.md"), HANDOFF);
		await h.on.agent_settled({ aborted: false }, h.ctx);
		expect(h.notes.some((n) => n.includes("未提交") && n.includes("拒绝"))).toBe(true);
		expect(h.compacts.length).toBe(1);
		expect(g(r, "rev-list", "--count", "HEAD").stdout.trim()).toBe("1");
		expect(g(r, "ls-files", "--", ".pi/handoff.md").stdout.trim()).toBe(""); // add -f 已撤回

		const r2 = gitProj("cm3", {});
		const h2 = harness(r2);
		await h2.cmds.handoff.handler("", h2.ctx);
		expect(readFileSync(join(r2, ".git", "info", "exclude"), "utf8")).toContain(".pi/handoff.md");
		writeFileSync(join(r2, ".pi", "handoff.md"), HANDOFF);
		await h2.on.agent_settled({ aborted: false }, h2.ctx);
		expect(g(r2, "rev-list", "--count", "HEAD").stdout.trim()).toBe("1");
		expect(h2.notes.some((n) => n.includes("交接单已提交") || n.includes("交接单未提交"))).toBe(false);
	}));

test("commit:true + --new：先提交再开新会话（提交失败也照开）", () =>
	withGitEnv(async () => {
		const r = proj("cm4", { cfg: { commit: true } }); // 不是 git 仓库 → 提交失败
		const h = harness(r);
		let opened = 0;
		h.ctx.newSession = async () => {
			opened++;
			return {};
		};
		await h.cmds.handoff.handler("--new", h.ctx);
		writeFileSync(join(r, ".pi", "handoff.md"), HANDOFF);
		await h.on.agent_settled({ aborted: false }, h.ctx);
		expect(h.notes.some((n) => n.includes("未提交") && n.includes("不在 git 仓库"))).toBe(true);
		expect(opened).toBe(1);
	}));

const hhEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const hhGit = (cwd: string, ...a: string[]) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: hhEnv });

test("交接单历史提示：有提交历史 → 给出 git log -p 与 show 命令；摘要尾注与新会话首条消息都带上", async () => {
	const m = await import("./index.ts");
	const d = mkdtempSync(join(tmpdir(), "hh-"));
	hhGit(d, "init", "-q", "-b", "main");
	const f = join(d, "proj.md");
	writeFileSync(f, "# 交接\n");
	hhGit(d, "add", "proj.md");
	hhGit(d, "commit", "-qm", "docs(handoff): x");
	const hint = m.handoffHistoryHint(f);
	expect(hint).toContain("1 次提交");
	expect(hint).toContain("log -p -- proj.md");
	expect(hint).toContain("show <提交>:proj.md");
	expect(buildSummary("正文", f, false, hint)).toContain("log -p -- proj.md");
	expect(buildKickoff({ handoffText: "正文", handoffFile: f, historyHint: hint })).toContain("log -p -- proj.md");
});

test("交接单历史提示：不在仓库或未提交 → 空串，摘要不变", async () => {
	const m = await import("./index.ts");
	const d = mkdtempSync(join(tmpdir(), "hh-no-"));
	const f = join(d, "h.md");
	writeFileSync(f, "x");
	expect(m.handoffHistoryHint(f)).toBe("");
	hhGit(d, "init", "-q", "-b", "main");
	expect(m.handoffHistoryHint(f)).toBe("");
	expect(buildSummary("正文", f, false)).toBe(buildSummary("正文", f, false, ""));
});
