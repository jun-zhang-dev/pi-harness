// vcc-setup：ensureVcc 的安装 / 全局配置 / 锚点（vcc 锚点默认不加）/ 信任 / 简报。假 piBin + 临时 agentDir，绝不碰真实 ~/.pi。
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_VCC_SPEC, ensureVcc, formatVccReport, hasVccPackage, insertAnchors, isTrusted, MEMORY_ANCHOR, VCC_ANCHOR } from "./vcc.ts";

const base = mkdtempSync(join(tmpdir(), "vcc-setup-"));
const agentDir = join(base, "agent");
mkdirSync(agentDir, { recursive: true });
const savedSpec = process.env.PI_VCC_SPEC;
delete process.env.PI_VCC_SPEC;
afterAll(() => {
	if (savedSpec !== undefined) process.env.PI_VCC_SPEC = savedSpec;
	rmSync(base, { recursive: true, force: true });
});
const log = join(base, "pi-calls.log");
const fakePi = join(base, "fake-pi");
writeFileSync(
	fakePi,
	`#!/usr/bin/env bash
echo "$PWD|$PI_CODING_AGENT_DIR|$*" >> "${log}"
[ "\${FAKE_PI_FAIL:-0}" = 1 ] && { echo kaboom >&2; exit 3; }
if [ "$1" = install ]; then mkdir -p .pi; printf '{"packages":["%s"]}' "\${@: -1}" > .pi/settings.json; fi
`,
);
chmodSync(fakePi, 0o755);
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const opts = (extra: Record<string, unknown> = {}) => ({ piBin: fakePi, agentDir, spec: "npm:@sting8k/pi-vcc@0.12.1", ...extra });
const AG = "# 工作目录\n\n简介。\n\n## 规则\n\n- 一\n";
function dir(name: string, withMem: boolean, agents?: string) {
	const r = join(base, name);
	mkdirSync(r, { recursive: true });
	if (withMem) {
		mkdirSync(join(r, "memory"), { recursive: true });
		writeFileSync(join(r, "memory", "MEMORY.md"), "# idx\n");
	}
	if (agents !== undefined) writeFileSync(join(r, "AGENTS.md"), agents);
	return r;
}

test("默认：装到本目录（PI_CODING_AGENT_DIR 指向给定 agentDir）、建配置、只补记忆锚点、不补 vcc 锚点", () => {
	const r = dir("a1", true, AG);
	const rep = ensureVcc(r, opts());
	expect(rep.installed).toBe("installed");
	expect(calls().at(-1)).toBe(`${r}|${agentDir}|install -l -a npm:@sting8k/pi-vcc@0.12.1`);
	expect(rep.config).toBe("created");
	const cfg = JSON.parse(readFileSync(join(agentDir, "pi-vcc-config.json"), "utf8"));
	expect([cfg.overrideDefaultCompaction, cfg.summarizeBranches]).toEqual([false, false]);
	expect(rep.anchors).toEqual(["memory"]);
	expect(readFileSync(join(r, "AGENTS.md"), "utf8")).toBe(`# 工作目录\n\n简介。\n\n${MEMORY_ANCHOR}\n\n## 规则\n\n- 一\n`);
	expect(rep.trusted).toBe(false);
	expect(rep.notes.join("\n")).toContain("选信任");
});

test("重复执行：全部跳过、不再调 pi、AGENTS.md 逐字节不变", () => {
	const r = join(base, "a1");
	const before = readFileSync(join(r, "AGENTS.md"), "utf8");
	const n = calls().length;
	const rep = ensureVcc(r, opts());
	expect([rep.installed, rep.config, rep.anchors]).toEqual(["skipped", "unchanged", []]);
	expect(calls().length).toBe(n);
	expect(readFileSync(join(r, "AGENTS.md"), "utf8")).toBe(before);
});

test("vccAnchor:true：补 vcc 锚点并入记忆锚点的引用块；无 memory 只补 vcc；已有 vcc_recall 字样不动", () => {
	const r1 = dir("b1", true, AG);
	expect(ensureVcc(r1, opts({ vccAnchor: true })).anchors).toEqual(["memory", "vcc"]);
	expect(readFileSync(join(r1, "AGENTS.md"), "utf8")).toBe(`# 工作目录\n\n简介。\n\n${MEMORY_ANCHOR}\n${VCC_ANCHOR}\n\n## 规则\n\n- 一\n`);
	const r2 = dir("b2", false, AG);
	expect(ensureVcc(r2, opts({ vccAnchor: true })).anchors).toEqual(["vcc"]);
	const hand = "# d\n\n> 用 `vcc_recall` 查。\n\n## x\n";
	const r3 = dir("b3", false, hand);
	expect(ensureVcc(r3, opts({ vccAnchor: true })).anchors).toEqual([]);
	expect(readFileSync(join(r3, "AGENTS.md"), "utf8")).toBe(hand);
	// vccAnchor:false 显式也不补
	const r4 = dir("b4", false, AG);
	expect(ensureVcc(r4, opts({ vccAnchor: false })).anchors).toEqual([]);
	expect(readFileSync(join(r4, "AGENTS.md"), "utf8")).toBe(AG);
});

test("安装失败（即使 vccAnchor:true）：不抛、报 failed、notes 带 stderr、不补 vcc 锚点，记忆锚点照补", () => {
	const r = dir("c1", true, AG);
	process.env.FAKE_PI_FAIL = "1";
	try {
		const rep = ensureVcc(r, opts({ vccAnchor: true }));
		expect(rep.installed).toBe("failed");
		expect(rep.notes.join("\n")).toContain("kaboom");
		expect(rep.anchors).toEqual(["memory"]);
		expect(readFileSync(join(r, "AGENTS.md"), "utf8")).not.toContain("vcc_recall");
	} finally {
		delete process.env.FAKE_PI_FAIL;
	}
	expect(ensureVcc(dir("c2", false), opts({ piBin: join(base, "no-such-pi") })).installed).toBe("failed");
});

test("全局配置：已有则只改两个开关、保留其余键；非法 JSON 不覆盖并报 failed", () => {
	const p = join(agentDir, "pi-vcc-config.json");
	writeFileSync(p, JSON.stringify({ overrideDefaultCompaction: true, summarizeBranches: true, debug: true }));
	expect(ensureVcc(dir("d1", false), opts()).config).toBe("updated");
	expect(JSON.parse(readFileSync(p, "utf8"))).toEqual({ overrideDefaultCompaction: false, summarizeBranches: false, debug: true });
	writeFileSync(p, "{bad");
	expect(ensureVcc(dir("d2", false), opts()).config).toBe("failed");
	expect(readFileSync(p, "utf8")).toBe("{bad");
	rmSync(p);
});

test("信任与包检测：trust.json 为 true 则 trusted 且不改它；hasVccPackage 认字符串与 {source} 两种写法", () => {
	const ad = join(base, "agent2");
	mkdirSync(ad, { recursive: true });
	const r = dir("e1", false);
	const trust = JSON.stringify({ [r]: true });
	writeFileSync(join(ad, "trust.json"), trust);
	expect(isTrusted(r, ad)).toBe(true);
	expect(ensureVcc(r, opts({ agentDir: ad })).trusted).toBe(true);
	expect(readFileSync(join(ad, "trust.json"), "utf8")).toBe(trust);
	const r2 = dir("e2", false);
	mkdirSync(join(r2, ".pi"));
	writeFileSync(join(r2, ".pi", "settings.json"), JSON.stringify({ packages: [{ source: DEFAULT_VCC_SPEC }] }));
	expect(hasVccPackage(r2)).toBe(true);
	expect(hasVccPackage(dir("e3", false))).toBe(false);
});

test("insertAnchors 与简报格式", () => {
	expect(insertAnchors("# t\n\n正文\n", ["A"])).toBe("# t\n\n正文\n\nA\n");
	expect(insertAnchors("", ["A", "B"])).toBe("A\nB\n");
	const s = formatVccReport({ installed: "skipped", config: "unchanged", anchors: [], trusted: true, notes: ["x"] });
	expect(s).toBe("pi-vcc：已装；全局配置无需改；锚点无需补；已信任\n- x");
});


test("ensureGitExclude：git 仓库里加入 .git/info/exclude、可重复执行、已跟踪的不排除、非仓库跳过", () => {
	const { mkdtempSync, writeFileSync, readFileSync, mkdirSync } = require("node:fs");
	const { tmpdir } = require("node:os");
	const { join } = require("node:path");
	const { spawnSync } = require("node:child_process");
	const { ensureGitExclude } = require("./vcc.ts");
	const r = mkdtempSync(join(tmpdir(), "gx-"));
	spawnSync("git", ["-C", r, "init", "-q"]);
	mkdirSync(join(r, ".pi"), { recursive: true });
	writeFileSync(join(r, ".pi", "settings.json"), "{}");
	spawnSync("git", ["-C", r, "add", ".pi/settings.json"]);
	const added = ensureGitExclude(r, [".pi/npm/", ".pi/settings.json", ".pi/handoff.md"]);
	expect(added).toEqual([".pi/npm/", ".pi/handoff.md"]);
	const ex = readFileSync(join(r, ".git", "info", "exclude"), "utf8");
	expect(ex).toContain(".pi/handoff.md");
	expect(ex).not.toContain(".pi/settings.json");
	expect(ensureGitExclude(r, [".pi/npm/", ".pi/handoff.md"])).toEqual([]);
	expect(readFileSync(join(r, ".git", "info", "exclude"), "utf8")).toBe(ex);
	writeFileSync(join(r, ".pi", "handoff.md"), "x");
	expect(spawnSync("git", ["-C", r, "status", "--porcelain"], { encoding: "utf8" }).stdout).not.toContain("handoff.md");
	const plain = mkdtempSync(join(tmpdir(), "gx-plain-"));
	expect(ensureGitExclude(plain, [".pi/handoff.md"])).toEqual([]);
});
