/**
 * 收消息：自适应间隔、休眠唤醒、主时间线与话题扫描。计时器、失败计数、档位与截断状态只有本文件写。
 * 起因（2026-11-27）：终端里跑的 pi 会话要和某个群协作处理关联信息；会话 ↔ 群一对一，用本人身份，不用 bot。
 * 进站只能轮询：`lark-cli event consume im.message.receive_v1 --as user` 实测 rc=2
 *   "--as user is not supported, this command only supports: bot"（event list 里 auth_types 也只有 bot）。
 *   所以定时跑 `im +chat-messages-list --as user`，一次轮询拉到的新消息合成一条注入；间隔自适应（2026-12-11，见 nextPollInterval）：
 *   最近 poll.fastWindowSec（120）秒内收到过新消息或本会话 feishu_send 发过消息 → poll.minSec（3）秒；之后每次空轮询 ×2 退避到 poll.maxSec（60）。
 *   PI_FEISHU_POLL_SEC（或文件 pollSec）设了就把 min 与 max 都钉成该值（旧的固定间隔）。话题扫描 / 深扫 / 表情回复按自己的间隔（threadScanSec 等），不跟着快档变快。
 * 话题回复（2026-12-01 补）：+chat-messages-list 只列顶层消息，话题里的回复嵌在根消息的 thread_replies 里，
 *   且 --start 按根消息时间过滤——旧消息下的新回复在游标窗口里永远拿不到（实测漏过 19:00 的话题回复）。
 *   所以每次轮询再按 desc 拉一次最近 PI_FEISHU_THREAD_LOOKBACK_H（默认 72）小时的根消息，只取展开的话题回复；
 *   回复按自己的 create_time 过游标、按 seen 去重。根消息比回看窗口更早、或窗口内根消息超过 200 条时，其话题回复仍会漏。
 *   注入时标「话题回复，根 om_xxx」，会话回话题用 feishu_send(reply_to=该回复或根, in_thread=true)。
 * 话题回复补漏（2026-12-04）：thread_replies 最多只嵌 50 条且是最早的 50 条（实测一个话题有 56 条回复，第 51 条起
 *   2026-12-03 19:11 之后的 4 条全漏）。所以根消息嵌入回复数 ≥ THREAD_EMBED_CAP，或根消息已滑出回看窗口但话题最近仍有回复
 *   （租约 threads 记 {rootId,lastMs}）时，再用 `im +threads-messages-list --thread omt_… --order desc` 拉最新一页回复。
 * 沉寂话题复活（2026-12-07）：根 12-02、最后回复 12-03 的话题，12-07 有新回复——根不在 72h 扫描里、登记也已按 72h 过期，漏注入。
 *   改为每 PI_FEISHU_DEEP_SCAN_MIN（默认 5）分钟深扫一次：根回看 PI_FEISHU_THREAD_KEEP_D（默认 30）天，登记表也保留这么久，
 *   深扫时根不在扫描里的登记话题一律补拉。复活话题的注入延迟因此最长约 5 分钟；根早于 30 天且从未登记过的话题仍会漏。
 * 截断提示（2026-12 补）：话题扫描（desc，近期 4 页 / 深扫 10 页）与单话题补拉（最新一页 50 条）有上限，扫满时更早的话题回复会漏。
 *   lark-cli 实测 `--page-all --page-limit N` 到上限时仍返回 data.has_more=true、meta.pagination.complete=false，据此判截断：
 *   话题扫描 has_more → 记该类扫描截断；单话题补拉 has_more 且这一页最早的回复仍在游标窗口内 → 记该话题截断。
 *   有截断时 /feishu-status 与下一次注入表头写明「可能漏」（会话可用 lark-cli 只读补查）；同类扫描下次不再截断就清掉（内存态，重启清零）。
 *   主时间线（asc）的 has_more 不算：游标只推进到拉到的最后一条，下一轮接着拉。
 * 轮询失败与休眠唤醒（2026-12-04）：失败按 POLL_MS·2^fails 退避（≤ 5 分钟），连败 3 次弹一次 warning，弹过才在成功时报「已恢复」。
 *   合盖时进程挂起、开盖后网络未就绪会连败，若照常退避，网络好了仍可能干等近 5 分钟——所以计时器实际触发比预定晚 > WAKE_GAP_MS
 *   即判定刚醒：清零失败计数、进入 WAKE_GRACE_MS 宽限期，期内失败按 WAKE_RETRY_MS 固定重试、不弹提醒、状态栏不挂 ⚠；宽限期过了还失败才按常规提醒。
 *   不覆盖 docs.ts 的 event consume 重启（各自退避）。
 */
import { INBOUND, MAX_IDS, cfg } from "./config.ts";
import type { LinkEvents } from "./events.ts";
import { formatInbound, label, truncationNote } from "./format.ts";
import type { Injector } from "./inject.ts";
import { parseJson } from "./lark.ts";
import { addMember, extractMessages, hasMore, planThreadFetch, selectNew, type Msg } from "./messages.ts";
import type { Binding } from "./binding.ts";
import type { People } from "./people.ts";
import type { ReactionWatch } from "./react.ts";
import type { Lease } from "./lease.ts";
import type { Session } from "./session.ts";

const MAX_BACKOFF_MS = 5 * 60_000;
/** 计时器比预定晚这么多 → 判定刚从休眠醒来（macOS 合盖时单调钟停走、墙钟照走，醒来后 Date.now() 与预定时刻出现跳变） */
const WAKE_GAP_MS = 60_000;
/** 醒来后的宽限期：网络（VPN/DNS）还在恢复，失败不退避、不提醒，按 WAKE_RETRY_MS 固定重试；成功一次即结束 */
const WAKE_GRACE_MS = 3 * 60_000;
const WAKE_RETRY_MS = 10_000;

/**
 * 纯函数：自适应轮询（2026-12-11）的下一档间隔。快档（fastWindow 内有新消息 / 本会话发过消息）→ min；
 * 否则在上一档基础上 ×2 退避，封顶 max。钉死（min = max）时恒为该值。
 */
export function nextPollInterval(prevMs: number, fast: boolean, minMs: number, maxMs: number): number {
	if (fast) return minMs;
	return Math.min(maxMs, Math.max(minMs, prevMs * 2));
}

/** 纯函数：当前档位（/feishu-status 显示用） */
export function pollTier(intervalMs: number, fast: boolean, minMs: number, maxMs: number, pinned: boolean): string {
	if (pinned || minMs === maxMs) return `固定 ${minMs / 1000}s`;
	if (fast) return `快档 ${minMs / 1000}s`;
	return intervalMs >= maxMs ? `慢档 ${maxMs / 1000}s（已到封顶）` : `慢档退避中 ${intervalMs / 1000}s（封顶 ${maxMs / 1000}s）`;
}

/** 纯函数：下次轮询延迟。没失败按自适应间隔 pollMs；醒来宽限期内按固定短间隔；否则 pollMs·2^fails 封顶 5 分钟。 */
export function pollDelay(fails: number, inGrace: boolean, pollMs = cfg.minPollMs): number {
	if (!fails) return pollMs;
	if (inGrace) return Math.min(pollMs, WAKE_RETRY_MS);
	return Math.min(pollMs * 2 ** fails, MAX_BACKOFF_MS);
}

/** 纯函数：计时器触发时刻比预定晚超过 gapMs → 刚从休眠醒来。 */
export function isWake(dueMs: number, nowMs: number, gapMs = WAKE_GAP_MS): boolean {
	return dueMs > 0 && nowMs - dueMs > gapMs;
}

/** 一批发出、等确认的消息 */
type Batch = { key: string; msgs: Msg[] };

export type Poller = ReturnType<typeof createPoller>;

export function createPoller(d: { ses: Session; people: People; inj: Injector; events: LinkEvents; reactions: ReactionWatch; binding: Binding; abandon: (err: string) => void }) {
	const { ses, people, inj, events, reactions, binding, abandon } = d;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let fails = 0;
	let lastError = "";
	/** 已弹过「连续失败」：只有弹过才在恢复时提示，休眠唤醒期间的失败不弹也不报恢复 */
	let warned = false;
	/** 下次轮询的预定墙钟时刻、最近一次判定醒来的时刻（0 = 不在宽限期） */
	let due = 0;
	let wokeAt = 0;
	/** 上次深扫完成的时刻；0 = 下一轮就深扫（接入、解绑、醒来后都清零） */
	let lastDeepScan = 0;
	/** 上次话题回看扫描的时刻：快档时消息轮询变密，话题扫描仍按 cfg.threadScanMs 走（0 = 下一轮就扫） */
	let lastThreadScan = 0;
	/** 自适应轮询（2026-12-11）：当前间隔；最近一次收到新消息 / 本会话发出消息的时刻 */
	let pollInterval = cfg.minPollMs;
	let lastActiveAt = 0;
	const isFast = (now = Date.now()) => lastActiveAt > 0 && now - lastActiveAt < cfg.fastWindowMs;
	const inGrace = (now = Date.now()) => wokeAt > 0 && now - wokeAt < WAKE_GRACE_MS;
	let threadErr = "";
	/** 话题扫描截断（has_more）：近期扫描、深扫各一项，单话题补拉按 thread_id；对应扫描不再截断时清掉 */
	let truncScan = "";
	let truncDeep = "";
	const truncThreads = new Map<string, string>();
	const truncNote = () => truncationNote({ scan: truncScan, deep: truncDeep, threads: truncThreads });
	ses.failing = () => !!fails && !inGrace();

	const schedule = () => {
		if (timer) clearTimeout(timer);
		timer = null;
		if (!ses.lease) return;
		// 醒来等待一到点就拉一次：攒下的消息不再多等一个慢档间隔
		const held = inj.wake.remainingMs();
		const pace = pollDelay(fails, inGrace(), pollInterval);
		const delay = held > 0 ? Math.min(pace, held + 200) : pace;
		due = Date.now() + delay;
		timer = setTimeout(() => void onTimer(), delay);
	};
	/** 计时器回调：晚到超过 WAKE_GAP_MS 视为刚醒——清掉休眠前的失败计数、进入宽限期，立即轮询 */
	/** 收到新消息 / 本会话发出消息：转快档；排着的下一次比快档晚就提前到快档间隔 */
	const markActive = () => {
		const now = Date.now();
		lastActiveAt = now;
		pollInterval = cfg.minPollMs;
		if (timer && !fails && due > now + pollInterval) schedule();
	};
	const onTimer = (now = Date.now()) => {
		if (isWake(due, now)) {
			wokeAt = now;
			fails = 0;
			lastDeepScan = 0;
			lastThreadScan = 0;
		}
		return pollOnce();
	};

	/** 发出了、还没确认的消息批次（按会话）。不随解绑 / 关会话清：Delivery 也还记着它们；跨重启靠游标和 seen 没记它们来补拉 */
	const batches = new Map<string, Batch[]>();

	/**
	 * 挑新消息注入，并据送达情况改 cur 的游标与 seen（写盘由调用方做）。
	 * 先注入、后记已见（至少一次）：没确认的那批不进 seen、游标不越过它；注入抛错按轮询失败计，下一轮重来；
	 * 确认后、写租约前进程死掉 → 重启后会再注入一次（重复可由消息 id 辨认），不会丢。
	 * 等确认期间来的新消息单独成批，不带上已发出的；没确认的那批用原来的 key，空闲且超时才重发（见 lib/delivery.ts）。
	 */
	function deliverNew(cur: Lease, msgs: Msg[], scanned: Msg[]): void {
		const sel = selectNew(msgs, cur);
		const seen = new Set(cur.seen);
		const recalled = new Set(scanned.filter((m) => m.deleted).map((m) => m.id));
		/** 上几轮没确认的批次；别处已记已见的、游标已走远的（换过租约）和刚做基线的不再管 */
		const waiting: Batch[] = (cur.baseline ? [] : (batches.get(cur.chatId) ?? []))
			.map((b) => ({ key: b.key, msgs: b.msgs.filter((m) => !seen.has(m.id) && m.ms >= cur.cursorMs - cfg.overlapMs).map((m) => (recalled.has(m.id) ? { ...m, deleted: true } : m)) }))
			.filter((b) => b.msgs.length);
		const queued = new Set(waiting.flatMap((b) => b.msgs.map((m) => m.id)));
		const inject = sel.inject.filter((m) => !queued.has(m.id));
		const send = (b: Batch): boolean => {
			const live = b.msgs.filter((m) => !m.deleted);
			try {
				return inj.deliver(INBOUND, formatInbound(live, cur.kind, cur.chatName, people.selfId, truncNote(), cur.mode), { chatId: cur.chatId, ids: live.map((m) => m.id) }, b.key);
			} catch (e: any) {
				throw new Error(`注入会话失败（${live.length} 条消息下次轮询重试）：${String(e?.message ?? e).slice(0, 200)}`);
			}
		};
		const done: Batch[] = [];
		const pending: Batch[] = [];
		const gone: string[] = [];
		const unsent: Msg[] = [];
		/** 之前已确认的：放到新一批拼好之后再 deliver 一次（它会清掉订阅缺口，不能让新一批漏报） */
		const earlier: Batch[] = [];
		for (const b of waiting) {
			if (inj.confirmed(b.key)) earlier.push(b);
			else if (b.msgs.every((m) => m.deleted)) gone.push(...b.msgs.map((m) => m.id)); // 整批撤回了：没什么可重发
			else (send(b) ? done : pending).push(b);
		}
		if (inject.length) {
			const b: Batch = { key: `messages:${cur.chatId}:${inject.map((m) => m.id).join(",")}`, msgs: inject };
			if (send(b)) done.push(b);
			else if (inj.awaiting(b.key)) pending.push(b);
			else unsent.push(...b.msgs); // 醒来等待中、根本没发：不记批次，放行后和新来的合成一批
		}
		for (const b of earlier) {
			send(b);
			done.push(b);
		}
		batches.set(cur.chatId, pending);

		const sent = done.flatMap((b) => b.msgs);
		if (sent.length) {
			// 记进撤回跟踪（E13）：之后扫描里看到它被撤回，就注入一条撤回事件
			inj.trackInjected(cur, sent);
			// 自适应轮询：有新消息立即回快档
			lastActiveAt = Date.now();
		}
		const held = [...pending.flatMap((b) => b.msgs), ...unsent];
		const heldIds = new Set(held.map((m) => m.id));
		if (held.length) {
			// 游标只走到最早一条没确认消息之前
			const floor = Math.min(...held.map((m) => m.ms));
			cur.cursorMs = Math.max(cur.cursorMs, ...[...msgs, ...sent].filter((m) => m.ms < floor && !heldIds.has(m.id)).map((m) => m.ms));
		} else cur.cursorMs = Math.max(sel.cursorMs, ...[...msgs, ...sent].map((m) => m.ms)); // 之前被压住的游标：这时拉到的都处理过了
		cur.seen = [...new Set([...sel.seen.filter((id) => !heldIds.has(id)), ...sent.map((m) => m.id), ...gone])].slice(-MAX_IDS);
	}

	const pollOnce = () =>
		ses.exclusive(async () => {
			if (!ses.lease) return;
			const cur = ses.lease;
			// 上一轮注入失败的事件先重发（E2）；仍失败就留着，不影响本轮消息轮询
			await inj.flushOutbox();
			try {
				// 还没有单聊（按 ou_ 绑定了没聊过天的人）：没有 chat_id 可拉，只查对方是否已有单聊（对方先发了消息），有就转正
				if (cur.pendingUser) {
					const { found } = await binding.searchUsers(["--user-ids", cur.pendingUser]);
					if (ses.lease !== cur) return;
					const f = found.find((x) => x.ref === cur.pendingUser);
					if (f) {
						const err = binding.promote(cur, f.id);
						if (err) return abandon(err);
					}
					if (cur.pendingUser) {
						fails = 0;
						lastError = "";
						return;
					}
				}
				const start = new Date(Math.floor((cur.cursorMs - cfg.overlapMs) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
				const r = await ses.run([
					"im", "+chat-messages-list", "--as", "user", "--chat-id", cur.chatId, "--start", start,
					"--order", "asc", "--page-size", "50", "--page-all", "--page-limit", "4", "--no-reactions", "--format", "json",
				]);
				const resp = parseJson(r.stdout);
				if (r.code !== 0 || !resp || resp.ok === false) {
					throw new Error((r.stderr || r.stdout).trim().slice(0, 300) || `rc=${r.code}`);
				}
				const msgs = extractMessages(resp);
				/** 本次拿到的全部消息（含回看窗口里的根消息）：只用来登记文档链接 */
				const scanned: Msg[] = [...msgs];
				// 话题回复：根消息可能早于游标窗口，再按 desc 扫一遍回看窗口，只取回复；失败不影响顶层消息
				// 深扫（每 DEEP_SCAN_MS 一次，接入后首轮必做）：根回看 THREAD_KEEP_MS，抓「根很早、沉寂超过回看窗口后又有人回复」的话题
				// （2026-12-07 实测：12-02 的根、12-03 后沉寂，12-07 的回复漏注入）
				const deep = Date.now() - lastDeepScan >= cfg.deepScanMs;
				// 话题回看按自己的间隔（不跟着快档变快，免得快档时请求翻倍）；深扫到点时一定扫
				const scan = deep || Date.now() - lastThreadScan >= cfg.threadScanMs;
				if (scan) lastThreadScan = Date.now();
				const tStart = new Date(Math.floor((Date.now() - (deep ? cfg.threadKeepMs : cfg.threadLookbackMs)) / 1000) * 1000)
					.toISOString().replace(/\.\d{3}Z$/, "Z");
				const t = scan
					? await ses.run([
						"im", "+chat-messages-list", "--as", "user", "--chat-id", cur.chatId, "--start", tStart,
						"--order", "desc", "--page-size", "50", "--page-all", "--page-limit", deep ? "10" : "4", "--no-reactions", "--format", "json",
					])
					: null;
				const tResp = t ? parseJson(t.stdout) : null;
				if (!t) {
					// 这一轮不扫话题（距上次不到 threadScanMs）：只看主时间线
				} else if (t.code === 0 && tResp && tResp.ok !== false) {
					const tMsgs = extractMessages(tResp);
					scanned.push(...tMsgs);
					msgs.push(...tMsgs.filter((m) => m.rootId));
					threadErr = "";
					// desc 扫描到页数上限还有更多：回看窗口里更早的根消息没扫到，其下的话题回复会漏（主时间线 asc 的 has_more 下一轮接着拉，不算）
					const cut = hasMore(tResp)
						? `${deep ? "深扫" : "话题扫描"}到页数上限（${deep ? 10 : 4} 页×50）仍有更早根消息，只扫到 ${new Date(Math.min(...extractMessages(tResp).filter((m) => !m.rootId).map((m) => m.ms), Date.now())).toLocaleString()} 为止`
						: "";
					if (deep) truncDeep = cut;
					else truncScan = cut;
					// 嵌入回复到上限、或根已滑出窗口的活跃话题：单独拉最新一页回复
					const plan = planThreadFetch(tResp, cur.threads, Date.now(), cfg.threadLookbackMs, { keepMs: cfg.threadKeepMs, deep });
					for (const tid of plan.fetch) {
						const info = plan.threads[tid];
						const x = await ses.run([
							"im", "+threads-messages-list", "--as", "user", "--thread", tid,
							"--order", "desc", "--page-size", "50", "--no-reactions", "--format", "json",
						]);
						const xResp = parseJson(x.stdout);
						if (x.code !== 0 || !xResp || xResp.ok === false) {
							threadErr = `话题 ${tid}：${(x.stderr || x.stdout).trim().slice(0, 150) || `rc=${x.code}`}`;
							continue;
						}
						const xMsgs = extractMessages(xResp);
						// 只取最新一页：还有更早回复、且这一页最早的仍在游标窗口内 → 中间可能有没见过的回复
						const oldest = Math.min(...xMsgs.map((m) => m.ms), Infinity);
						if (hasMore(xResp) && oldest >= cur.cursorMs - cfg.overlapMs) truncThreads.set(tid, info.rootId);
						else truncThreads.delete(tid);
						for (const m of xMsgs) {
							if (m.id === info.rootId) continue;
							msgs.push({ ...m, rootId: info.rootId });
							scanned.push(m);
							info.lastMs = Math.max(info.lastMs, m.ms);
						}
					}
					cur.threads = plan.threads;
					for (const tid of truncThreads.keys()) if (!plan.threads[tid]) truncThreads.delete(tid);
					if (deep) lastDeepScan = Date.now();
				} else threadErr = (t.stderr || t.stdout).trim().slice(0, 200) || `rc=${t.code}`;
				if (ses.lease !== cur) return; // 期间被 unlink / 换会话
				if (people.membersOf === cur.chatId) for (const m of msgs) addMember(people.members, m.senderName, m.senderId);
				people.noteNames(scanned);
				const newDocs = events.noteLinks(cur, scanned);
				deliverNew(cur, msgs, scanned);
				inj.noteRecalls(cur, scanned);
				cur.baseline = false;
				reactions.noteCands(cur, scanned);
				ses.store.writeLease(cur);
				events.afterPoll(cur, newDocs);
				if (warned) ses.notify(`飞书${label(cur.kind, cur.chatName)}轮询已恢复`);
				warned = false;
				fails = 0;
				wokeAt = 0;
				lastError = "";
				// 表情回复：随话题扫描的节拍顺带查（不跟着快档变快）；自己吃掉所有错误，不影响消息轮询的失败计数与退避
				if (scan) await reactions.poll(cur);
			} catch (e: any) {
				fails++;
				lastError = String(e?.message ?? e);
				if (fails >= 3 && !warned && !inGrace()) {
					warned = true;
					ses.notify(`飞书${label(cur.kind, cur.chatName)}轮询连续失败：${lastError}`, "warning");
				}
			} finally {
				// 自适应：成功的轮询才推进档位（失败按 pollDelay 在当前间隔上另行退避）
				if (!fails) pollInterval = nextPollInterval(pollInterval, isFast(), cfg.minPollMs, cfg.maxPollMs);
				ses.setStatus();
				schedule();
			}
		});

	/** 解绑 / 关会话：停计时器，轮询状态归零 */
	function reset(): void {
		if (timer) clearTimeout(timer);
		timer = null;
		fails = 0;
		warned = false;
		wokeAt = 0;
		lastDeepScan = 0;
		lastThreadScan = 0;
		lastActiveAt = 0;
		pollInterval = cfg.minPollMs;
		due = 0;
		truncScan = "";
		truncDeep = "";
		truncThreads.clear();
	}

	/** 接入 / 恢复（配置刚重读过）：档位从头算 */
	function restartPace(): void {
		pollInterval = cfg.minPollMs;
		lastActiveAt = 0;
		lastThreadScan = 0;
	}

	/** 下一轮就深扫、扫话题 */
	function rescan(): void {
		lastDeepScan = 0;
		lastThreadScan = 0;
	}

	const tier = () => pollTier(pollInterval, isFast(), cfg.minPollMs, cfg.maxPollMs, cfg.pollPinned);

	/** 轮询参数的一句话说明（接入提示与 status 用） */
	function pollPlan(): string {
		if (cfg.pollPinned || cfg.minPollMs === cfg.maxPollMs) return `每 ${cfg.minPollMs / 1000}s 拉取一次（固定间隔${cfg.pollPinned ? "，PI_FEISHU_POLL_SEC / pollSec 钉死" : ""}）`;
		return `自适应拉取：${cfg.fastWindowMs / 1000}s 内有新消息或发过消息每 ${cfg.minPollMs / 1000}s，之后空轮询 ×2 退避到 ${cfg.maxPollMs / 1000}s`;
	}
	/** 当前档位与下次拉取时间 */
	function pollStatus(): string {
		const next = timer && due ? `${new Date(due).toLocaleTimeString()}（${Math.max(0, Math.round((due - Date.now()) / 1000))}s 后）` : "未排（正在拉取或已停）";
		return `轮询档位：${tier()}${fails ? `，失败退避中` : ""}；下次拉取 ${next}`;
	}
	/** /feishu-status 里的轮询健康三行 */
	const healthLines = (): string[] => [
		fails ? `连续失败 ${fails} 次${inGrace() ? "（休眠唤醒宽限中，不退避不提醒）" : ""}：${lastError}` : "轮询正常",
		threadErr ? `话题回复扫描失败：${threadErr}` : `话题回复：扫描最近 ${cfg.threadLookbackMs / 3600_000}h 的根消息`,
		truncNote() || "话题扫描未截断",
	];

	return { pollOnce, markActive, reset, restartPace, rescan, pollPlan, pollStatus, healthLines, fireTimer: (lateMs: number) => onTimer(due + lateMs), snapshot: () => ({ intervalMs: pollInterval, fast: isFast(), due, tier: tier() }) };
}
