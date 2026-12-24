/**
 * 按目录准备 pi-vcc 的共享库（memory-checkpoint 的 /memo --vcc 与 handoff 的 /handoff --vcc 共用；本目录不放 index.ts，不会被当成扩展加载）。
 * 动作：按目录装 pi-vcc（只用 vcc_recall 回查）、把全局配置的接管开关关掉、在 AGENTS.md 补锚点、报告信任状态。
 * 锚点：记忆锚点在有 memory/MEMORY.md 且 AGENTS.md 没提到它时补；vcc 锚点默认不补，只有 opts.vccAnchor=true 才补
 *   （依据回放实验：AGENTS 里“先用 vcc_recall 查”的提示句无准确率增量、检索翻倍）。
 * 同步执行、不抛异常；可重复执行（已就绪的部分一律跳过，AGENTS.md 逐字节不变）。
 * 不改 trust.json——项目信任是 pi 的安全闸门，由人在 /reload 时确认。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type VccReport = {
	installed: "skipped" | "installed" | "failed";
	config: "created" | "updated" | "unchanged" | "failed";
	anchors: ("memory" | "vcc")[];
	trusted: boolean;
	notes: string[];
};
export type VccOpts = {
	piBin?: string;
	agentDir?: string;
	spec?: string;
	/** 是否在 AGENTS.md 补 vcc_recall 锚点；默认 false。为 true 时仍遵守：安装失败不补、已有 vcc_recall 字样不动。 */
	vccAnchor?: boolean;
};

const PKG = "npm:@sting8k/pi-vcc";
export const DEFAULT_VCC_SPEC = `${PKG}@0.13.1`; // 12-09 升 0.13.1：含 #77/#78（扩展注入的 custom_message 可召回，会话首条扩展消息挂到其后第一条）；12-06 0.13.0 含 #75 CJK bigram

export const MEMORY_ANCHOR =
	"> 记忆：接手前先读 `memory/MEMORY.md`（在办事项看板 + 主题笔记索引）；学到以后用得上、又难从 runs/ 或飞书重得的东西，写进对应笔记并注明怎么知道的。";
export const VCC_ANCHOR =
	"> 压缩前的细节（格数、清单成员、链接、日期）先用 `vcc_recall` 查本会话原文，别只凭压缩摘要答（本目录装了 pi-vcc，只用它的回查，压缩仍走 `/memo --compact`）。";

/** pi-vcc 默认配置（src/core/settings.ts DEFAULT_SETTINGS），关掉接管压缩与自动续跑。 */
const VCC_CONFIG = {
	overrideDefaultCompaction: false,
	summarizeBranches: false,
	smartKeepTail: true,
	continueAfterThresholdCompact: false,
	debug: false,
	skipForProviders: [],
	skipCustomTypes: [],
	trackCommands: [],
};
const OFF_KEYS = ["overrideDefaultCompaction", "summarizeBranches"] as const;

function readJson(p: string): any {
	return JSON.parse(readFileSync(p, "utf8"));
}

/** 本目录 .pi/settings.json 的 packages 里已有 pi-vcc（字符串或 {source} 形式）。 */
export function hasVccPackage(root: string): boolean {
	try {
		const pk = readJson(join(root, ".pi", "settings.json"))?.packages;
		if (!Array.isArray(pk)) return false;
		return pk.some((x) => {
			const s = typeof x === "string" ? x : x?.source;
			return typeof s === "string" && s.startsWith(PKG);
		});
	} catch {
		return false;
	}
}

const tail = (s: string, n = 400) => {
	const t = (s || "").trim();
	return t.length > n ? "…" + t.slice(-n) : t;
};

function install(root: string, piBin: string, spec: string, agentDir: string, notes: string[]): VccReport["installed"] {
	if (hasVccPackage(root)) return "skipped";
	try {
		const r = spawnSync(piBin, ["install", "-l", "-a", spec], {
			cwd: root,
			encoding: "utf8",
			timeout: 300_000,
			// PWD 跟着 cwd 走：否则子进程继承父进程的 PWD，shell 会退回物理路径（macOS /var → /private/var）
			env: { ...process.env, PWD: resolve(root), PI_CODING_AGENT_DIR: agentDir },
		});
		if (r.status === 0 && hasVccPackage(root)) {
			notes.push(`已在本目录装 ${spec}`);
			return "installed";
		}
		const why = r.error ? String(r.error.message) : `退出码 ${r.status ?? r.signal}`;
		notes.push(`安装 ${spec} 失败（${why}）${r.status === 0 ? "：settings.json 里没出现 pi-vcc" : ""}${tail(r.stderr) ? "：" + tail(r.stderr) : ""}`);
	} catch (e: any) {
		notes.push(`安装 ${spec} 失败：${e?.message ?? e}`);
	}
	return "failed";
}

function config(agentDir: string, notes: string[]): VccReport["config"] {
	const p = join(agentDir, "pi-vcc-config.json");
	try {
		if (!existsSync(p)) {
			writeFileSync(p, JSON.stringify(VCC_CONFIG, null, 2) + "\n");
			notes.push(`已建 ${p}（不接管压缩）`);
			return "created";
		}
		let cfg: any;
		try {
			cfg = readJson(p);
		} catch {
			notes.push(`${p} 不是合法 JSON，未改动；请手工把 overrideDefaultCompaction、summarizeBranches 设为 false`);
			return "failed";
		}
		if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
			notes.push(`${p} 不是 JSON 对象，未改动`);
			return "failed";
		}
		if (OFF_KEYS.every((k) => cfg[k] === false)) return "unchanged";
		for (const k of OFF_KEYS) cfg[k] = false;
		writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n");
		notes.push(`已把 ${p} 的 ${OFF_KEYS.join("、")} 设为 false（pi-vcc 不接管压缩）`);
		return "updated";
	} catch (e: any) {
		notes.push(`写 ${p} 失败：${e?.message ?? e}`);
		return "failed";
	}
}

/** 把锚点行插到第一个二级标题前（前后各空一行；紧接已有引用块时并入该块）；没有二级标题就追加到末尾。 */
export function insertAnchors(text: string, lines: string[]): string {
	const block = lines.join("\n");
	const m = /^## /m.exec(text);
	const before = (m ? text.slice(0, m.index) : text).replace(/\s+$/, "");
	const after = m ? text.slice(m.index) : "";
	const lastLine = before.split("\n").at(-1) ?? "";
	const joiner = !before ? "" : lastLine.startsWith(">") ? "\n" : "\n\n";
	return before + joiner + block + (m ? "\n\n" + after : "\n");
}

function anchors(root: string, installed: VccReport["installed"], vccAnchor: boolean, notes: string[]): VccReport["anchors"] {
	const p = join(root, "AGENTS.md");
	try {
		const text = existsSync(p) ? readFileSync(p, "utf8") : "";
		const add: VccReport["anchors"] = [];
		if (existsSync(join(root, "memory", "MEMORY.md")) && !text.includes("memory/MEMORY.md")) add.push("memory");
		if (vccAnchor && installed !== "failed" && !text.includes("vcc_recall")) add.push("vcc");
		if (!add.length) return [];
		writeFileSync(p, insertAnchors(text, add.map((a) => (a === "memory" ? MEMORY_ANCHOR : VCC_ANCHOR))));
		notes.push(`已在 ${p} 补锚点：${add.join("、")}`);
		return add;
	} catch (e: any) {
		notes.push(`改 ${p} 失败：${e?.message ?? e}`);
		return [];
	}
}

/** trust.json 里本目录为 true（按原路径、绝对路径、真实路径各查一次）。 */
export function isTrusted(root: string, agentDir: string): boolean {
	try {
		const t = readJson(join(agentDir, "trust.json"));
		const keys = new Set([root, resolve(root)]);
		try {
			keys.add(realpathSync(root));
		} catch {}
		return [...keys].some((k) => t?.[k] === true);
	} catch {
		return false;
	}
}


/**
 * 把插件写进 git 仓库的本地文件加入 `.git/info/exclude`（只在本地生效、不提交），免得发布脚本因“工作区不干净”退出或被误提交。
 * 不是 git 仓库 → 跳过；仓库已跟踪的路径不排除；已有的行不重复写。返回新加的条目。（有的仓库发布前要求工作区干净）
 */
export function ensureGitExclude(root: string, patterns: string[]): string[] {
	const git = (...a: string[]) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8" });
	const top = git("rev-parse", "--show-toplevel");
	if (top.status !== 0) return [];
	const ex = git("rev-parse", "--git-path", "info/exclude").stdout.trim();
	if (!ex) return [];
	const exPath = resolve(root, ex);
	const cur = existsSync(exPath) ? readFileSync(exPath, "utf8") : "";
	const have = new Set(cur.split("\n").map((l) => l.trim()));
	const add = patterns.filter((p) => {
		if (have.has(p)) return false;
		const tracked = git("ls-files", "--error-unmatch", "--", p.replace(/\/$/, ""));
		return tracked.status !== 0;
	});
	if (!add.length) return [];
	mkdirSync(dirname(exPath), { recursive: true });
	const head = cur.includes("# pi 本地文件") ? "" : `${cur && !cur.endsWith("\n") ? "\n" : ""}# pi 本地文件（vcc-setup 写入，不提交）\n`;
	writeFileSync(exPath, cur + head + add.join("\n") + "\n");
	return add;
}

export function ensureVcc(root: string, opts: VccOpts = {}): VccReport {
	const notes: string[] = [];
	const piBin = opts.piBin || "pi";
	const agentDir = opts.agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	const spec = opts.spec || process.env.PI_VCC_SPEC || DEFAULT_VCC_SPEC;
	const installed = install(root, piBin, spec, agentDir, notes);
	if (installed !== "failed") {
		const ex = ensureGitExclude(root, [".pi/npm/", ".pi/settings.json"]);
		if (ex.length) notes.push(`已加入本仓库 .git/info/exclude（本地忽略、不提交）：${ex.join("、")}`);
	}
	const cfg = config(agentDir, notes);
	const added = anchors(root, installed, opts.vccAnchor === true, notes);
	const trusted = isTrusted(root, agentDir);
	if (installed !== "failed" && (installed === "installed" || !trusted)) {
		notes.push(
			trusted
				? "在本会话 /reload，之后 vcc_recall 才可用"
				: "在本会话 /reload，出现项目信任提示时选信任，之后 vcc_recall 才可用",
		);
	}
	return { installed, config: cfg, anchors: added, trusted, notes };
}

/** 一行简报，给 ctx.ui.notify 用。 */
export function formatVccReport(r: VccReport): string {
	const inst = { skipped: "已装", installed: "新装", failed: "安装失败" }[r.installed];
	const cfg = { created: "新建", updated: "已改", unchanged: "无需改", failed: "失败" }[r.config];
	const head = `pi-vcc：${inst}；全局配置${cfg}；锚点${r.anchors.length ? "补了 " + r.anchors.join("、") : "无需补"}；${r.trusted ? "已信任" : "未信任"}`;
	return [head, ...r.notes.map((n) => "- " + n)].join("\n");
}
