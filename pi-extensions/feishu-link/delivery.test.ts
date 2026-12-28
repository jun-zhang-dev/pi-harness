// feishu-link 的送达确认：发出 ≠ 送达，看到带同一 deliveryKey 的 message_end 才记已见、推进游标；没确认时何时重发、迟到与重复的确认、换会话。
// 假 lark-cli 只答消息列表与表情；时钟是假的，轮询由用例手动推进。跑法：bun test ./pi-extensions/feishu-link/delivery.test.ts
import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T = mkdtempSync(join(tmpdir(), "fl-dlv-")), bin = join(T, "lark-cli");
writeFileSync(
	bin,
	`#!/usr/bin/env bash
case "$*" in
  "auth status"*) echo '{"identities":{"user":{"openId":"ou_self"}}}' ;;
  "api GET /open-apis/im/v1/chats/"*) echo '{"code":0,"data":{"name":"测试群"}}' ;;
  "im +chat-messages-list"*) cat "${T}/list.json" ;;
  "im reactions batch_query"*) cat "${T}/react.json" ;;
  "im +chat-members-list"*) echo '{"ok":true,"data":{"users":[]}}' ;;
  *) echo '{"ok":false}'; exit 1 ;;
esac
`,
);
chmodSync(bin, 0o755);
const ENV: Record<string, string | undefined> = {
	PI_FEISHU_LARK_CLI: bin, PI_FEISHU_LINK_DIR: join(T, "links"), PI_FEISHU_PREFIX: "",
	PI_FEISHU_POLL_SEC: "3600", PI_FEISHU_THREAD_SCAN_SEC: "0", PI_FEISHU_TAKEOVER_MS: "3600000", PI_FEISHU_REACTION_EVERY: "0",
	PI_FEISHU_DOC_EVENTS: undefined, PI_FEISHU_OBJ_EVENTS: undefined,
	PI_FEISHU_DELIVERY_TIMEOUT_MS: undefined, // 用缺省的 10 秒
	PI_WORKER: undefined,
	PI_WAKE_HOLD_SEC: "0", // 本文件用假时钟大步快进，别当成休眠；醒来等待单独有用例
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
const setEnv = (e: Record<string, string | undefined>) => {
	for (const [k, v] of Object.entries(e)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
};
setEnv(ENV);
const node = (type: string) => (o: any = {}) => ({ type, ...o });
mock.module("typebox", () => ({
	Type: { Object: (properties: any) => ({ type: "object", properties }), String: node("string"), Boolean: node("boolean"), Number: node("number"), Optional: (s: any) => s },
}));
const mod = await import(`${import.meta.dir}/index.ts?delivery`);
process.env.PI_FEISHU_DELIVERY_TIMEOUT_MS = "1";
const low = await import(`${import.meta.dir}/index.ts?delivery-floor`);
delete process.env.PI_FEISHU_DELIVERY_TIMEOUT_MS;

let now = Date.now();
const tick = (ms: number) => setSystemTime(new Date((now += ms)));
beforeEach(() => tick(0));
const hosts: Host[] = [];
afterAll(async () => {
	for (const h of hosts) await h.handlers.session_shutdown!({ reason: "quit" });
	setSystemTime();
	setEnv(saved);
	rmSync(T, { recursive: true, force: true });
});

type Mode = "silent" | "sync" | "throw";
interface Host { handlers: Record<string, (ev: any, ctx?: any) => any>; commands: Record<string, any>; sent: any[]; opts: any[]; entries: any[]; mode: Mode; poll: () => Promise<void>; state: () => any }
/** 一个扩展实例。mode：silent = 收下但不确认；sync = 在 sendMessage 里就确认；throw = 同步抛错。 */
function host(m: any = mod): Host {
	let active: string[] = [];
	const h: Host = { handlers: {}, commands: {}, sent: [], opts: [], entries: [], mode: "silent", poll: async () => {}, state: () => null };
	m.default({
		on: (ev: string, f: any) => (h.handlers[ev] = f),
		registerTool: () => {},
		registerCommand: (n: string, o: any) => (h.commands[n] = o),
		appendEntry: (customType: string, data: any) => h.entries.push({ type: "custom", customType, data }),
		getActiveTools: () => active,
		setActiveTools: (a: string[]) => (active = a),
		sendMessage: (msg: any, o: any) => {
			if (h.mode === "throw") throw new Error("模拟注入失败");
			h.sent.push(msg);
			h.opts.push(o);
			if (h.mode === "sync") confirm(h, msg);
		},
	});
	h.poll = m.testHooks.pollOnce;
	h.state = m.testHooks.state;
	hosts.push(h);
	return h;
}
const confirm = (h: Host, msg: any, over: object = {}) => h.handlers.message_end!({ type: "message_end", message: { role: "custom", ...msg, ...over } });
/** idle 不给 = 宿主没有 isIdle */
const ctx = (h: Host, id: string, idle?: () => boolean): any => ({
	mode: "tui", hasUI: true, ...(idle ? { isIdle: idle } : {}),
	ui: { notify: () => {}, setStatus: () => {} },
	sessionManager: { getSessionId: () => id, getEntries: () => h.entries },
});
const busy = () => false, idle = () => true;
const list = (...msgs: any[]) => writeFileSync(join(T, "list.json"), JSON.stringify({ ok: true, data: { messages: msgs, has_more: false } }));
const msg = (id: string, o: { from?: string; deleted?: boolean; ms?: number } = {}) => ({
	message_id: id, msg_type: "text", create_time: String(o.ms ?? now + 1000), sender: { id: o.from ?? "ou_x", name: "李四" }, content: `内容 ${id}`, deleted: !!o.deleted,
});
const lease = (chat: string) => JSON.parse(readFileSync(join(T, "links", `${chat}.json`), "utf8"));
/** 接上一个空群、跑完基线轮询 */
async function link(h: Host, chat: string, c: any) {
	list();
	await h.handlers.session_start!({ reason: "startup" }, c);
	await h.commands["feishu-link"].handler(chat, c);
	await h.poll();
}

test("没确认的消息不记已见、不动游标；确认要到下一轮轮询才落租约，之后不再发", async () => {
	const h = host();
	await link(h, "oc_wait", ctx(h, "wait", busy));
	const before = lease("oc_wait").cursorMs;
	list(msg("om_w1"));
	await h.poll();
	await h.poll();
	expect(h.sent.map((m) => [m.customType, m.details.deliveryKey])).toEqual([["feishu-inbound", "feishu:messages:oc_wait:om_w1"]]);
	expect(h.opts[0]).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	expect(lease("oc_wait")).toMatchObject({ seen: [], cursorMs: before });
	confirm(h, h.sent[0]);
	expect(lease("oc_wait")).toMatchObject({ seen: [], cursorMs: before }); // 确认当时不写租约
	await h.poll();
	expect(lease("oc_wait").seen).toEqual(["om_w1"]);
	expect(lease("oc_wait").cursorMs).toBeGreaterThan(before);
	expect(lease("oc_wait").injected.map((r: any) => r.id)).toEqual(["om_w1"]);
	await h.poll();
	expect(h.sent.length).toBe(1);
});

test("重发要明确空闲且距上次发出满 10 秒，仍用同一个 key；拿不到 isIdle 或忙时等多久都不发", async () => {
	const h = host();
	const c = ctx(h, "gate");
	await link(h, "oc_gate", c);
	list(msg("om_g1"));
	await h.poll();
	expect(h.sent.length).toBe(1); // 首次不看空闲
	tick(60_000);
	await h.poll();
	c.isIdle = busy;
	await h.poll();
	expect(h.sent.length).toBe(1);
	c.isIdle = idle;
	await h.poll();
	expect(h.sent.length).toBe(2);
	tick(9_999); // 从第二次发出重新计时
	await h.poll();
	expect(h.sent.length).toBe(2);
	tick(1);
	await h.poll();
	expect(h.sent.length).toBe(3);
	expect(new Set(h.sent.map((m) => m.details.deliveryKey))).toEqual(new Set(["feishu:messages:oc_gate:om_g1"]));
	expect(lease("oc_gate").seen).toEqual([]);
});

test("超时下限 100 毫秒：环境变量给得再小也不低于它", async () => {
	const h = host(low);
	await link(h, "oc_floor", ctx(h, "floor", idle));
	list(msg("om_f1"));
	await h.poll();
	tick(99);
	await h.poll();
	expect(h.sent.length).toBe(1);
	tick(1);
	await h.poll();
	expect(h.sent.length).toBe(2);
});

test("重发之后第一次的确认才到、第二次的隔一轮也到：只记一次，不再发", async () => {
	const h = host();
	await link(h, "oc_late", ctx(h, "late", idle));
	list(msg("om_l1"));
	await h.poll();
	tick(10_000);
	await h.poll();
	expect(h.sent.length).toBe(2);
	confirm(h, h.sent[0]);
	tick(20_000);
	await h.poll();
	expect(lease("oc_late").seen).toEqual(["om_l1"]);
	confirm(h, h.sent[1]);
	tick(20_000);
	await h.poll();
	expect(lease("oc_late").seen).toEqual(["om_l1"]);
	expect(lease("oc_late").injected.length).toBe(1);
	expect(h.sent.length).toBe(2);
});

test("重发那次在 sendMessage 里就确认：同一轮记已见", async () => {
	const h = host();
	await link(h, "oc_resync", ctx(h, "resync", idle));
	list(msg("om_r1"));
	await h.poll();
	tick(10_000);
	h.mode = "sync";
	await h.poll();
	expect(lease("oc_resync").seen).toEqual(["om_r1"]);
	expect(h.sent.length).toBe(2);
});

test("别的角色、没有 key、key 不同的 message_end 不算；现状：不看 customType，key 对就认", async () => {
	const h = host();
	await link(h, "oc_alien", ctx(h, "alien", busy));
	list(msg("om_a1"));
	await h.poll();
	const m = h.sent[0];
	for (const over of [
		{ role: "assistant" }, { role: "user" }, { details: undefined }, { details: { ...m.details, deliveryKey: undefined } },
		{ details: { deliveryKey: 1 } }, { details: { deliveryKey: "feishu:messages:oc_alien:om_a2" } }, { details: { deliveryKey: "messages:oc_alien:om_a1" } },
	]) confirm(h, m, over);
	h.handlers.message_end!({ type: "message_end" });
	await h.poll();
	expect(lease("oc_alien").seen).toEqual([]);
	confirm(h, m, { customType: "job-done" });
	await h.poll();
	expect(lease("oc_alien").seen).toEqual(["om_a1"]);
	expect(h.sent.length).toBe(1);
});

test("现状：没发过的 key 见到确认也记着——之后拉到的那批不注入、直接记已见", async () => {
	const h = host();
	await link(h, "oc_early", ctx(h, "early", busy));
	confirm(h, { customType: "feishu-inbound", details: { deliveryKey: "feishu:messages:oc_early:om_e1" } });
	list(msg("om_e1"));
	await h.poll();
	expect(h.sent.length).toBe(0);
	expect(lease("oc_early").seen).toEqual(["om_e1"]);
});

test("等确认时又来新消息：新消息单独成批，不带上已发出的；两批各认各的确认，全认了游标才走到底", async () => {
	const h = host();
	await link(h, "oc_batch", ctx(h, "batch", busy));
	const before = lease("oc_batch").cursorMs;
	const m1 = msg("om_b1"), m2 = msg("om_b2", { ms: now + 2000 });
	list(m1);
	await h.poll();
	list(m1, m2);
	await h.poll();
	await h.poll();
	expect(h.sent.map((m) => m.details.ids)).toEqual([["om_b1"], ["om_b2"]]);
	confirm(h, h.sent[1]); // 后一批先确认：记已见，但游标不越过没确认的 om_b1
	await h.poll();
	expect(lease("oc_batch")).toMatchObject({ seen: ["om_b2"], cursorMs: before });
	confirm(h, h.sent[0]);
	await h.poll();
	expect(lease("oc_batch").seen.sort()).toEqual(["om_b1", "om_b2"]);
	expect(lease("oc_batch").cursorMs).toBe(m2.create_time ? Number(m2.create_time) : 0);
	expect(lease("oc_batch").injected.map((r: any) => r.id).sort()).toEqual(["om_b1", "om_b2"]);
	await h.poll();
	expect(h.sent.length).toBe(2);
});

test("没确认的那批空闲且超时才用同一个 key 重发，不带新消息；拉取结果里已经没有它也照样重发；重启后没确认的补发、确认过的不再发", async () => {
	const h = host();
	let idling = false;
	await link(h, "oc_again", ctx(h, "again", () => idling));
	const m1 = msg("om_c1"), m2 = msg("om_c2", { ms: now + 2000 });
	list(m1);
	await h.poll();
	list(m2);
	await h.poll();
	idling = true;
	tick(10_000);
	await h.poll();
	expect(h.sent.map((m) => m.details.ids)).toEqual([["om_c1"], ["om_c2"], ["om_c1"], ["om_c2"]]);
	expect(h.sent[2].details.deliveryKey).toBe(h.sent[0].details.deliveryKey);
	confirm(h, h.sent[1]);
	await h.poll();
	expect(lease("oc_again").seen).toEqual(["om_c2"]);
	await h.handlers.session_shutdown!({ reason: "quit" });
	const h2 = host();
	list(m1, m2);
	await h2.handlers.session_start!({ reason: "resume" }, ctx(h, "again", busy));
	await h2.poll();
	expect(h2.sent.map((m) => m.details.ids)).toEqual([["om_c1"]]);
});

test("同步抛错不算发出：忙时、时间没走也在下一轮就再发", async () => {
	const h = host();
	await link(h, "oc_thr", ctx(h, "thr", busy));
	list(msg("om_t1"));
	h.mode = "throw";
	await h.poll();
	expect(lease("oc_thr").seen).toEqual([]);
	h.mode = "silent";
	await h.poll();
	await h.poll(); // 这次发出了，回到等确认
	expect(h.sent.length).toBe(1);
	confirm(h, h.sent[0]);
	await h.poll();
	expect(lease("oc_thr").seen).toEqual(["om_t1"]);
});

test("重发时抛错：下一轮马上可以再发；第一次的确认这时才到照样认", async () => {
	const h = host();
	let idling = true;
	await link(h, "oc_rethrow", ctx(h, "rethrow", () => idling));
	list(msg("om_x1"));
	await h.poll();
	tick(10_000);
	h.mode = "throw";
	await h.poll();
	h.mode = "silent";
	idling = false;
	await h.poll();
	expect(h.sent.length).toBe(2);
	tick(10_000);
	idling = true;
	h.mode = "throw";
	await h.poll();
	h.mode = "silent";
	confirm(h, h.sent[0]);
	await h.poll();
	expect(lease("oc_rethrow").seen).toEqual(["om_x1"]);
	expect(h.sent.length).toBe(2);
});

test("重开会话、换会话都不忘没确认的：忙时不补发，空闲且满 10 秒才重发；旧投递的确认晚到仍然认", async () => {
	const h = host();
	await link(h, "oc_re", ctx(h, "re", busy));
	list(msg("om_o1"));
	await h.poll();
	expect(h.sent.length).toBe(1);

	await h.handlers.session_shutdown!({ reason: "quit" });
	await h.handlers.session_start!({ reason: "resume" }, ctx(h, "re", busy));
	await h.poll();
	expect(h.state().chatId).toBe("oc_re");
	expect(h.sent.length).toBe(1);

	const own = h.entries;
	h.entries = []; // 去一个没绑飞书的会话再回来
	await h.handlers.session_shutdown!({ reason: "switch" });
	await h.handlers.session_start!({ reason: "switch" }, ctx(h, "re-other", idle));
	expect(h.state()).toBeNull();
	h.entries = own;
	tick(9_999);
	await h.handlers.session_start!({ reason: "switch" }, ctx(h, "re", idle));
	await h.poll();
	expect(h.sent.length).toBe(1);
	tick(1);
	await h.poll();
	expect(h.sent.length).toBe(2);

	await h.handlers.session_shutdown!({ reason: "quit" });
	confirm(h, h.sent[0]);
	await h.handlers.session_start!({ reason: "resume" }, ctx(h, "re", idle));
	await h.poll();
	expect(lease("oc_re").seen).toEqual(["om_o1"]);
	expect(h.sent.length).toBe(2);
});

test("撤回事件没确认：留在待发里，忙时不重发；超时重发不标「第 N 次重发」；确认后下一轮才从跟踪表删掉", async () => {
	const h = host();
	let idling = false;
	await link(h, "oc_rc", ctx(h, "rc", () => idling));
	const m1 = msg("om_rc1");
	list(m1);
	h.mode = "sync";
	await h.poll();
	h.mode = "silent";
	const recalls = () => h.sent.filter((m) => m.details.kind === "recall");
	list({ ...m1, deleted: true });
	await h.poll();
	expect(recalls().map((m) => m.details.deliveryKey)).toEqual(["feishu:recall:om_rc1"]);
	tick(10_000);
	await h.poll();
	expect(recalls().length).toBe(1);
	idling = true;
	await h.poll();
	expect(recalls().length).toBe(2);
	expect(recalls()[1].content).toBe(recalls()[0].content);
	expect(lease("oc_rc").injected.map((r: any) => r.id)).toEqual(["om_rc1"]);
	confirm(h, recalls()[0]);
	confirm(h, recalls()[1]);
	tick(20_000);
	await h.poll();
	await h.poll();
	expect(lease("oc_rc").injected).toEqual([]);
	expect(recalls().length).toBe(2);
});

test("表情回复没确认：不记已见，忙时不重发；确认后下一次查询才记，不再报", async () => {
	process.env.PI_FEISHU_REACTION_EVERY = "1";
	try {
		const react = (...ops: string[]) => writeFileSync(join(T, "react.json"), JSON.stringify({ ok: true, data: { fail_msg_reaction_details: [], success_msg_reaction_details: [
			{ message_id: "om_mine", has_more: false, message_reaction_items: ops.map((op) => ({ emoji_type: "OK", action_time: "1", operator: { operator_id: op } })) },
		] } }));
		react();
		const h = host();
		await link(h, "oc_react", ctx(h, "react", busy));
		h.mode = "sync";
		list(msg("om_mine", { from: "ou_self" }));
		await h.poll();
		h.mode = "silent";
		const n0 = h.sent.length;
		react("ou_x");
		await h.poll();
		tick(20_000);
		await h.poll();
		expect(h.sent.length).toBe(n0 + 1);
		expect(h.sent[n0].details).toMatchObject({ kind: "reaction", deliveryKey: "feishu:reactions:oc_react:om_mine:ou_x:OK" });
		expect(lease("oc_react").reactSeen.om_mine).toEqual([]);
		confirm(h, h.sent[n0]);
		await h.poll();
		await h.poll();
		expect(lease("oc_react").reactSeen.om_mine).toEqual(["OK|ou_x"]);
		expect(h.sent.length).toBe(n0 + 1);
	} finally {
		process.env.PI_FEISHU_REACTION_EVERY = "0";
	}
});

test("新的扩展实例（宿主换会话、/reload 都会重建）：没确认的不等空闲、不等超时，马上补发", async () => {
	const h = host();
	await link(h, "oc_fresh", ctx(h, "fresh", busy));
	list(msg("om_n1"));
	await h.poll();
	await h.handlers.session_shutdown!({ reason: "reload" });
	const h2 = host();
	h2.entries = h.entries;
	await h2.handlers.session_start!({ reason: "reload" }, ctx(h2, "fresh", busy));
	await h2.poll();
	expect(h2.sent.map((m) => m.details.deliveryKey)).toEqual(["feishu:messages:oc_fresh:om_n1"]);
	confirm(h2, h2.sent[0]);
	await h2.poll();
	expect(lease("oc_fresh").seen).toEqual(["om_n1"]);
	expect(h2.sent.length).toBe(1);
});

test("醒来等待：睡过之后 60 秒内照常拉取、不注入、不记已见、状态里说明；放行后攒下的合成一批", async () => {
	const saved = process.env.PI_WAKE_HOLD_SEC;
	delete process.env.PI_WAKE_HOLD_SEC; // 缺省 60 秒
	const h = host();
	if (saved !== undefined) process.env.PI_WAKE_HOLD_SEC = saved;
	const notes: string[] = [];
	const c: any = ctx(h, "wake", idle);
	c.hasUI = true;
	c.ui = { notify: (m: string) => notes.push(m), setStatus: () => {} };
	const status = async () => {
		notes.length = 0;
		await h.commands["feishu-status"].handler("", c);
		return notes.join("\n");
	};
	const real = globalThis.setInterval;
	let beat = () => { throw new Error("会话开始没有起拍"); };
	(globalThis as any).setInterval = (f: any, ms: number) => {
		if (ms !== 5000) return real(f, ms);
		beat = f;
		return real(() => {}, 3600_000);
	};
	list();
	try {
		await h.handlers.session_start!({ reason: "startup" }, c);
		await h.commands["feishu-link"].handler("oc_wake", c);
	} finally { globalThis.setInterval = real; }
	await h.poll();
	const before = lease("oc_wake").cursorMs;
	expect(await status()).not.toContain("刚从休眠醒来");
	tick(3_600_000); // 合盖；这一轮轮询比醒来那一拍先跑
	const m1 = msg("om_z1");
	list(m1);
	await h.poll();
	beat();
	expect(await status()).toContain("刚从休眠醒来：约 60 秒后开始往会话里送");
	const m2 = msg("om_z2", { ms: now + 2000 });
	list(m1, m2);
	for (let i = 0; i < 11; i++) { tick(5000); beat(); }
	await h.poll();
	expect(h.sent.length).toBe(0);
	expect(lease("oc_wake")).toMatchObject({ seen: [], cursorMs: before });
	expect(mod.testHooks.poll!().due - now).toBe(5200); // 到点就拉，不等平时的间隔（这里是一小时）
	tick(5000);
	beat();
	await h.poll();
	expect(h.sent.map((m) => m.details.ids)).toEqual([["om_z1", "om_z2"]]);
	expect(mod.testHooks.poll!().due - now).toBeGreaterThan(3_000_000); // 放行后回到平时的间隔
	await h.handlers.session_shutdown!({ reason: "quit" });
});
