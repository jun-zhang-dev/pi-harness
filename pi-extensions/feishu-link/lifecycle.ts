/**
 * 接入与收尾：start / stop / 解除，以及恢复竞态时的等待接管。
 *   - 恢复竞态（2026-12-14 改）：关掉会话后马上 `pi -c` 恢复时旧进程常还没退完（pi 1.9.1 起关 MCP 约拖 2.5s）。以前 session_start
 *     见"租约属于另一个活 pid"就只 notify 一次、永久不恢复。现在当占着租约的是**本会话**（或交接来源会话 handoffFrom）的另一活进程时，
 *     改为等待接管：每 $PI_FEISHU_TAKEOVER_MS（默认 1000ms：旧进程约 2.5s 退完，1s 一次让接管延迟 ≤1s，每次只读一个小文件）重试 acquire，
 *     对方 pid 已死或已写 0 → 照常恢复（同会话沿用游标补拉离线消息，与"已释放才恢复"一致）；对方一直活着 → 不抢，满 TAKEOVER_LIMIT_MS（60s）
 *     停止重试（视为真双开）。开始等待、接管成功、超时各 notify 一次；等待期间关会话 / 手动 /feishu-link / /feishu-unlink 取消等待。
 *     租约被另一个不相干的会话占着不等（那是真冲突，不是恢复竞态）。旧进程 stop() 晚到也不会改回 0：releaseLease 只在租约 pid 仍是它自己时动文件。
 *     先查后写不是原子的：两个会话同一瞬间 link 同一个群可能都成功（人手触发，接受）。
 *   - 换了会话（sessionId 不同）接管同一个群时游标从当下开始，不补拉上一个会话的积压。
 *   - 例外是交接（2026-12 补）：handoff --new 往新会话追加的条目带 handoffFrom=旧会话 id；租约仍记在该旧会话名下且已释放
 *     （pid 0 / 已死 / 本进程）时，新会话沿用旧租约的游标、seen、sent、threads、docs（sessionId 改成新会话），交接期间的消息照常补拉。
 *     handoffFrom 对不上（租约已被别的会话接管过）就按上一条从当下开始。
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Binding, Target } from "./binding.ts";
import { ENTRY, reloadConfig } from "./config.ts";
import type { LinkEvents } from "./events.ts";
import { label } from "./format.ts";
import type { Injector } from "./inject.ts";
import type { People } from "./people.ts";
import type { Poller } from "./poll.ts";
import type { ReactionWatch } from "./react.ts";
import type { Session } from "./session.ts";

/** 恢复竞态：等旧进程退出、接管租约的总时限与重试间隔（见本文件头「恢复竞态」） */
export const TAKEOVER_LIMIT_MS = 60_000;
export const takeoverMs = () => {
	const n = Number(process.env.PI_FEISHU_TAKEOVER_MS);
	return Number.isFinite(n) && n > 0 ? n : 1000;
};

export type Wait = { t: Target; ctx: ExtensionContext; handoffFrom?: string; pid: number; since: number; timer: ReturnType<typeof setTimeout> | null };

export type Lifecycle = ReturnType<typeof createLifecycle>;

export function createLifecycle(d: { ses: Session; people: People; binding: Binding; poll: Poller; events: LinkEvents; inj: Injector; reactions: ReactionWatch }) {
	const { ses, people, binding, poll, events, inj, reactions } = d;
	/** 恢复竞态的等待接管（session_start 恢复时才会有） */
	let wait: Wait | null = null;

	/** 转正时发现单聊被别的会话占着：解除本会话的待建绑定并提醒 */
	function abandon(err: string): void {
		const cur = ses.lease;
		if (!cur) return;
		stop("delete");
		ses.setTool(false);
		ses.pi.appendEntry(ENTRY, { chatId: cur.chatId, chatName: cur.chatName, kind: cur.kind, linked: false });
		ses.notify(`飞书${label(cur.kind, cur.chatName)}绑定已解除：${err}`, "error");
	}

	function stop(release: "keep" | "delete"): void {
		events.stop();
		inj.reset();
		if (ses.lease) ses.store.releaseLease(ses.lease, release);
		ses.lease = null;
		poll.reset();
		reactions.reset();
		ses.setStatus();
	}

	async function start(t: Target, ctx: ExtensionContext, handoffFrom?: string): Promise<string | null> {
		// 可调项：工作目录的 .feishu-link/config.json 优先，环境变量兜底（E10）
		reloadConfig((ctx as any).cwd);
		poll.restartPace();
		const err = binding.acquire(t, ctx.sessionManager.getSessionId(), handoffFrom);
		if (err) return err;
		reactions.arm();
		await people.loadSelf().catch(() => {});
		ses.setTool(true);
		ses.setStatus();
		events.start();
		void poll.pollOnce(); // 立即拉一次：恢复时补拉积压，新接入时建立游标
		return null;
	}

	function cancelWait(): void {
		if (wait?.timer) clearTimeout(wait.timer);
		wait = null;
	}
	function armRetry(): void {
		if (!wait) return;
		if (wait.timer) clearTimeout(wait.timer);
		wait.timer = setTimeout(() => void takeover(), takeoverMs());
		(wait.timer as any).unref?.();
	}
	/** 一次接管尝试（计时器或测试手动推进）：旧进程已退出 / 已释放 → 恢复；仍活着 → 再排一次，满时限停止；别的原因失败 → 停止并提醒 */
	async function takeover(now = Date.now()): Promise<boolean> {
		if (ses.lease) return true;
		const w = wait;
		if (!w) return false;
		if (w.timer) clearTimeout(w.timer);
		w.timer = null;
		const l = label(w.t.kind, w.t.name);
		const err = await start(w.t, w.ctx, w.handoffFrom);
		if (wait !== w) return !err; // 等待期间被取消（关会话 / 手动 link）
		if (!err) {
			wait = null;
			binding.backfillName();
			ses.notify(
				`已恢复飞书${l}：原占用进程（pid ${w.pid}）已退出，${binding.inherited() ? `补拉${w.handoffFrom ? "交接" : "离线"}期间消息` : "租约不属于本会话或交接来源，游标从当下开始"}`,
			);
			return true;
		}
		if (!binding.blockedBy()) {
			wait = null;
			ses.notify(`飞书${l}未恢复：${err}`, "warning");
			return false;
		}
		w.pid = binding.blockedBy();
		if (now - w.since >= TAKEOVER_LIMIT_MS) {
			wait = null;
			ses.notify(
				`飞书${l}未恢复：等了 ${TAKEOVER_LIMIT_MS / 1000}s，另一进程（pid ${w.pid}）仍占着租约，视为本会话被两个进程同时打开，不再重试（由 pid ${w.pid} 收发；要接到本进程请先关掉那边再 /feishu-link）`,
				"warning",
			);
			return false;
		}
		armRetry();
		return false;
	}

	/** 开始等占着租约的旧进程退出 */
	function beginWait(t: Target, ctx: ExtensionContext, handoffFrom: string | undefined, pid: number): void {
		wait = { t, ctx, handoffFrom, pid, since: Date.now(), timer: null };
		armRetry();
	}

	return { start, stop, abandon, takeover, cancelWait, beginWait, waiting: () => wait };
}
