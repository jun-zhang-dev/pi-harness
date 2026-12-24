/**
 * memory-checkpoint — `/memo`：压缩前把本会话学到的东西整理进目录自己的记忆文件夹。
 *
 * 起因（2026-12-03）：长会话被飞书绑定、迟早压缩；在办事项和验证过的规则只存在对话里，压缩就丢。
 * 思路参照 Anthropic《The components of agent memory》：
 *   - 告诉模型记忆是干什么用的，不规定怎么记（强模型自己判断该记什么，硬规则反而掉分）；
 *   - 顶层（每次注入的索引）要小，细节往下放、留链接；
 *   - 记忆会写错、会过期，整理时拿原始记录核对（这里由会话自己对照本会话上下文与 runs/ 做）。
 *
 * 只在启用的目录生效（被动触发，不自动跑）：
 *   - 启用条件：从 cwd 往上（到 $HOME 为止）找到 `memory/MEMORY.md`；或 cwd 下 `.pi/memory-checkpoint.json` 指定 {"dir": "相对路径"}。
 *   - 未启用目录里 `/memo` 只提示怎么启用；`/memo init [--vcc]` 建空骨架（已有不覆盖），并在 AGENTS.md 补记忆指针（已有不动，
 *     没有 AGENTS.md 就新建）；带 --vcc 时再按目录配好 pi-vcc（同 /memo --vcc）。新目录一条命令 + /reload 即可（2026-12-06 起）。
 * 用法：
 *   /memo                 整理记忆（发一条指令给当前会话执行）
 *   /memo --compact [焦点] 整理完自动 /compact，压缩摘要提示“长期记忆已在 memory/”
 *   /memo 焦点…            附加本次整理的侧重点
 *   /memo --vcc            先按本目录配好 pi-vcc 回查，再照常整理（可与 --compact、焦点任意组合）
 *   `.pi/memory-checkpoint.json` 里写 {"vcc": true}：等同每次都带 --vcc（按目录配；/memo init 不受影响）。
 * --vcc（实现见 ../vcc-setup/vcc.ts，与 /handoff --vcc 共用）：
 *   起因：2026-12-05 回放实验，“记忆 + /memo --compact”的常驻目录
 *   再加 pi-vcc 的 vcc_recall（只用回查、不接管压缩）后，压缩后答对率 0.77 → 0.98；原先逐个目录手工装。
 *   做什么（可重复执行，已就绪的跳过）：本目录 `pi install -l -a npm:@sting8k/pi-vcc@…`（$PI_VCC_SPEC 可改）；
 *   全局 `<agentDir>/pi-vcc-config.json` 关掉 overrideDefaultCompaction、summarizeBranches（不存在则按默认建一份）；
 *   AGENTS.md 在第一个二级标题前补记忆锚点（已有对应字样就不动；vcc_recall 锚点默认不补——memory-exp 第 6 波：
 *   提示句无准确率增量、检索翻倍）；报告目录是否已被信任。
 *   不做：不接管压缩（压缩仍走 /memo --compact / pi 自带）；不改 trust.json（项目信任由人在 /reload 时确认）；不改 pi-vcc 本身。
 * 状态：`<记忆目录>/.checkpoint.json` 记录上次整理时间（全局 at + 按会话 sessions{id:at}），用来列出此后有改动的 runs/ 子目录。
 *   起点按会话取（2026-12-06）：本会话 memo 过 → 本会话上次；没 memo 过 → 本会话开始时间与全局 at 取早者——
 *   同目录另一个会话 memo 过不该把本会话的改动藏掉。
 * 多轮 memo 的信号（2026-12-06，同一长会话里 memo→压缩→memo…）：
 *   - 提示词带"上一次整理"：记忆仓库里最近一个 memo: 提交、之后的提交（含手工）与改动文件，让模型改原条目而不是换个说法再记一遍；
 *   - 要求新增前先搜、压缩摘要来的数字/链接/日期写入前核对（vcc_recall 或 runs/）；
 *   - settled 后跑机械检查 lintMemory（只警告）：索引超预算、在办表同一 runs/ 路径出现在多行、跨文件逐字重复的长行；
 *   - session_before_compact：不是 /memo 发起的压缩、且有未整理的改动时提醒先 /memo --compact（不拦，自动压缩照常）。
 * 提交：只有记忆目录本身是独立 git 仓库的根（`git -C memory init`）时，整理完自动 `git commit`（排除 .checkpoint.json）；
 *   记忆目录落在项目仓库里、或不在仓库里，一律跳过——不往项目分支塞提交、不触发项目钩子。
 *   提交前扫一遍新增行的密钥形态，命中则撤回暂存、不提交并提示。不 push。
 * 目录结构与 AGENTS.md（2026-12-06）：
 *   起因：/memo 是会话里唯一"回头看全局"的时刻；目录放错层、散在几处，或 AGENTS.md 的目录约定与实际用法脱节，平时没人管。
 *   做什么：提示词加一节——对照根目录 AGENTS.md 的目录约定与本会话上下文里实际发生的内容检查目录结构；
 *     约定没被遵守 → 直接调整（只挪不删、同步改引用；根目录是另一个 git 仓库时由模型只 add 自己动过的路径单独提交）；
 *     约定本身与实际用法不符、或记忆里稳定的决定该升格成规则 → 写进 `<记忆目录>/.agents-proposal.md`，人看过再改 AGENTS.md。
 *     settled 后 lintTree 查 runs/、browse/ 下缺 README 或缺 `topics:` 行的子目录（只提醒，topics 仅在该目录已采用此约定时查）；
 *     提议文件非空时 settled 与新会话开始（session_start）都提醒，下次 /memo 把内容附进提示让模型更新同一份。
 *     --compact 时压缩后提议不能沉下去：摘要指令要求保留提议路径，压缩完成的通知直接带提议前 30 行（只通知，不触发模型回合）。
 *   不做：扩展不直接改 AGENTS.md（每个会话都加载、/memo 后立刻压缩人看不到 diff、目录定位是人的定义）；
 *     不替模型提交根仓库（可能有用户别的未提交改动）；提议文件不进记忆仓库提交、提交后也不删。
 * PI_WORKER=1 不生效。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { ensureVcc, formatVccReport, insertAnchors, MEMORY_ANCHOR } from "../vcc-setup/vcc.ts";

export { ensureVcc, formatVccReport, insertAnchors, MEMORY_ANCHOR, VCC_ANCHOR } from "../vcc-setup/vcc.ts";
export type { VccOpts, VccReport } from "../vcc-setup/vcc.ts";

const INDEX = "MEMORY.md";
const STAMP = ".checkpoint.json";
const MSG = ".memo-msg"; // 整理时模型写的变更说明，提交时用作提交信息，提交后删除
export const PROPOSAL = ".agents-proposal.md"; // AGENTS.md 修改提议：人确认后再改，不进记忆提交、不自动删
const PROPOSAL_MAX = 2000;
const INDEX_BUDGET = Number(process.env.PI_MEMO_INDEX_LINES) || 150;

export type Target = { root: string; memDir: string };

/** 找记忆目录：cwd 下配置优先，其次从 cwd 往上找 memory/MEMORY.md（不越过 $HOME）。 */
export function findTarget(cwd: string, home = homedir()): Target | null {
	const cfg = join(cwd, ".pi", "memory-checkpoint.json");
	if (existsSync(cfg)) {
		try {
			const d = JSON.parse(readFileSync(cfg, "utf8"));
			if (typeof d.dir === "string") return { root: cwd, memDir: resolve(cwd, d.dir) };
		} catch {}
	}
	let dir = resolve(cwd);
	for (;;) {
		if (existsSync(join(dir, "memory", INDEX))) return { root: dir, memDir: join(dir, "memory") };
		const up = dirname(dir);
		if (dir === resolve(home) || up === dir) return null;
		dir = up;
	}
}

/** `.pi/memory-checkpoint.json` 里 {"vcc": true}（查 cwd 与记忆根目录）。 */
export function vccConfigured(...dirs: string[]): boolean {
	return [...new Set(dirs)].some((d) => {
		try {
			return JSON.parse(readFileSync(join(d, ".pi", "memory-checkpoint.json"), "utf8"))?.vcc === true;
		} catch {
			return false;
		}
	});
}

/** 解析 /memo 参数：--compact、--vcc 可出现在任意位置，其余拼成侧重文字。 */
export function parseMemoArgs(args: string): { compact: boolean; vcc: boolean; focus: string } {
	const parts = args.trim().split(/\s+/).filter(Boolean);
	return {
		compact: parts.includes("--compact"),
		vcc: parts.includes("--vcc"),
		focus: parts.filter((p) => p !== "--compact" && p !== "--vcc").join(" "),
	};
}

function lines(p: string): number {
	try {
		return readFileSync(p, "utf8").split("\n").length;
	} catch {
		return 0;
	}
}

type Stamp = { at: number; iso?: string; sessions?: Record<string, number>; sha?: string };

function loadStamp(memDir: string): Stamp {
	try {
		const d = JSON.parse(readFileSync(join(memDir, STAMP), "utf8"));
		return {
			at: Number(d.at) || 0,
			sessions: d.sessions && typeof d.sessions === "object" ? d.sessions : {},
			sha: typeof d.sha === "string" ? d.sha : undefined,
		};
	} catch {
		return { at: 0, sessions: {} };
	}
}

export type Since = { at: number; from: "session" | "dir" | "session-start" | "none" };

/** 整理起点。目录从没整理过 → none（at=0，列出全部 runs/）；本会话整理过 → 本会话上次；
 *  否则取目录上次整理与本会话开始中较早的（另一个会话的整理不该藏掉本会话的改动）。 */
export function sinceInfo(memDir: string, session?: string | null, sessionStart?: number | null): Since {
	const st = loadStamp(memDir);
	if (!st.at) return { at: 0, from: "none" };
	const own = session ? Number(st.sessions?.[session]) || 0 : 0;
	if (own) return { at: own, from: "session" };
	if (session && sessionStart && sessionStart > 0 && sessionStart < st.at) return { at: sessionStart, from: "session-start" };
	return { at: st.at, from: "dir" };
}

export function readStamp(memDir: string, session?: string | null, sessionStart?: number | null): number {
	return sinceInfo(memDir, session, sessionStart).at;
}

export function writeStamp(memDir: string, at = Date.now(), session?: string | null, sha?: string | null): void {
	const st = loadStamp(memDir);
	const sessions = { ...(st.sessions ?? {}) };
	if (session) sessions[session] = at;
	const rec: Record<string, unknown> = { at, iso: new Date(at).toISOString(), sessions };
	if (sha) rec.sha = sha;
	writeFileSync(join(memDir, STAMP), JSON.stringify(rec));
}

/** 记忆目录是独立 git 仓库时：最近一个 memo: 提交、之后的提交与改动文件（给多轮整理对照用）。 */
export function lastMemo(memDir: string): { sha: string; when: string; subject: string; since: string[]; files: string[] } | null {
	const git = (...a: string[]) => spawnSync("git", ["-C", memDir, ...a], { encoding: "utf8" });
	const top = git("rev-parse", "--show-toplevel").stdout?.trim();
	if (!top || realpathSync(top) !== realpathSync(memDir)) return null;
	// 定位上一次整理：时间戳里记的 sha（整理结束时的 HEAD，不论提交是插件做的还是模型自己做的）→ 最近的 memo: 提交 → 时间戳之前最后一个提交
	const fmt = ["-1", "--format=%h%x09%ad%x09%s", "--date=format:%m-%d %H:%M"];
	const st = loadStamp(memDir);
	let l = st.sha ? git("log", ...fmt, st.sha).stdout.trim() : "";
	if (!l) l = git("log", ...fmt, "--grep=^memo:").stdout.trim();
	if (!l && st.at) l = git("log", ...fmt, `--before=${new Date(st.at + 1000).toISOString()}`).stdout.trim();
	if (!l) return null;
	const [sha, when, subject] = l.split("\t");
	const since = git("log", "--format=%h %s", `${sha}..HEAD`).stdout.split("\n").filter(Boolean).map((x) => x.slice(0, 100));
	const files = git("diff", "--stat=100", sha, "--", ".", `:(exclude)${STAMP}`, `:(exclude)${MSG}`, `:(exclude)${PROPOSAL}`)
		.stdout.split("\n").filter(Boolean);
	return { sha, when, subject: subject.replace(/^memo:\s*/, "").slice(0, 120), since: since.slice(0, 12), files: files.slice(0, 12) };
}

/** 整理后的机械检查（只警告）：索引超预算、在办表里同一 runs/ 路径出现在多行、跨文件逐字重复的长行。 */
export function lintMemory(memDir: string, budget = INDEX_BUDGET): string[] {
	const warns: string[] = [];
	const idx = join(memDir, INDEX);
	if (!existsSync(idx)) return warns;
	const n = lines(idx);
	if (n > budget) warns.push(`${INDEX} ${n} 行，超过 ${budget} 行预算`);
	const rows = readFileSync(idx, "utf8").split("\n").filter((l) => l.startsWith("|") && !/^\|\s*-/.test(l));
	const seen = new Map<string, number>();
	rows.forEach((r, i) => {
		for (const m of new Set(r.match(/runs\/[\w.-]+/g) ?? [])) {
			if (seen.has(m) && seen.get(m) !== i) warns.push(`${INDEX} 表格里 ${m} 出现在多行`);
			else seen.set(m, i);
		}
	});
	const where = new Map<string, string>();
	for (const f of readdirSync(memDir).filter((x) => x.endsWith(".md") && !x.startsWith(".")).sort()) {
		for (const raw of readFileSync(join(memDir, f), "utf8").split("\n")) {
			const l = raw.trim();
			if (l.length < 30 || l.startsWith("#") || l.startsWith(">") || /^\|[\s|:-]*$/.test(l)) continue;
			const prev = where.get(l);
			if (prev && prev !== f) warns.push(`逐字重复：${prev} 与 ${f}：${l.slice(0, 40)}…`);
			else if (!prev) where.set(l, f);
		}
	}
	return [...new Set(warns)];
}

/** AGENTS.md 修改提议文件存在且非空时返回其绝对路径。 */
export function pendingProposal(memDir: string): string | null {
	const p = resolve(memDir, PROPOSAL);
	try {
		return readFileSync(p, "utf8").trim() ? p : null;
	} catch {
		return null;
	}
}

/** 提议的前 n 行（压缩完成通知用）；超出时注明总行数与全文路径。 */
export function proposalHead(path: string, n = 30): string {
	const all = readFileSync(path, "utf8").trim().split("\n");
	return all.length > n ? `${all.slice(0, n).join("\n")}\n…（共 ${all.length} 行，全文见 ${path}）` : all.join("\n");
}

/** 目录结构的机械检查（只警告）：runs/、browse/ 下一级子目录缺 README.md；
 *  该 root 下已有 README 用了 `topics:` 行时，再查缺 topics 的 README。 */
export function lintTree(root: string): string[] {
	const found: { rel: string; readme: string | null }[] = [];
	for (const top of ["runs", "browse"]) {
		const d = join(root, top);
		let ents: import("node:fs").Dirent[];
		try {
			ents = readdirSync(d, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of ents.filter((x) => x.isDirectory() && !x.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name))) {
			const f = join(d, e.name, "README.md");
			let text: string | null = null;
			try {
				text = readFileSync(f, "utf8");
			} catch {}
			found.push({ rel: `${top}/${e.name}`, readme: text });
		}
	}
	const hasTopics = (t: string) => t.split("\n").some((l) => l.trimStart().startsWith("topics:"));
	const adopted = found.some((x) => x.readme !== null && hasTopics(x.readme));
	const warns: string[] = [];
	for (const x of found) {
		if (x.readme === null) warns.push(`${x.rel} 缺 README.md`);
		else if (adopted && !hasTopics(x.readme)) warns.push(`${x.rel}/README.md 缺 topics: 行`);
	}
	return warns;
}

/** 根目录是 git 仓库（且不是记忆目录本身那个仓库）时返回仓库根。 */
function rootRepo(t: Target): string | null {
	const top = spawnSync("git", ["-C", t.root, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim();
	if (!top) return null;
	try {
		const memTop = spawnSync("git", ["-C", t.memDir, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim();
		if (memTop && realpathSync(memTop) === realpathSync(t.memDir) && realpathSync(top) === realpathSync(t.memDir)) return null;
		return top;
	} catch {
		return null;
	}
}

/** 提示词里"目录结构与 AGENTS.md"一节。 */
export function structureSection(t: Target): string[] {
	const rel = (p: string) => relative(t.root, p) || ".";
	const prop = rel(join(t.memDir, PROPOSAL));
	const repo = rootRepo(t);
	const pend = pendingProposal(t.memDir);
	let old = "";
	if (pend) {
		const txt = readFileSync(pend, "utf8").trim();
		old = txt.length > PROPOSAL_MAX ? txt.slice(0, PROPOSAL_MAX) + "\n…（已截断，全文见文件）" : txt;
	}
	return [
		"目录结构与 AGENTS.md（顺带看一眼全局）：",
		"- 目录结构：对照两样检查——根目录 AGENTS.md 里写的目录约定，和本会话上下文里实际发生的内容（这次新建/用到了哪些目录和文件、东西真身放在哪、哪些放错了层或散在几处）。",
		"  - 约定没被遵守 → 直接调整目录：只挪不删，同步改所有引用（记忆、README、脚本里的路径）；",
		"  - 约定本身与实际用法不符（例：AGENTS.md 说某个目录放某类东西，本会话和现有内容显示它实际一直放的是另一类）→ 不改目录，写进下面的 AGENTS.md 提议；",
		repo
			? `  - 根目录在 git 仓库里（${repo}），不是记忆仓库：挪完只 \`git add\` 你自己动过的路径，单独提交（别带上别的未提交改动）；`
			: "  - 根目录是 git 仓库且不是记忆仓库时：挪完只 `git add` 你自己动过的路径，单独提交；",
		`  - 做了什么写进 ${rel(join(t.memDir, MSG))}。`,
		`- AGENTS.md：不直接改。发现规则与现状不符、或记忆里已稳定的决定该升格成规则时，把提议写进 ${prop}（每条：改哪一节、原文、建议改成、理由与来源），人确认后再改；已经写在 AGENTS.md 里的决定可以从记忆里删掉（记忆侧直接做）。`,
		pend ? `上次未处理的 AGENTS.md 提议（${prop}，请更新这一份，不要另写一份；已采纳或作废的条目删掉）：\n${old}` : "",
	];
}

/** 上次整理后有改动的 runs/ 子目录（只看一层，按目录内最新文件时间）。 */
export function changedRuns(root: string, since: number): string[] {
	const runs = join(root, "runs");
	if (!existsSync(runs)) return [];
	const newest = (d: string, depth = 0): number => {
		let m = statSync(d).mtimeMs;
		if (depth > 3) return m;
		for (const e of readdirSync(d, { withFileTypes: true })) {
			if (e.name.startsWith(".") || e.name === "node_modules") continue;
			const p = join(d, e.name);
			m = Math.max(m, e.isDirectory() ? newest(p, depth + 1) : statSync(p).mtimeMs);
		}
		return m;
	};
	return readdirSync(runs, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.map((e) => e.name)
		.filter((n) => newest(join(runs, n)) > since)
		.sort();
}

export function buildPrompt(t: Target, focus: string, compactAfter: boolean, si: Since = sinceInfo(t.memDir)): string {
	const since = si.at;
	const files = readdirSync(t.memDir)
		.filter((f) => f.endsWith(".md") && !f.startsWith("."))
		.map((f) => `${f}（${lines(join(t.memDir, f))} 行）`);
	const last = lastMemo(t.memDir);
	const runs = changedRuns(t.root, since);
	const rel = (p: string) => relative(t.root, p) || ".";
	const idxLines = lines(join(t.memDir, INDEX));
	return [
		"【记忆整理】" + (compactAfter ? "整理完会自动压缩本会话。" : "") + "请更新本目录的记忆文件夹，然后只回一段简短的变更说明。",
		"",
		"记忆的用途：让以后的会话（包括压缩之后的本会话）接得上——记下以后用得上、又没法从原始记录（runs/、会话记录、飞书文档）便宜地重新得到的东西。该记什么由你判断。",
		"",
		"约束：",
		`- 记忆目录：${rel(t.memDir)}/；索引 ${INDEX} 每次会话都会先读，保持在 ${INDEX_BUDGET} 行以内（现在 ${idxLines} 行），细节放主题笔记、索引里留链接。`,
		"- 规则写明怎么知道的（来源、日期、已验证/待验证）；本会话里被推翻或纠正过的结论要改掉，别留旧说法。",
		"- 在办事项只留没办完的，写清卡在哪、等谁、下一步；办完的删掉（历史在原始记录里）。",
		"- 不写凭证（密码、token、key），只写它们放在哪。",
		"- 新增条目前先在记忆目录里搜关键词（事项名、runs/ 路径、commit 号）；已有就原地改，不换个说法另起一条。",
		"- 来自压缩摘要的数字、链接、日期，写入前用 vcc_recall（有的话）或 runs/ 原文核对；核对不了的标“待验证”。",
		`- 把变更说明同时写进 ${rel(join(t.memDir, MSG))}（第一行一句话概括，下面列要点：改了什么、为什么），会用作提交信息。`,
		"",
		`现有文件：${files.join("、") || "（空）"}`,
		si.from === "none"
			? "上次整理：无记录（本目录第一次整理；下面列出全部 runs/ 子目录，按需取舍，不必逐个写进记忆）"
			: si.from === "session"
				? `上次整理（本会话）：${new Date(since).toLocaleString()}`
				: si.from === "session-start"
					? `本会话还没整理过；目录上次整理在本会话开始之后（别的会话做的），起点取本会话开始：${new Date(since).toLocaleString()}`
					: `上次整理：${new Date(since).toLocaleString()}`,
		last ? `上一次整理的提交：${last.sha}（${last.when}）${last.subject}` : "",
		last && last.since.length ? `此后记忆目录的其他提交：${last.since.join("；")}` : "",
		last && last.files.length ? `自那次以来记忆目录的改动：\n${last.files.join("\n")}` : "",
		runs.length ? `此后有改动的 runs/ 子目录：${runs.join("、")}` : "",
		"",
		...structureSection(t),
		focus ? `本次侧重：${focus}` : "",
	]
		.filter((x, i, a) => !(x === "" && a[i - 1] === ""))
		.join("\n")
		.trim();
}

const SECRET_PATTERNS: RegExp[] = [
	/(api[_-]?key|secret|password|passwd|pwd|token)\s*[:=：]\s*['"]?[^\s'"，。]{6,}/i,
	/\bsk-[A-Za-z0-9_-]{20,}/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/,
	/\bBasic [A-Za-z0-9+/]{16,}={0,2}/,
];

/** 新增行里像密钥的片段（只看 diff 的 + 行）。 */
export function findSecrets(diff: string): string[] {
	return diff
		.split("\n")
		.filter((l) => l.startsWith("+") && !l.startsWith("+++"))
		.filter((l) => SECRET_PATTERNS.some((r) => r.test(l)))
		.map((l) => l.slice(1, 81));
}

export type CommitResult =
	| { kind: "no-repo" } // 不是独立仓库（含：在项目仓库里）
	| { kind: "no-change" }
	| { kind: "secret"; lines: string[] }
	| { kind: "committed"; sha: string }
	| { kind: "error"; message: string };

/** 记忆目录是独立 git 仓库的根时提交它（排除时间戳、变更说明、AGENTS.md 提议；提议提交后不删）。 */
export function commitMemory(memDir: string, at = new Date()): CommitResult {
	const git = (...a: string[]) => spawnSync("git", ["-C", memDir, ...a], { encoding: "utf8" });
	const top = git("rev-parse", "--show-toplevel").stdout?.trim();
	if (!top || realpathSync(top) !== realpathSync(memDir)) return { kind: "no-repo" };
	const spec = ["--", ".", `:(exclude)${STAMP}`, `:(exclude)${MSG}`, `:(exclude)${PROPOSAL}`];
	const msgPath = join(memDir, MSG);
	const note = existsSync(msgPath) ? readFileSync(msgPath, "utf8").trim() : "";
	const dropMsg = () => existsSync(msgPath) && rmSync(msgPath);
	// add 不能带 exclude 被 .gitignore 忽略的路径（git 会报错），先全加再把时间戳撤出暂存
	const add = git("add", "-A", "--", ".");
	if (add.status !== 0) return { kind: "error", message: add.stderr.trim() };
	git("rm", "-q", "--cached", "--ignore-unmatch", "--", STAMP, MSG, PROPOSAL);
	if (git("diff", "--cached", "--quiet", ...spec).status === 0) {
		dropMsg();
		return { kind: "no-change" };
	}
	const hits = findSecrets(git("diff", "--cached", ...spec).stdout);
	if (hits.length) {
		git("reset", "-q", ...spec);
		return { kind: "secret", lines: hits };
	}
	const stamp = at.toLocaleString("sv-SE").slice(0, 16);
	// 第一行作标题，其余作正文：中间补空行，否则 git 把连续多行都当标题
	const [head, ...rest] = note.split("\n");
	const body = rest.join("\n").trim();
	const message = note ? `memo: ${head}\n\n${body ? body + "\n\n" : ""}(${stamp})` : `memo: ${stamp}`;
	const c = git("commit", "-q", "-m", message, ...spec);
	if (c.status !== 0) return { kind: "error", message: (c.stderr || c.stdout).trim() };
	dropMsg();
	return { kind: "committed", sha: git("rev-parse", "--short", "HEAD").stdout.trim() };
}

const SKELETON = `# 记忆索引

> 用途：记下以后会话用得上、又没法从原始记录便宜重得的东西。
> 规则（平时顺手更新也守）：本文件 ≤150 行，细节放主题笔记留链接；规则写怎么知道的（来源/日期/已验证或待验证），被推翻的改掉；在办事项只留没办完的；不写凭证只写位置。

## 在办事项

## 主题笔记
`;

export default function (pi: ExtensionAPI) {
	if (process.env.PI_WORKER === "1") return;
	let pending: { memDir: string; root?: string; compact: boolean; session: string | null } | null = null;
	let memoCompacting = false;
	const sessionOf = (ctx: any): { id: string | null; start: number | null } => {
		let id: string | null = null;
		let start: number | null = null;
		try {
			id = ctx?.sessionManager?.getSessionId?.() ?? null;
		} catch {}
		try {
			const f = ctx?.sessionManager?.getSessionFile?.();
			if (f && existsSync(f)) start = statSync(f).birthtimeMs || statSync(f).ctimeMs;
		} catch {}
		return { id, start };
	};

	pi.registerCommand("memo", {
		description:
			"整理本目录的记忆文件夹（memory/MEMORY.md）；--compact 整理完自动压缩；--vcc 先配好 pi-vcc 回查。只在启用的目录生效",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts[0] === "init") {
				const memDir = join(ctx.cwd, "memory");
				const msgs: string[] = [];
				if (existsSync(join(memDir, INDEX))) msgs.push(`已存在 ${join(memDir, INDEX)}（不覆盖）`);
				else {
					mkdirSync(memDir, { recursive: true });
					writeFileSync(join(memDir, INDEX), SKELETON);
					msgs.push(`已建 ${join(memDir, INDEX)}`);
				}
				if (parts.includes("--vcc")) {
					// ensureVcc 会顺带补记忆指针（root 下已有 memory/MEMORY.md）
					const rep = ensureVcc(ctx.cwd);
					msgs.push(formatVccReport(rep));
					return ctx.ui.notify(msgs.join("\n"), rep.installed === "failed" || rep.config === "failed" ? "warning" : "info");
				}
				const agents = join(ctx.cwd, "AGENTS.md");
				const text = existsSync(agents) ? readFileSync(agents, "utf8") : "";
				if (text.includes("memory/MEMORY.md")) msgs.push("AGENTS.md 已有记忆指针");
				else {
					writeFileSync(agents, insertAnchors(text, [MEMORY_ANCHOR]));
					msgs.push(text ? "已在 AGENTS.md 补记忆指针" : "已新建 AGENTS.md 并写入记忆指针");
				}
				return ctx.ui.notify(msgs.join("\n"), "info");
			}
			const t = findTarget(ctx.cwd);
			if (!t) {
				return ctx.ui.notify("本目录没有启用记忆（找不到 memory/MEMORY.md）。需要的话先 /memo init", "warning");
			}
			if (!ctx.isIdle()) return ctx.ui.notify("会话正在运行，等这一轮结束再 /memo", "warning");
			const { compact, vcc, focus } = parseMemoArgs(args);
			if (vcc || vccConfigured(ctx.cwd, t.root)) {
				const rep = ensureVcc(t.root);
				const bad = rep.installed === "failed" || rep.config === "failed";
				ctx.ui.notify(formatVccReport(rep), bad ? "warning" : "info");
			}
			const s = sessionOf(ctx);
			pending = { memDir: t.memDir, root: t.root, compact, session: s.id };
			pi.sendUserMessage(buildPrompt(t, focus, compact, sinceInfo(t.memDir, s.id, s.start)));
		},
	});

	pi.on("agent_settled", async (event: any, ctx: ExtensionContext) => {
		if (!pending) return;
		const p = pending;
		pending = null;
		if (event?.aborted) return ctx.ui?.notify?.("记忆整理被中断，未压缩", "warning");
		const r = commitMemory(p.memDir);
		const head = spawnSync("git", ["-C", p.memDir, "rev-parse", "--short", "HEAD"], { encoding: "utf8" });
		writeStamp(p.memDir, Date.now(), p.session, r.kind === "no-repo" || head.status !== 0 ? null : head.stdout.trim());
		const warns = [...lintMemory(p.memDir), ...(p.root ? lintTree(p.root) : [])];
		if (warns.length) ctx.ui?.notify?.(`记忆检查（只提醒）：\n- ${warns.join("\n- ")}`, "warning");
		const prop = pendingProposal(p.memDir);
		if (prop) ctx.ui?.notify?.(`有待你确认的 AGENTS.md 修改提议：${prop}（看过后再改 AGENTS.md，处理完清空或删掉该文件）`, "info");
		if (r.kind === "committed") ctx.ui?.notify?.(`记忆已提交 ${r.sha}`, "info");
		else if (r.kind === "secret")
			ctx.ui?.notify?.(`记忆里疑似有凭证，未提交：${r.lines.join(" | ")}`, "error");
		else if (r.kind === "error") ctx.ui?.notify?.(`记忆提交失败：${r.message}`, "error");
		if (!p.compact) return;
		memoCompacting = true;
		ctx.compact({
			customInstructions:
				"长期记忆已写入记忆目录（见其中 MEMORY.md）。摘要只需保留：尚未完成的事项与下一步、最近几轮的决定和用户最新要求；细节写一句“见 memory/”即可。" +
				(prop ? `有待人确认的 AGENTS.md 修改提议在 ${prop}，摘要里保留这一行。` : ""),
			// 压缩后提议不能沉下去：通知里直接带前 30 行（只通知，不发消息、不触发模型回合）
			onComplete: () => {
				memoCompacting = false;
				let head = "";
				try {
					const cur = pendingProposal(p.memDir);
					if (cur) head = `\n待你确认的 AGENTS.md 修改提议（${cur}）：\n${proposalHead(cur)}`;
				} catch {}
				ctx.ui?.notify?.("记忆已整理并完成压缩" + head, "info");
			},
			onError: (e: any) => {
				memoCompacting = false;
				ctx.ui?.notify?.(`压缩失败：${e?.message ?? e}`, "error");
			},
		});
	});

	// 新会话开始：有未处理的 AGENTS.md 提议就提一句（不能抛）
	pi.on("session_start", async (_event: any, ctx: ExtensionContext) => {
		try {
			const cwd = (ctx as any)?.cwd;
			if (typeof cwd !== "string") return;
			const t = findTarget(cwd);
			if (!t) return;
			const prop = pendingProposal(t.memDir);
			if (prop) ctx.ui?.notify?.(`上次 /memo 留了 AGENTS.md 修改提议待你确认：${prop}`, "info");
		} catch {}
	});

	// 不是 /memo 发起的压缩：有没整理的改动就提醒（不拦——阈值/溢出压缩必须照常进行）
	pi.on("session_before_compact", async (event: any, ctx: ExtensionContext) => {
		if (memoCompacting) return;
		const t = findTarget(ctx.cwd);
		if (!t) return;
		const s = sessionOf(ctx);
		const si = sinceInfo(t.memDir, s.id, s.start);
		const runs = si.from === "none" ? [] : changedRuns(t.root, si.at);
		if (si.from !== "none" && !runs.length) return;
		const why = si.from === "none" ? "本目录还没整理过记忆" : `上次整理后 runs/ 有改动：${runs.join("、")}`;
		ctx.ui?.notify?.(`压缩前没有 /memo（${event?.reason ?? "?"}）：${why}。下次可先 /memo --compact --vcc`, "warning");
	});
}
