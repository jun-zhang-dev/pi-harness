/**
 * 表情回复：候选登记、批量查询、差分后注入（纯函数在 reactions.ts）。本文件的计数与时刻只有自己写。
 * 表情回复（2026-12-09，纯函数在 reactions.ts）：同事对本会话代发的消息点了「OK」，会话完全不知道——轮询只拉新消息，表情落在旧消息上。
 *   业务方常只用表情确认，所以：候选 = 本会话 feishu_send 发出的（发送时刻记时间）+ 轮询拉到的 senderId===本人 的消息，
 *   存租约 reactCands / reactSeen / reactFails（交接沿用）。每 PI_FEISHU_REACTION_EVERY（默认 2，0 关闭）次成功轮询，对其中
 *   PI_FEISHU_REACTION_MAX_AGE_H（默认 72）小时内最近 50 条跑 `im reactions batch_query --as user`（每批 20 条、每条每页 10 个表情按 page_token 续页），
 *   和已见状态比，新增的他人表情合成一条 feishu-inbound 注入（triggerTurn 与群消息一致，表头写明是他人对本人消息的反应、标〔他人〕、只作上下文）。
 *   「OK/👍」类可视为对方确认，但仍按〔他人〕规则处理（promptGuidelines 同步写明）。本人的表情不报；撤掉再点会再报一次。
 *   基线按消息：接入 / 重启后第一次轮询就查，接入前就有、租约里没有已见状态的消息只记不报（不把历史表情灌进会话）；
 *   resume / 交接沿用了已见状态的消息只报相对状态的新增（离线 / 交接期间点的表情会补报），接入后发的消息照常报。
 *   查询失败单独计数、只进 /feishu-status，不提醒、不影响消息轮询；有 id 不存在时整批会失败（99992354 Invalid ids）→ 去掉这些 id 重试；
 *   同一 id 连续失败 3 次（撤回 / 删除 / 无权限）从候选剔掉。名字用轮询里见过的发言人，查不到补拉一次群成员，再不行显示 open_id。
 *   已知限制：只盯 72h 内最近 50 条；最长延迟约 EVERY×轮询间隔；bash 直接发的消息只有被轮询拉到（本人身份）后才进候选。
 */
import { INBOUND, cfg } from "./config.ts";
import { label } from "./format.ts";
import type { Injector } from "./inject.ts";
import { parseJson } from "./lark.ts";
import type { Lease } from "./lease.ts";
import type { Msg } from "./messages.ts";
import type { People } from "./people.ts";
import { REACTION_BATCH, REACTION_PAGE, diffReactions, formatReactions, invalidIds, mergeReactionPages, pickWatchIds, type ReactionAdd } from "./reactions.ts";
import type { Session } from "./session.ts";

const REACTION_MAX = 50;
/** 租约里最多存这么多条候选（本人 / 本会话发出的消息） */
const REACTION_CANDS_KEEP = 200;
/** 同一 message_id 连续查询失败这么多次（撤回 / 删除 / 无权限）就从候选里剔掉 */
const REACTION_FAIL_DROP = 3;
/** 续页上限（每页每条消息 10 个表情） */
const REACTION_MAX_PAGES = 5;

export type ReactionWatch = ReturnType<typeof createReactionWatch>;

export function createReactionWatch(ses: Session, people: People, inj: Injector) {
	/** 本次接入 / 恢复的时刻：此前就有、还没有已见状态的候选消息第一次查询只做基线 */
	let reactStartAt = 0;
	let reactTick = 0;
	let reactQueried = false;
	let reactLastAt = 0;
	let reactWatching = 0;
	let reactFailCount = 0;
	let reactErr = "";

	/** 轮询拉到的本人消息进表情候选（撤回的剔掉）；过期的与超出保留条数的清掉。 */
	function noteReactCands(cur: Lease, msgs: Msg[]): void {
		const cands = new Map((cur.reactCands ?? []).map((c) => [c.id, c]));
		const dropped = new Set(cur.reactDropped ?? []);
		if (people.selfId) {
			for (const m of msgs) {
				if (m.senderId !== people.selfId || dropped.has(m.id)) continue;
				if (m.deleted) cands.delete(m.id);
				else if (!cands.has(m.id)) cands.set(m.id, { id: m.id, ms: m.ms, text: m.content.slice(0, 80) });
			}
		}
		pruneReactCands(cur, [...cands.values()]);
	}

	function pruneReactCands(cur: Lease, cands: NonNullable<Lease["reactCands"]>): void {
		const now = Date.now();
		const keep = cands.filter((c) => now - c.ms <= cfg.reactionMaxAgeMs).sort((a, b) => b.ms - a.ms).slice(0, REACTION_CANDS_KEEP);
		cur.reactCands = keep;
		const ids = new Set(keep.map((c) => c.id));
		for (const k of Object.keys(cur.reactSeen ?? {})) if (!ids.has(k)) delete cur.reactSeen![k];
		for (const k of Object.keys(cur.reactFails ?? {})) if (!ids.has(k)) delete cur.reactFails![k];
	}

	/** 跑一次 batch_query；整个请求因个别 id 不存在而失败时去掉这些 id 重试（它们记入 bad）。 */
	async function queryReactions(queries: { message_id: string; page_token?: string }[], bad: Set<string>): Promise<any> {
		let q = queries;
		for (let attempt = 0; attempt < 3 && q.length; attempt++) {
			const r = await ses.run(
				["im", "reactions", "batch_query", "--as", "user", "--data", JSON.stringify({ queries: q, page_size_per_message: REACTION_PAGE }), "--format", "json"],
				"",
				30_000,
			);
			const resp = parseJson(r.stdout);
			if (r.code === 0 && resp && resp.ok !== false) return resp;
			const msg = `${r.stderr}\n${r.stdout}`;
			const inv = invalidIds(msg).filter((id) => q.some((x) => x.message_id === id));
			if (!inv.length) throw new Error(msg.trim().slice(0, 300) || `rc=${r.code}`);
			for (const id of inv) bad.add(id);
			q = q.filter((x) => !inv.includes(x.message_id));
		}
		return null;
	}

	/**
	 * 表情回复：每 REACTION_EVERY 次成功轮询查一次（接入 / 恢复后第一次轮询就查，建立基线）。
	 * 基线按消息：接入前就有、租约里还没有已见状态的消息只记不报；已有状态的（resume / 交接沿用）和接入后发的消息照常报新增。
	 * 查询失败只计 reactFailCount / reactErr（/feishu-status 可见），不提醒、不影响消息轮询；注入成功后才记已见（至少一次）。
	 */
	async function checkReactions(cur: Lease): Promise<void> {
		if (!(cfg.reactionEvery > 0)) return;
		reactTick++;
		if (reactQueried && reactTick < cfg.reactionEvery) return;
		reactTick = 0;
		reactQueried = true;
		const now = Date.now();
		const cands = cur.reactCands ?? [];
		const ids = pickWatchIds(cands.map((c) => ({ id: c.id, ms: c.ms, mine: true })), now, { maxAgeMs: cfg.reactionMaxAgeMs, max: REACTION_MAX });
		reactWatching = ids.length;
		if (!ids.length) {
			reactLastAt = now;
			return;
		}
		const resps: any[] = [];
		const bad = new Set<string>();
		const errs: string[] = [];
		let chunksOk = 0;
		for (let i = 0; i < ids.length; i += REACTION_BATCH) {
			let q: { message_id: string; page_token?: string }[] = ids.slice(i, i + REACTION_BATCH).map((id) => ({ message_id: id }));
			try {
				for (let page = 0; q.length && page < REACTION_MAX_PAGES; page++) {
					const resp = await queryReactions(q, bad);
					if (!resp) break;
					resps.push(resp);
					const dets: any[] = resp?.data?.success_msg_reaction_details ?? [];
					q = dets
						.filter((d) => d?.has_more === true && typeof d.page_token === "string" && d.page_token)
						.map((d) => ({ message_id: d.message_id, page_token: d.page_token }));
				}
				chunksOk++;
			} catch (e: any) {
				errs.push(String(e?.message ?? e));
			}
		}
		if (ses.lease !== cur) return;
		reactLastAt = Date.now();
		if (errs.length) {
			reactFailCount++;
			reactErr = errs[0].slice(0, 300);
		}
		if (!chunksOk) return;
		const merged = mergeReactionPages(resps);
		for (const id of bad) merged.data.fail_msg_reaction_details.push({ message_id: id, fail_reason: "invalid" });
		// 拆成「基线」与「正常」两部分：接入前就有、还没状态的消息只记不报
		const seen0 = cur.reactSeen ?? {};
		const msOf = new Map(cands.map((c) => [c.id, c.ms]));
		const isBase = (id: string) => !(id in seen0) && (msOf.get(id) ?? 0) < reactStartAt - cfg.overlapMs;
		const part = (base: boolean) => ({
			ok: true,
			data: {
				success_msg_reaction_details: merged.data.success_msg_reaction_details.filter((d: any) => isBase(d.message_id) === base),
				fail_msg_reaction_details: base ? [] : merged.data.fail_msg_reaction_details,
			},
		});
		const b = diffReactions(seen0, part(true), people.selfId || undefined, { baseline: true });
		const d = diffReactions(b.next, part(false), people.selfId || undefined);
		if (d.added.length) {
			const unknown = d.added.some((a) => !people.names.has(a.operatorId));
			if (unknown) {
				await people.ensureMembers(cur.chatId).catch(() => {});
				if (people.membersOf === cur.chatId) for (const [name, oids] of people.members) for (const o of oids) if (!people.names.has(o)) people.names.set(o, name);
			}
			if (ses.lease !== cur) return;
			const text = new Map(cands.map((c) => [c.id, c.text]));
			try {
				if (!(inj.deliver(
					INBOUND,
					formatReactions(d.added, { names: people.names, preview: (id) => text.get(id), selfId: people.selfId || undefined, chat: label(cur.kind, cur.chatName) }),
					{ chatId: cur.chatId, kind: "reaction", reactions: d.added satisfies ReactionAdd[] },
					`reactions:${cur.chatId}:${d.added.map((a) => `${a.messageId}:${a.operatorId}:${a.emoji}`).join(",")}`,
				))) throw new Error("注入会话未确认，下次轮询重试");
			} catch (e: any) {
				// 不记已见：下次查询重报
				reactFailCount++;
				reactErr = `注入会话失败：${String(e?.message ?? e).slice(0, 200)}`;
				return;
			}
		}
		cur.reactSeen = d.next;
		const fails = (cur.reactFails ??= {});
		for (const det of merged.data.success_msg_reaction_details) delete fails[det.message_id];
		const drop = new Set<string>();
		for (const id of d.failed) if ((fails[id] = (fails[id] ?? 0) + 1) >= REACTION_FAIL_DROP) drop.add(id);
		if (drop.size) {
			cur.reactDropped = [...(cur.reactDropped ?? []).filter((id) => !drop.has(id)), ...drop].slice(-REACTION_CANDS_KEEP);
			pruneReactCands(cur, (cur.reactCands ?? []).filter((c) => !drop.has(c.id)));
		}
		if (!errs.length) {
			reactFailCount = 0;
			reactErr = "";
		}
		ses.store.writeLease(cur);
	}

	function reactionStatus(l: Lease): string {
		if (!(cfg.reactionEvery > 0)) return "表情回复：已关闭（reactionEvery=0 / PI_FEISHU_REACTION_EVERY=0）";
		const n = reactQueried ? reactWatching : pickWatchIds((l.reactCands ?? []).map((c) => ({ ...c, mine: true })), Date.now(), { maxAgeMs: cfg.reactionMaxAgeMs, max: REACTION_MAX }).length;
		return `表情回复：跟踪 ${n} 条消息（本人 / 本会话 ${cfg.reactionMaxAgeMs / 3600_000}h 内最近 ${REACTION_MAX} 条，每 ${cfg.reactionEvery} 次轮询查一次），上次查询 ${
			reactLastAt ? new Date(reactLastAt).toLocaleString() : "尚未查询"
		}${reactFailCount ? `；连续失败 ${reactFailCount} 次（不影响消息轮询）：${reactErr}` : ""}`;
	}

	/** 轮询顺带查一次；自己吃掉所有错误 */
	async function poll(cur: Lease): Promise<void> {
		await checkReactions(cur).catch((e: any) => {
			reactFailCount++;
			reactErr = String(e?.message ?? e).slice(0, 300);
		});
	}

	/** 接入 / 恢复：从现在起算基线 */
	function arm(): void {
		reactStartAt = Date.now();
		reactTick = 0;
		reactQueried = false;
	}

	function reset(): void {
		reactTick = 0;
		reactQueried = false;
		reactLastAt = 0;
		reactWatching = 0;
		reactFailCount = 0;
		reactErr = "";
	}

	/** 发出的消息进表情候选（发送时刻作为消息时间；晚于接入时刻，不走基线，之后的表情都报） */
	function noteSent(cur: Lease, id: string, body: string): void {
		pruneReactCands(cur, [{ id, ms: Date.now(), text: body.slice(0, 80) }, ...(cur.reactCands ?? []).filter((c) => c.id !== id)]);
	}

	return { noteCands: noteReactCands, noteSent, poll, arm, reset, statusLine: reactionStatus };
}
