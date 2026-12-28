/**
 * 消息整理（纯函数）：飞书返回 → Msg、话题补拉计划、新消息挑选、@ 转换。
 */
import { MAX_IDS, cfg } from "./config.ts";
import { deepFind } from "./lark.ts";
import type { Lease, ThreadInfo } from "./lease.ts";

/** +chat-messages-list 的 thread_replies 最多嵌这么多条（最早的那些），到上限就要单独拉话题 */
export const THREAD_EMBED_CAP = 50;

export type Msg = {
	id: string;
	ms: number;
	senderId: string;
	senderName: string;
	type: string;
	content: string;
	deleted: boolean;
	/** 话题回复所属的根消息 id；顶层消息为空 */
	rootId?: string;
};

export type Kind = "group" | "p2p" | "self";

export function parseTime(v: unknown): number {
	if (typeof v === "number") return v > 1e12 ? v : v * 1000;
	if (typeof v === "string" && /^\d+$/.test(v)) return parseTime(Number(v));
	const t = typeof v === "string" ? Date.parse(v) : NaN;
	return Number.isNaN(t) ? Date.now() : t;
}

export function normMsg(m: any): Msg | null {
	const id = m?.message_id;
	if (typeof id !== "string") return null;
	const s = m.sender ?? {};
	const senderId = s.id ?? s.open_id ?? s.sender_id?.open_id ?? "";
	const c = m.content ?? m.body?.content ?? "";
	return { id, ms: parseTime(m.create_time), senderId: String(senderId), senderName: String(s.name ?? senderId ?? "?"), type: String(m.msg_type ?? m.message_type ?? ""), content: typeof c === "string" ? c : JSON.stringify(c), deleted: m.deleted === true };
}

/** 顶层消息 + 展开嵌在 thread_replies 里的话题回复（带 rootId）。 */
export function extractMessages(resp: any): Msg[] {
	const arr = deepFind(resp, (k, v) => (k === "messages" || k === "items") && Array.isArray(v));
	const out: Msg[] = [];
	for (const raw of Array.isArray(arr) ? arr : []) {
		const m = normMsg(raw);
		if (!m) continue;
		out.push(m);
		for (const r of Array.isArray(raw?.thread_replies) ? raw.thread_replies : []) {
			const rm = normMsg(r);
			if (rm && rm.id !== m.id) out.push({ ...rm, rootId: m.id });
		}
	}
	return out;
}

/**
 * 纯函数：根据回看扫描到的根消息，更新话题表并给出要单独拉取的话题。
 * 要拉：嵌入回复数达到上限（后面的回复不会出现在 thread_replies 里）；或已知话题的根不在本次扫描里、且最近回复仍在回看窗口内
 * （深扫时不论最近回复多久，登记表里的都拉）。沉寂超过 keepMs 的话题清掉。
 */
export function planThreadFetch(
	resp: any,
	known: Record<string, ThreadInfo> | undefined,
	now: number,
	lookbackMs: number,
	opts: { keepMs?: number; deep?: boolean } = {},
) {
	const keepMs = Math.max(opts.keepMs ?? lookbackMs, lookbackMs);
	const arr = deepFind(resp, (k, v) => (k === "messages" || k === "items") && Array.isArray(v));
	const threads: Record<string, ThreadInfo> = { ...(known ?? {}) };
	const fetch = new Set<string>();
	const inScan = new Set<string>();
	for (const raw of Array.isArray(arr) ? arr : []) {
		const tid = raw?.thread_id;
		if (typeof tid !== "string" || !tid || typeof raw?.message_id !== "string") continue;
		inScan.add(tid);
		const replies = Array.isArray(raw.thread_replies) ? raw.thread_replies.filter((r: any) => r?.message_id !== raw.message_id) : [];
		const last = Math.max(parseTime(raw.create_time), ...replies.map((r: any) => parseTime(r?.create_time)));
		threads[tid] = { rootId: raw.message_id, lastMs: Math.max(threads[tid]?.lastMs ?? 0, last) };
		if (replies.length >= THREAD_EMBED_CAP) fetch.add(tid);
	}
	for (const [tid, t] of Object.entries(threads)) {
		if (now - t.lastMs > keepMs) delete threads[tid];
		else if (!inScan.has(tid) && (opts.deep || now - t.lastMs <= lookbackMs)) fetch.add(tid);
	}
	return { threads, fetch: [...fetch] };
}

/**
 * 纯函数：从一次拉取结果里挑出要注入的新消息，并给出新的游标与 seen。
 * 重叠窗口（E3，2026-12-10 核对）：游标往回看 overlapMs（默认 120s，可配），窗口内的消息按 id（seen）去重——
 * create_time 只到分钟、消息也可能晚到列表里，窗口内晚到的照样注入、已注入的不重复。
 */
export function selectNew(msgs: Msg[], lease: Pick<Lease, "cursorMs" | "seen" | "sent" | "baseline">, overlapMs = cfg.overlapMs) {
	const seen = new Set(lease.seen);
	const sent = new Set(lease.sent);
	let cursorMs = lease.cursorMs;
	const inject: Msg[] = [];
	for (const m of [...msgs].sort((a, b) => a.ms - b.ms)) {
		if (seen.has(m.id) || m.ms < lease.cursorMs - overlapMs) continue;
		seen.add(m.id);
		cursorMs = Math.max(cursorMs, m.ms);
		if (lease.baseline || m.deleted || sent.has(m.id)) continue;
		inject.push(m);
	}
	return { inject, cursorMs, seen: [...seen].slice(-MAX_IDS) };
}

/** 名字 → open_id 列表（同名多人时多个）。 */
export type Members = Map<string, string[]>;

export function addMember(m: Members, name: string, id: string): void {
	if (!name || !id.startsWith("ou_")) return;
	const ids = m.get(name) ?? [];
	if (!ids.includes(id)) m.set(name, [...ids, id]);
}

const NO_AUTO_AT = new Set(["all", "所有人", "全体成员"]);

/**
 * 把正文里的「@姓名」换成飞书提及 `<at user_id="ou_xxx">姓名</at>`（2026-12-02 补）：
 * lark-cli --markdown 只认 <at> 语法，纯文本 @姓名 发出去是灰色文字、对方收不到提醒。
 * 只换群成员里唯一的名字（最长优先）；同名多人留原样报 ambiguous；已有 <at>…</at>、行内代码与代码块里的不动；@所有人 不自动换。
 */
export function linkMentions(text: string, members: Members): { text: string; linked: string[]; ambiguous: string[] } {
	const names = [...members.keys()].filter((n) => n && !NO_AUTO_AT.has(n)).sort((a, b) => b.length - a.length);
	const linked = new Set<string>();
	const ambiguous = new Set<string>();
	if (!names.length || !text.includes("@")) return { text, linked: [], ambiguous: [] };
	const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`@(${names.map(esc).join("|")})`, "g");
	// 受保护片段：代码块、行内代码、已有的 <at>…</at>
	const parts = text.split(/(```[\s\S]*?```|`[^`\n]*`|<at\b[^>]*>[\s\S]*?<\/at>)/);
	const out = parts.map((p, i) =>
		i % 2 === 1
			? p
			: p.replace(re, (all, name: string) => {
					const ids = members.get(name) ?? [];
					if (ids.length !== 1) {
						ambiguous.add(name);
						return all;
					}
					linked.add(name);
					return `<at user_id="${ids[0]}">${name}</at>`;
				}),
	);
	return { text: out.join(""), linked: [...linked], ambiguous: [...ambiguous] };
}

/**
 * 一次 lark-cli 列表返回是否表明还有更多没拉到（2026-12 实测：`--page-all --page-limit N` 到上限时仍保留
 * data.has_more=true，且 meta.pagination.complete=false；拉完时 has_more=false、complete=true）。
 */
export function hasMore(resp: any): boolean {
	return resp?.data?.has_more === true || resp?.meta?.pagination?.complete === false;
}
