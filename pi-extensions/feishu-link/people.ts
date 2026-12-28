/**
 * 认人：本人 open_id、见过的发言人名字、当前会话的成员表。只有本文件写这几样。
 */
import { deepFind, parseJson } from "./lark.ts";
import { addMember, type Members, type Msg } from "./messages.ts";
import type { Session } from "./session.ts";

export type People = ReturnType<typeof createPeople>;

export function createPeople(ses: Session) {
	let selfId = "";
	/** open_id → 名字（从轮询到的消息里来，用于标评论人 / 画板操作人） */
	const names = new Map<string, string>();
	/** 当前会话的成员表（@ 转换用）：群成员列表 + 见过的发言人；chatId 变了或超过 10 分钟重拉 */
	let members: Members = new Map();
	let membersOf = "";
	let membersAt = 0;

	async function loadSelf(): Promise<void> {
		if (selfId) return;
		const r = await ses.run(["auth", "status"], "", 20_000);
		const id = deepFind(parseJson(r.stdout), (k, v) => k === "openId" && typeof v === "string");
		if (id) selfId = id;
	}

	async function ensureMembers(chatId: string): Promise<void> {
		if (membersOf === chatId && Date.now() - membersAt < 10 * 60_000) return;
		const r = await ses.run(["im", "+chat-members-list", "--as", "user", "--chat-id", chatId, "--page-all", "--format", "json"], "", 20_000);
		const users: any[] = deepFind(parseJson(r.stdout), (k, v) => k === "users" && Array.isArray(v)) ?? [];
		if (r.code !== 0 || !users.length) return; // 拉不到就沿用旧表，下次再试
		const m: Members = new Map();
		for (const u of users) addMember(m, String(u?.name ?? ""), String(u?.member_id ?? u?.open_id ?? ""));
		members = m;
		membersOf = chatId;
		membersAt = Date.now();
	}

	/** 按时间顺序记下 open_id → 名字（后出现的为准） */
	function noteNames(msgs: Msg[]): void {
		for (const m of [...msgs].sort((a, b) => a.ms - b.ms)) {
			if (m.senderId && m.senderName && m.senderName !== m.senderId) names.set(m.senderId, m.senderName);
		}
	}

	return {
		get selfId() { return selfId; },
		get members() { return members; },
		get membersOf() { return membersOf; },
		names,
		loadSelf,
		ensureMembers,
		noteNames,
	};
}
