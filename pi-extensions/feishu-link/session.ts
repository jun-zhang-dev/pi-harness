/**
 * 各块共用的会话状态：当前租约、当前 ctx，以及只依赖它们的小动作（提示、状态栏、工具开关、发送/轮询互斥锁）。
 * 谁写：lease 由 binding.ts（acquire）置上、lifecycle.ts（stop）清掉，字段由轮询 / 发送 / 表情 / 文档事件更新后各自写盘；ctx 由 commands.ts 写。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TOOL } from "./config.ts";
import type { Run } from "./lark.ts";
import type { Lease, LeaseStore } from "./lease.ts";
import { statusText } from "./modes.ts";

export type Session = ReturnType<typeof createSession>;

export function createSession(pi: ExtensionAPI, run: Run, larkBin: string, store: LeaseStore) {
	let lock: Promise<unknown> = Promise.resolve();
	const ses = {
		pi,
		run,
		/** lark-cli 路径（常驻 event consume 直接 spawn 它） */
		larkBin,
		store,
		lease: null as Lease | null,
		ctx: null as ExtensionContext | null,
		/** 状态栏要不要挂 ⚠；轮询装上后改写 */
		failing: (): boolean => false,
		exclusive<T>(fn: () => Promise<T>): Promise<T> {
			const next = lock.then(fn, fn);
			lock = next.catch(() => {});
			return next;
		},
		notify(msg: string, level: "info" | "warning" | "error" = "info"): void {
			if (ses.ctx?.hasUI) ses.ctx.ui.notify(msg, level);
		},
		setStatus(): void {
			if (ses.ctx?.hasUI) ses.ctx.ui.setStatus("feishu-link", ses.lease ? statusText(ses.lease, ses.failing()) : undefined);
		},
		setTool(on: boolean): void {
			const cur = pi.getActiveTools().filter((t) => t !== TOOL);
			pi.setActiveTools(on ? [...cur, TOOL] : cur);
		},
	};
	return ses;
}
