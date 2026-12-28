/**
 * 租约（一个飞书会话同时只归一个活着的会话）的数据形状与读写。
 * 绑定与租约：
 *   - 会话里 appendEntry("feishu-link", {chatId, chatName, linked})，resume 时恢复并从游标补拉离线期间的消息。
 *   - 租约文件 $PI_FEISHU_LINK_DIR（默认 ~/.pi/agent/feishu-links）/<chat_id>.json：{sessionId, pid, startTime, cursorMs, seen, sent}；pid 与启动时间共同构成进程身份。
 *     一个群同时只归一个活着的会话；pid 已死视为空闲。会话结束写 pid=0、保留游标；/feishu-unlink 删除文件。
 *     同一会话 id 被两个 pi 进程打开时也一样（2026-12-07 补）：租约 pid 是另一个活进程就拒绝接入、不轮询、不改租约；
 *     只有本进程（reload）或已释放（pid 0 / 已死）才恢复。
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processState, type ProcessState } from "../proc-identity/index.ts";
import type { SeenState } from "./reactions.ts";
import type { DocRef } from "./docs.ts";
import type { ObjRef } from "./objects.ts";
import type { Kind } from "./messages.ts";
import type { LinkMode } from "./modes.ts";

export type ThreadInfo = { rootId: string; lastMs: number };

export type Lease = {
	chatId: string;
	chatName: string;
	/** 旧租约没有此字段 → group */
	kind?: Kind;
	sessionId: string;
	/** 处理模式；旧租约没有 → 旧行为 */
	mode?: LinkMode;
	/**
	 * 与没聊过天的人绑定（按 ou_ 绑定、还没有单聊 chat_id）：此时 chatId 暂为该 open_id、租约文件是 <ou_xxx>.json、不拉消息；
	 * 第一次 feishu_send（--user-id）建出单聊、或轮询时查到对方已有单聊后，改成真正的 oc_ chat_id 并开始拉消息。
	 */
	pendingUser?: string;
	pid: number;
	/** 进程启动时间（epoch ms）；旧租约没有时退回 kill(pid,0)。 */
	startTime?: number;
	cursorMs: number;
	seen: string[];
	sent: string[];
	/** 新接入尚未做基线：第一次拉取只记 seen、不注入（否则接入前同一分钟的消息会被当成新消息） */
	baseline?: boolean;
	/** 见过的话题：thread_id → 根消息与最近回复时间（补拉超过嵌入上限或根已滑出窗口的话题） */
	threads?: Record<string, ThreadInfo>;
	/** 本会话里出现过的云文档与画板（评论/画板事件只放行这些） */
	docs?: DocRef[];
	/** 本会话里出现过的任务 / 审批实例 / 妙记（对象事件只放行这些；会议纪要查 docs） */
	objects?: ObjRef[];
	/** 对象事件订阅因配置问题停止：EventKey → 时刻与原因（OBJ_DENIED_RETRY_MS 内不再订阅、不再提醒） */
	objDenied?: Record<string, { ms: number; msg: string }>;
	/** 表情回复候选：本人在飞书里发的（轮询拉到 senderId===本人）+ 本会话 feishu_send 发的；text 是预览用的正文开头 */
	reactCands?: { id: string; ms: number; text?: string }[];
	/** 表情已见状态：message_id → "emoji|operatorId" */
	reactSeen?: SeenState;
	/** message_id → 连续查询失败次数（到 REACTION_FAIL_DROP 剔出候选） */
	reactFails?: Record<string, number>;
	/** 因连续失败被剔出的 message_id（墓碑，防止轮询又把它加回候选；上限 REACTION_CANDS_KEEP） */
	reactDropped?: string[];
	/** 已注入的消息（E13 撤回跟踪）：之后在扫描里看到它 deleted 就注入一条撤回事件；上限 RECALL_KEEP，超过 threadKeepMs 清掉 */
	injected?: InjectedRef[];
};

export type InjectedRef = { id: string; ms: number; who: string; text: string; rootId?: string };

/** 租约目录上的读写；目录由装配处给（只认环境变量，不随工作目录变） */
export function leaseStore(dir: string) {
	function leasePath(chatId: string): string {
		return join(dir, `${chatId}.json`);
	}

	function readLease(chatId: string): Lease | null {
		try {
			return JSON.parse(readFileSync(leasePath(chatId), "utf8"));
		} catch {
			return null;
		}
	}

	function writeLease(l: Lease): void {
		mkdirSync(dir, { recursive: true });
		const p = leasePath(l.chatId);
		writeFileSync(`${p}.tmp`, JSON.stringify(l));
		renameSync(`${p}.tmp`, p);
	}

	/** 关会话释放租约：只在磁盘上的租约 pid 仍是 pid（调用方自己）时写 0 / 删除；已被别的进程接管就不动。返回是否动了。 */
	function releaseLease(l: Lease, release: "keep" | "delete", pid = process.pid): boolean {
		const onDisk = readLease(l.chatId);
		if (onDisk?.pid !== pid) return false;
		if (release === "delete") rmSync(leasePath(l.chatId), { force: true });
		else writeLease({ ...l, pid: 0 });
		return true;
	}

	return { leasePath, readLease, writeLease, releaseLease };
}

export type LeaseStore = ReturnType<typeof leaseStore>;

export function leaseState(l: Pick<Lease, "pid" | "startTime">): ProcessState {
	return processState({ pid: l.pid, startTime: l.startTime }, { fresh: true });
}
