// memory-checkpoint：启用判定、提示词内容、/memo 发消息、settled 后写时间戳并按需压缩、init、未启用目录、--vcc。
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_VCC_SPEC } from "../vcc-setup/vcc.ts";
import ext, {

	buildPrompt,
	changedRuns,
	commitMemory,
	ensureVcc,
	findSecrets,
	findTarget,
	insertAnchors,
	MEMORY_ANCHOR,
	lastMemo,
	lintMemory,
	lintTree,
	parseMemoArgs,
	pendingProposal,
	PROPOSAL,
	proposalHead,
	readStamp,
	sinceInfo,
	VCC_ANCHOR,
	vccConfigured,
	writeStamp,
} from "./index.ts";

// 本文件的测试会在临时目录里 git init / commit。隔离本机全局 git 配置，避免测试受宿主 hooks 影响。
// bun 全部测试文件同进程跑，用完还原。
const savedGitGlobal = process.env.GIT_CONFIG_GLOBAL;
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
afterAll(() => { if (savedGitGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = savedGitGlobal; });

const home = mkdtempSync(join(tmpdir(), "memo-home-"));
// --vcc 测试：假 pi 放 PATH 最前、agentDir 指到临时目录，绝不碰真实 ~/.pi
const agentDir = join(home, ".agent");
const binDir = join(home, ".bin");
mkdirSync(agentDir, { recursive: true });
mkdirSync(binDir, { recursive: true });
const fakePi = join(binDir, "pi");
writeFileSync(
	fakePi,
	`#!/usr/bin/env bash
echo "$PWD|$PI_CODING_AGENT_DIR|$*" >> "${home}/pi-calls.log"
[ "\${FAKE_PI_FAIL:-0}" = 1 ] && { echo kaboom >&2; exit 3; }
[ "\${FAKE_PI_NOWRITE:-0}" = 1 ] && exit 0
if [ "$1" = install ]; then mkdir -p .pi; printf '{"packages":["%s"]}' "\${@: -1}" > .pi/settings.json; fi
`,
);
chmodSync(fakePi, 0o755);
const saved = { PATH: process.env.PATH, AD: process.env.PI_CODING_AGENT_DIR, SPEC: process.env.PI_VCC_SPEC, W: process.env.PI_WORKER };
// 扩展在 PI_WORKER=1 下不注册命令；测试可能由 worker 会话跑，先摘掉
delete process.env.PI_WORKER;
process.env.PATH = `${binDir}:${process.env.PATH}`;
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_VCC_SPEC;
afterAll(() => {
	process.env.PATH = saved.PATH;
	if (saved.AD === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = saved.AD;
	if (saved.SPEC !== undefined) process.env.PI_VCC_SPEC = saved.SPEC;
	if (saved.W !== undefined) process.env.PI_WORKER = saved.W;
	rmSync(home, { recursive: true, force: true });
});
const piCalls = () =>
	existsSync(join(home, "pi-calls.log")) ? readFileSync(join(home, "pi-calls.log"), "utf8").trim().split("\n") : [];
const vccCfg = join(agentDir, "pi-vcc-config.json");
const vopts = (ad = agentDir) => ({ piBin: fakePi, agentDir: ad, spec: "npm:@sting8k/pi-vcc@0.12.1" });
const AG = "# 工作目录\n\n简介一段。\n\n## 身份边界\n\n- 规则\n";

function proj(name: string, withMem = true) {
	const root = join(home, name);
	mkdirSync(join(root, "runs", "a"), { recursive: true });
	mkdirSync(join(root, "sub"), { recursive: true });
	if (withMem) {
		mkdirSync(join(root, "memory"), { recursive: true });
		writeFileSync(join(root, "memory", "MEMORY.md"), "# idx\n- x\n");
		writeFileSync(join(root, "memory", "stock.md"), "a\nb\nc\n");
	}
	return root;
}

function makePi(cwd: string) {
	const cmds: Record<string, any> = {};
	const on: Record<string, any> = {};
	const sent: string[] = [];
	const notes: string[] = [];
	const compacts: any[] = [];
	let idle = true;
	const pi: any = {
		registerCommand: (n: string, o: any) => (cmds[n] = o),
		on: (e: string, h: any) => (on[e] = h),
		sendUserMessage: (m: string) => sent.push(m),
	};
	const ctx: any = {
		cwd,
		isIdle: () => idle,
		ui: { notify: (m: string) => notes.push(m) },
		compact: (o: any) => compacts.push(o),
	};
	ext(pi);
	return { cmds, on, sent, notes, compacts, ctx, setIdle: (v: boolean) => (idle = v) };
}

test("启用判定：子目录向上找到 memory/MEMORY.md；不越过 home；配置文件优先", () => {
	const r = proj("p1");
	expect(findTarget(join(r, "sub"), home)?.memDir).toBe(join(r, "memory"));
	expect(findTarget(proj("p2", false), home)).toBeNull();
	const r3 = proj("p3", false);
	mkdirSync(join(r3, ".pi"), { recursive: true });
	writeFileSync(join(r3, ".pi", "memory-checkpoint.json"), JSON.stringify({ dir: "notes" }));
	expect(findTarget(r3, home)?.memDir).toBe(join(r3, "notes"));
});

test("提示词：讲用途不讲格式，带预算、现有文件、上次整理后改动的 runs 子目录", () => {
	const r = proj("p4");
	mkdirSync(join(r, "runs", "b"), { recursive: true });
	const old = Date.now() / 1000 - 3600;
	utimesSync(join(r, "runs", "a"), old, old);
	writeStamp(join(r, "memory"), Date.now() - 1000);
	writeFileSync(join(r, "runs", "b", "x.txt"), "new");
	expect(changedRuns(r, readStamp(join(r, "memory")))).toEqual(["b"]);
	const p = buildPrompt({ root: r, memDir: join(r, "memory") }, "库存", true);
	expect(p).toContain("记忆的用途");
	expect(p).toContain("150 行以内（现在 3 行）");
	expect(p).toContain("stock.md（4 行）");
	expect(p).toContain("此后有改动的 runs/ 子目录：b");
	expect(p).toContain("本次侧重：库存");
	expect(p).toContain("整理完会自动压缩");
	expect(p).toContain("不写凭证");
});

test("/memo --compact：发整理指令；settled 后写时间戳并压缩；再次 settled 不重复", async () => {
	const r = proj("p5");
	const h = makePi(join(r, "sub"));
	await h.cmds.memo.handler("--compact 侧重A", h.ctx);
	expect(h.sent.length).toBe(1);
	expect(h.sent[0]).toContain("本次侧重：侧重A");
	expect(readStamp(join(r, "memory"))).toBe(0);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(readStamp(join(r, "memory"))).toBeGreaterThan(0);
	expect(h.compacts.length).toBe(1);
	expect(h.compacts[0].customInstructions).toContain("长期记忆已写入");
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts.length).toBe(1);
});

test("/memo 不带 --compact 不压缩；中断不写时间戳；运行中拒绝", async () => {
	const r = proj("p6");
	const h = makePi(r);
	await h.cmds.memo.handler("", h.ctx);
	await h.on.agent_settled({ aborted: true }, h.ctx);
	expect(readStamp(join(r, "memory"))).toBe(0);
	expect(h.compacts.length).toBe(0);
	await h.cmds.memo.handler("", h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(readStamp(join(r, "memory"))).toBeGreaterThan(0);
	expect(h.compacts.length).toBe(0);
	h.setIdle(false);
	await h.cmds.memo.handler("", h.ctx);
	expect(h.notes.at(-1)).toContain("等这一轮结束");
});

test("未启用目录只提示；/memo init 建骨架且不覆盖已有", async () => {
	const r = proj("p7", false);
	const h = makePi(r);
	await h.cmds.memo.handler("", h.ctx);
	expect(h.sent.length).toBe(0);
	expect(h.notes.at(-1)).toContain("没有启用记忆");
	await h.cmds.memo.handler("init", h.ctx);
	expect(existsSync(join(r, "memory", "MEMORY.md"))).toBe(true);
	writeFileSync(join(r, "memory", "MEMORY.md"), "mine");
	await h.cmds.memo.handler("init", h.ctx);
	expect(readFileSync(join(r, "memory", "MEMORY.md"), "utf8")).toBe("mine");
});

function gitInit(dir: string) {
	const g = (...a: string[]) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" });
	g("init", "-q");
	g("config", "user.email", "t@t");
	g("config", "user.name", "t");
	// 测试仓库不跑本机全局 git 钩子，避免提交测试受宿主环境影响。
	g("config", "core.hooksPath", "/dev/null");
	return g;
}

test("commitMemory：非仓库跳过；有改动提交、排除时间戳；无改动不提交", () => {
	const r = proj("g1");
	expect(commitMemory(join(r, "memory")).kind).toBe("no-repo");
	const g = gitInit(join(r, "memory"));
	writeStamp(join(r, "memory"));
	const c = commitMemory(join(r, "memory"));
	expect(c.kind).toBe("committed");
	const files = g("ls-files").stdout.trim().split("\n").sort();
	expect(files).toEqual(["MEMORY.md", "stock.md"]);
	expect(g("log", "--format=%s", "-1").stdout).toContain("memo: ");
	expect(commitMemory(join(r, "memory")).kind).toBe("no-change");
});

test("commitMemory：新增行像凭证就不提交并撤回暂存", () => {
	const r = proj("g2");
	const g = gitInit(join(r, "memory"));
	commitMemory(join(r, "memory"));
	const fake = ["pass", "word: ", "Zq", "9x7Lm2"].join("");
	writeFileSync(join(r, "memory", "stock.md"), `a\n${fake}\n`);
	const res = commitMemory(join(r, "memory"));
	expect(res.kind).toBe("secret");
	expect(g("diff", "--cached", "--name-only").stdout.trim()).toBe("");
	expect(findSecrets("+不写凭证（密码、token、key），只写放在哪")).toEqual([]);
	expect(findSecrets("+凭证在 collection.json")).toEqual([]);
});

test("settled 时自动提交并通知", async () => {
	const r = proj("g3");
	const g = gitInit(join(r, "memory"));
	const h = makePi(r);
	await h.cmds.memo.handler("", h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.notes.at(-1)).toContain("记忆已提交");
	expect(g("log", "--oneline").stdout.trim().split("\n").length).toBe(1);
});

test("commitMemory：仓库没忽略时间戳、首提交也不把它提交进去", () => {
	const r = proj("g4");
	const g = gitInit(join(r, "memory"));
	writeStamp(join(r, "memory"));
	expect(commitMemory(join(r, "memory")).kind).toBe("committed");
	expect(g("ls-files").stdout).not.toContain(".checkpoint.json");
	writeStamp(join(r, "memory"), 1);
	expect(commitMemory(join(r, "memory")).kind).toBe("no-change");
});

test("记忆目录在项目仓库里：不提交、不动项目暂存区", () => {
	const r = proj("g5");
	const g = gitInit(r);
	writeFileSync(join(r, "app.txt"), "x");
	g("add", "app.txt");
	expect(commitMemory(join(r, "memory")).kind).toBe("no-repo");
	expect(g("log", "--oneline").status).not.toBe(0); // 仍无任何提交
	expect(g("diff", "--cached", "--name-only").stdout.trim()).toBe("app.txt");
});

test("变更说明：写了 .memo-msg 就用作提交信息、不提交它、提交后删除；提示词要求写它", () => {
	const r = proj("g6");
	const g = gitInit(join(r, "memory"));
	writeFileSync(join(r, "memory", ".memo-msg"), "库存 看板更新\n- 删掉已办完的 X\n");
	expect(commitMemory(join(r, "memory")).kind).toBe("committed");
	expect(g("log", "-1", "--format=%s").stdout.trim()).toBe("memo: 库存 看板更新"); // 标题只取第一行
	expect(g("log", "-1", "--format=%b").stdout).toContain("- 删掉已办完的 X");
	expect(g("ls-files").stdout).not.toContain(".memo-msg");
	expect(existsSync(join(r, "memory", ".memo-msg"))).toBe(false);
	// 无改动也清掉残留说明，免得下次误用
	writeFileSync(join(r, "memory", ".memo-msg"), "stale");
	expect(commitMemory(join(r, "memory")).kind).toBe("no-change");
	expect(existsSync(join(r, "memory", ".memo-msg"))).toBe(false);
	expect(buildPrompt({ root: r, memDir: join(r, "memory") }, "", false)).toContain("memory/.memo-msg");
});

// ---------- --vcc ----------

function vdir(name: string, withMem: boolean, agents?: string) {
	const r = join(home, name);
	mkdirSync(r, { recursive: true });
	if (withMem) {
		mkdirSync(join(r, "memory"), { recursive: true });
		writeFileSync(join(r, "memory", "MEMORY.md"), "# idx\n");
	}
	if (agents !== undefined) writeFileSync(join(r, "AGENTS.md"), agents);
	return r;
}

test("--vcc 参数解析：与 --compact、侧重文字任意顺序组合", () => {
	expect(parseMemoArgs("--vcc")).toEqual({ compact: false, vcc: true, focus: "" });
	expect(parseMemoArgs("侧重A --vcc --compact 侧重B")).toEqual({ compact: true, vcc: true, focus: "侧重A 侧重B" });
	expect(parseMemoArgs(" --compact  X ")).toEqual({ compact: true, vcc: false, focus: "X" });
});

test("ensureVcc 新目录（默认）：装、建配置（不接管压缩）、只补记忆锚点且插在第一个二级标题前、提示 /reload 与信任", () => {
	rmSync(vccCfg, { force: true });
	const r = vdir("v1", true, AG);
	const rep = ensureVcc(r, vopts());
	expect(rep.installed).toBe("installed");
	expect(piCalls().at(-1)).toBe(`${r}|${agentDir}|install -l -a npm:@sting8k/pi-vcc@0.12.1`);
	expect(rep.config).toBe("created");
	const cfg = JSON.parse(readFileSync(vccCfg, "utf8"));
	expect([cfg.overrideDefaultCompaction, cfg.summarizeBranches, cfg.continueAfterThresholdCompact]).toEqual([false, false, false]);
	expect(cfg.smartKeepTail).toBe(true);
	expect(rep.anchors).toEqual(["memory"]);
	expect(readFileSync(join(r, "AGENTS.md"), "utf8")).toBe(
		`# 工作目录\n\n简介一段。\n\n${MEMORY_ANCHOR}\n\n## 身份边界\n\n- 规则\n`,
	);
	expect(rep.trusted).toBe(false);
	expect(rep.notes.join("\n")).toContain("出现项目信任提示时选信任");
	// 再跑：全跳过、不再调 pi、AGENTS.md 不变
	const n = piCalls().length;
	const again = ensureVcc(r, vopts());
	expect([again.installed, again.config, again.anchors]).toEqual(["skipped", "unchanged", []]);
	expect(piCalls().length).toBe(n);
});

test("ensureVcc 已有配置：只改两个开关、其余键保留；非法 JSON 不动并报 failed", () => {
	writeFileSync(vccCfg, JSON.stringify({ overrideDefaultCompaction: true, summarizeBranches: true, debug: true, trackCommands: ["ssh"] }));
	const rep = ensureVcc(vdir("v2", false), vopts());
	expect(rep.config).toBe("updated");
	expect(JSON.parse(readFileSync(vccCfg, "utf8"))).toEqual({
		overrideDefaultCompaction: false,
		summarizeBranches: false,
		debug: true,
		trackCommands: ["ssh"],
	});
	writeFileSync(vccCfg, "{oops");
	expect(ensureVcc(vdir("v2b", false), vopts()).config).toBe("failed");
	expect(readFileSync(vccCfg, "utf8")).toBe("{oops");
	rmSync(vccCfg);
});

test("ensureVcc 锚点（vccAnchor:true）：无 memory 只补 vcc；无 AGENTS.md 新建；无二级标题追加末尾；已有字样不动", () => {
	const va = () => ({ ...vopts(), vccAnchor: true });
	const r0 = vdir("v3a", false, AG);
	expect(ensureVcc(r0, vopts()).anchors).toEqual([]); // 默认不补 vcc 锚点
	expect(readFileSync(join(r0, "AGENTS.md"), "utf8")).toBe(AG);
	const r1 = vdir("v3", false, AG);
	expect(ensureVcc(r1, va()).anchors).toEqual(["vcc"]);
	expect(readFileSync(join(r1, "AGENTS.md"), "utf8")).not.toContain(MEMORY_ANCHOR);
	const r2 = vdir("v4", true);
	expect(ensureVcc(r2, va()).anchors).toEqual(["memory", "vcc"]);
	expect(readFileSync(join(r2, "AGENTS.md"), "utf8")).toBe(`${MEMORY_ANCHOR}\n${VCC_ANCHOR}\n`);
	expect(insertAnchors("# t\n\n正文\n", ["A"])).toBe("# t\n\n正文\n\nA\n");
	const hand = "# d\n\n> 先读 `memory/MEMORY.md`。\n> 用 `vcc_recall` 查。\n\n## x\n";
	const r3 = vdir("v5", true, hand);
	expect(ensureVcc(r3, va()).anchors).toEqual([]);
	expect(readFileSync(join(r3, "AGENTS.md"), "utf8")).toBe(hand);
	// 已有记忆锚点（引用块）时，vcc 锚点并入同一引用块
	const r4 = vdir("v6", true, `# d\n\n${MEMORY_ANCHOR}\n\n## x\n`);
	expect(ensureVcc(r4, va()).anchors).toEqual(["vcc"]);
	expect(readFileSync(join(r4, "AGENTS.md"), "utf8")).toBe(`# d\n\n${MEMORY_ANCHOR}\n${VCC_ANCHOR}\n\n## x\n`);
});

test("ensureVcc 安装失败（即使 vccAnchor:true）：不抛、notes 带 stderr、不补 vcc 锚点；退出 0 但没写 settings 也算失败", () => {
	const r = vdir("v7", true, AG);
	process.env.FAKE_PI_FAIL = "1";
	try {
		const rep = ensureVcc(r, { ...vopts(), vccAnchor: true });
		expect(rep.installed).toBe("failed");
		expect(rep.notes.join("\n")).toContain("kaboom");
		expect(rep.anchors).toEqual(["memory"]);
		expect(readFileSync(join(r, "AGENTS.md"), "utf8")).not.toContain("vcc_recall");
	} finally {
		delete process.env.FAKE_PI_FAIL;
	}
	process.env.FAKE_PI_NOWRITE = "1";
	try {
		expect(ensureVcc(vdir("v8", false), vopts()).installed).toBe("failed");
	} finally {
		delete process.env.FAKE_PI_NOWRITE;
	}
	expect(ensureVcc(vdir("v9", false), { ...vopts(), piBin: join(home, "no-such-pi") }).installed).toBe("failed");
});

test("ensureVcc 信任：trust.json 里为 true 则 trusted；不改 trust.json", () => {
	const ad = join(home, ".agent2");
	mkdirSync(ad, { recursive: true });
	const r = vdir("v10", false);
	const trust = JSON.stringify({ [r]: true });
	writeFileSync(join(ad, "trust.json"), trust);
	const rep = ensureVcc(r, vopts(ad));
	expect(rep.trusted).toBe(true);
	expect(rep.notes.join("\n")).not.toContain("选信任");
	expect(readFileSync(join(ad, "trust.json"), "utf8")).toBe(trust);
});

test("/memo --vcc --compact 焦点：先配 vcc 并通知（默认参数走 PATH 上的 pi 与 $PI_CODING_AGENT_DIR），再发整理指令", async () => {
	const r = proj("v11");
	const h = makePi(r);
	await h.cmds.memo.handler("--vcc 侧重C --compact", h.ctx);
	expect(h.notes[0]).toContain("pi-vcc：新装");
	// 默认参数：版本跟 vcc.ts 的 DEFAULT_VCC_SPEC 走（升版本不必改这里）
	expect(piCalls().at(-1)).toBe(`${r}|${agentDir}|install -l -a ${DEFAULT_VCC_SPEC}`);
	const ag = readFileSync(join(r, "AGENTS.md"), "utf8");
	expect(ag).toContain(MEMORY_ANCHOR);
	expect(ag).not.toContain("vcc_recall"); // /memo --vcc 走默认：不补 vcc 锚点
	expect(h.sent.length).toBe(1);
	expect(h.sent[0]).toContain("本次侧重：侧重C");
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts.length).toBe(1);
});

test("配置 {\"vcc\": true} 等同每次带 --vcc；不带时不碰 pi；/memo init 不受影响", async () => {
	const r = proj("v12");
	const h = makePi(r);
	const n = piCalls().length;
	await h.cmds.memo.handler("", h.ctx);
	expect(piCalls().length).toBe(n);
	expect(existsSync(join(r, "AGENTS.md"))).toBe(false);
	mkdirSync(join(r, ".pi"), { recursive: true });
	writeFileSync(join(r, ".pi", "memory-checkpoint.json"), JSON.stringify({ vcc: true }));
	expect(vccConfigured(r)).toBe(true);
	expect(findTarget(r, home)?.memDir).toBe(join(r, "memory"));
	await h.on.agent_settled({ aborted: false }, h.ctx);
	await h.cmds.memo.handler("", h.ctx);
	expect(piCalls().length).toBe(n + 1);
	expect(h.notes.at(-1)).toContain("pi-vcc：新装");
	expect(h.sent.length).toBe(2);
	const r2 = proj("v13", false);
	mkdirSync(join(r2, ".pi"), { recursive: true });
	writeFileSync(join(r2, ".pi", "memory-checkpoint.json"), JSON.stringify({ vcc: true }));
	const h2 = makePi(r2);
	await h2.cmds.memo.handler("init", h2.ctx);
	expect(existsSync(join(r2, "memory", "MEMORY.md"))).toBe(true);
	expect(piCalls().length).toBe(n + 1);
});

test("/memo init：建骨架并补记忆指针（已有不动、可重复执行）；--vcc 时顺带配好 pi-vcc", async () => {
	const r = proj("i1", false);
	writeFileSync(join(r, "AGENTS.md"), "# 某目录\n\n简介。\n\n## 规则\n- 一\n");
	const h = makePi(r);
	await h.cmds.memo.handler("init", h.ctx);
	const a1 = readFileSync(join(r, "AGENTS.md"), "utf8");
	expect(a1.split(MEMORY_ANCHOR).length - 1).toBe(1);
	expect(a1.indexOf(MEMORY_ANCHOR)).toBeLessThan(a1.indexOf("## 规则"));
	await h.cmds.memo.handler("init", h.ctx);
	expect(readFileSync(join(r, "AGENTS.md"), "utf8")).toBe(a1);
	const r2 = proj("i2", false);
	const h2 = makePi(r2);
	await h2.cmds.memo.handler("init", h2.ctx);
	expect(readFileSync(join(r2, "AGENTS.md"), "utf8")).toContain("memory/MEMORY.md");
	const r3 = proj("i3", false);
	const h3 = makePi(r3);
	const n = piCalls().length;
	await h3.cmds.memo.handler("init --vcc", h3.ctx);
	expect(piCalls().length).toBe(n + 1);
	expect(h3.notes.at(-1)).toContain("pi-vcc：新装");
	const a3 = readFileSync(join(r3, "AGENTS.md"), "utf8");
	expect(a3).toContain("memory/MEMORY.md");
	expect(a3).not.toContain("vcc_recall");
});

// ---------- 多轮 memo 的信号（2026-12-06） ----------

const gitIn = (d: string, ...a: string[]) => spawnSync("git", ["-C", d, ...a], { encoding: "utf8" });

test("第一次整理：无时间戳 → 起点 none、提示写明第一次并列出全部 runs/；没有上一次提交行", () => {
	const r = proj("m1");
	mkdirSync(join(r, "runs", "old"), { recursive: true });
	const old = Date.now() / 1000 - 86400 * 30;
	utimesSync(join(r, "runs", "old"), old, old);
	utimesSync(join(r, "runs", "a"), old, old);
	expect(sinceInfo(join(r, "memory"), "S1", Date.now() - 1000)).toEqual({ at: 0, from: "none" });
	const p = buildPrompt({ root: r, memDir: join(r, "memory") }, "", false, sinceInfo(join(r, "memory"), "S1", Date.now() - 1000));
	expect(p).toContain("本目录第一次整理");
	expect(p).toContain("此后有改动的 runs/ 子目录：a、old");
	expect(p).not.toContain("上一次整理的提交");
});

test("起点按会话：本会话整理过取本会话；没整理过且目录整理晚于会话开始 → 取会话开始；否则取目录", () => {
	const r = proj("m2");
	const md = join(r, "memory");
	const t0 = Date.now() - 10_000;
	writeStamp(md, t0 + 5_000, "OTHER");
	expect(sinceInfo(md, "ME", t0)).toEqual({ at: t0, from: "session-start" });
	expect(sinceInfo(md, "ME", t0 + 8_000)).toEqual({ at: t0 + 5_000, from: "dir" });
	writeStamp(md, t0 + 9_000, "ME");
	expect(sinceInfo(md, "ME", t0)).toEqual({ at: t0 + 9_000, from: "session" });
	expect(JSON.parse(readFileSync(join(md, ".checkpoint.json"), "utf8")).sessions).toEqual({ OTHER: t0 + 5_000, ME: t0 + 9_000 });
	expect(readStamp(md)).toBe(t0 + 9_000); // 旧接口：全局
	writeFileSync(join(md, ".checkpoint.json"), JSON.stringify({ at: 123 })); // 旧格式仍可读
	expect(sinceInfo(md, "ME", 50)).toEqual({ at: 50, from: "session-start" });
});

test("上一次整理：提示带最近 memo: 提交、之后的手工提交与改动文件", () => {
	const r = proj("m3");
	const md = join(r, "memory");
	gitIn(md, "init", "-q");
	gitIn(md, "config", "core.hooksPath", "/dev/null"); // 同上：不跑全局钩子
	gitIn(md, "-c", "user.name=t", "-c", "user.email=t@t", "add", "-A");
	gitIn(md, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "memo: 第一轮整理 X 事项");
	writeFileSync(join(md, "MEMORY.md"), "# idx\n- x\n- 手工加的一条\n");
	gitIn(md, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "X 跟踪项：手工更新");
	const lm = lastMemo(md)!;
	expect(lm.subject).toBe("第一轮整理 X 事项");
	expect(lm.since[0]).toContain("X 跟踪项：手工更新");
	expect(lm.files.join("\n")).toContain("MEMORY.md");
	const p = buildPrompt({ root: r, memDir: md }, "", false);
	expect(p).toContain(`上一次整理的提交：${lm.sha}`);
	expect(p).toContain("此后记忆目录的其他提交：");
	expect(p).toContain("已有就原地改");
	expect(p).toContain("vcc_recall");
	expect(lastMemo(join(proj("m3b"), "memory"))).toBeNull(); // 不是独立仓库
	// 模型自己提交、标题不带 memo: 时：按时间戳里的 sha 定位
	writeFileSync(join(md, "MEMORY.md"), "# idx\n- 第二轮\n");
	gitIn(md, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "记忆整理：模型自己提交的");
	const sha2 = gitIn(md, "rev-parse", "--short", "HEAD").stdout.trim();
	writeStamp(md, Date.now(), "S", sha2);
	expect(lastMemo(md)!.subject).toBe("记忆整理：模型自己提交的");
	expect(lastMemo(md)!.since).toEqual([]);
	// 没 sha、没 memo: 提交：取时间戳之前最后一个提交
	const r2 = proj("m3c"); const md2 = join(r2, "memory");
	gitIn(md2, "init", "-q"); gitIn(md2, "add", "-A");
	gitIn(md2, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "记忆整理：老格式");
	writeFileSync(join(md2, ".checkpoint.json"), JSON.stringify({ at: Date.now() }));
	expect(lastMemo(md2)!.subject).toBe("记忆整理：老格式");
});

test("lintMemory：超预算、表格同一 runs/ 路径多行、跨文件逐字重复长行；干净时为空", () => {
	const r = proj("m4");
	const md = join(r, "memory");
	expect(lintMemory(md)).toEqual([]);
	const dup = "这一行足够长而且在两个文件里逐字出现，用来测试重复检测是否生效";
	writeFileSync(
		join(md, "MEMORY.md"),
		["# idx", "| 事项 | 产物 |", "|-|-|", "| A | `runs/2026-a/` |", "| B | 见 runs/2026-a/ 与 runs/2026-b |", dup].join("\n"),
	);
	writeFileSync(join(md, "topic.md"), `# t\n${dup}\n`);
	const w = lintMemory(md, 3);
	expect(w.some((x) => x.includes("超过 3 行预算"))).toBe(true);
	expect(w.some((x) => x.includes("runs/2026-a") && x.includes("多行"))).toBe(true);
	expect(w.some((x) => x.includes("runs/2026-b"))).toBe(false);
	expect(w.some((x) => x.startsWith("逐字重复") && x.includes("topic.md"))).toBe(true);
});

test("settled：按会话写时间戳；有检查告警就提醒", async () => {
	const r = proj("m5");
	const md = join(r, "memory");
	const h = makePi(r);
	h.ctx.sessionManager = { getSessionId: () => "SID5", getSessionFile: () => undefined };
	await h.cmds.memo.handler("", h.ctx);
	writeFileSync(join(md, "MEMORY.md"), "# i\n| a | runs/x |\n| b | runs/x |\n");
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(JSON.parse(readFileSync(join(md, ".checkpoint.json"), "utf8")).sessions.SID5).toBeGreaterThan(0);
	expect(h.notes.some((n) => n.includes("记忆检查") && n.includes("runs/x"))).toBe(true);
});

test("session_before_compact：/memo 发起的不提醒；其他压缩在有未整理改动或从没整理过时提醒；没改动不提醒；从不拦", async () => {
	const r = proj("m6");
	const md = join(r, "memory");
	const h = makePi(r);
	h.ctx.sessionManager = { getSessionId: () => "SID6", getSessionFile: () => undefined };
	expect(await h.on.session_before_compact({ reason: "threshold" }, h.ctx)).toBeUndefined();
	expect(h.notes.pop()).toContain("本目录还没整理过记忆");
	writeStamp(md, Date.now() + 60_000, "SID6"); // 之后没有改动
	await h.on.session_before_compact({ reason: "threshold" }, h.ctx);
	expect(h.notes.length).toBe(0);
	writeStamp(md, Date.now() - 60_000, "SID6");
	writeFileSync(join(r, "runs", "a", "new.txt"), "x");
	await h.on.session_before_compact({ reason: "manual" }, h.ctx);
	expect(h.notes.pop()).toContain("runs/ 有改动：a");
	await h.cmds.memo.handler("--compact", h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx); // 触发 /memo 的压缩：ctx.compact 被调用，memoCompacting=true
	const before = h.notes.length;
	writeFileSync(join(r, "runs", "a", "newer.txt"), "y");
	await h.on.session_before_compact({ reason: "manual" }, h.ctx);
	expect(h.notes.slice(before).some((n) => n.includes("压缩前没有 /memo"))).toBe(false);
	h.compacts[0].onComplete();
	await h.on.session_before_compact({ reason: "threshold" }, h.ctx);
	expect(h.notes.some((n) => n.includes("压缩前没有 /memo"))).toBe(true);
});

// ---------- 目录结构与 AGENTS.md 提议（2026-12-06） ----------

test("pendingProposal：不存在或只有空白 → null；有内容 → 绝对路径", () => {
	expect(PROPOSAL).toBe(".agents-proposal.md");
	const md = join(proj("s1"), "memory");
	expect(pendingProposal(md)).toBeNull();
	writeFileSync(join(md, PROPOSAL), " \n\t\n");
	expect(pendingProposal(md)).toBeNull();
	writeFileSync(join(md, PROPOSAL), "- 改 ## 目录结构");
	expect(pendingProposal(md)).toBe(join(md, PROPOSAL));
});

test("提示词：目录结构与 AGENTS.md 一节（compact 与否都有）；已有提议附内容并截断", () => {
	const r = proj("s2");
	const t = { root: r, memDir: join(r, "memory") };
	for (const c of [false, true]) {
		const p = buildPrompt(t, "", c);
		expect(p).toContain("上下文");
		expect(p).toContain("只挪不删");
		expect(p).toContain("memory/.agents-proposal.md");
		expect(p).toContain("不直接改");
		expect(p).toContain("git add");
		expect(p).not.toContain("上次未处理");
	}
	writeFileSync(join(r, "memory", PROPOSAL), "MARK-1 改定位一节\n" + "长".repeat(5000) + "TAIL-MARK");
	const p2 = buildPrompt(t, "", false);
	expect(p2).toContain("上次未处理");
	expect(p2).toContain("MARK-1");
	expect(p2).not.toContain("TAIL-MARK");
	expect(p2).toContain("已截断");
	expect(p2.split("\n").find((l) => l.startsWith("现有文件："))).not.toContain(PROPOSAL); // 点文件不算记忆文件
});

test("提示词：根目录是另一个 git 仓库时点名仓库根", () => {
	const r = proj("s3");
	gitIn(r, "init", "-q");
	const p = buildPrompt({ root: r, memDir: join(r, "memory") }, "", false);
	expect(p).toMatch(/根目录在 git 仓库里（.*s3）/);
});

test("commitMemory：提议文件不进提交、提交后保留；lintMemory 不拿它查重", () => {
	const r = proj("s4");
	const md = join(r, "memory");
	const g = gitInit(md);
	const line = "这一行足够长而且在提议和索引里逐字出现，不应算作重复记忆";
	writeFileSync(join(md, "MEMORY.md"), `# idx\n${line}\n`);
	writeFileSync(join(md, PROPOSAL), `- 原文：${line}\n${line}\n`);
	writeFileSync(join(md, ".memo-msg"), "t\n");
	expect(commitMemory(md).kind).toBe("committed");
	expect(g("ls-files").stdout).not.toContain(PROPOSAL);
	expect(readFileSync(join(md, PROPOSAL), "utf8")).toContain(line);
	expect(existsSync(join(md, ".memo-msg"))).toBe(false);
	expect(lintMemory(md)).toEqual([]);
	expect(commitMemory(md).kind).toBe("no-change"); // 只改提议不算改动
	writeFileSync(join(md, PROPOSAL), "changed");
	expect(commitMemory(md).kind).toBe("no-change");
});

test("lintTree：无 runs/browse 为空；缺 README；topics 仅在已采用时查；跳过点目录与文件", () => {
	const r = join(home, "s5");
	mkdirSync(r, { recursive: true });
	expect(lintTree(r)).toEqual([]);
	mkdirSync(join(r, "runs", "nore"), { recursive: true });
	mkdirSync(join(r, "runs", "plain"), { recursive: true });
	mkdirSync(join(r, "runs", ".git"), { recursive: true });
	writeFileSync(join(r, "runs", "plain", "README.md"), "# p\n");
	writeFileSync(join(r, "runs", "loose.txt"), "x");
	expect(lintTree(r)).toEqual(["runs/nore 缺 README.md"]);
	mkdirSync(join(r, "browse", "ok"), { recursive: true });
	writeFileSync(join(r, "browse", "ok", "README.md"), "# ok\n\ntopics: a, b\n");
	expect(lintTree(r)).toEqual(["runs/nore 缺 README.md", "runs/plain/README.md 缺 topics: 行"]);
});

test("settled：lintTree 警告并入记忆检查；有提议另发通知；没有就不发", async () => {
	const r = proj("s6");
	const h = makePi(r);
	await h.cmds.memo.handler("", h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.notes.some((n) => n.includes("runs/a") && n.includes("README"))).toBe(true);
	expect(h.notes.filter((n) => n.includes("记忆检查")).length).toBe(1);
	expect(h.notes.some((n) => n.includes(PROPOSAL))).toBe(false);
	writeFileSync(join(r, "memory", PROPOSAL), "- 提议");
	await h.cmds.memo.handler("", h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.notes.some((n) => n.includes(join(r, "memory", PROPOSAL)) && n.includes("AGENTS.md"))).toBe(true);
	expect(existsSync(join(r, "memory", PROPOSAL))).toBe(true);
});

test("session_start：启用目录有提议才提醒；未启用目录、缺字段都安静不抛", async () => {
	const r = proj("s7");
	const h = makePi(join(r, "sub"));
	await h.on.session_start({}, h.ctx);
	expect(h.notes.length).toBe(0);
	writeFileSync(join(r, "memory", PROPOSAL), "- 提议");
	await h.on.session_start({}, h.ctx);
	expect(h.notes.at(-1)).toContain(join(r, "memory", PROPOSAL));
	const h2 = makePi(proj("s8", false));
	await h2.on.session_start({}, h2.ctx);
	expect(h2.notes.length).toBe(0);
	await h2.on.session_start({}, {});
	await h2.on.session_start(undefined, undefined);
	await h.on.session_start({}, { cwd: r });
});

test("压缩完成：有提议时通知带前 30 行与路径、摘要指令提到提议、不发消息；没有提议保持原通知", async () => {
	const r = proj("s9");
	const md = join(r, "memory");
	const h = makePi(r);
	await h.cmds.memo.handler("--compact", h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts[0].customInstructions).not.toContain(PROPOSAL);
	h.compacts[0].onComplete();
	expect(h.notes.at(-1)).toBe("记忆已整理并完成压缩");
	const ls = Array.from({ length: 45 }, (_, i) => `P${i + 1}-LINE`);
	writeFileSync(join(md, PROPOSAL), ls.join("\n") + "\n");
	await h.cmds.memo.handler("--compact", h.ctx);
	await h.on.agent_settled({ aborted: false }, h.ctx);
	expect(h.compacts[1].customInstructions).toContain(`待人确认的 AGENTS.md 修改提议在 ${join(md, PROPOSAL)}`);
	h.compacts[1].onComplete();
	const n = h.notes.at(-1)!;
	expect(n).toContain("记忆已整理并完成压缩");
	expect(n).toContain("P1-LINE");
	expect(n).toContain("P30-LINE");
	expect(n).not.toContain("P31-LINE");
	expect(n).toContain(`（共 45 行，全文见 ${join(md, PROPOSAL)}）`);
	expect(h.sent.length).toBe(2); // 只有两次 /memo 的整理指令
	expect(proposalHead(join(md, PROPOSAL), 100)).not.toContain("共");
});

test("提示词：约定与用法不符的例子不点名具体目录", () => {
	const r = proj("s10");
	const p = buildPrompt({ root: r, memDir: join(r, "memory") }, "", false);
	expect(p).toContain("约定本身与实际用法不符");
	expect(p).not.toContain("不属于任何项目");
	expect(p).not.toContain("跨项目工作的计划与看板");
});
