// session-mail 的送达确认：发出 ≠ 送达，看到带同一 deliveryKey 的 message_end 才把信移进 cur/；没确认时何时重发、迟到与重复的确认、换会话。
// 时钟是假的，收信扫描由用例手动推进。跑法：bun test ./pi-extensions/session-mail/delivery.test.ts
import { afterAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T = mkdtempSync(join(tmpdir(), "sm-dlv-"));
const ENV: Record<string, string | undefined> = {
	PI_SESSION_MAIL_DIR: T, PI_SESSION_FORWARD_DIR: join(T, "fwd"), PI_FEISHU_LINK_DIR: join(T, "fl"),
	PI_SESSION_MAIL_POLL_MS: "3600000", PI_SESSION_MAIL_TAKEOVER_MS: "3600000",
	PI_SESSION_MAIL_DELIVERY_TIMEOUT_MS: undefined, // 用缺省的 10 秒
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
process.env.PI_SESSION_MAIL_DELIVERY_TIMEOUT_MS = "1";
const low = await import(`${import.meta.dir}/index.ts?delivery-floor`);
delete process.env.PI_SESSION_MAIL_DELIVERY_TIMEOUT_MS;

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
interface Host { handlers: Record<string, (ev: any, ctx?: any) => any>; sent: any[]; opts: any[]; mode: Mode; begin: (id: string, idle?: () => boolean) => Promise<any>; scan: (id: string) => Promise<void> }
/** 一个扩展实例。mode：silent = 收下但不确认；sync = 在 sendMessage 里就确认；throw = 同步抛错。 */
function host(m: any = mod): Host {
	const h: Host = {
		handlers: {}, sent: [], opts: [], mode: "silent",
		begin: async (id, idle) => {
			const c = ctx(id, idle);
			await h.handlers.session_start!({ reason: "startup" }, c);
			return c;
		},
		scan: (id) => m.testHooks.scan(id),
	};
	m.default({
		on: (ev: string, f: any) => (h.handlers[ev] = f),
		registerTool: () => {},
		registerCommand: () => {},
		getSessionName: () => "",
		sendMessage: (msg: any, o: any) => {
			if (h.mode === "throw") throw new Error("模拟注入失败");
			h.sent.push(msg);
			h.opts.push(o);
			if (h.mode === "sync") confirm(h, msg);
		},
	});
	hosts.push(h);
	return h;
}
const confirm = (h: Host, msg: any, over: object = {}) => h.handlers.message_end!({ type: "message_end", message: { role: "custom", ...msg, ...over } });
/** idle 不给 = 宿主没有 isIdle */
const ctx = (id: string, idle?: () => boolean) => ({
	mode: "tui", hasUI: true, cwd: `/w/${id}`, ...(idle ? { isIdle: idle } : {}),
	ui: { notify: () => {}, setStatus: () => {} },
	sessionManager: { getSessionId: () => id, getEntries: () => [], getBranch: () => [] },
});
const busy = () => false, idle = () => true;
const box = (to: string, sub = "") => {
	const d = join(T, "mailbox", to, sub);
	return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort() : [];
};
const put = (to: string, id: string) => {
	mkdirSync(join(T, "mailbox", to), { recursive: true });
	writeFileSync(join(T, "mailbox", to, `${id}.json`), JSON.stringify({ id, from: { sessionId: "s0", name: "甲", cwd: "/w/s0" }, to, text: `信 ${id}`, ts: now }));
};

test("没确认的信留在信箱；确认只认自己那封，到下一轮扫描才移进 cur/，之后不再发", async () => {
	const h = host();
	await h.begin("wait", busy);
	put("wait", "w1");
	put("wait", "w2");
	await h.scan("wait");
	await h.scan("wait");
	expect(h.sent.map((m) => [m.customType, m.details.deliveryKey])).toEqual([["session-inbound", "session-mail:w1"], ["session-inbound", "session-mail:w2"]]);
	expect(h.opts[0]).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	expect(box("wait")).toEqual(["w1", "w2"]);
	confirm(h, h.sent[1]);
	expect(box("wait")).toEqual(["w1", "w2"]); // 确认当时不动文件
	await h.scan("wait");
	expect([box("wait"), box("wait", "cur")]).toEqual([["w1"], ["w2"]]);
	confirm(h, h.sent[0]);
	await h.scan("wait");
	await h.scan("wait");
	expect([box("wait"), box("wait", "cur")]).toEqual([[], ["w1", "w2"]]);
	expect(h.sent.length).toBe(2);
});

test("重发要明确空闲且距上次发出满 10 秒，仍用同一个 key；拿不到 isIdle 或忙时等多久都不发", async () => {
	const h = host();
	const c = await h.begin("gate");
	put("gate", "g1");
	await h.scan("gate");
	expect(h.sent.length).toBe(1); // 首次不看空闲
	tick(60_000);
	await h.scan("gate");
	c.isIdle = busy;
	await h.scan("gate");
	expect(h.sent.length).toBe(1);
	c.isIdle = idle;
	await h.scan("gate");
	expect(h.sent.length).toBe(2);
	tick(9_999); // 从第二次发出重新计时
	await h.scan("gate");
	expect(h.sent.length).toBe(2);
	tick(1);
	await h.scan("gate");
	expect(h.sent.length).toBe(3);
	expect(new Set(h.sent.map((m) => m.details.deliveryKey))).toEqual(new Set(["session-mail:g1"]));
	expect(box("gate")).toEqual(["g1"]);
});

test("超时下限 100 毫秒：环境变量给得再小也不低于它", async () => {
	const h = host(low);
	await h.begin("floor", idle);
	put("floor", "f1");
	await h.scan("floor");
	tick(99);
	await h.scan("floor");
	expect(h.sent.length).toBe(1);
	tick(1);
	await h.scan("floor");
	expect(h.sent.length).toBe(2);
});

test("重发之后第一次的确认才到、第二次的隔一轮也到：只移一次，不再发", async () => {
	const h = host();
	await h.begin("late", idle);
	put("late", "l1");
	await h.scan("late");
	tick(10_000);
	await h.scan("late");
	expect(h.sent.length).toBe(2);
	confirm(h, h.sent[0]);
	tick(20_000);
	await h.scan("late");
	expect([box("late"), box("late", "cur")]).toEqual([[], ["l1"]]);
	confirm(h, h.sent[1]);
	tick(20_000);
	await h.scan("late");
	expect([box("late"), box("late", "cur")]).toEqual([[], ["l1"]]);
	expect(h.sent.length).toBe(2);
});

test("重发那次在 sendMessage 里就确认：同一轮移进 cur/", async () => {
	const h = host();
	await h.begin("resync", idle);
	put("resync", "r1");
	await h.scan("resync");
	tick(10_000);
	h.mode = "sync";
	await h.scan("resync");
	expect([box("resync"), box("resync", "cur")]).toEqual([[], ["r1"]]);
	expect(h.sent.length).toBe(2);
});

test("不是这封的 message_end 都不算：别的角色、别的 customType、没有 key、key 不同", async () => {
	const h = host();
	await h.begin("alien", busy);
	put("alien", "a1");
	await h.scan("alien");
	const m = h.sent[0];
	for (const over of [
		{ role: "assistant" }, { role: "user" }, { customType: "job-done" }, { customType: "feishu-inbound" }, { customType: undefined },
		{ details: undefined }, { details: {} }, { details: { ...m.details, deliveryKey: undefined } }, { details: { deliveryKey: 1 } }, { details: { deliveryKey: "session-mail:a2" } },
	]) confirm(h, m, over);
	h.handlers.message_end!({ type: "message_end" });
	await h.scan("alien");
	expect(box("alien")).toEqual(["a1"]);
	confirm(h, m);
	await h.scan("alien");
	expect(box("alien", "cur")).toEqual(["a1"]);
	expect(h.sent.length).toBe(1);
});

test("现状：没发过的 key 见到确认也记着——之后到的同编号信不注入、直接移进 cur/；key 不带前缀也认", async () => {
	const h = host();
	await h.begin("early", busy);
	confirm(h, { customType: "session-inbound", details: { deliveryKey: "session-mail:e1" } });
	confirm(h, { customType: "session-inbound", details: { deliveryKey: "e2" } });
	put("early", "e1");
	put("early", "e2");
	put("early", "e3");
	await h.scan("early");
	expect(h.sent.map((m) => m.details.id)).toEqual(["e3"]);
	expect(box("early", "cur")).toEqual(["e1", "e2"]);
});

test("同步抛错不算发出：忙时、时间没走也在下一轮就再发；前一封抛错不挡后一封", async () => {
	const h = host();
	await h.begin("thr", busy);
	put("thr", "t1");
	h.mode = "throw";
	await h.scan("thr");
	expect(box("thr")).toEqual(["t1"]);
	h.mode = "silent";
	put("thr", "t2");
	await h.scan("thr");
	await h.scan("thr"); // 这次发出了，回到等确认
	expect(h.sent.map((m) => m.details.id)).toEqual(["t1", "t2"]);
	confirm(h, h.sent[0]);
	await h.scan("thr");
	expect([box("thr"), box("thr", "cur")]).toEqual([["t2"], ["t1"]]);
});

test("重发时抛错：下一轮马上可以再发；第一次的确认这时才到照样认", async () => {
	const h = host();
	const c = await h.begin("rethrow", idle);
	put("rethrow", "x1");
	put("rethrow", "x2");
	await h.scan("rethrow");
	tick(10_000);
	h.mode = "throw";
	await h.scan("rethrow");
	h.mode = "silent";
	c.isIdle = busy;
	confirm(h, h.sent[0]);
	await h.scan("rethrow");
	expect([box("rethrow"), box("rethrow", "cur")]).toEqual([["x2"], ["x1"]]);
	expect(h.sent.map((m) => m.details.id)).toEqual(["x1", "x2", "x2"]);
});

test("重开会话：没确认的马上重发，忙时、同一个 ctx 也一样；旧投递的确认晚到仍然认", async () => {
	const h = host();
	const c = await h.begin("re", busy);
	put("re", "o1");
	await h.scan("re");
	expect(h.sent.length).toBe(1);
	await h.handlers.session_start!({ reason: "resume" }, c); // 登记完就扫一轮
	expect(h.sent.length).toBe(2);

	await h.handlers.session_shutdown!({ reason: "quit" });
	await h.begin("re", busy);
	expect(h.sent.length).toBe(3);

	await h.begin("re-other", busy); // 去别的会话：不发那边的信
	confirm(h, h.sent[0]);
	expect(box("re")).toEqual(["o1"]);
	await h.begin("re", busy); // 回来：已确认过，只移走不重发
	expect([box("re"), box("re", "cur")]).toEqual([[], ["o1"]]);
	expect(h.sent.length).toBe(3);
	expect(new Set(h.sent.map((m) => m.details.deliveryKey)).size).toBe(1);
});

test("新的扩展实例（宿主换会话、/reload 都会重建）：没确认的不等空闲、不等超时，马上补发", async () => {
	const h = host();
	await h.begin("fresh", busy);
	put("fresh", "n1");
	await h.scan("fresh");
	await h.handlers.session_shutdown!({ reason: "reload" });
	const h2 = host();
	await h2.begin("fresh", busy);
	expect(h2.sent.map((m) => m.details.deliveryKey)).toEqual(["session-mail:n1"]);
	confirm(h2, h2.sent[0]);
	await h2.scan("fresh");
	expect([box("fresh"), box("fresh", "cur")]).toEqual([[], ["n1"]]);
});

test("醒来等待：睡过之后 60 秒内来信留在信箱、不注入；放行后的扫描补上", async () => {
	const saved = process.env.PI_WAKE_HOLD_SEC;
	delete process.env.PI_WAKE_HOLD_SEC; // 缺省 60 秒
	const h = host();
	if (saved !== undefined) process.env.PI_WAKE_HOLD_SEC = saved;
	const real = globalThis.setInterval;
	let beat = () => { throw new Error("会话开始没有起拍"); };
	(globalThis as any).setInterval = (f: any, ms: number) => {
		if (ms !== 5000) return real(f, ms);
		beat = f;
		return real(() => {}, 3600_000);
	};
	try { await h.begin("wake", idle); } finally { globalThis.setInterval = real; }
	tick(3_600_000); // 合盖；这一轮扫描比醒来那一拍先跑
	put("wake", "z1");
	await h.scan("wake");
	for (let i = 0; i < 11; i++) { beat(); tick(5000); }
	beat();
	await h.scan("wake");
	expect([h.sent.length, box("wake"), box("wake", "cur")]).toEqual([0, ["z1"], []]);
	tick(5000);
	beat();
	await h.scan("wake");
	expect(h.sent.map((m) => m.details.deliveryKey)).toEqual(["session-mail:z1"]);
	await h.handlers.session_shutdown!({ reason: "quit" });
});
