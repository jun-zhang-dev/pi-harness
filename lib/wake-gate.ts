/**
 * 电脑从休眠醒来后，等一会儿再往会话里送扩展消息。job-notify、session-mail、feishu-link 经 lib/delivery.ts 共用，只有这一份。
 *
 * 起因（2026-12-25）：开盖后 18 秒飞书消息就进了会话，那时模型接口还回 403，这一轮直接报错停住，要人手动再敲一句。
 * 合盖期间系统每十几分钟会自己醒 2～45 秒，也不该触发送达——醒来满 60 秒还没再睡才放行。
 *
 * 判法只看墙钟：进程里每 5 秒走一拍，离上一拍超过 30 秒就算睡过，从醒来那一拍起等 60 秒，等待中又睡了重新计。
 * 醒来后扫描 / 轮询可能比那一拍先跑，所以问 held() 时也按上一拍的时刻判。不探测模型接口，不发任何网络请求。
 * 不睡的机器上没有影响，刚启动也不等。环境变量 PI_WAKE_HOLD_SEC 改等的秒数，0 关掉。
 *
 * 跑在 pi 进程里（Node），不用 Bun 专有接口。
 */

/** 状态机本身：不碰时钟、不起计时器，时刻由调用方给。 */
export class WakeGate {
	private readonly gapMs: number;
	private readonly holdMs: number;
	private lastTick: number | null = null;
	private until = 0;

	constructor(options: { gapMs: number; holdMs: number }) {
		this.gapMs = options.gapMs;
		this.holdMs = options.holdMs;
	}

	/** 每拍调一次 */
	tick(nowMs: number): void {
		if (this.slept(nowMs)) this.until = nowMs + this.holdMs;
		this.lastTick = nowMs;
	}

	/** 现在要不要压着不送 */
	held(nowMs: number): boolean {
		return this.remaining(nowMs) > 0;
	}

	/** 还要等多少毫秒；离上一拍超过 gapMs（醒来那一拍还没跑到）按刚醒算 */
	remaining(nowMs: number): number {
		return this.slept(nowMs) ? this.holdMs : Math.max(0, this.until - nowMs);
	}

	private slept(nowMs: number): boolean {
		return this.lastTick !== null && nowMs - this.lastTick > this.gapMs;
	}
}

const TICK_MS = 5000;
const GAP_MS = 30_000;
const HOLD_SEC = 60;

/** PI_WAKE_HOLD_SEC → 毫秒；没设、空串或不是非负数都用缺省的 60 秒 */
export function wakeHoldMs(value: string | undefined): number {
	const n = value?.trim() ? Number(value) : NaN;
	return (Number.isFinite(n) && n >= 0 ? n : HOLD_SEC) * 1000;
}

/** 按墙钟自己走拍的 WakeGate：会话开始 start()，关闭 stop()；没 start 过的从不压着。 */
export class WakeWatch {
	private readonly holdMs = wakeHoldMs(process.env.PI_WAKE_HOLD_SEC);
	private running: { gate: WakeGate; timer: ReturnType<typeof setInterval> } | null = null;

	start(): void {
		if (this.running || !this.holdMs) return;
		const gate = new WakeGate({ gapMs: GAP_MS, holdMs: this.holdMs });
		gate.tick(Date.now());
		const timer = setInterval(() => gate.tick(Date.now()), TICK_MS);
		(timer as { unref?: () => void }).unref?.();
		this.running = { gate, timer };
	}

	stop(): void {
		if (this.running) clearInterval(this.running.timer);
		this.running = null;
	}

	remainingMs(): number {
		return this.running?.gate.remaining(Date.now()) ?? 0;
	}
}
