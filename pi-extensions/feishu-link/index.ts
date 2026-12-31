/**
 * feishu-link — 把当前 pi 会话接到一个飞书会话（群、与某人的单聊、或自己的单聊）：以用户本人身份收发，
 * 新消息注入会话，回不回由会话自己判断。
 *
 * 本文件只做装配：读进程级环境变量、建共享状态、接各块、注册工具和命令、转出原有导出。PI_WORKER=1 不生效。
 * 各块（说明写在各文件头）：
 *   config.ts 配置与共用名字 · lark.ts lark-cli 调用 · messages.ts 消息整理 · format.ts 注入正文与表头 · modes.ts 处理模式与命令参数
 *   lease.ts 租约读写 · session.ts 共享状态 · people.ts 认人 · binding.ts 查人查群与占用 · lifecycle.ts 接入 / 收尾 / 等待接管
 *   poll.ts 收消息 · react.ts 表情回复（纯函数 reactions.ts）· send.ts 发消息（给模型的发言规则在 guidelines.ts） · inject.ts 注入与重发 · commands.ts 命令与状态
 *   events.ts 云文档与对象事件接线（纯函数与订阅进程 docs.ts / objects.ts）
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";
import { deliveryTimeoutMs } from "../../lib/delivery.ts";
import { createBinding } from "./binding.ts";
import { registerCommands } from "./commands.ts";
import { createLinkEvents } from "./events.ts";
import { createInjector } from "./inject.ts";
import { larkRunner } from "./lark.ts";
import { leaseStore, type Lease } from "./lease.ts";
import { createLifecycle, type Lifecycle } from "./lifecycle.ts";
import { createPeople } from "./people.ts";
import { createPoller, type Poller } from "./poll.ts";
import { createReactionWatch } from "./react.ts";
import { registerSendTool } from "./send.ts";
import { createSession } from "./session.ts";

export * from "./docs.ts";
export * from "./objects.ts";
export * from "./reactions.ts";
export { CONFIG_REL, loadConfig, type FeishuConfig } from "./config.ts";
export { OTHER_MARK, findRecalls, formatInbound, formatRecall, gapNote, label, truncationNote, type Gap } from "./format.ts";
export { type InjectedRef, type Lease, type ThreadInfo } from "./lease.ts";
export { peerFromMembers } from "./binding.ts";
export { TAKEOVER_LIMIT_MS } from "./lifecycle.ts";
export { THREAD_EMBED_CAP, addMember, extractMessages, hasMore, linkMentions, normMsg, parseTime, planThreadFetch, selectNew, type Kind, type Members, type Msg } from "./messages.ts";
export { DEFAULT_MODE, MODES, MODE_DESC, MODE_LABEL, SELF_NOTE, effectiveMode, hasModeFlag, isMode, modeKindError, modeName, modeNote, modeStatus, parseLinkArgs, statusText, type LinkMode } from "./modes.ts";
export { isWake, nextPollInterval, pollDelay, pollTier } from "./poll.ts";
export { explicitNotSent, feishuIdempotencyKey, findReconciledMessage, messageBodyKey, type SendOutcome } from "./send.ts";

// 下面三项环境变量在本模块加载时取一次
const LARK = process.env.PI_FEISHU_LARK_CLI || "lark-cli";
/** 租约目录只认环境变量：它是跨目录的「一个群只归一个会话」的判定处，不能随工作目录变 */
const DIR = process.env.PI_FEISHU_LINK_DIR || join(homedir(), ".pi/agent/feishu-links");
const DELIVERY_TIMEOUT_MS = deliveryTimeoutMs("PI_FEISHU_DELIVERY_TIMEOUT_MS");

export const run = larkRunner(LARK);
const store = leaseStore(DIR);
export const readLease = store.readLease;
export const releaseLease = store.releaseLease;

export const testHooks: {
	pollOnce?: () => Promise<void>;
	/** 模拟计时器触发：比预定时刻晚 lateMs（走唤醒判定后再轮询） */
	fireTimer?: (lateMs: number) => Promise<void>;
	state?: () => Lease | null;
	/** 自适应轮询的当前状态：间隔、是否快档、下次拉取的预定时刻 */
	poll?: () => { intervalMs: number; fast: boolean; due: number; tier: string };
	resolveDocs?: () => Promise<void>;
	/** 恢复后补查单聊人名（chatName = chatId 的旧绑定）的进行中任务 */
	nameBackfill?: () => Promise<void>;
	/** 恢复竞态：手动推进一次接管重试（now 可传假时钟，判 60s 超时用）；返回是否已恢复 */
	takeover?: (now?: number) => Promise<boolean>;
	/** 正在等待接管：等的旧 pid 与开始等待的时刻；没在等返回 null */
	waiting?: () => { pid: number; since: number } | null;
} = {};

export default function (pi: ExtensionAPI) {
	if (process.env.PI_WORKER === "1") return;

	const ses = createSession(pi, run, LARK, store);
	const people = createPeople(ses);
	const inj = createInjector(ses, people, DELIVERY_TIMEOUT_MS);
	const events = createLinkEvents(ses, people, inj);
	const reactions = createReactionWatch(ses, people, inj);
	// poll 与 lifecycle 在后面才建：这两处回调只在运行时才会被调用
	let poll: Poller;
	let life: Lifecycle;
	const abandon = (err: string) => life.abandon(err);
	const binding = createBinding(ses, people, () => poll.rescan());
	poll = createPoller({ ses, people, inj, events, reactions, binding, abandon });
	life = createLifecycle({ ses, people, binding, poll, events, inj, reactions });
	registerSendTool({ ses, people, binding, events, reactions, poll, abandon });
	registerCommands({ ses, people, binding, life, poll, events, inj, reactions });

	testHooks.pollOnce = poll.pollOnce;
	testHooks.poll = poll.snapshot;
	testHooks.fireTimer = poll.fireTimer;
	testHooks.state = () => ses.lease;
	testHooks.resolveDocs = () => events.resolveDocs();
	testHooks.nameBackfill = () => binding.nameBackfill();
	testHooks.takeover = (now) => life.takeover(now);
	testHooks.waiting = () => {
		const w = life.waiting();
		return w ? { pid: w.pid, since: w.since } : null;
	};
}
