/**
 * 往会话里注入：送达确认、失败重发（outbox）、事件去重、订阅缺口、撤回跟踪。所有注入都走这里。
 * 注入：pi.sendMessage(customType "feishu-inbound", triggerTurn, deliverAs followUp)——空闲时开一轮，在跑时排到本轮之后。
 *   不做规则过滤：回不回、怎么回交给会话判断（promptGuidelines 写明）。
 * 注入顺序（2026-12 补）：先 pi.sendMessage 注入，只有同 deliveryKey 的 message_end 确认后才把这批计入 seen、推进游标并写租约。首次投递允许排队，未确认何时重投见 lib/delivery.ts。同步抛错或确认前失败 → 这批不记已见，下一轮重试。
 * 第一波改善（2026-12-10，依据《pi 事件注入插件规范 v1》E2/E3/E4/E10/E13，详见 docs/feishu.md）：
 *   - E2：评论 / 画板 / 对象 / 撤回事件统一走 inject()：注入成功后才记 event_id 已见（画板去抖时刻也是）；sendMessage 抛错进 outbox，
 *     下一轮轮询开头重发（正文写「第 N 次重发，原始时间 T」），只成功注入一次；等待中的 event_id 在 inflight 里，重复推送不再收。outbox 在内存里。
 *   - E4：Consumer 就绪后断开、再就绪时记一段缺口，下一次注入（任何类型）的表头写「X 到 Y …订阅断开（断开 X–Y），可能漏了，可用 … 只读补查」，送达后清掉。
 *   - E10：PI_FEISHU_* 可调项挪到工作目录 .feishu-link/config.json（见 loadConfig），环境变量只兜底；lark-cli 路径与租约目录仍只认环境变量。
 *   - E3：消息轮询游标本来就往回看 2 分钟、按消息 id 去重；现在这个重叠窗口可配（overlapSec，默认 120）。
 *   - E13：注入过的消息记进租约 injected；之后轮询 / 话题扫描里看到它 deleted，注入一条撤回事件指向原消息（拿不到用户身份的撤回事件，见 noteRecalls）。
 */
import { Delivery } from "../../lib/delivery.ts";
import { INBOUND, cfg } from "./config.ts";
import { findRecalls, formatRecall, gapNote, stamp, type Gap } from "./format.ts";
import type { InjectedRef, Lease } from "./lease.ts";
import type { Msg } from "./messages.ts";
import { effectiveMode, modeNote } from "./modes.ts";
import type { People } from "./people.ts";
import type { Session } from "./session.ts";

/** 待注入的事件：key 用来合并同一对象（如同一块画板）的重发，ids 是成功后才记已见的 event_id */
export type Outgoing = {
	key: string;
	customType: string;
	body: string;
	details: Record<string, unknown>;
	ids: string[];
	firstMs: number;
	tries: number;
	onOk?: () => void;
};
const OUTBOX_MAX = 100;
const GAPS_MAX = 20;
/** 撤回跟踪：已注入消息最多记这么多条（E13） */
const RECALL_KEEP = 500;

export type Injector = ReturnType<typeof createInjector>;

export function createInjector(ses: Session, people: People, deliveryTimeout: number) {
	/** 不限 customType（消息、文档、对象事件共用）；会话关掉也不清：没确认的恢复后接着等，不马上再发 */
	const delivery = new Delivery(ses.pi, { timeoutMs: deliveryTimeout, deliverAs: "followUp", ctx: () => ses.ctx, remember: 2000 });
	const seenEvents = new Set<string>();
	// —— 注入与重试（E2，2026-12-10）——
	/** 注入失败、等下一轮轮询重发的事件（评论 / 画板 / 对象 / 撤回）；成功后才把它们的 event_id 记进 seenEvents */
	const outbox: Outgoing[] = [];
	let injectFails = 0;
	let injectErr = "";
	let outboxDropped = 0;
	/** 已收下、还没注入的 event_id（合并窗口里或 outbox 里）：重复推送不再收 */
	const inflight = new Set<string>();
	// —— 订阅断开（E4，2026-12-10）——
	/** 还没在注入表头里报过的断开时段；成功注入一次后清掉 */
	let gaps: Gap[] = [];

	/** 注入成功的消息进撤回跟踪表（E13）；超过 threadKeepMs 或超出 RECALL_KEEP 的清掉 */
	function trackInjected(cur: Lease, msgs: Msg[]): void {
		const now = Date.now();
		const add: InjectedRef[] = msgs.map((m) => ({
			id: m.id,
			ms: m.ms,
			who: m.senderId && m.senderId === people.selfId ? `${m.senderName}（本人）` : m.senderName,
			text: m.content.replace(/\s+/g, " ").slice(0, 60),
			...(m.rootId ? { rootId: m.rootId } : {}),
		}));
		cur.injected = [...(cur.injected ?? []).filter((r) => now - r.ms <= cfg.threadKeepMs), ...add].slice(-RECALL_KEEP);
	}

	/**
	 * 撤回（E13）：拿不到撤回事件——lark-cli 1.0.100 的 `event list` 里没有 im.message.recalled_v1，列出的 im.message.* 也全是 bot 身份
	 * （2026-12-10 实测；本插件以本人身份接入，消息本身也是轮询来的），所以靠轮询：主时间线、话题扫描（72h，每 5 分钟深扫 30 天）里看到已注入过的消息变成 deleted，就注入一条撤回事件指向原消息。
	 * 送达后才从跟踪表删掉（失败进 outbox 重发；重启后跟踪表在租约里，会再发现一次）。扫描覆盖不到的（超出回看窗口 / 页数上限）发现不了。
	 */
	function noteRecalls(cur: Lease, scanned: Msg[]): void {
		for (const r of findRecalls(scanned, cur.injected)) {
			const key = `recall:${r.id}`;
			if (outbox.some((x) => x.key === key)) continue;
			inject({
				key,
				customType: INBOUND,
				body: formatRecall(r, cur.kind, cur.chatName),
				details: { chatId: cur.chatId, kind: "recall", recalled: r.id, rootId: r.rootId },
				ids: [],
				firstMs: Date.now(),
				tries: 0,
				onOk: () => {
					cur.injected = (cur.injected ?? []).filter((x) => x.id !== r.id);
					if (ses.lease === cur) ses.store.writeLease(cur);
				},
			});
		}
	}

	/** 收下一个事件：已注入（或已判定丢弃）、或正在等注入的都不再收；收下后在 inflight 里，直到注入成功或判定丢弃才记 seenEvents */
	const claim = (id: string) => {
		if (!id) return true;
		if (seenEvents.has(id) || inflight.has(id)) return false;
		inflight.add(id);
		return true;
	};
	/** 注入成功或判定丢弃（不在登记表、本人操作、去抖内）：记已见 */
	const settle = (id: string) => {
		if (!id) return;
		inflight.delete(id);
		seenEvents.add(id);
		if (seenEvents.size > 1000) seenEvents.delete(seenEvents.values().next().value!);
	};

	/**
	 * 往会话里注入一条（所有注入都走这里）：表头带上还没报过的订阅断开时段（E4），成功后才清掉。sendMessage 抛错原样抛出。
	 */
	function deliver(customType: string, body: string, details: Record<string, unknown>, key: string, head: string[] = []): boolean {
		const g = gaps.slice();
		// feishu-inbound 的表头一律带处理模式（消息的表头由 formatInbound 写在第一行；表情 / 撤回在这里补一行）；旧租约未设模式不写
		const mode = ses.lease ? effectiveMode(ses.lease.kind, ses.lease.mode) : undefined;
		const modeHead = customType === INBOUND && mode && !body.includes(modeNote(mode)) ? [`（${modeNote(mode)}）`] : [];
		const delivered = delivery.send(`feishu:${key}`, () => ({
			customType,
			content: [...(g.length ? [gapNote(g)] : []), ...modeHead, ...head, body].join("\n"),
			details: {
				...details,
				...(customType === INBOUND && mode ? { mode } : {}),
				...(g.length ? { gaps: g.map(({ name, from, to }) => ({ name, from, to })) } : {}),
			},
		}));
		if (delivered && g.length) gaps = gaps.filter((x) => !g.includes(x));
		return delivered;
	}

	/** 这个 key（deliver 的 key）是不是发出了、还在等确认（醒来等待时 deliver 不发，这里就是 false） */
	const awaiting = (key: string): boolean => delivery.awaiting(`feishu:${key}`);

	/** 这个 key（deliver 的 key）确认过没有 */
	const confirmed = (key: string): boolean => delivery.confirmed(`feishu:${key}`);

	/**
	 * 事件注入（E2）：注入成功后才记已见（settle）并跑 onOk；sendMessage 抛错 → 进 outbox，下一轮轮询重发，重发正文写明第几次、原始时间。
	 * 返回是否已送达。
	 */
	async function inject(it: Outgoing): Promise<boolean> {
		const head = it.tries ? [`（第 ${it.tries} 次重发：原始时间 ${stamp(it.firstMs)}，之前注入会话失败、没有送达）`] : [];
		const queue = () => {
			if (!outbox.includes(it)) {
				outbox.push(it);
				if (outbox.length > OUTBOX_MAX) {
					const old = outbox.shift()!;
					for (const id of old.ids) inflight.delete(id);
					outboxDropped++;
				}
			}
		};
		try {
			if (!deliver(it.customType, it.body, it.tries ? { ...it.details, retry: it.tries, firstMs: it.firstMs } : it.details, it.key, head)) {
				// 已经发出但宿主尚未确认：保留原 tries，不把忙碌队列误算成失败/重投。
				queue();
				return false;
			}
		} catch (e: any) {
			it.tries++;
			queue();
			injectFails++;
			injectErr = `注入会话失败（下次轮询重试）：${String(e?.message ?? e).slice(0, 200)}`;
			return false;
		}
		const i = outbox.indexOf(it);
		if (i >= 0) outbox.splice(i, 1);
		for (const id of it.ids) settle(id);
		it.onOk?.();
		if (!outbox.length) {
			injectFails = 0;
			injectErr = "";
		}
		return true;
	}

	/** 重发 outbox（每次轮询开头）：按先后顺序，遇到失败就停、留到下一轮 */
	async function flushOutbox(): Promise<void> {
		for (const it of [...outbox]) if (!(await inject(it))) break;
	}

	/** Consumer 从断开到再就绪：记一段缺口，下一次注入写进表头 */
	const onGap = (name: string, hint: string) => (from: number, to: number) => {
		if (!ses.lease) return;
		gaps.push({ name, from, to, hint });
		if (gaps.length > GAPS_MAX) gaps.splice(0, gaps.length - GAPS_MAX);
	};

	function reset(): void {
		outbox.length = 0;
		inflight.clear();
		injectFails = 0;
		injectErr = "";
		gaps = [];
	}

	/** /feishu-status 的几行：醒来等待（只在等的时候）、待重发、未报告的订阅缺口 */
	function statusLines(): string[] {
		const held = delivery.wake.remainingMs();
		return [
			...(held > 0 ? [`刚从休眠醒来：约 ${Math.ceil(held / 1000)} 秒后开始往会话里送（期间照常拉取）`] : []),
			outbox.length || injectErr || outboxDropped
				? `事件注入：待重发 ${outbox.length} 条${injectErr ? `，${injectErr}` : ""}${outboxDropped ? `；超出待重发上限丢弃 ${outboxDropped} 条` : ""}`
				: "事件注入：无待重发",
			gaps.length ? `订阅缺口（下一次注入时报告）：${gaps.map((g) => `${g.name} ${stamp(g.from)}–${stamp(g.to)}`).join("；")}` : "订阅缺口：无未报告的",
		];
	}

	return { wake: delivery.wake, outbox, claim, settle, awaiting, confirmed, deliver, inject, flushOutbox, onGap, trackInjected, noteRecalls, reset, statusLines };
}
