/**
 * feishu-link 配置：可调项的读取，以及各文件共用的名字（条目类型 / customType / 工具名 / 上限）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const ENTRY = "feishu-link";
export const INBOUND = "feishu-inbound";
export const TOOL = "feishu_send";
export const MAX_IDS = 500;
export const DOC_EVENT = "feishu-doc-event";
export const OBJ_EVENT = "feishu-object-event";

/**
 * 可调项（E10，2026-12-10）：优先读工作目录的 `.feishu-link/config.json`，
 * 其次 PI_FEISHU_* 环境变量，最后默认值。放文件是因为重启后由别的程序拉起 pi 时环境变量带不过去，只靠环境变量会在恢复后悄悄失效。
 * 会话开始（session_start / /feishu-link）时按 ctx.cwd 读一次；改了文件 /reload 生效。lark-cli 路径与租约目录只认环境变量。
 * 消息轮询间隔（2026-12-11 自适应）：文件 poll.minSec / poll.maxSec / poll.fastWindowSec ↔ PI_FEISHU_POLL_MIN_SEC / PI_FEISHU_POLL_MAX_SEC /
 * PI_FEISHU_POLL_FAST_WINDOW_SEC（默认 3 / 60 / 120）。旧的固定间隔 pollSec↔PI_FEISHU_POLL_SEC 设了任一个就把 min 与 max 钉成该值——
 * 有意压过 poll.*（演示 / 排障时用它强制固定）；两者都设时文件 pollSec 优先。threadScanSec↔PI_FEISHU_THREAD_SCAN_SEC（默认 15，0 = 每轮都扫）。
 * 其余文件键 ↔ 环境变量：prefix↔PI_FEISHU_PREFIX、overlapSec↔PI_FEISHU_OVERLAP_SEC、
 * threadLookbackH↔PI_FEISHU_THREAD_LOOKBACK_H、threadKeepD↔PI_FEISHU_THREAD_KEEP_D、deepScanMin↔PI_FEISHU_DEEP_SCAN_MIN、
 * docEvents↔PI_FEISHU_DOC_EVENTS、docCoalesceSec↔PI_FEISHU_DOC_COALESCE_SEC、boardDebounceSec↔PI_FEISHU_BOARD_DEBOUNCE_SEC、
 * boardDeniedRetryH↔PI_FEISHU_BOARD_DENIED_RETRY_H、objEvents↔PI_FEISHU_OBJ_EVENTS、objCoalesceSec↔PI_FEISHU_OBJ_COALESCE_SEC、
 * objRetryH↔PI_FEISHU_OBJ_RETRY_H、reactionEvery↔PI_FEISHU_REACTION_EVERY、reactionMaxAgeH↔PI_FEISHU_REACTION_MAX_AGE_H。
 */
export type FeishuConfig = {
	/** 消息轮询快档间隔（poll.minSec） */
	minPollMs: number;
	/** 空轮询退避的封顶间隔（poll.maxSec）；钉死时 = minPollMs */
	maxPollMs: number;
	/** 收到新消息 / 本会话发出消息后保持快档的时长（poll.fastWindowSec） */
	fastWindowMs: number;
	/** PI_FEISHU_POLL_SEC / 文件 pollSec 设了：min 与 max 钉成该值（旧的固定间隔） */
	pollPinned: boolean;
	/** 话题回看扫描的最小间隔（不跟着快档变快）；0 = 每轮消息轮询都扫（旧行为） */
	threadScanMs: number;
	prefix: string;
	/** 消息轮询游标的重叠窗口（E3）：create_time 只精确到分钟、且消息可能晚到，游标往回看这么多，重叠部分按消息 id（seen）去重 */
	overlapMs: number;
	threadLookbackMs: number;
	/** 话题沉寂多久后才从登记表里清掉；沉寂话题靠深扫（窗口同此值）发现复活 */
	threadKeepMs: number;
	/** 每隔多久做一次深扫：根消息回看 threadKeepMs，并补拉所有登记中、根不在扫描里的话题 */
	deepScanMs: number;
	docEvents: boolean;
	coalesceMs: number;
	boardDebounceMs: number;
	boardDeniedRetryMs: number;
	/** 任务 / 审批 / 妙记 / 会议纪要事件（2026-12-08） */
	objEvents: boolean;
	objCoalesceMs: number;
	/** 后台没开事件 / 缺 scope / 无权限而停止的对象事件，多久后再试（记在租约里，reload / 重开不重复提醒） */
	objDeniedRetryMs: number;
	/** 表情回复（2026-12-09）：每这么多次成功轮询查一次 batch_query；0 = 关闭 */
	reactionEvery: number;
	reactionMaxAgeMs: number;
	/** 读到的配置文件路径（没有则空） */
	source: string;
};

export const CONFIG_REL = join(".feishu-link", "config.json");

/** 纯函数（读文件 + 环境变量）：目录配置优先，环境变量兜底，再兜底默认值。 */
export function loadConfig(cwd?: string, env: Record<string, string | undefined> = process.env): FeishuConfig {
	let file: Record<string, unknown> = {};
	let source = "";
	if (cwd) {
		const p = join(cwd, CONFIG_REL);
		try {
			const j = JSON.parse(readFileSync(p, "utf8"));
			if (j && typeof j === "object") {
				file = j;
				source = p;
			}
		} catch {}
	}
	const posIn = (src: Record<string, unknown>, key: string, envKey: string, d: number): number => {
		const f = Number(src[key]);
		if (src[key] !== undefined && Number.isFinite(f) && f > 0) return f;
		const e = Number(env[envKey]);
		return Number.isFinite(e) && e > 0 ? e : d;
	};
	const pos = (key: string, envKey: string, d: number): number => posIn(file, key, envKey, d);
	const poll: Record<string, unknown> = file.poll && typeof file.poll === "object" ? (file.poll as Record<string, unknown>) : {};
	/** 旧的固定间隔：文件 pollSec > 环境变量 PI_FEISHU_POLL_SEC；设了就钉死 min = max */
	const pinSec = posIn(file, "pollSec", "PI_FEISHU_POLL_SEC", 0);
	const minSec = pinSec || posIn(poll, "minSec", "PI_FEISHU_POLL_MIN_SEC", 3);
	const maxSec = pinSec || Math.max(minSec, posIn(poll, "maxSec", "PI_FEISHU_POLL_MAX_SEC", 60));
	/** 允许 0（关闭）的整数项 */
	const nonneg = (key: string, envKey: string, d: number): number => {
		const f = Number(file[key]);
		if (file[key] !== undefined && Number.isFinite(f) && f >= 0) return f;
		const raw = env[envKey];
		const e = Number(raw);
		return raw !== undefined && raw !== "" && Number.isFinite(e) && e >= 0 ? e : d;
	};
	// def：缺省值。缺省开的项 env "0" 关；缺省关的项 env "1" 开（2026-12-11：消息与表情缺省开，文档/对象事件缺省关、按目录打开）
	const bool = (key: string, envKey: string, def = true): boolean => {
		if (typeof file[key] === "boolean") return file[key] as boolean;
		if (file[key] === 0 || file[key] === "0") return false;
		if (file[key] === 1 || file[key] === "1") return true;
		return def ? env[envKey] !== "0" : env[envKey] === "1";
	};
	const coalesceSec = pos("docCoalesceSec", "PI_FEISHU_DOC_COALESCE_SEC", 30);
	return { minPollMs: minSec * 1000, maxPollMs: maxSec * 1000, fastWindowMs: posIn(poll, "fastWindowSec", "PI_FEISHU_POLL_FAST_WINDOW_SEC", 120) * 1000, pollPinned: pinSec > 0, threadScanMs: nonneg("threadScanSec", "PI_FEISHU_THREAD_SCAN_SEC", 15) * 1000, prefix: typeof file.prefix === "string" ? file.prefix : (env.PI_FEISHU_PREFIX ?? ""), overlapMs: pos("overlapSec", "PI_FEISHU_OVERLAP_SEC", 120) * 1000, threadLookbackMs: pos("threadLookbackH", "PI_FEISHU_THREAD_LOOKBACK_H", 72) * 3600_000, threadKeepMs: pos("threadKeepD", "PI_FEISHU_THREAD_KEEP_D", 30) * 86400_000, deepScanMs: pos("deepScanMin", "PI_FEISHU_DEEP_SCAN_MIN", 5) * 60_000, docEvents: bool("docEvents", "PI_FEISHU_DOC_EVENTS", false), coalesceMs: coalesceSec * 1000, boardDebounceMs: pos("boardDebounceSec", "PI_FEISHU_BOARD_DEBOUNCE_SEC", 600) * 1000, boardDeniedRetryMs: pos("boardDeniedRetryH", "PI_FEISHU_BOARD_DENIED_RETRY_H", 24) * 3600_000, objEvents: bool("objEvents", "PI_FEISHU_OBJ_EVENTS", false), objCoalesceMs: pos("objCoalesceSec", "PI_FEISHU_OBJ_COALESCE_SEC", coalesceSec) * 1000, objDeniedRetryMs: pos("objRetryH", "PI_FEISHU_OBJ_RETRY_H", 24) * 3600_000, reactionEvery: nonneg("reactionEvery", "PI_FEISHU_REACTION_EVERY", 2), reactionMaxAgeMs: pos("reactionMaxAgeH", "PI_FEISHU_REACTION_MAX_AGE_H", 72) * 3600_000, source };
}

/** 当前生效的配置：模块加载时按环境变量取，会话开始时按工作目录重读（一个进程只有一个会话） */
export let cfg: FeishuConfig = loadConfig();
/** 会话开始时按工作目录重读；cfg 是实时绑定，各文件看到的都是新值 */
export function reloadConfig(cwd?: string): void {
	cfg = loadConfig(cwd);
}
