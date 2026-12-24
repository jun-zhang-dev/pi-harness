/**
 * handoff — `/handoff [--compact] [--vcc] [--new] [侧重文字]`：原地交接。先让会话自己写一份交接单，再（可选）用它当压缩摘要。
 *
 * 起因（2026-12-06）：代码目录长会话“满了怎么续”。pi 默认压缩摘要丢状态，接手后常答不上“现在到哪了”。
 * 依据（回放实验，单会话单检查点，结论有场景边界）：
 *   - 代码目录回放实验：交接单当压缩摘要 + 精简 AGENTS + vcc_recall（K5/K6）0.94，
 *     现状（原摘要 + 完整 AGENTS，K1）0.83；尾巴只留最后一轮（K6）与 K5 同分、更省 token；交接单显著改善状态题。
 *   - 常驻目录回放实验：AGENTS 里“先用 vcc_recall 查”的提示句无准确率增量、检索翻倍
 *     → --vcc 只装 pi-vcc，不往 AGENTS 加 vcc 锚点（ensureVcc 默认）。
 * 做什么：
 *   1. 发一条指令让会话把交接单写到 `<root>/.pi/handoff.md`（root = cwd；路径可配），附侧重文字；
 *   2. 本轮结束（agent_settled）后检查交接单写出来了；要压缩时调 ctx.compact，并在 session_before_compact 里接管
 *      这一次压缩：摘要 = 交接单正文 + 脚注（交接单路径；本目录装了 pi-vcc 时提示可用 vcc_recall 查原文），
 *      保留尾巴 = 最后一条用户消息起（即只留最后一轮）。
 *   - `--vcc`：先按目录准备 pi-vcc（../vcc-setup/vcc.ts 的 ensureVcc，默认不加 vcc 锚点）。
 *   - `--new`：写完交接单后不压缩，开新会话（K3 形状，与 --compact 同给时以 --new 为准）：
 *       a. 把本目录（pi 会话目录 = sessionManager.getSessionDir()，只读其下 *.jsonl、不递归）的会话投影成
 *          `<root>/.pi/history/<会话 id>.txt`（id 取会话头 id，父会话用 getSessionId，都没有用文件名）：每个正文非空的条目写
 *          `=== L<行号> [角色]` + 正文；仍只限本目录（Space 隔离），不碰别的会话目录。
 *          投影规则第 2 版（2026-12-06）：只收正文——message 的 content（文本、工具调用名与参数里的字符串）、
 *          custom_message 的 content、compaction / branch_summary 的 summary；不收 model、provider、usage、toolCallId 等
 *          元数据字段，不收 role=system 的提示快照。thinking 单独成块 `[thinking]`（与同一条的 `[assistant]` 同行号），
 *          能搜到又能和正文区分（thinking 里可能是中途放弃的想法）。工具结果（toolResult 与 bashExecution 的输出）超过 2000 字
 *          保留首 1000 + 尾 1000 字，中间写明省略字数与原文行号。header 角色：toolResult 带工具名 `[toolResult:<名>]`。
 *          第 4 版（同日）：块头带该条目时间 `=== L<行号> [角色] <UTC 时间，到秒>`（条目或 message 的 timestamp；
 *          没有就不写），源会话文件不在了也能按时间排、rg 命中附近就能看到时间；hist build 优先用块头时间。
 *          第 5 版（2026-12-17）：正文里以 `=== L<数字> [` 开头的行（工具输出里读到的别的投影）行首加一个空格，
 *          否则 rg `^=== L` 与 hist 分块会把它当成新块（12-17 父会话投影里查出 3 个假块，其一冒充 [user]）。
 *          第 3 版（同日）：正文去掉 ANSI 转义序列与除 \t \n 外的 C0 控制字符（工具读到二进制文件时会带 NUL；
 *          含 NUL 的投影会被 rg / pi 的 grep 工具当二进制整个跳过，那个会话就搜不到了，实测有百分之一左右的会话是这样）。
 *          第 1 版（K3 回放所用，lib_text.py：拼接条目里全部字符串、toolResult 只留前 2000 字）已替换；.state.json 记版本，
 *          旧版投影下次 --new 时重写。
 *          - 选择：父会话一定投影；其余按修改时间从新到旧，累计源文件字节（含父会话）不超过上限时投影，第一个超出的起全部跳过。
 *            上限 `$PI_HANDOFF_HISTORY_MAX_BYTES`（整数字节），默认 300 MB；跳过的在索引末尾、首条消息与提示里说明。
 *          - 增量：`.pi/history/.state.json` 记每个源文件 {size, mtimeMs, out, …索引元数据}；大小与修改时间都没变且投影还在就不重写
 *            （父会话每次都读一遍以取飞书记录，但没变也不重写）。
 *          - 索引 `.pi/history/INDEX.md`：每个会话一行（开始时间 · id · 块数 · 首条用户消息前 80 字 · 投影相对路径），
 *            按开始时间从新到旧，父会话标“父会话”。
 *          - 拿不到会话目录（方法缺失/抛错）→ 退回只投影父会话、不写索引。
 *          root 是 git 仓库时把 `.pi/history/` 加进 .git/info/exclude；
 *       b. ctx.newSession({ parentSession: 旧会话文件 })，并在新会话 id 已知后写 `$PI_SESSION_FORWARD_DIR`（默认 `~/.pi/agent/session-forward`）下的 `<旧会话 id>.json` 转寄记录；
 *          新会话第一条是 custom 消息（交接单全文 + 父会话投影路径 + 索引路径 +
 *          检索说明：先读索引、跨会话用 `rg … <root>/.pi/history/*.txt`），triggerTurn:false——不自动开跑，等人开口。
 *     依据：代码目录回放实验，K3（新会话 + 交接单 + 精简 AGENTS + 检索旧会话投影）0.98，
 *     首次上下文也最小；这一组主要靠 pi 的 grep 工具检索。
 *     为什么提示用 rg：pi 自带 grep 工具底层就是 ripgrep；系统 BSD grep 对几十 MB 的投影慢、对中文与长行弱。
 *     投影在 .git/info/exclude 里，rg/grep 工具按目录搜会跳过它，所以说明里要求把文件路径（或展开成文件的通配符）直接传进去。
 *     飞书绑定：feishu-link 在 session_start 时从会话条目里找最后一条 `custom/feishu-link` 恢复绑定；pi 的 newSession
 *       先跑 setup 再发新会话的 session_start（agent-session-runtime：createRuntime → setup → rebindSession → bindExtensions
 *       里 emit session_start），所以 setup 把旧会话最后一条 feishu-link 记录追加到新会话即可让它恢复。限制：只在 tui/rpc
 *       模式恢复；追加的记录带 handoffFrom=旧会话 id，feishu-link 据此沿用旧会话的租约游标（改记到新会话名下），
 *       交接期间群里的消息照常补拉；租约已被别的会话接管时才从当下开始；
 *       恢复失败时人要执行 /feishu-link 重新接入。
 *     newSession 只在命令 ctx 上有，所以记住命令 ctx，在 agent_settled 里用它开新会话；开完后只用 withSession 给的新 ctx。
 *   - AGENTS.md 超预算时提醒先瘦身（压缩条目会带着当时完整系统提示的快照），不阻断。
 * 配置 `<root>/.pi/handoff.json`（可选）：{"compact": bool, "vcc": bool, "path": "相对 root，默认 .pi/handoff.md",
 *   "agentsBudgetChars": 默认 40000, "commit": bool 默认 false}；compact/vcc 与命令行参数取并集。
 * 自动提交（2026-12-09；"commit": true 时开，默认关）：交接单每次整份重写，旧版本丢了找不回。开了之后 agent_settled 确认交接单写好、
 *   开新会话或压缩之前调 commitHandoff：在交接单所在的 git 仓库（`git -C <文件所在目录> rev-parse --show-toplevel`，所以 path 指到别的仓库时
 *   就提交到那个仓库）里只提交这一个文件（`git add -f` + `git commit --only`，别的已暂存/未暂存改动不碰），信息
 *   `docs(handoff): <会话名或 id> <UTC 时间>`；没变化不提交；不在仓库里、仓库处于 merge/rebase/cherry-pick/revert 中、提交失败（含钩子）
 *   → 只提示原因、不阻断交接，索引里这个文件恢复原样。不推送。
 *   交接单有提交历史时，压缩摘要尾注与新会话首条消息加一句 git log -p / show 的命令（handoffHistoryHint，2026-12-10），接手的会话知道去哪看旧版本；
 *   不往 AGENTS.md 写锚点——项目 AGENTS.md 常被版本管理，改了会让发布脚本报工作区不干净。commit:true 时当前仓库内的交接单不再加进 .git/info/exclude
 *   （以前加过的那行留着无妨：文件被跟踪后 exclude 对它无效）。
 * 旧会话锚点（2026-12-06）：--new 生成投影后，在 <root>/AGENTS.md 第一个二级标题前补一行 HISTORY_ANCHOR（已含 `.pi/history` 字样就不动；
 *   没有 AGENTS.md 就新建）。原因：检索说明只在新会话首条 custom 消息里，新会话一压缩就只剩摘要，而 vcc_recall 不索引 custom_message
 *   （pi-vcc #77），新会话会忘了旧会话投影在哪；AGENTS.md 每次都加载。
 * 会话体积提醒（2026-12-06；12-17 按实测改档）：agent_settled 时看当前会话文件大小，每跨过一个 $PI_HANDOFF_SIZE_HINT_MB（默认 300）MB
 *   档位提醒一次“建议 /handoff --new”；另在 SIZE_URGENT_MB（450）单独加急提醒一次（同一进程同一会话每档只提醒一次；只提醒不拦）。
 *   依据（12-17 用一个真实长会话实测）：vcc 单次召回 101MB≈0.3s、300MB≈0.8s、500MB≈1.3s、
 *   1GB≈2.3s/内存 3GB；--new 生成投影时 readFileSync 整读会话，node 单串上限约 5.4 亿字符，600MB 实测 ERR_STRING_TOO_LONG → 交接失败。
 *   12-06 旧依据（18MB 68ms 线性外推“几百 MB 起秒级”）偏保守，已被实测替代。
 * 不做：AGENTS.md 只补上面那一行锚点、不改别的（瘦身另做）；不改 trust.json（项目信任由人在 /reload 时确认）；不清理 .pi/history/ 里的旧投影（源会话删了或被上限挤出也不删）；
 *   不接管别的压缩（pi 默认压缩、/memo --compact 照旧）。
 * --hist（2026-12-06；可选、默认关）：`/handoff --new --hist` 或配置 `"hist": true`（与命令行取并集）时，投影之后再调
 *   仓库 bin/hist（`hist build --history <root>/.pi/history`，同步、限时 HIST_BUILD_TIMEOUT_MS，失败只告警不阻断开新会话）给投影建/增量更新
 *   SQLite FTS5 trigram 全文索引 `.pi/history/hist.db`；新会话首条消息加一段 hist_search 用法；AGENTS.md 在旧会话锚点之外补一行 HIST_ANCHOR
 *   （已含 `hist_search` 字样不动）。session_start 时 `<cwd>/.pi/history/hist.db` 存在就注册 hist_search 工具（在 cwd 下调 bin/hist；
 *   每个扩展实例只注册一次）。不带 --new 时 --hist 不起作用，只提示一句。
 *   依据：两个真实语料 47 题的对照，加 hist_search 后 0.92→0.98、0.91→0.96，成本持平；
 *   差异只 3 题（全偏向有工具一组），样本不足以定论 → 做成可选、默认关。bin/hist 与工具参数借自同一实验的 B 组实现
 *   ，用法说明也参照它。
 *   不做：不默认开；不改投影规则（hist build 只读投影，块切分与投影表头一致）；没有 hist.db 的目录不注册工具（不改没开 --hist 的目录的工具面）；
 *   不删 hist.db（关掉 --hist 后旧库仍在，工具照旧注册，要停用就删 .pi/history/hist.db）。
 * PI_WORKER=1 不注册。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { execFile, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureGitExclude, ensureVcc, formatVccReport, hasVccPackage, insertAnchors } from "../vcc-setup/vcc.ts";
import { writeForwardRecord } from "../proc-identity/index.ts";

export const HISTORY_ANCHOR =
	"> 旧会话：本目录过去的会话投影在 `.pi/history/`（`INDEX.md` 每会话一行；每块以 `=== L<行号> [角色] <时间>` 开头）。查旧会话细节用 rg 或 grep 工具，把 `.pi/history/*.txt` 文件路径直接传进去（投影被 git 忽略，只给目录会被跳过），再按行号 read。";

/** 在 root/AGENTS.md 补旧会话锚点；已有 `.pi/history` 字样不动。返回是否写入。 */
export function ensureHistoryAnchor(root: string): boolean {
	const p = join(root, "AGENTS.md");
	const text = existsSync(p) ? readFileSync(p, "utf8") : "";
	if (text.includes(".pi/history")) return false;
	writeFileSync(p, insertAnchors(text, [HISTORY_ANCHOR]));
	return true;
}

export const HIST_ANCHOR =
	"> 旧会话全文检索：`.pi/history/hist.db` 是投影的 SQLite 全文索引，可用 `hist_search` 工具查（默认 AND，`any: true` 为 OR；`show: {session, line}` 看整块），先用 2–3 个具体词定位再看原文。";

/** 在 root/AGENTS.md 补 hist_search 锚点；已有 `hist_search` 字样不动。返回是否写入。 */
export function ensureHistAnchor(root: string): boolean {
	const p = join(root, "AGENTS.md");
	const text = existsSync(p) ? readFileSync(p, "utf8") : "";
	if (text.includes("hist_search")) return false;
	writeFileSync(p, insertAnchors(text, [HIST_ANCHOR]));
	return true;
}

export const HIST_DB = "hist.db";
export const HIST_BUILD_TIMEOUT_MS = 300_000;

/** bin/hist 的位置：解软链后的本扩展所在仓库 bin/hist（同 job-notify 定位 bgjob 的做法），再试 ~/bin/hist；$PI_HIST_BIN 优先。 */
export function histBin(): string {
	const cands = [process.env.PI_HIST_BIN, join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "..", "bin", "hist"), join(homedir(), "bin", "hist")];
	return cands.find((p) => p && existsSync(p)) ?? cands[1]!;
}

/** `hist build --history <dir>`：同步、限时；返回 {ok, out}（out 为 stdout 末行或错误说明）。 */
export function buildHistDb(historyDir: string, timeoutMs = HIST_BUILD_TIMEOUT_MS): { ok: boolean; out: string } {
	try {
		const r = spawnSync(histBin(), ["build", "--history", historyDir], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
		if (r.error) return { ok: false, out: String((r.error as any)?.code === "ETIMEDOUT" ? `超时（${timeoutMs / 1000}s）` : r.error.message) };
		if (r.status !== 0) return { ok: false, out: (r.stderr || r.stdout || `退出码 ${r.status ?? r.signal}`).trim() };
		return { ok: true, out: (r.stdout || "").trim().split("\n").at(-1) ?? "" };
	} catch (e: any) {
		return { ok: false, out: String(e?.message ?? e) };
	}
}

/** 新会话首条消息里的 hist_search 用法。 */
export function histKickoff(dbFile: string): string {
	return [
		"",
		`另有一个检索工具 \`hist_search\`（SQLite FTS5 全文索引 ${dbFile}，覆盖上面全部投影块）：`,
		"- 默认 AND（所有词都出现在同一块），`any: true` 改为 OR；3 字及以上的词按相关度排序，1–2 字的词只做包含匹配、不参与排序；",
		"- 可按 `role`（如 user、assistant、thinking、toolResult:bash）、`session` 过滤，`sort: \"new\"|\"old\"` 按时间排；",
		"- 每条结果给出 会话 id、行号、角色、时间、投影文件与命中片段；看完整一块用 `show: {session, line}` 或 read 投影文件。",
		"建议先用 hist_search 用 2–3 个具体词定位，再看原文。",
	].join("\n");
}

function runHist(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
	return new Promise((res) => {
		execFile(histBin(), args, { cwd, signal, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }, (err, stdout, stderr) => {
			if (err && !stdout) res(`hist 出错：${String(stderr || (err as Error).message).trim()}`);
			else res(String(stdout) + (stderr ? `\n${String(stderr).trim()}` : ""));
		});
	});
}

/** hist_search 工具定义（库固定为 <cwd>/.pi/history/hist.db）。 */
export function histTool() {
	return {
		name: "hist_search",
		label: "hist search",
		description: [
			"在 .pi/history/hist.db（SQLite FTS5 trigram 全文索引，覆盖 .pi/history/*.txt 全部旧会话投影块）里检索本目录的旧会话。",
			"terms：检索词，默认 AND（所有词出现在同一块）；any: true 改为 OR。词按字面匹配（大小写不敏感，引号/括号/*/- 不是语法）。",
			"3 字及以上的词按相关度（bm25）排序；1–2 字的短词只做包含匹配、没有相关度——全是短词时按时间新到旧排。",
			"role 按角色过滤（user、assistant、thinking、toolResult:bash、custom:<类型> 等）；session 限定会话 id；sort: rank（默认）|new|old；limit 默认 20。",
			"每条结果一行：会话 id、L<行号>、[角色]、时间（UTC）、投影文件、命中片段；末行是总数。",
			"看原文：传 show: {session, line} 打印该行号的完整块，或用 read 打开 .pi/history/<会话 id>.txt 按 `=== L<行号>` 找上下文。",
		].join("\n"),
		promptSnippet: "hist_search: full-text search (FTS5, AND by default) over past session projections in .pi/history/; show:{session,line} prints a block",
		parameters: {
			type: "object",
			properties: {
				terms: { type: "array", items: { type: "string" }, description: "检索词；默认 AND" },
				any: { type: "boolean", description: "true 时任一词命中即可（OR）" },
				role: { type: "string", description: "只看该角色的块，如 user、assistant、toolResult:bash" },
				session: { type: "string", description: "只看该会话 id" },
				sort: { type: "string", enum: ["rank", "new", "old"], description: "rank=相关度（默认），new/old=按时间" },
				limit: { type: "number", description: "最多显示条数，默认 20" },
				show: {
					type: "object",
					properties: { session: { type: "string" }, line: { type: "number" } },
					required: ["session", "line"],
					description: "打印某会话某行号的完整块（给了 show 就忽略检索参数）",
				},
			},
		},
		async execute(_toolCallId: string, params: any, signal?: AbortSignal, _onUpdate?: unknown, ctx?: { cwd?: string }) {
			const cwd = ctx?.cwd || process.cwd();
			const db = join(cwd, HISTORY_DIR, HIST_DB);
			let text: string;
			if (!existsSync(db)) text = `hist_search：没有 ${db}（/handoff --new --hist 会建）`;
			else if (params?.show && params.show.session) {
				const line = String(params.show.line ?? "").replace(/^L/i, "");
				text = await runHist(["show", "--db", db, String(params.show.session), `L${line}`], cwd, signal);
			} else {
				const terms: string[] = Array.isArray(params?.terms) ? params.terms.map(String).filter((t: string) => t.trim()) : [];
				if (!terms.length) text = "hist_search：terms 至少给一个词（或用 show 看某块）";
				else {
					const args = ["search", "--db", db];
					if (params.any) args.push("--any");
					if (params.role) args.push("--role", String(params.role));
					if (params.session) args.push("--session", String(params.session));
					if (params.sort) args.push("--sort", String(params.sort));
					if (params.limit !== undefined) args.push("-n", String(Math.max(1, Math.floor(Number(params.limit)) || 20)));
					args.push("--", ...terms);
					text = await runHist(args, cwd, signal);
				}
			}
			return { content: [{ type: "text" as const, text }], details: {} };
		},
	};
}

/** 会话体积提醒档位（MB）：`$PI_HANDOFF_SIZE_HINT_MB` 正整数，缺失或非法用 300。 */
export function sizeHintMb(env: Record<string, string | undefined> = process.env): number {
	const v = env.PI_HANDOFF_SIZE_HINT_MB?.trim();
	return v && /^\d+$/.test(v) && Number(v) > 0 ? Number(v) : 300;
}

/** 加急档（MB）：投影整读会话在约 520MB 处失败（ERR_STRING_TOO_LONG），提前在这里催交接。 */
export const SIZE_URGENT_MB = 450;

/** 体积提醒文案：普通档给实测代价，加急档点明交接会失败。 */
export function sizeHintText(bytes: number, stepMb: number): string {
	const head = `本会话文件已 ${fmtBytes(bytes)}`;
	if (bytes >= SIZE_URGENT_MB * 1024 * 1024)
		return `${head}：接近 /handoff --new 的上限（生成投影要整读会话，约 520 MB 起会失败），请尽快在自然节点 /handoff --new`;
	return `${head}（每 ${stepMb} MB 提醒一次）：vcc_recall 每次重读整个会话，实测 300 MB 约 0.8 秒、500 MB 约 1.3 秒；到自然节点可 /handoff --new 换新会话（旧会话可检索）`;
}

/** 文件大小落在第几档（0 = 未到第一档）。 */
export const sizeTier = (bytes: number, stepMb: number) => Math.floor(bytes / (stepMb * 1024 * 1024));

/** 本扩展发起的压缩所带的 customInstructions；session_before_compact 只认这一串。若被别的扩展抢先处理，它本身也是一句合理的压缩说明。 */
export const HANDOFF_MARKER = "【handoff】本次压缩以 /handoff 刚写好的交接单为摘要；交接单之外的细节不必复述。";
export const DEFAULT_PATH = ".pi/handoff.md";
export const DEFAULT_AGENTS_BUDGET = 40000;

export type HandoffConfig = { compact: boolean; vcc: boolean; hist: boolean; commit: boolean; path: string; agentsBudgetChars: number };

/** 读 `<root>/.pi/handoff.json`；缺失用默认，非法时用默认并返回错误说明。`hist` 在结果顶层也给一份（= cfg.hist）。 */
export function readConfig(root: string): { cfg: HandoffConfig; hist: boolean; error?: string } {
	const cfg: HandoffConfig = { compact: false, vcc: false, hist: false, commit: false, path: DEFAULT_PATH, agentsBudgetChars: DEFAULT_AGENTS_BUDGET };
	const p = join(root, ".pi", "handoff.json");
	if (!existsSync(p)) return { cfg, hist: false };
	let d: any;
	try {
		d = JSON.parse(readFileSync(p, "utf8"));
	} catch (e: any) {
		return { cfg, hist: false, error: `${p} 不是合法 JSON，按默认配置处理（${e?.message ?? e}）` };
	}
	if (!d || typeof d !== "object" || Array.isArray(d)) return { cfg, hist: false, error: `${p} 不是 JSON 对象，按默认配置处理` };
	if (d.compact === true) cfg.compact = true;
	if (d.vcc === true) cfg.vcc = true;
	if (d.hist === true) cfg.hist = true;
	if (d.commit === true) cfg.commit = true;
	if (typeof d.path === "string" && d.path.trim()) cfg.path = d.path.trim();
	if (typeof d.agentsBudgetChars === "number" && Number.isFinite(d.agentsBudgetChars) && d.agentsBudgetChars > 0)
		cfg.agentsBudgetChars = d.agentsBudgetChars;
	return { cfg, hist: cfg.hist };
}

export type CommitResult = { ok: boolean; sha?: string; reason?: string };

/**
 * 在交接单所在的 git 仓库里只提交这一个文件（规则见文件头「自动提交」）。不抛异常、不推送。
 * 没变化 → {ok:true}（不带 sha）；成功 → {ok:true, sha: 短 sha}；其余 → {ok:false, reason}，索引里这个文件恢复原样。
 */
export function commitHandoff(file: string, opts: { label?: string } = {}): CommitResult {
	try {
		const abs = resolve(file);
		if (!existsSync(abs)) return { ok: false, reason: `交接单 ${abs} 不存在` };
		const dir = dirname(abs);
		let cwd = dir; // 找到仓库根后改在根目录下跑，路径都相对根
		const run = (a: string[], input?: string) =>
			spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", input, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" } });
		const git = (...a: string[]) => run(a);
		const errOf = (r: ReturnType<typeof git>) => String(r.error?.message || r.stderr || r.stdout || `退出码 ${r.status ?? r.signal}`).trim();
		const top = git("rev-parse", "--show-toplevel");
		if (top.status !== 0) return { ok: false, reason: `${dir} 不在 git 仓库里` };
		const root = top.stdout.trim();
		cwd = root;
		for (const [p, what] of [
			["MERGE_HEAD", "merge"],
			["rebase-merge", "rebase"],
			["rebase-apply", "rebase/am"],
			["CHERRY_PICK_HEAD", "cherry-pick"],
			["REVERT_HEAD", "revert"],
		] as const) {
			const gp = git("rev-parse", "--git-path", p).stdout.trim();
			if (gp && existsSync(resolve(root, gp))) return { ok: false, reason: `仓库 ${root} 正处于 ${what} 中，未提交交接单` };
		}
		const rel = relative(realpathSync(root), realpathSync(abs));
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) return { ok: false, reason: `${abs} 不在仓库 ${root} 的工作区里` };
		const hasHead = git("rev-parse", "--verify", "-q", "HEAD").status === 0;
		const inHead = hasHead && git("cat-file", "-e", `HEAD:${rel}`).status === 0;
		if (inHead) {
			const d = git("diff", "--quiet", "HEAD", "--", rel);
			if (d.status === 0) return { ok: true };
			if (d.status !== 1) return { ok: false, reason: `比较交接单失败：${errOf(d)}` };
		}
		const prevEntry = git("ls-files", "-s", "--", rel).stdout.trim();
		const add = git("add", "-f", "--", rel);
		if (add.status !== 0) return { ok: false, reason: `git add 失败：${errOf(add)}` };
		const label = (opts.label ?? "").replace(/\s+/g, " ").trim();
		const msg = `docs(handoff): ${label ? label + " " : ""}${new Date().toISOString().slice(0, 19)}Z`;
		const c = git("commit", "-q", "--only", "-m", msg, "--", rel);
		if (c.status !== 0) {
			// 提交没成：把索引里这个文件恢复成 add 之前的样子
			if (prevEntry)
				run(["update-index", "--index-info"], prevEntry + "\n");
			else git("rm", "--cached", "-q", "--", rel);
			return { ok: false, reason: `git commit 失败：${errOf(c)}` };
		}
		const sha = git("rev-parse", "--short", "HEAD").stdout.trim();
		return { ok: true, sha: sha || undefined };
	} catch (e: any) {
		return { ok: false, reason: String(e?.message ?? e) };
	}
}

/** 解析参数：--compact、--vcc、--new、--hist 可在任意位置，其余拼成侧重文字。 */
export function parseArgs(args: string): { compact: boolean; vcc: boolean; newSession: boolean; hist: boolean; focus: string } {
	const parts = (args || "").trim().split(/\s+/).filter(Boolean);
	const flags = new Set(["--compact", "--vcc", "--new", "--hist"]);
	return {
		compact: parts.includes("--compact"),
		vcc: parts.includes("--vcc"),
		newSession: parts.includes("--new"),
		hist: parts.includes("--hist"),
		focus: parts.filter((p) => !flags.has(p)).join(" "),
	};
}

export function buildPrompt(file: string, focus: string, compactAfter: boolean, newAfter = false): string {
	const after = newAfter
		? "写完后会开一个新会话，这份交接单就是新会话的第一条消息（旧会话原文另存成可检索的投影）。"
		: compactAfter
			? "写完后会用这份交接单压缩本会话（它就是压缩后的摘要）。"
			: "";
	return [
		"【交接】" + after +
			`请把交接单写到 ${file}（目录不存在先建；已有旧交接单就整份重写）。`,
		"",
		"目的：让接手的人（或压缩后的本会话、新会话）读完马上接着干。内容由你判断，至少覆盖：",
		"- 每件在办的事：做到哪、卡在哪、等谁、下一步；",
		"- 最近的决定和原因（包括被推翻的旧做法，免得接手者走回头路）；",
		"- 未提交/未发布的改动：先看 `git status`（以及要发布的东西现在的状态），列出来并说明各自的去向；",
		"- 验证与发布要用的命令（可直接复制运行）；",
		"- 容易搞错的地方；",
		"- 不重复 AGENTS.md 里已有的规则；细节不展开，留检索线索（关键词、文件路径、编号、链接）。",
		"- 开头写交接时间：先用 `date` 命令取当前时间，不要凭上下文推测（曾出现写成前一天的情况）。",
		"",
		"写完只回一句（交接单写好了，附路径）。",
		focus ? `本次侧重：${focus}` : "",
	]
		.join("\n")
		.trim();
}

/** 最后一条用户消息条目的 id（尾巴只留最后一轮）。 */
export function lastUserEntryId(entries: any[] | undefined): string | undefined {
	if (!Array.isArray(entries)) return undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e?.type === "message" && e?.message?.role === "user" && typeof e.id === "string") return e.id;
	}
	return undefined;
}

/**
 * 交接单在 git 里有提交历史时，给出查看历史的命令（写进压缩摘要尾注与新会话首条消息，让接手的会话知道去哪看旧版本）；
 * 没有历史（不在仓库、未跟踪、没有提交）→ 空串。2026-12-10：交接单开了 commit 后，agent 要找得到历史。
 */
export function handoffHistoryHint(file: string): string {
	const git = (...a: string[]) => spawnSync("git", ["-C", dirname(file), ...a], { encoding: "utf8", timeout: 10_000 });
	const top = git("rev-parse", "--show-toplevel");
	if (top.status !== 0) return "";
	const root = top.stdout.trim();
	const rel = relative(realpathSafe(root), realpathSafe(file));
	const n = git("rev-list", "--count", "HEAD", "--", rel);
	const count = n.status === 0 ? Number(n.stdout.trim()) : 0;
	if (!count) return "";
	return `交接单有版本历史（${count} 次提交）：旧版本与改动用 \`git -C ${root} log -p -- ${rel}\` 查，某一版用 \`git -C ${root} show <提交>:${rel}\`。`;
}

function realpathSafe(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}

export function buildSummary(handoffText: string, file: string, vcc: boolean, historyHint = ""): string {
	const foot = [`（以上为交接单，原文件：${file}。）`];
	if (historyHint) foot.push(historyHint);
	if (vcc) foot.push("压缩前的细节可用 vcc_recall 查本会话原文。");
	return handoffText.trim() + "\n\n" + foot.join("");
}

/** 投影时不算正文的键（签名、base64、元数据），与 lib_text.py 一致。 */
export const TOOL_RESULT_LIMIT = 2000;
export const TOOL_RESULT_HEAD = 1000;
export const TOOL_RESULT_TAIL = 1000;
/** 投影规则版本；变了旧投影即使源文件没变也重写。 */
export const PROJECTION_VERSION = 5;
export const HISTORY_DIR = ".pi/history";
export const FEISHU_ENTRY = "feishu-link";

function collectStrings(x: unknown, out: string[]): void {
	if (typeof x === "string") out.push(x);
	else if (Array.isArray(x)) for (const v of x) collectStrings(v, out);
	else if (x && typeof x === "object") for (const v of Object.values(x)) collectStrings(v, out);
}

/** content（字符串或 parts 数组）→ 正文与 thinking 两部分。工具调用写成 `→ <名>` + 参数里的字符串；图片写 `[图片]`。 */
export function contentParts(c: unknown): { body: string; thinking: string } {
	if (typeof c === "string") return { body: c, thinking: "" };
	if (!Array.isArray(c)) return { body: "", thinking: "" };
	const body: string[] = [];
	const thinking: string[] = [];
	for (const p of c) {
		if (typeof p === "string") body.push(p);
		else if (p?.type === "text" && typeof p.text === "string") body.push(p.text);
		else if (p?.type === "thinking" && typeof p.thinking === "string") thinking.push(p.thinking);
		else if (p?.type === "toolCall") {
			const args: string[] = [];
			collectStrings(p.arguments, args);
			body.push([`→ ${p.name ?? "?"}`, ...args].join("\n"));
		} else if (p?.type === "image") body.push("[图片]");
	}
	return { body: body.join("\n"), thinking: thinking.join("\n") };
}

/** 条目时间（ISO 字符串或毫秒数）→ UTC `YYYY-MM-DDTHH:MM:SSZ`；认不出返回 undefined。 */
export function isoSec(t: unknown): string | undefined {
	if (typeof t !== "string" && typeof t !== "number") return undefined;
	if (typeof t === "string" && !t.trim()) return undefined;
	const d = new Date(t);
	return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 19) + "Z";
}

/** 超过上限（按码点）保留首尾，中间写明省略字数与原文行号。 */
export function headTail(body: string, line: number): string {
	const cps = Array.from(body);
	if (cps.length <= TOOL_RESULT_LIMIT) return body;
	const omitted = cps.length - TOOL_RESULT_HEAD - TOOL_RESULT_TAIL;
	return `${cps.slice(0, TOOL_RESULT_HEAD).join("")}\n…[中间省略 ${omitted} 字，原文 L${line}]…\n${cps.slice(-TOOL_RESULT_TAIL).join("")}`;
}

const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CTRL = /[\x00-\x08\x0b-\x1f\x7f]/g;
/** 去掉 ANSI 转义与控制字符（保留 \t \n），保证投影是 rg 眼里的文本文件。 */
export function cleanText(s: string): string {
	return s.replace(ANSI, "").replace(CTRL, "");
}

/** 第 5 版：正文里形如块头的行（`=== L<数字> [`，如工具读了另一份投影）行首加一个空格，免得被 rg `^=== L` 和 hist 分块当成新块。 */
export const FAKE_HDR = /^(=== L\d+ \[)/gm;
export function escapeHeaders(s: string): string {
	return s.replace(FAKE_HDR, " $1");
}

/** 一个会话条目 → 投影块（0–2 个：可能先 [thinking] 再正文）。 */
export function entryBlocks(e: any, line: number): { role: string; body: string }[] {
	const out: { role: string; body: string }[] = [];
	const push = (role: string, body: string) => {
		body = escapeHeaders(cleanText(body));
		if (body.trim()) out.push({ role, body });
	};
	if (e?.type === "message") {
		const m = e.message ?? {};
		const role = String(m.role ?? "?");
		if (role === "system") return out;
		if (role === "bashExecution") {
			push("bashExecution", headTail(`$ ${m.command ?? ""}\n${typeof m.output === "string" ? m.output : ""}`, line));
			return out;
		}
		const { body, thinking } = contentParts(m.content);
		push("thinking", thinking);
		if (role === "toolResult") push(`toolResult:${m.toolName ?? "?"}`, headTail(body, line));
		else push(role, body);
		return out;
	}
	if (e?.type === "custom_message") {
		push(`custom:${e.customType}`, contentParts(e.content).body);
		return out;
	}
	if ((e?.type === "compaction" || e?.type === "branch_summary") && typeof e.summary === "string") push(e.type, e.summary);
	return out;
}

/**
 * 会话 JSONL 全文 → 投影文本（规则见文件头「投影规则第 2 版」）。行号从 1 起，对应原文件行；空正文与坏行跳过。
 * 同时取最后一条 feishu-link 记录的 data。count = 投影块数。
 */
export function projectSession(jsonl: string): { text: string; count: number; feishu?: unknown } {
	const lines = jsonl.split("\n");
	const parts: string[] = [];
	let feishu: unknown;
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i].trim()) continue;
		let e: any;
		try {
			e = JSON.parse(lines[i]);
		} catch {
			continue;
		}
		if (!e || typeof e !== "object") continue;
		if (e.type === "custom" && e.customType === FEISHU_ENTRY && "data" in e) feishu = e.data;
		const ts = isoSec(e.timestamp) ?? isoSec(e?.message?.timestamp);
		for (const b of entryBlocks(e, i + 1)) parts.push(`=== L${i + 1} [${b.role}]${ts ? " " + ts : ""}\n${b.body}\n`);
	}
	return { text: parts.join(""), count: parts.length, feishu };
}

const shq = (p: string) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`);

export const INDEX_FILE = "INDEX.md";
export const STATE_FILE = ".state.json";
export const DEFAULT_HISTORY_MAX_BYTES = 300 * 1024 * 1024;
const FIRST_USER_CHARS = 80;

/** 体积上限：`$PI_HANDOFF_HISTORY_MAX_BYTES`（非负整数字节），缺失或非法用默认 300 MB。 */
export function historyMaxBytes(env: Record<string, string | undefined> = process.env): number {
	const v = env.PI_HANDOFF_HISTORY_MAX_BYTES?.trim();
	if (v && /^\d+$/.test(v)) return Number(v);
	return DEFAULT_HISTORY_MAX_BYTES;
}

export const fmtBytes = (n: number) =>
	n >= 1024 * 1024 ? `${+(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${+(n / 1024).toFixed(1)} KB` : `${n} 字节`;

function userText(m: any): string {
	const c = m?.content;
	if (typeof c === "string") return c;
	if (Array.isArray(c)) return c.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join(" ");
	return "";
}

/** 会话头与首条用户消息：id（头里的 id，没有用 fallbackId）、开始时间（头里的 timestamp）、首条用户消息前 80 字（空白压成一个空格）。 */
export function sessionInfo(jsonl: string, fallbackId: string): { id: string; start?: string; firstUser: string } {
	let id: string | undefined;
	let start: string | undefined;
	let firstUser: string | undefined;
	let pos = 0;
	let n = 0;
	while (pos < jsonl.length && firstUser === undefined) {
		let end = jsonl.indexOf("\n", pos);
		if (end < 0) end = jsonl.length;
		const line = jsonl.slice(pos, end);
		pos = end + 1;
		if (!line.trim()) continue;
		n++;
		let e: any;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (n === 1 && e?.type === "session") {
			if (typeof e.id === "string" && e.id) id = e.id;
			if (typeof e.timestamp === "string") start = e.timestamp;
			continue;
		}
		if (e?.type === "message" && e?.message?.role === "user") {
			const t = userText(e.message).replace(/\s+/g, " ").trim();
			if (t) firstUser = Array.from(t).slice(0, FIRST_USER_CHARS).join("");
		}
	}
	return { id: id ?? fallbackId, start, firstUser: firstUser ?? "" };
}

/** 只读文件第一行（被上限跳过的会话只取头，不读全文）。 */
function readHead(file: string): string {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const buf = Buffer.alloc(64 * 1024);
		const n = readSync(fd, buf, 0, buf.length, 0);
		const s = buf.subarray(0, n).toString("utf8");
		const i = s.indexOf("\n");
		return i < 0 ? s : s.slice(0, i);
	} catch {
		return "";
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

type StateRec = { v?: number; size: number; mtimeMs: number; out: string; id: string; start?: string; count: number; firstUser: string };
export type IndexRow = { id: string; start?: string; count: number; firstUser: string; out: string; parent: boolean; src: string };
export type HistoryResult = {
	dir: string;
	indexFile: string;
	parent?: { id: string; out: string; count: number; feishu?: unknown };
	rows: IndexRow[];
	skipped: { id: string; src: string; size: number }[];
	written: string[];
	unchanged: string[];
	failed: { src: string; error: string }[];
	maxBytes: number;
};

const stem = (f: string) => basename(f).replace(/\.jsonl$/, "");

/**
 * 把会话目录（不递归，只认 *.jsonl）里的会话增量投影到 `<root>/.pi/history/`，写 INDEX.md 与 .state.json。
 * 父会话总是投影（也总是读一遍取飞书记录），其余按修改时间从新到旧、累计源文件字节（含父会话）不超过上限时投影，
 * 第一个超出的起全部跳过。源文件大小与修改时间都没变且投影还在 → 不重写。
 */
export function projectHistory(o: {
	root: string;
	sessionDir?: string;
	parentFile?: string;
	parentId?: string;
	maxBytes?: number;
}): HistoryResult {
	const dir = join(o.root, HISTORY_DIR);
	mkdirSync(dir, { recursive: true });
	const maxBytes = o.maxBytes ?? historyMaxBytes();
	const statePath = join(dir, STATE_FILE);
	let state: Record<string, StateRec> = {};
	try {
		const d = JSON.parse(readFileSync(statePath, "utf8"));
		if (d && typeof d === "object" && !Array.isArray(d)) state = d;
	} catch {}
	const next: Record<string, StateRec> = {};
	const res: HistoryResult = { dir, indexFile: join(dir, INDEX_FILE), rows: [], skipped: [], written: [], unchanged: [], failed: [], maxBytes };

	type Cand = { src: string; size: number; mtimeMs: number };
	const stat = (src: string): Cand | undefined => {
		try {
			const s = statSync(src);
			return s.isFile() ? { src, size: s.size, mtimeMs: s.mtimeMs } : undefined;
		} catch {
			return undefined;
		}
	};
	const parentSrc = o.parentFile ? resolve(o.parentFile) : undefined;
	const others: Cand[] = [];
	if (o.sessionDir) {
		for (const name of readdirSync(o.sessionDir)) {
			if (!name.endsWith(".jsonl")) continue;
			const src = resolve(o.sessionDir, name);
			if (src === parentSrc) continue;
			const c = stat(src);
			if (c) others.push(c);
		}
	}
	others.sort((a, b) => b.mtimeMs - a.mtimeMs || a.src.localeCompare(b.src));

	const project = (c: Cand, isParent: boolean) => {
		const prev = state[c.src];
		const fresh = prev && prev.v === PROJECTION_VERSION && prev.size === c.size && prev.mtimeMs === c.mtimeMs && typeof prev.out === "string" && existsSync(join(dir, prev.out));
		if (fresh && !isParent) {
			next[c.src] = prev;
			res.unchanged.push(c.src);
			res.rows.push({ id: prev.id, start: prev.start, count: prev.count, firstUser: prev.firstUser, out: join(dir, prev.out), parent: false, src: c.src });
			return;
		}
		const text = readFileSync(c.src, "utf8");
		const info = sessionInfo(text, stem(c.src));
		const id = (isParent && o.parentId) || info.id;
		const proj = projectSession(text);
		const out = `${id}.txt`;
		if (fresh && prev.out === out) res.unchanged.push(c.src);
		else {
			writeFileSync(join(dir, out), proj.text);
			res.written.push(c.src);
		}
		const rec: StateRec = { v: PROJECTION_VERSION, size: c.size, mtimeMs: c.mtimeMs, out, id, start: info.start, count: proj.count, firstUser: info.firstUser };
		next[c.src] = rec;
		res.rows.push({ id, start: info.start, count: proj.count, firstUser: info.firstUser, out: join(dir, out), parent: isParent, src: c.src });
		if (isParent) res.parent = { id, out: join(dir, out), count: proj.count, feishu: proj.feishu };
	};

	let total = 0;
	if (parentSrc) {
		const c = stat(parentSrc);
		if (c) {
			total += c.size;
			project(c, true); // 父会话失败直接抛给调用方
		}
	}
	let over = false;
	for (const c of others) {
		if (!over && total + c.size <= maxBytes) {
			total += c.size;
			try {
				project(c, false);
			} catch (e: any) {
				res.failed.push({ src: c.src, error: String(e?.message ?? e) });
			}
		} else {
			over = true;
			res.skipped.push({ id: sessionInfo(readHead(c.src), stem(c.src)).id, src: c.src, size: c.size });
		}
	}

	writeFileSync(statePath, JSON.stringify(next, null, 1) + "\n");
	writeFileSync(res.indexFile, buildIndex(o.root, res));
	return res;
}

/** INDEX.md：每个会话一行，按开始时间从新到旧；被上限跳过的列在末尾。 */
export function buildIndex(root: string, r: Pick<HistoryResult, "rows" | "skipped" | "maxBytes">): string {
	const rows = [...r.rows].sort((a, b) => (b.start ?? "").localeCompare(a.start ?? ""));
	const oneLine = (s: string) => s.replace(/\|/g, "\\|") || "（无用户消息）";
	const lines = [
		"# 本目录 pi 会话索引",
		"",
		"本目录 pi 会话的可检索投影（/handoff --new 生成）。每个投影文件里每条以 `=== L<行号> [角色] <时间>` 开头，行号对应源会话文件。",
		"查到的是当时说的话，文件、git、线上的现状要再核对。",
		"",
		"格式：开始时间 · id · 块数 · 首条用户消息前 80 字 · 投影文件（相对本目录根）",
		"",
	];
	for (const x of rows)
		lines.push(
			`- ${x.start ?? "（无开始时间）"} · ${x.id}${x.parent ? "（父会话）" : ""} · ${x.count} 条 · ${oneLine(x.firstUser)} · ${relative(root, x.out)}`,
		);
	if (r.skipped.length) {
		lines.push("", `## 未投影（超出体积上限 ${fmtBytes(r.maxBytes)}）`, "");
		for (const s of r.skipped) lines.push(`- ${s.id} · ${s.src}`);
	}
	return lines.join("\n") + "\n";
}

/** 新会话第一条消息：交接单全文 + 投影位置 + 检索说明（有索引时：先读索引，跨会话用通配符检索）。 */
export function buildKickoff(o: {
	handoffText: string;
	handoffFile: string;
	history?: string;
	count?: number;
	parentFile?: string;
	indexFile?: string;
	root?: string;
	skipped?: number;
	maxBytes?: number;
	/** hist.db 路径：给了就在检索说明后加 hist_search 用法。 */
	histDb?: string;
	/** handoffHistoryHint 的结果：交接单有提交历史时怎么查。 */
	historyHint?: string;
}): string {
	const lines = [
		`【交接】这是接手的新会话。上一个会话留下的交接单如下（原文件：${o.handoffFile}）：`,
		"",
		o.handoffText.trim(),
		"",
		"---",
	];
	if (o.historyHint) lines.push(o.historyHint);
	if (o.history && o.indexFile && o.root) {
		const glob = `${shq(join(o.root, HISTORY_DIR))}/*.txt`;
		lines.push(
			`上一个会话（父会话）的完整对话投影：${o.history}（${o.count ?? 0} 条；每条以 \`=== L<行号> [角色] <时间>\` 开头，行号对应旧会话文件${o.parentFile ? ` ${o.parentFile}` : ""}）。`,
			`本目录全部 pi 会话都投影在 ${join(o.root, HISTORY_DIR)}/，索引：${o.indexFile}。`,
			"交接单没写到的细节去投影里查，不要整份读：",
			`- 先读索引 ${o.indexFile} 定位会话（开始时间、id、首条用户消息、投影文件）；`,
			`- 跨会话检索用 grep 工具（底层 ripgrep）或 bash：\`rg -n -C 3 -e 词1 -e 词2 ${glob}\`（通配符展开成文件，绕过 git 忽略规则；不要只给目录），再用 read 按行号看上下文；`,
			`- 只查父会话：\`rg -n -C 3 -e 词1 -e 词2 ${shq(o.history)}\`；`,
			"- 投影被 git 忽略，必须把文件路径直接传给 rg / grep 工具，只给目录会被跳过；",
			"- 查到的是当时说的话，文件、git、线上的现状要再核对。",
		);
		if (o.skipped)
			lines.push(
				`另有 ${o.skipped} 个较旧会话因超出体积上限（${fmtBytes(o.maxBytes ?? DEFAULT_HISTORY_MAX_BYTES)}，可用 PI_HANDOFF_HISTORY_MAX_BYTES 调）跳过、未投影，列在索引末尾。`,
			);
		if (o.histDb) lines.push(histKickoff(o.histDb));
	} else if (o.history) {
		lines.push(
			`上一个会话的完整对话投影：${o.history}（${o.count ?? 0} 条；每条以 \`=== L<行号> [角色] <时间>\` 开头，行号对应旧会话文件${o.parentFile ? ` ${o.parentFile}` : ""}）。`,
			"交接单没写到的细节去投影里查，不要整份读：",
			`- 用 grep 工具（底层 ripgrep）或 bash：\`rg -n -C 3 -e 词1 -e 词2 ${shq(o.history)}\` 定位，再用 read 按行号看上下文；`,
			"- 投影被 git 忽略，必须把这个文件路径直接传给 rg / grep 工具，只给目录会被跳过；",
			"- 查到的是当时说的话，文件、git、线上的现状要再核对。",
		);
		if (o.histDb) lines.push(histKickoff(o.histDb));
	} else {
		lines.push("（旧会话没有会话文件，未生成对话投影；交接单之外的细节无从检索。）");
	}
	return lines.join("\n");
}

type Snapshot = { exists: boolean; mtimeMs: number; text: string };
function snapshot(file: string): Snapshot {
	try {
		return { exists: true, mtimeMs: statSync(file).mtimeMs, text: readFileSync(file, "utf8") };
	} catch {
		return { exists: false, mtimeMs: 0, text: "" };
	}
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_WORKER === "1") return;
	/** 已发出写交接单指令、等本轮结束。 */
	let pending: { root: string; file: string; compact: boolean; fresh: boolean; hist: boolean; commit?: boolean; cmdCtx: any; before: Snapshot } | null = null;
	/** 本扩展实例是否已注册 hist_search（session_start 可能多次触发）。 */
	let histRegistered = false;
	/** 交接单已就绪、等本扩展发起的那次压缩来取。 */
	let armed: { root: string; file: string; text: string } | null = null;
	/** 本扩展发起的压缩还没有结果（用于只报自己那次的失败）。 */
	let inFlight = false;

	const notify = (ctx: any, msg: string, level: "info" | "warning" | "error" = "info") => ctx?.ui?.notify?.(msg, level);

	pi.registerCommand("handoff", {
		description:
			"原地交接：让会话写交接单（默认 .pi/handoff.md）；--compact 用它当压缩摘要、只留最后一轮；--vcc 先按目录装 pi-vcc；--new 写完开新会话（交接单当首条消息，旧会话投影可 rg 检索）；--new --hist 再给投影建全文索引并启用 hist_search 工具",
		handler: async (args, ctx) => {
			if (typeof ctx.isIdle === "function" && !ctx.isIdle())
				return notify(ctx, "会话正在运行，等这一轮结束再 /handoff", "warning");
			const root = ctx.cwd;
			const { cfg, error } = readConfig(root);
			if (error) notify(ctx, error, "warning");
			const a = parseArgs(args);
			const vcc = a.vcc || cfg.vcc;
			let compact = a.compact || cfg.compact;
			const file = resolve(root, cfg.path);
			const rel = relative(root, file);
			if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
				const ex = cfg.commit ? [] : ensureGitExclude(root, [rel]);
				if (ex.length) notify(ctx, `已把 ${ex.join("、")} 加入本仓库 .git/info/exclude（本地忽略、不提交，免得发布脚本报工作区不干净）`, "info");
			}

			if (vcc) {
				const rep = ensureVcc(root);
				const bad = rep.installed === "failed" || rep.config === "failed";
				notify(ctx, formatVccReport(rep), bad ? "warning" : "info");
			}

			const agentsPath = join(root, "AGENTS.md");
			if (existsSync(agentsPath)) {
				try {
					const n = readFileSync(agentsPath, "utf8").length;
					if (n > cfg.agentsBudgetChars)
						notify(
							ctx,
							`AGENTS.md 有 ${n} 字，超过预算 ${cfg.agentsBudgetChars}；建议先瘦身再交接——压缩后的系统提示快照会带着它`,
							"warning",
						);
				} catch {}
			}

			if (a.newSession) compact = false; // --new 为准：不压缩
			const hist = (a.hist || cfg.hist) && a.newSession;
			if (a.hist && !a.newSession) notify(ctx, "--hist 只在与 --new 同用时起作用（给新会话的旧会话投影建全文索引），本次忽略", "info");

			armed = null;
			pending = { root, file, compact, fresh: a.newSession, hist, commit: cfg.commit, cmdCtx: ctx, before: snapshot(file) };
			pi.sendUserMessage(buildPrompt(file, a.focus, compact, a.newSession));
		},
	});

	/** --new：投影旧会话 → 开新会话（父会话 = 旧文件；setup 带过飞书绑定）→ 新会话首条消息不触发开跑。 */
	async function startFresh(p: { root: string; file: string; hist?: boolean; cmdCtx: any }, handoffText: string, ctx: any) {
		const sm = ctx?.sessionManager ?? p.cmdCtx?.sessionManager;
		const parentFile: string | undefined = sm?.getSessionFile?.() || undefined;
		let history: string | undefined;
		let count = 0;
		let feishu: unknown;
		let multi: HistoryResult | undefined;
		let histDb: string | undefined;
		if (parentFile && existsSync(parentFile)) {
			const parentId = String(sm?.getSessionId?.() || "") || undefined;
			let sessionDir: string | undefined;
			try {
				const d = sm?.getSessionDir?.();
				if (typeof d === "string" && d && statSync(d).isDirectory()) sessionDir = d;
			} catch {
				sessionDir = undefined;
			}
			try {
				if (sessionDir) {
					multi = projectHistory({ root: p.root, sessionDir, parentFile, parentId });
					history = multi.parent?.out;
					count = multi.parent?.count ?? 0;
					feishu = multi.parent?.feishu;
					if (multi.failed.length)
						notify(ctx, `有 ${multi.failed.length} 个旧会话投影失败（${multi.failed.map((f) => `${basename(f.src)}：${f.error}`).join("；")}）`, "warning");
				} else {
					// 拿不到会话目录：退回只投影父会话
					const proj = projectSession(readFileSync(parentFile, "utf8"));
					const id = parentId || basename(parentFile).replace(/\.jsonl$/, "");
					const dir = join(p.root, HISTORY_DIR);
					mkdirSync(dir, { recursive: true });
					history = join(dir, `${id}.txt`);
					writeFileSync(history, proj.text);
					count = proj.count;
					feishu = proj.feishu;
				}
				ensureGitExclude(p.root, [HISTORY_DIR + "/"]);
				try {
					if (ensureHistoryAnchor(p.root)) notify(ctx, `已在 ${join(p.root, "AGENTS.md")} 补旧会话锚点（.pi/history）`, "info");
				} catch (e: any) {
					notify(ctx, `补 AGENTS.md 旧会话锚点失败：${e?.message ?? e}`, "warning");
				}
			} catch (e: any) {
				notify(ctx, `旧会话投影生成失败：${e?.message ?? e}；新会话只带交接单`, "warning");
				history = undefined;
				multi = undefined;
			}
			if (p.hist && history) {
				const dir = join(p.root, HISTORY_DIR);
				const b = buildHistDb(dir);
				if (b.ok) {
					histDb = join(dir, HIST_DB);
					notify(ctx, `已建全文索引 ${histDb}（${b.out}）；新会话可用 hist_search`, "info");
					try {
						if (ensureHistAnchor(p.root)) notify(ctx, `已在 ${join(p.root, "AGENTS.md")} 补 hist_search 锚点`, "info");
					} catch (e: any) {
						notify(ctx, `补 AGENTS.md hist_search 锚点失败：${e?.message ?? e}`, "warning");
					}
				} else notify(ctx, `建全文索引失败（不影响开新会话，仍可用 rg 检索投影）：${b.out}`, "warning");
			}
			if (multi) {
				const sk = multi.skipped.length;
				notify(
					ctx,
					`已投影本目录 ${multi.rows.length} 个会话（重写 ${multi.written.length}、未变 ${multi.unchanged.length}），索引 ${multi.indexFile}` +
						(sk ? `；${sk} 个较旧会话超出体积上限 ${fmtBytes(multi.maxBytes)} 被跳过（PI_HANDOFF_HISTORY_MAX_BYTES 可调）` : ""),
					sk ? "warning" : "info",
				);
			}
		} else {
			for (const e of (sm?.getEntries?.() ?? []) as any[])
				if (e?.type === "custom" && e?.customType === FEISHU_ENTRY) feishu = e.data;
			notify(ctx, "当前会话没有会话文件（内存会话），不生成旧会话投影", "warning");
		}
		const kickoff = buildKickoff({
			handoffText,
			handoffFile: p.file,
			history,
			count,
			parentFile,
			...(multi && history
				? { indexFile: multi.indexFile, root: p.root, skipped: multi.skipped.length, maxBytes: multi.maxBytes }
				: {}),
			histDb,
			historyHint: handoffHistoryHint(p.file),
		});
		const linked = !!(feishu && typeof feishu === "object" && (feishu as any).linked);
		/** 旧会话 id：写进新会话的 feishu-link 条目（handoffFrom），feishu-link 凭它沿用旧租约游标 */
		const fromId = String(sm?.getSessionId?.() || "");
		const newSession = p.cmdCtx?.newSession ?? ctx?.newSession;
		if (typeof newSession !== "function")
			return notify(ctx, `开不了新会话（当前上下文没有 newSession）；交接单在 ${p.file}${history ? `，投影在 ${history}` : ""}`, "error");
		const keep = `交接单仍在 ${p.file}${history ? `，旧会话投影在 ${history}` : ""}`;
		try {
			const res = await newSession.call(p.cmdCtx?.newSession ? p.cmdCtx : ctx, {
				parentSession: parentFile,
				setup: async (nsm: any) => {
					if (feishu !== undefined)
						nsm.appendCustomEntry(
							FEISHU_ENTRY,
							fromId && feishu && typeof feishu === "object" ? { ...(feishu as object), handoffFrom: fromId } : feishu,
						);
				},
				withSession: async (ctx2: any) => {
					// 只用新会话的 ctx2：旧 pi / ctx 此时已失效
					const newId = String(ctx2?.sessionManager?.getSessionId?.() || "");
					const newFile = String(ctx2?.sessionManager?.getSessionFile?.() || "");
					if (fromId && newId && newId !== fromId) {
						try {
							writeForwardRecord({ fromSessionId: fromId, toSessionId: newId, createdAt: new Date().toISOString(), reason: "handoff", ...(parentFile ? { fromFile: parentFile } : {}), ...(newFile ? { toFile: newFile } : {}) });
						} catch (e: any) {
							notify(ctx2, `写会话转寄记录失败：${e?.message ?? e}（旧会话 ${fromId} → 新会话 ${newId}；自动搬运可能不生效）`, "warning");
						}
					}
					await ctx2.sendMessage({ customType: "handoff", content: kickoff, display: true }, { triggerTurn: false });
					ctx2.ui?.notify?.(
						`已开新会话：交接单在第一条消息里${history ? `，旧会话投影 ${history}` : ""}${multi && history ? `，会话索引 ${multi.indexFile}` : ""}` +
							(multi?.skipped.length ? `；${multi.skipped.length} 个较旧会话超出体积上限 ${fmtBytes(multi.maxBytes)} 未投影` : ""),
						"info",
					);
					if (linked)
						ctx2.ui?.notify?.(
							"旧会话绑定过飞书：新会话会尝试恢复飞书绑定；若状态栏没恢复，执行 /feishu-link 重新接入（恢复时沿用旧会话游标，补拉交接期间的消息；手动重新接入则从当下开始）",
							"info",
						);
				},
			});
			if (res?.cancelled) notify(ctx, `开新会话被取消；${keep}`, "warning");
		} catch (e: any) {
			try {
				notify(ctx, `开新会话失败：${e?.message ?? e}（${keep}）`, "error");
			} catch {}
		}
	}

	// --hist 建过库的目录：注册 hist_search（没有库不注册，不改别的目录的工具面）
	pi.on("session_start", async (_event: any, ctx: ExtensionContext) => {
		if (histRegistered || typeof (pi as any).registerTool !== "function") return;
		const cwd = (ctx as any)?.cwd;
		if (typeof cwd !== "string" || !existsSync(join(cwd, HISTORY_DIR, HIST_DB))) return;
		histRegistered = true;
		(pi as any).registerTool(histTool());
	});

	// 会话体积提醒：每个会话文件每档提醒一次
	const hinted = new Map<string, number>();
	const sizeHint = (ctx: any) => {
		try {
			const f = ctx?.sessionManager?.getSessionFile?.();
			if (typeof f !== "string" || !existsSync(f)) return;
			const step = sizeHintMb();
			const size = statSync(f).size;
			const tier = sizeTier(size, step);
			const urgent = size >= SIZE_URGENT_MB * 1024 * 1024;
			const key = urgent ? `${f}#urgent` : f;
			const level = urgent ? 1 : tier;
			if (level < 1 || (hinted.get(key) ?? 0) >= level) return;
			hinted.set(key, level);
			if (urgent) hinted.set(f, Math.max(tier, hinted.get(f) ?? 0));
			notify(ctx, sizeHintText(size, step), "warning");
		} catch {}
	};

	pi.on("agent_settled", async (event: any, ctx: ExtensionContext) => {
		sizeHint(ctx);
		if (!pending) return;
		const p = pending;
		pending = null;
		if (event?.aborted) return notify(ctx, "交接被中断，未压缩", "warning");
		const now = snapshot(p.file);
		if (!now.exists || !now.text.trim())
			return notify(ctx, `交接单 ${p.file} 没写出来或是空的，未压缩`, "warning");
		if (p.before.exists && now.mtimeMs === p.before.mtimeMs && now.text === p.before.text)
			return notify(ctx, `交接单 ${p.file} 本轮没有更新（还是旧的那份），未压缩`, "warning");
		if (p.commit) {
			// 提交失败只提示，不阻断后面的开新会话/压缩
			let label: string | undefined;
			try {
				label = (pi as any).getSessionName?.() || (ctx as any)?.sessionManager?.getSessionId?.() || undefined;
			} catch {}
			const c = commitHandoff(p.file, { label });
			if (!c.ok) notify(ctx, `交接单未提交（不影响交接）：${c.reason}`, "warning");
			else if (c.sha) notify(ctx, `交接单已提交 ${c.sha}（未推送）`, "info");
			else notify(ctx, "交接单与上次提交相同，未新建提交", "info");
		}
		if (p.fresh) return startFresh(p, now.text, ctx);
		if (!p.compact) return notify(ctx, `交接单已写好：${p.file}`, "info");
		armed = { root: p.root, file: p.file, text: now.text };
		inFlight = true;
		ctx.compact({
			customInstructions: HANDOFF_MARKER,
			onComplete: () => {
				inFlight = false;
				notify(ctx, `已用交接单压缩本会话（${p.file}）`, "info");
			},
			onError: (e: any) => {
				if (!inFlight) return;
				inFlight = false;
				armed = null;
				notify(ctx, `交接后压缩失败：${e?.message ?? e}（交接单仍在 ${p.file}）`, "error");
			},
		});
	});

	pi.on("session_before_compact", async (event: any, _ctx: ExtensionContext) => {
		if (!armed || event?.customInstructions !== HANDOFF_MARKER) return undefined;
		const a = armed;
		armed = null;
		const prep = event.preparation ?? {};
		return {
			compaction: {
				summary: buildSummary(a.text, a.file, hasVccPackage(a.root), handoffHistoryHint(a.file)),
				firstKeptEntryId: lastUserEntryId(event.branchEntries) ?? prep.firstKeptEntryId,
				tokensBefore: prep.tokensBefore,
			},
		};
	});

	pi.on("session_compact_failed", async (event: any, ctx: ExtensionContext) => {
		if (!inFlight) return;
		inFlight = false;
		armed = null;
		const why = event?.aborted ? "被取消" : event?.errorMessage || "未知原因";
		notify(ctx, `交接后压缩失败：${why}（交接单仍在原处）`, "error");
	});

	pi.on("session_compact", async (_event: any, _ctx: ExtensionContext) => {
		// 成功通知由 onComplete 发；这里只清 inFlight，免得之后别人的压缩失败被当成本扩展的
		inFlight = false;
	});
}
