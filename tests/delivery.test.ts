// 送达确认的共用件 lib/delivery.ts：何时发、何时算送达、何时重发、记多少，以及“扩展里只有这一份”。三个扩展各自的行为在它们自己的 delivery.test.ts。
// 跑法：bun test ./tests/delivery.test.ts
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Delivery, deliveryTimeoutMs, type DeliveryMessage, type DeliveryOptions } from "../lib/delivery.ts";
import { wakeHoldMs } from "../lib/wake-gate.ts";

let now = 1_000_000;
const tick = (ms: number) => setSystemTime(new Date((now += ms)));
beforeEach(() => tick(0));
afterEach(() => { setSystemTime(); });

type Sent = DeliveryMessage & { display: boolean };
const msg = (content = "x"): DeliveryMessage => ({ customType: "note", content, details: { a: 1 } });
function make(over: Partial<DeliveryOptions> = {}) {
	const sent: Sent[] = [], options: unknown[] = [];
	const h = {
		sent, options, idle: true, onSend: (_m: Sent) => {},
		end: (_e: { message: unknown }) => {},
		confirm: (key: unknown, m: object = {}) => h.end({ message: { role: "custom", customType: "note", details: { deliveryKey: key }, ...m } }),
		d: undefined as unknown as Delivery,
	};
	h.d = new Delivery(
		{ on: (_n, f) => { h.end = f; }, sendMessage: (m, o) => { h.onSend(m); sent.push(m); options.push(o); } },
		{ timeoutMs: 1000, deliverAs: "followUp", ctx: () => ({ isIdle: () => h.idle }), remember: 10, ...over },
	);
	return h;
}

test("发出去的样子：带上 key，其余照调用方给的；排队方式按配置", () => {
	const h = make({ deliverAs: "steer" });
	expect(h.d.send("k", () => msg("正文"))).toBe(false);
	expect(h.sent).toEqual([{ customType: "note", content: "正文", display: true, details: { a: 1, deliveryKey: "k" } }]);
	expect(h.options).toEqual([{ triggerTurn: true, deliverAs: "steer" }]);
});

test("首次不看空闲；重发要空闲且满超时，从最近一次发出算；没到时候连消息都不拼", () => {
	const h = make();
	let built = 0;
	const go = () => h.d.send("k", () => (built++, msg()));
	h.idle = false;
	go();
	tick(5000);
	go();
	expect(built).toBe(1);
	h.idle = true;
	go();
	tick(999);
	go();
	expect(built).toBe(2);
	tick(1);
	go();
	expect([built, h.sent.length]).toEqual([3, 3]);
});

test("没有 ctx、ctx 没有 isIdle：不重发", () => {
	for (const ctx of [() => null, () => undefined, () => ({})]) {
		const h = make({ ctx });
		h.d.send("k", () => msg());
		tick(60_000);
		h.d.send("k", () => msg());
		expect(h.sent.length).toBe(1);
	}
});

test("确认当场跑回调，只跑一次；之后答已送达、不再发", () => {
	const h = make();
	let n = 0;
	const go = () => h.d.send("k", () => msg(), () => n++);
	go();
	tick(1000);
	go(); // 重发过一次，两次的确认先后到
	expect([h.d.confirmed("k"), n]).toEqual([false, 0]);
	h.confirm("k");
	h.confirm("k");
	expect([h.d.confirmed("k"), n]).toEqual([true, 1]);
	tick(1000);
	expect(go()).toBe(true);
	expect(h.sent.length).toBe(2);
});

test("在 sendMessage 里就确认：send 直接答已送达", () => {
	const h = make();
	let n = 0;
	h.onSend = (m) => h.confirm(m.details.deliveryKey);
	expect(h.d.send("k", () => msg(), () => n++)).toBe(true);
	expect(n).toBe(1);
});

test("sendMessage 或拼消息抛错：原样抛出，当没发过，忙时也能马上再发", () => {
	const h = make();
	h.idle = false;
	h.onSend = () => { throw new Error("发不出"); };
	expect(() => h.d.send("k", () => msg())).toThrow("发不出");
	h.onSend = () => {};
	expect(() => h.d.send("k", () => { throw new Error("拼不出"); })).toThrow("拼不出");
	h.d.send("k", () => msg());
	expect(h.sent.length).toBe(1);
});

test("不认的确认：别的角色、没有 key、key 不是字符串、没有消息；给了 customType 就只认它，不给就只看 key", () => {
	const any = make(), only = make({ customType: "note" });
	for (const h of [any, only]) {
		h.confirm("k", { role: "assistant" });
		h.confirm(undefined);
		h.confirm(1);
		h.confirm("k", { details: undefined });
		h.end({ message: undefined });
		expect(h.d.confirmed("k")).toBe(false);
		h.confirm("k", { customType: "other" });
	}
	expect([any.d.confirmed("k"), only.d.confirmed("k")]).toEqual([true, false]);
});

test("remember：0 只认正在等的，确认完同一个 key 可以再用；否则没发过的也记，超出个数忘掉最早的", () => {
	const none = make({ remember: 0 });
	let n = 0;
	const go = () => none.d.send("k", () => msg(), () => n++);
	none.confirm("k");
	go();
	none.confirm("k");
	expect(n).toBe(1);
	none.idle = false;
	go(); // 下一次用同一个 key：是新的一条
	expect(none.sent.length).toBe(2);
	none.confirm("k");
	expect(n).toBe(2);
	expect(none.d.confirmed("k")).toBe(false);

	const two = make({ remember: 2 });
	for (const k of ["a", "b", "c"]) two.confirm(k);
	expect(["a", "b", "c"].map((k) => two.d.confirmed(k))).toEqual([false, true, true]);
	expect(two.d.send("b", () => msg())).toBe(true);
	expect(two.sent.length).toBe(0);
});

test("clear：忘掉没确认的，忙时也能马上再发，旧回调不再跑；确认过的还记着", () => {
	const h = make();
	h.idle = false;
	let n = 0;
	h.d.send("done", () => msg());
	h.confirm("done");
	h.d.send("k", () => msg(), () => n++);
	h.d.clear();
	h.confirm("k");
	expect(n).toBe(0);
	h.d.send("k2", () => msg());
	h.d.clear();
	h.d.send("k2", () => msg());
	expect(h.sent.filter((m) => m.details.deliveryKey === "k2").length).toBe(2);
	expect(h.d.confirmed("done")).toBe(true);
});

test("超时：缺省 10 秒，下限 100 毫秒，看不懂按缺省", () => {
	const name = "PI_TEST_DELIVERY_TIMEOUT_MS";
	try {
		const of = (v: string) => ((process.env[name] = v), deliveryTimeoutMs(name));
		expect(["", "0", "abc", "1", "-5", "100", "2500"].map(of)).toEqual([10_000, 10_000, 10_000, 100, 100, 100, 2500]);
	} finally {
		delete process.env[name];
	}
	expect(deliveryTimeoutMs(name)).toBe(10_000);
});

test("只有这一份：扩展的正式代码不自己订阅 message_end", () => {
	const root = resolve(import.meta.dir, "../pi-extensions");
	const files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.[cm]?tsx?$/.test(f) && !/\.test\.ts$|\.d\.ts$|(^|\/)node_modules\//.test(f));
	expect(files).toContain("job-notify/index.ts"); // 前提：真扫到了
	expect(files.filter((f) => /\.on\(\s*["'`]message_end["'`]/.test(readFileSync(join(root, f), "utf8")))).toEqual([]);
});

// ---- 醒来等待（lib/wake-gate.ts） ----
/** 带走拍的实例：截下闸的计时器手动走拍，时钟是假的 */
function awake(env?: string, over: Partial<DeliveryOptions> = {}) {
	const saved = process.env.PI_WAKE_HOLD_SEC;
	if (env === undefined) delete process.env.PI_WAKE_HOLD_SEC;
	else process.env.PI_WAKE_HOLD_SEC = env;
	const h = make(over);
	if (saved === undefined) delete process.env.PI_WAKE_HOLD_SEC;
	else process.env.PI_WAKE_HOLD_SEC = saved;
	const real = { set: globalThis.setInterval, clear: globalThis.clearInterval };
	const timers: { f: () => void; ms: number; unref: boolean; cleared: boolean }[] = [];
	(globalThis as any).setInterval = (f: () => void, ms: number) => {
		const t = { f, ms, unref: false, cleared: false };
		timers.push(t);
		return Object.assign(t, { unref: () => (t.unref = true) });
	};
	(globalThis as any).clearInterval = (t: { cleared: boolean }) => { t.cleared = true; };
	try { h.d.wake.start(); h.d.wake.start(); } finally { globalThis.setInterval = real.set; }
	/** 醒着过 ms 毫秒：每 5 秒走一拍 */
	const run = (ms: number) => { for (let t = 0; t < ms; t += 5000) { tick(Math.min(5000, ms - t)); timers[0]?.f(); } };
	const stop = () => { try { h.d.wake.stop(); } finally { globalThis.clearInterval = real.clear; } };
	return { h, timers, run, stop };
}

test("醒来等待：睡过之后 60 秒内不发、不登记，不拼消息；放行后照常发；确认过的照样答已送达", () => {
	const { h, timers, run, stop } = awake();
	expect(timers.map((t) => [t.ms, t.unref])).toEqual([[5000, true]]);
	h.d.send("old", () => msg());
	h.confirm("old");
	tick(3_600_000); // 合盖一小时，扫描比醒来那一拍先跑
	let built = 0;
	const go = () => h.d.send("k", () => (built++, msg()));
	expect(go()).toBe(false);
	expect([built, h.d.awaiting("k"), h.d.confirmed("k")]).toEqual([0, false, false]);
	expect(h.d.send("old", () => msg())).toBe(true);
	timers[0]!.f(); // 醒来那一拍
	run(55_000);
	go();
	expect(built).toBe(0);
	run(5000);
	go();
	expect([built, h.d.awaiting("k")]).toEqual([1, true]);
	stop();
	expect(timers[0]!.cleared).toBe(true);
});

test("醒来等待：没确认的那条在等待中不重发；关掉走拍后不再压着", () => {
	const { h, run, stop } = awake();
	h.d.send("k", () => msg());
	run(10_000);
	tick(900_000);
	h.d.send("k", () => msg());
	expect(h.sent.length).toBe(1);
	stop();
	h.d.send("k", () => msg());
	expect(h.sent.length).toBe(2);
});

test("醒来等待：PI_WAKE_HOLD_SEC 改秒数，0 关掉（不起计时器）；没 start 的从不压着", () => {
	expect([undefined, "", "abc", "-1", "0", "5"].map(wakeHoldMs)).toEqual([60_000, 60_000, 60_000, 60_000, 0, 5000]);
	const off = awake("0");
	expect(off.timers.length).toBe(0);
	tick(900_000);
	off.h.d.send("k", () => msg());
	expect(off.h.sent.length).toBe(1);
	off.stop();
	const short = awake("5");
	tick(900_000);
	short.timers[0]!.f();
	short.h.d.send("k", () => msg());
	short.run(5000);
	expect(short.h.sent.length).toBe(0);
	short.h.d.send("k", () => msg());
	expect(short.h.sent.length).toBe(1);
	short.stop();
	const idle = make();
	tick(900_000);
	idle.d.send("k", () => msg());
	expect(idle.sent.length).toBe(1);
});
