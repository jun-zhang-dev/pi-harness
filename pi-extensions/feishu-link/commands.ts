/**
 * 会话事件与命令：恢复绑定、/feishu-link、/feishu-unlink、/feishu-status。ses.ctx 只有本文件写。
 * 命令：/feishu-link <oc_xxx | ou_xxx | me | @人名 | 群名或人名> [--mode chat|watch|mention|collab]、/feishu-unlink、/feishu-status（/feishu-link status 同义）。
 */
import type { Binding, Target } from "./binding.ts";
import { CONFIG_REL, ENTRY, TOOL, cfg } from "./config.ts";
import type { LinkEvents } from "./events.ts";
import { label } from "./format.ts";
import type { Injector } from "./inject.ts";
import { TAKEOVER_LIMIT_MS, takeoverMs, type Lifecycle } from "./lifecycle.ts";
import { SELF_NOTE, hasModeFlag, isMode, modeKindError, modeName, modeStatus, parseLinkArgs } from "./modes.ts";
import type { People } from "./people.ts";
import type { Poller } from "./poll.ts";
import type { ReactionWatch } from "./react.ts";
import type { Session } from "./session.ts";

export function registerCommands(d: { ses: Session; people: People; binding: Binding; life: Lifecycle; poll: Poller; events: LinkEvents; inj: Injector; reactions: ReactionWatch }): void {
	const { ses, people, binding, life, poll, events, inj, reactions } = d;

	ses.pi.on("session_start", async (_event, ctx) => {
		ses.ctx = ctx;
		life.cancelWait();
		ses.setTool(false);
		if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
		inj.wake.start();
		let last: any = null;
		for (const e of ctx.sessionManager.getEntries() as any[]) {
			if (e.type === "custom" && e.customType === ENTRY) last = e.data;
		}
		if (!last?.linked) return;
		// mode：条目里有就用，没有（旧条目）就沿用租约上的，都没有就是旧行为
		const t: Target = {
			id: last.chatId,
			name: last.chatName,
			kind: last.kind ?? "group",
			ref: last.chatId,
			...(isMode(last.mode) ? { mode: last.mode } : {}),
			...(typeof last.pendingUser === "string" && last.pendingUser ? { pendingUser: last.pendingUser } : {}),
		};
		const handoffFrom = typeof last.handoffFrom === "string" && last.handoffFrom ? last.handoffFrom : undefined;
		const err = await life.start(t, ctx, handoffFrom);
		const l = label(t.kind, t.name);
		if (err && binding.blockedBy()) {
			// 恢复竞态：占着租约的多半是刚关掉、还在退出的旧进程——等它退出再接管，不放弃也不抢
			life.beginWait(t, ctx, handoffFrom, binding.blockedBy());
			return ses.notify(
				`飞书${l}暂未恢复：${err}；若那是正在退出的旧进程，每 ${takeoverMs() / 1000}s 重试接管、最多等 ${TAKEOVER_LIMIT_MS / 1000}s`,
				"warning",
			);
		}
		if (!err) binding.backfillName();
		ses.notify(
			err
				? `飞书${l}未恢复：${err}`
				: binding.inherited()
					? `已恢复飞书${l}，补拉${handoffFrom ? "交接" : "离线"}期间消息`
					: `已恢复飞书${l}（租约不属于本会话或交接来源，游标从当下开始）`,
			err ? "warning" : "info",
		);
	});

	ses.pi.on("session_shutdown", async () => {
		life.cancelWait();
		inj.wake.stop();
		life.stop("keep");
		ses.setTool(false);
		ses.ctx = null;
	});

	ses.pi.registerCommand("feishu-link", {
		description: "把当前会话接到一个飞书群或单聊（以本人身份）：/feishu-link <oc_xxx | ou_xxx | me | @人名 | 群名或人名> [--mode chat|watch|mention|collab]（缺省 chat）",
		handler: async (args, ctx) => {
			ses.ctx = ctx;
			const usage = "用法：/feishu-link <oc_xxx | ou_xxx | me | @人名 | 群名或人名> [--mode chat|watch|mention|collab]（缺省 chat）";
			if (args.trim() === "status") return showStatus();
			const p = parseLinkArgs(args);
			if ("error" in p) return ses.notify(`${p.error}\n${usage}`, "warning");
			if (!p.target) return ses.notify(usage, "warning");
			const r = await binding.resolveTarget(p.target);
			if (typeof r === "string") return ses.notify(r, "warning");
			const isSelf = r.kind === "self";
			const t: Target = { ...r, ...(isSelf ? {} : { mode: p.mode }) };
			const mkErr = isSelf ? null : modeKindError(t.mode!, t.kind, t.pendingUser);
			if (mkErr) return ses.notify(`${mkErr}\n${usage}`, "warning");
			life.cancelWait(); // 手动接入优先于恢复竞态的等待
			if (ses.lease && ses.lease.chatId !== t.id) await ses.exclusive(async () => life.stop("delete"));
			const err = await life.start(t, ctx);
			if (err) return ses.notify(err, "error");
			ses.pi.appendEntry(ENTRY, { chatId: t.id, chatName: t.name, kind: t.kind, linked: true, ...(t.mode ? { mode: t.mode } : {}), ...(t.pendingUser ? { pendingUser: t.pendingUser } : {}) });
			ses.notify(
				isSelf
					? `已接入飞书${label(t.kind, t.name)}（${t.id}），${SELF_NOTE}${hasModeFlag(args) ? "；绑自己不需要模式，已忽略 --mode" : ""}，${poll.pollPlan()}`
					: t.pendingUser
					? `已绑定「${t.name}」（${t.pendingUser}，还没有单聊），处理模式 ${modeName(t.mode!)}：第一次 ${TOOL} 时建出单聊、之后${poll.pollPlan()}`
					: `已接入飞书${label(t.kind, t.name)}（${t.id}），处理模式 ${modeName(t.mode!)}，${poll.pollPlan()}`,
			);
		},
	});

	ses.pi.registerCommand("feishu-unlink", {
		description: "断开当前会话绑定的飞书群或单聊",
		handler: async (_args, ctx) => {
			ses.ctx = ctx;
			const wait = life.waiting();
			if (!ses.lease && wait) {
				const { t } = wait;
				life.cancelWait();
				ses.pi.appendEntry(ENTRY, { chatId: t.id, chatName: t.name, kind: t.kind, linked: false });
				return ses.notify(`已取消等待接管并断开飞书${label(t.kind, t.name)}`);
			}
			if (!ses.lease) return ses.notify("当前会话没有绑定飞书会话");
			const { chatId, chatName, kind } = ses.lease;
			await ses.exclusive(async () => life.stop("delete"));
			ses.setTool(false);
			ses.pi.appendEntry(ENTRY, { chatId, chatName, kind, linked: false });
			ses.notify(`已断开飞书${label(kind, chatName)}`);
		},
	});

	ses.pi.registerCommand("feishu-status", {
		description: "查看当前会话的飞书绑定状态",
		handler: async (_args, ctx) => {
			ses.ctx = ctx;
			showStatus();
		},
	});

	function showStatus(): void {
		const wait = life.waiting();
		if (!ses.lease && wait)
			return ses.notify(
				`飞书${label(wait.t.kind, wait.t.name)}（${wait.t.id}）等待接管中：另一进程（pid ${wait.pid}）仍占着租约，已等 ${Math.round((Date.now() - wait.since) / 1000)}s（最多 ${TAKEOVER_LIMIT_MS / 1000}s）`,
			);
		if (!ses.lease) return ses.notify("当前会话没有绑定飞书会话");
		ses.notify(
			[
				`${label(ses.lease.kind, ses.lease.chatName)}（${ses.lease.chatId}）`,
				modeStatus(ses.lease.mode, ses.lease.kind),
				...(ses.lease.pendingUser ? [`待建单聊：还没和 ${ses.lease.pendingUser} 单聊过，第一次 ${TOOL} 时建出单聊后开始拉消息（对方先发消息也会在下次轮询时发现）`] : []),
				`游标：${new Date(ses.lease.cursorMs).toLocaleString()}，已见 ${ses.lease.seen.length}，本会话发出 ${ses.lease.sent.length}`,
				`本人 open_id：${people.selfId || "未知（「本人」标注失效）"}`,
				...poll.healthLines(),
				...events.statusLines(ses.lease),
				...inj.statusLines(),
				`撤回跟踪：已注入消息 ${(ses.lease.injected ?? []).length} 条`,
				poll.pollStatus(),
				`配置：${cfg.source || `无 ${CONFIG_REL}（用环境变量 / 默认值）`}；${poll.pollPlan()}，话题扫描间隔 ${cfg.threadScanMs / 1000}s，游标重叠 ${cfg.overlapMs / 1000}s`,
				reactions.statusLine(ses.lease),
				`租约：${ses.store.leasePath(ses.lease.chatId)}`,
			].join("\n"),
		);
	}
}
