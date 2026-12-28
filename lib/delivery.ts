/**
 * 往会话里发一条扩展消息，并确认它真的进了会话。job-notify、session-mail、feishu-link 共用，只有这一份。
 *
 * 为什么要确认：pi.sendMessage 没有返回值，不抛错只说明宿主收下了；运行中排队的消息会被 Esc 清掉，异步失败也不回报。
 * 看到带同一个 deliveryKey 的 message_end（role=custom）才算送达，调用方这之后才落标记、移信、推进游标。
 *
 * 保证：
 *   - 首次发送不看空闲，由宿主排队。没确认就不重发，除非 ctx.isIdle() 明确为真、且距上次发出已满超时；重发用同一个 key。
 *   - 拿不到 isIdle 一律不重发：分不清还在排队还是丢了，宁可晚，不在长轮次里反复注入。
 *   - sendMessage 同步抛错不算发出：原样抛出，下次 send 马上再发。
 *   - 电脑刚从休眠醒来的一段时间里不发（见 lib/wake-gate.ts）：send 返回未送达、不登记，放行后调用方下一轮扫描补上。
 *     调用方在会话开始时 wake.start()、关闭时 wake.stop()。
 *   - 重发过、确认迟到或来两次：onConfirmed 只跑一次；remember 大于 0 时，之后同 key 的 send 都答已送达、不再发。
 * 不保证：
 *   - 恰好一次，宁可重复不丢。确认后、调用方落盘前进程死掉，重启后会再发一遍；超时后重发，而原来那条其实没丢，也会重复；
 *     remember 为 0 时，重发那次抛错会连上一次发出一起忘掉，上一次的确认随后才到就不认了。会话里可以凭 deliveryKey 认出重复。
 *   - 跨实例：等待与已确认都只在内存里，宿主换会话、/reload 会重建扩展，没落盘的由调用方再发。
 *   - key 起得对不对：同一个 key 就当同一条，内容变了要换 key。
 *
 * 跑在 pi 进程里（Node），不用 Bun 专有接口。
 */
import { WakeWatch } from "./wake-gate.ts";

/** pi 的 ExtensionAPI 里用到的两个。 */
export interface DeliveryHost {
	on(event: "message_end", handler: (event: { message: unknown }) => void): unknown;
	sendMessage(message: DeliveryMessage & { display: boolean }, options: { triggerTurn: boolean; deliverAs: DeliverAs }): void;
}
export type DeliverAs = "steer" | "followUp";
export interface DeliveryMessage {
	customType: string;
	content: string;
	details: Record<string, unknown>;
}

export interface DeliveryOptions {
	/** 未确认时，距上次发出多久才许重发；取自 deliveryTimeoutMs */
	timeoutMs: number;
	deliverAs: DeliverAs;
	/** 此刻的会话 ctx，只用来问空闲 */
	ctx: () => { isIdle?: () => boolean } | null | undefined;
	/** 只认这个 customType 的确认；不给 = 只看 key */
	customType?: string;
	/**
	 * 记住最近多少个确认过的 key，不管是不是正在等的：之后同 key 的 send 不再发，直接答已送达。
	 * 0 = 不记，只认正在等的——key 会重复使用的（job-notify：同名任务重跑）必须是 0，否则第二次就发不出来。
	 */
	remember: number;
}

/** 超时取自环境变量（毫秒）：缺省 10 秒，下限 100 毫秒。 */
export const deliveryTimeoutMs = (env: string): number => Math.max(100, Number(process.env[env]) || 10_000);

export class Delivery {
	/** 醒来等待：会话开始 start()、关闭 stop() */
	readonly wake = new WakeWatch();
	/** 发出了、还没确认的 */
	private readonly waiting = new Map<string, { sentAt: number; onConfirmed: (() => void) | undefined }>();
	private readonly seen = new Set<string>();
	private readonly pi: DeliveryHost;
	private readonly o: DeliveryOptions;

	constructor(pi: DeliveryHost, options: DeliveryOptions) {
		this.pi = pi;
		this.o = options;
		pi.on("message_end", (event) => this.confirm(event));
	}

	/** 这个 key 确认过没有（remember 为 0 时总是 false）。 */
	confirmed(key: string): boolean {
		return this.seen.has(key);
	}

	/** 这个 key 是不是发出了、还在等确认。 */
	awaiting(key: string): boolean {
		return this.waiting.has(key);
	}

	/**
	 * 要送这一条：没发过就发，在等确认就按上面的条件决定重不重发。每轮扫描都可以调，返回是否已确认送达。
	 * build 只在真要发时才调；它或 sendMessage 抛错都原样抛出，当作没发过。
	 * onConfirmed 在确认到达的当场跑，可能就在 send 返回之前。
	 */
	send(key: string, build: () => DeliveryMessage, onConfirmed?: () => void): boolean {
		if (this.seen.has(key)) return true;
		if (this.wake.remainingMs() > 0) return false; // 刚睡醒：不发、不登记
		const last = this.waiting.get(key);
		if (last) {
			const ctx = this.o.ctx();
			if (!ctx?.isIdle || !ctx.isIdle()) return false;
			if (Date.now() - last.sentAt < this.o.timeoutMs) return false;
		}
		// 先登记再发：确认可能在 sendMessage 里就同步到达
		this.waiting.set(key, { sentAt: Date.now(), onConfirmed });
		try {
			const { customType, content, details } = build();
			this.pi.sendMessage({ customType, content, display: true, details: { ...details, deliveryKey: key } }, { triggerTurn: true, deliverAs: this.o.deliverAs });
		} catch (e) {
			this.waiting.delete(key);
			throw e;
		}
		return this.seen.has(key);
	}

	/** 忘掉所有没确认的，之后可以马上再发。换会话时调；确认过的仍记着。 */
	clear(): void {
		this.waiting.clear();
	}

	private confirm(event: { message: unknown } | undefined): void {
		const m = event?.message as { role?: unknown; customType?: unknown; details?: { deliveryKey?: unknown } } | undefined;
		if (m?.role !== "custom") return;
		if (this.o.customType !== undefined && m.customType !== this.o.customType) return;
		const key = m.details?.deliveryKey;
		if (typeof key !== "string") return;
		const sent = this.waiting.get(key);
		this.waiting.delete(key);
		this.seen.add(key);
		if (this.seen.size > this.o.remember) this.seen.delete(this.seen.values().next().value!);
		sent?.onConfirmed?.();
	}
}
