/**
 * 绑定：查人查群、解析目标、占用租约、待建单聊转正、补查单聊人名。
 * 会话种类（2026-11-27 起支持单聊）：group 群 / p2p 与某人的单聊 / self 自己和自己的单聊（只有本人可见，适合当私人遥控通道）。
 *   单聊靠 `contact +search-user` 返回的 p2p_chat_id 落到 chat_id，之后收发与群完全相同（+chat-messages-list / +messages-send 都按 chat_id）。
 *   与对方从没聊过时没有 p2p_chat_id（noP2p）：按名字找到的只报错并给出 open_id；按 ou_ 明确指定的绑成「待建单聊」（2026-12-11，见 docs/feishu.md）——
 *   租约暂存 <ou_xxx>.json、不拉消息；第一次 feishu_send 用 `+messages-send --user-id ou_xxx` 建出单聊，返回的 chat_id 落成 <oc_xxx>.json
 *   （或轮询时 `contact +search-user --user-ids` 查到对方已建单聊），之后与普通单聊相同。
 *   按 oc_ 直接绑单聊（2026-12-14）：chats 接口对单聊返回 name: null，名字改从 `GET /im/v1/chats/{oc}/members` 取对方（peerFromMembers），
 *   成员只有本人 → self；查不到回落 chat_id。旧绑定留下的 chatName = chatId 在恢复后补查一次（backfillName，不阻塞拉消息）。
 */
import { rmSync } from "node:fs";
import { ENTRY, TOOL } from "./config.ts";
import { label } from "./format.ts";
import { deepFind, parseJson } from "./lark.ts";
import { leaseState, type Lease } from "./lease.ts";
import type { Kind } from "./messages.ts";
import { effectiveMode, isMode, type LinkMode } from "./modes.ts";
import type { People } from "./people.ts";
import type { Session } from "./session.ts";
import { currentProcessStartTime } from "../proc-identity/index.ts";

export type Target = { id: string; name: string; kind: Kind; ref: string; mode?: LinkMode; pendingUser?: string };

/**
 * 单聊成员列表（GET /im/v1/chats/{oc}/members）里找对方：member_id ≠ 本人的那个的 name → p2p；
 * 成员全是本人（自己的单聊）→ self；不知道本人 open_id 或找不到 → null（调用方回落 chat_id）。
 * 起因（2026-12-14 实测）：GET /im/v1/chats/{oc} 对单聊返回 name: null，按 oc_ 绑定的单聊状态栏只能显示 oc_…。
 */
export function peerFromMembers(resp: any, selfId: string): { name: string; kind: "p2p" | "self" } | null {
	if (!selfId) return null;
	const items: any[] = deepFind(resp, (k, v) => k === "items" && Array.isArray(v)) ?? [];
	const ms = items.filter((x) => x && typeof x.member_id === "string");
	const other = ms.find((x) => x.member_id !== selfId && typeof x.name === "string" && x.name);
	if (other) return { name: other.name, kind: "p2p" };
	if (ms.length && ms.every((x) => x.member_id === selfId)) return { name: typeof ms[0].name === "string" && ms[0].name ? ms[0].name : "", kind: "self" };
	return null;
}

export type Binding = ReturnType<typeof createBinding>;

/** rescan：转正后让轮询下一轮就扫话题 */
export function createBinding(ses: Session, people: People, rescan: () => void) {
	/** 最近一次 acquire 是否沿用了已有租约的游标（恢复提示用） */
	let inherited = false;
	/** 最近一次 acquire 失败是否可等待：租约被本会话 / 交接来源会话的另一活进程占着（多半是正在退出的旧进程）时为该 pid，否则 0 */
	let blockedBy = 0;
	let nameBackfill: Promise<void> = Promise.resolve();

	/**
	 * 占用飞书会话的租约；失败返回占用者描述。
	 * handoffFrom（handoff --new 写进新会话条目的旧会话 id）与租约上的会话一致、且租约已释放（pid 0 / 已死 / 本进程）时，
	 * 视为交接：沿用旧租约的游标、seen、sent、话题与文档登记，只把 sessionId 换成新会话，交接期间的消息照常补拉。
	 */
	function acquire(t: Target, sessionId: string, handoffFrom?: string): string | null {
		// 模式：本次明确给了（/feishu-link 或会话条目里有）就用它；否则沿用租约上的（旧租约没有 → 旧行为）
		const cur = ses.store.readLease(t.id);
		blockedBy = 0;
		// 同一会话 id 被两个 pi 进程打开时，后来者也不能接管：否则两边都轮询、各回一次（2026-12-07）
		// 恢复时调用方据 blockedBy 等待它退出再接管（恢复竞态，2026-12-14）
		if (cur && cur.pid !== process.pid) {
			const state = leaseState(cur);
			if (state === "unknown") {
				return `无法判断飞书租约占用进程（pid ${cur.pid}）是否仍在运行，暂不接管${label(t.kind, t.name)}；请确认该 pid 后手动清理租约或重试`;
			}
			if (state === "alive" && cur.sessionId === sessionId) {
				blockedBy = cur.pid;
				return `本会话已在另一进程（pid ${cur.pid}）接入飞书${label(t.kind, t.name)}`;
			}
			if (state === "alive" && cur.sessionId !== sessionId) {
				if (handoffFrom && cur.sessionId === handoffFrom) blockedBy = cur.pid;
				return `${label(t.kind, t.name)}已被另一个 pi 会话占用（pid ${cur.pid}，session ${cur.sessionId}）`;
			}
		}
		const inherit = !!cur && (cur.sessionId === sessionId || (!!handoffFrom && cur.sessionId === handoffFrom));
		inherited = inherit;
		// 绑自己不套用模式：租约不写 mode（旧租约上的也去掉）
		const mode = effectiveMode(t.kind, t.mode ?? (inherit && isMode(cur?.mode) ? cur!.mode : undefined));
		ses.lease =
			cur && inherit
				? { ...cur, chatName: t.name || cur.chatName, kind: t.kind, sessionId, pid: process.pid, startTime: currentProcessStartTime() }
				: { chatId: t.id, chatName: t.name, kind: t.kind, sessionId, pid: process.pid, startTime: currentProcessStartTime(), cursorMs: Date.now(), seen: [], sent: [], baseline: true };
		if (mode) ses.lease.mode = mode;
		else delete ses.lease.mode;
		// 待建单聊：新绑定不做基线（单聊还不存在，转正后从绑定时刻起的消息都是新的）
		if (t.pendingUser) {
			ses.lease.pendingUser = t.pendingUser;
			ses.lease.baseline = false;
		}
		ses.store.writeLease(ses.lease);
		return null;
	}

	/**
	 * 待建单聊转正：第一次 feishu_send 建出了单聊（或轮询查到对方已有单聊）→ 租约换到 <chat_id>.json、删掉 <ou_xxx>.json，
	 * 追加会话条目（resume 按新 chat_id 恢复），开始拉消息；游标保持绑定时刻（绑定后对方发的都注入）。
	 * 该单聊已被另一个活会话占用 → 返回原因（调用方解除绑定）。
	 */
	function promote(cur: Lease, chatId: string): string | null {
		const ou = cur.pendingUser!;
		const other = ses.store.readLease(chatId);
		if (other && other.sessionId !== cur.sessionId && other.pid !== process.pid && leaseState(other) !== "dead") {
			return `与「${cur.chatName}」的单聊 ${chatId} 已被另一个 pi 会话占用（pid ${other.pid}，session ${other.sessionId}）`;
		}
		const old = ses.store.leasePath(cur.chatId);
		cur.chatId = chatId;
		delete cur.pendingUser;
		ses.store.writeLease(cur);
		if (ses.store.readLease(ou)?.pid === process.pid) rmSync(old, { force: true });
		ses.pi.appendEntry(ENTRY, { chatId, chatName: cur.chatName, kind: cur.kind, linked: true, ...(cur.mode ? { mode: cur.mode } : {}) });
		rescan();
		ses.setStatus();
		ses.notify(`与「${cur.chatName}」的单聊已建出（${chatId}），开始拉取消息`);
		return null;
	}

	async function searchUsers(args: string[]): Promise<{ found: Target[]; noP2p: { name: string; openId: string }[] }> {
		const r = await ses.run(["contact", "+search-user", "--as", "user", ...args, "--format", "json"], "", 20_000);
		const users: any[] = deepFind(parseJson(r.stdout), (k, v) => k === "users" && Array.isArray(v)) ?? [];
		const found: Target[] = [];
		const noP2p: { name: string; openId: string }[] = [];
		for (const u of users) {
			if (!u?.open_id) continue;
			const name = String(u.localized_name ?? u.name ?? u.open_id);
			if (!u.p2p_chat_id) noP2p.push({ name, openId: String(u.open_id) });
			else found.push({ id: u.p2p_chat_id, name, kind: u.open_id === people.selfId ? "self" : "p2p", ref: u.open_id });
		}
		return { found, noP2p };
	}

	async function searchGroups(q: string): Promise<Target[]> {
		const r = await ses.run(["im", "+chat-search", "--as", "user", "--query", q, "--format", "json"], "", 20_000);
		const arr = deepFind(parseJson(r.stdout), (_k, v) => Array.isArray(v) && v.some((x: any) => x?.chat_id));
		return (arr ?? [])
			.filter((x: any) => x?.chat_id)
			.map((x: any) => ({ id: x.chat_id, name: String(x.name ?? x.chat_id), kind: "group" as const, ref: x.chat_id }));
	}

	/**
	 * oc_ → 名字与类型。群取 chats 接口的 name；单聊（chat_mode=p2p）name 为空时查成员列表取对方名字（见 peerFromMembers），
	 * 对方是本人 → self；都查不到回落 chat_id，不报错。
	 */
	async function resolveOc(oc: string): Promise<{ name: string; kind: Kind }> {
		const r = await ses.run(["api", "GET", `/open-apis/im/v1/chats/${oc}`, "--as", "user"], "", 20_000);
		const resp = parseJson(r.stdout);
		const name = deepFind(resp, (k, v) => k === "name" && typeof v === "string" && v !== "");
		const mode = deepFind(resp, (k, v) => k === "chat_mode" && typeof v === "string");
		if (mode !== "p2p") return { name: name || oc, kind: "group" };
		if (name) return { name, kind: "p2p" };
		const m = await ses.run(["api", "GET", `/open-apis/im/v1/chats/${oc}/members`, "--as", "user"], "", 20_000);
		const peer = peerFromMembers(parseJson(m.stdout), people.selfId);
		return peer ? { name: peer.name || oc, kind: peer.kind } : { name: oc, kind: "p2p" };
	}

	/**
	 * 旧绑定留下的 chatName = chatId（按 oc_ 绑单聊时 chats 接口没给名字）：恢复后补查一次。
	 * 查到就更新租约与内存里的 chatName、追加一条会话条目（沿用 mode 等字段）、刷新状态栏；查不到 / 失败什么都不做。
	 * 不 await：不阻塞恢复与拉消息。
	 */
	function backfillName(): void {
		const cur = ses.lease;
		if (!cur || cur.pendingUser || cur.chatName !== cur.chatId || !cur.chatId.startsWith("oc_")) return;
		nameBackfill = (async () => {
			await people.loadSelf().catch(() => {});
			const r = await resolveOc(cur.chatId);
			if (ses.lease !== cur || r.name === cur.chatId) return;
			cur.chatName = r.name;
			if (r.kind !== "group") cur.kind = r.kind;
			if (cur.kind === "self") delete cur.mode; // 补查后才知道是自己的单聊：同样不套用模式
			ses.store.writeLease(cur);
			ses.pi.appendEntry(ENTRY, { chatId: cur.chatId, chatName: cur.chatName, kind: cur.kind, linked: true, ...(cur.mode ? { mode: cur.mode } : {}) });
			ses.setStatus();
		})().catch(() => {});
	}

	/** 参数 → 飞书会话：oc_ 直接用；ou_ / me / @人名 只找人；其余同时搜群和聊过天的人。 */
	async function resolveTarget(arg: string): Promise<Target | string> {
		await people.loadSelf().catch(() => {});
		if (arg.startsWith("oc_")) return { id: arg, ...(await resolveOc(arg)), ref: arg };
		let cands: Target[];
		let noP2p: { name: string; openId: string }[] = [];
		let q = arg;
		if (arg.startsWith("ou_") || ["me", "我", "自己"].includes(arg)) {
			({ found: cands, noP2p } = await searchUsers(["--user-ids", arg.startsWith("ou_") ? arg : "me"]));
		} else if (arg.startsWith("@")) {
			q = arg.slice(1).trim();
			({ found: cands, noP2p } = await searchUsers(["--query", q]));
		} else {
			const [groups, users] = await Promise.all([searchGroups(q), searchUsers(["--query", q, "--has-chatted"])]);
			cands = [...groups, ...users.found];
			noP2p = users.noP2p;
		}
		const exact = cands.filter((c) => c.name === q);
		if (exact.length === 1) return exact[0];
		if (cands.length === 1) return cands[0];
		if (!cands.length) {
			// 没聊过天（没有单聊、没有 p2p_chat_id）：按 ou_ 明确指定的先绑成「待建单聊」，第一次 feishu_send 用 --user-id 建出单聊后再拉消息；
			// 按名字找到的不自动这样做（重名风险），给出 open_id 让人确认后用 ou_ 绑定
			if (arg.startsWith("ou_")) {
				const u = noP2p.find((x) => x.openId === arg);
				if (u && u.openId !== people.selfId) return { id: u.openId, name: u.name, kind: "p2p", ref: u.openId, pendingUser: u.openId };
			}
			return noP2p.length
				? `还没和「${noP2p.map((u) => u.name).join("、")}」单聊过（没有单聊会话，没有可拉的消息）：确认是这个人后用 ${noP2p
						.slice(0, 3)
						.map((u) => `/feishu-link ${u.openId}`)
						.join(" 或 ")} 按 open_id 绑定（第一次 ${TOOL} 时建出单聊、之后开始拉消息），或先在飞书里给对方发一条再接`
				: `没找到「${q}」对应的群或聊过天的人`;
		}
		return `「${q}」匹配到多个，请用 ID 指定：\n${cands
			.slice(0, 10)
			.map((c) => `  ${c.ref}  ${label(c.kind, c.name)}`)
			.join("\n")}`;
	}

	return { acquire, promote, searchUsers, resolveTarget, backfillName, nameBackfill: () => nameBackfill, inherited: () => inherited, blockedBy: () => blockedBy };
}
