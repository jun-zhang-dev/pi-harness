/**
 * 会话此刻在干什么，只在这里推：session-mail 用它写进名册（roster 的 state 字段）。
 *
 *   working  一轮进行中        blocked  停在弹窗上
 *   done     一轮正常说完      error    一轮以错误结束      idle  刚启动，或被 Esc 打断（/reload 不算重新启动，见 restore）
 *
 * 弹窗盖在上面，不改底下那个状态：全关掉之后露出来的是底下此刻的状态，since 也是它原来的（同一次出错不会因为开过弹窗变成新的一次）。
 * “看过就变空闲”是显示端的事，不在这里。
 */
export const SESSION_STATES = ["working", "blocked", "done", "error", "idle"] as const;
export type SessionStateName = (typeof SESSION_STATES)[number];

export interface SessionState {
	readonly name: SessionStateName;
	/** 进入这个状态的时刻（毫秒） */
	readonly since: number;
	/** 弹窗标题；只在 blocked 且弹窗有标题时有 */
	readonly prompt?: string;
}

/** 状态没变时 current 是同一个对象。扩展用下面的 trackSessionState 接 pi 的事件，不自己订阅。 */
export class SessionStateTracker {
	private under: SessionState;
	private over: SessionState | undefined;
	private prompts = 0;
	private failed = false;
	private readonly now: () => number;

	constructor(now: () => number = Date.now) {
		this.now = now;
		this.under = { name: "idle", since: now() };
	}

	get current(): SessionState {
		return this.over ?? this.under;
	}
	/** 不算弹窗的状态 */
	get base(): SessionState {
		return this.under;
	}

	reset(): void {
		this.under = { name: "idle", since: this.now() };
		this.over = undefined;
		this.prompts = 0;
		this.failed = false;
	}

	/**
	 * /reload 会把扩展整个重新加载，状态从头算；按会话记录接上重载前停在哪：最后一条消息是正常说完的回复 = done，报错 = error，
	 * 其余（被打断、停在工具上、最后是别人的话）= idle。since 取那条消息的时刻。
	 */
	restore(entries: readonly unknown[]): void {
		for (let i = entries.length - 1; i >= 0; i--) {
			const e = entries[i] as { type?: unknown; timestamp?: unknown; message?: { role?: unknown; stopReason?: unknown; timestamp?: unknown } } | null;
			if (e?.type !== "message") continue;
			const { role, stopReason, timestamp } = e.message ?? {};
			const name = role !== "assistant" ? undefined : stopReason === "error" ? "error" : stopReason === "stop" || stopReason === "length" ? "done" : undefined;
			const since = typeof timestamp === "number" ? timestamp : Date.parse(String(e.timestamp));
			if (name && Number.isFinite(since)) this.under = { name, since };
			return;
		}
	}

	/** agent_start。一轮里可以来好几次（自动重试、排队的消息），只有第一次算进入 working。 */
	agentStart(): void {
		this.failed = false;
		if (this.under.name !== "working") this.under = { name: "working", since: this.now() };
	}

	/** agent_end：记下最后一条助手消息是不是出错；可能还会重试，等 settled 才下结论。 */
	agentEnd(messages: readonly unknown[]): void {
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i] as { role?: unknown; stopReason?: unknown } | null;
			if (m?.role !== "assistant") continue;
			this.failed = m.stopReason === "error";
			return;
		}
	}

	/** agent_settled：一轮真的结束。 */
	settled(aborted: boolean): void {
		this.under = { name: aborted ? "idle" : this.failed ? "error" : "done", since: this.now() };
	}

	/** ui_prompt_start。嵌套时标题留最外层的，与 pi 的 ui_prompt_end 报的一致。 */
	promptStart(title?: string): void {
		if (this.prompts++ === 0) this.over = { name: "blocked", since: this.now(), ...(title?.trim() ? { prompt: title.trim() } : {}) };
	}

	/** ui_prompt_end。 */
	promptEnd(): void {
		if (this.prompts > 0 && --this.prompts === 0) this.over = undefined;
	}
}

/** pi 的 ExtensionAPI 里用到的那几个事件；C 是它给处理器的 ctx。 */
export interface SessionEvents<C> {
	on(event: "agent_start", handler: (e: unknown, ctx: C) => void): unknown;
	on(event: "agent_end", handler: (e: { messages: readonly unknown[] }, ctx: C) => void): unknown;
	on(event: "agent_settled", handler: (e: { aborted: boolean }, ctx: C) => void): unknown;
	on(event: "ui_prompt_start", handler: (e: { title?: string }, ctx: C) => void): unknown;
	on(event: "ui_prompt_end", handler: (e: unknown, ctx: C) => void): unknown;
}

/** 订阅 pi 的事件并跟着推；current 换了才叫 changed。 */
export function trackSessionState<C>(pi: SessionEvents<C>, changed: (ctx: C) => void): SessionStateTracker {
	const t = new SessionStateTracker();
	const step = (ctx: C, apply: () => void) => {
		const before = t.current;
		apply();
		if (t.current !== before) changed(ctx);
	};
	pi.on("agent_start", (_e, ctx) => step(ctx, () => t.agentStart()));
	pi.on("agent_end", (e, ctx) => step(ctx, () => t.agentEnd(e.messages)));
	pi.on("agent_settled", (e, ctx) => step(ctx, () => t.settled(e.aborted)));
	pi.on("ui_prompt_start", (e, ctx) => step(ctx, () => t.promptStart(e.title)));
	pi.on("ui_prompt_end", (_e, ctx) => step(ctx, () => t.promptEnd()));
	return t;
}

/** 名册里的 state 字段。没有（旧会话）、形状不对、不认识的状态名都是 undefined，读者按没有处理。 */
export function parseSessionState(v: unknown): SessionState | undefined {
	if (v === null || typeof v !== "object") return undefined;
	const { name, since, prompt } = v as Record<string, unknown>;
	const known = SESSION_STATES.find((s) => s === name);
	if (!known || typeof since !== "number" || !Number.isFinite(since)) return undefined;
	return { name: known, since, ...(known === "blocked" && typeof prompt === "string" && prompt ? { prompt } : {}) };
}
