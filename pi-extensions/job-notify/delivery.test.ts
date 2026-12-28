// job-notify 的送达确认：发出 ≠ 送达，看到带同一 deliveryKey 的 message_end 才落标记；没确认时何时重发、迟到与重复的确认、换会话。
// 只经宿主接口驱动（事件处理器 + 扫描定时器），时钟是假的，扫描由用例手动推进。跑法：bun test ./pi-extensions/job-notify/delivery.test.ts
import { afterAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T = mkdtempSync(join(tmpdir(), "jn-dlv-")), jobs = join(T, "jobs"), stub = join(T, "bgjob");
mkdirSync(jobs);
// 假 bgjob：问到的任务一律答 lost?（心跳新鲜的不会来问）
writeFileSync(stub, `#!/bin/sh\nshift 2\nfor n in "$@"; do printf '{"name":"%s","status":"lost?"}\\n' "$n"; done\n`);
chmodSync(stub, 0o755);
const ENV: Record<string, string | undefined> = {
	AGENT_JOBS_DIR: jobs, BGJOB_BIN: stub, PI_GUARD_LOG_DIR: T, PI_SESSION_FORWARD_DIR: join(T, "fwd"), PI_SESSION_MAIL_DIR: join(T, "mail"),
	PI_JOB_NOTIFY_DELIVERY_TIMEOUT_MS: undefined, // 用缺省的 10 秒
	PI_JOB_NOTIFY_SESSION: undefined, PI_JOB_PRINT_SESSION: undefined, PI_JOB_NOTIFY: undefined,
	PI_WAKE_HOLD_SEC: "0", // 本文件用假时钟大步快进，别当成休眠；醒来等待单独有用例
};
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
const setEnv = (e: Record<string, string | undefined>) => {
	for (const [k, v] of Object.entries(e)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
};
setEnv(ENV);
const mod = await import(`${import.meta.dir}/index.ts?delivery`);
process.env.PI_JOB_NOTIFY_DELIVERY_TIMEOUT_MS = "1";
const low = await import(`${import.meta.dir}/index.ts?delivery-floor`);
delete process.env.PI_JOB_NOTIFY_DELIVERY_TIMEOUT_MS;

let now = Date.now();
const tick = (ms: number) => setSystemTime(new Date((now += ms)));
beforeEach(() => tick(0));
const hosts: Host[] = [];
afterAll(() => {
	for (const h of hosts) h.handlers.session_shutdown?.({});
	setSystemTime();
	setEnv(saved);
	rmSync(T, { recursive: true, force: true });
});

type Mode = "silent" | "sync" | "throw";
interface Host { handlers: Record<string, (ev: any, ctx?: any) => any>; sent: any[]; opts: any[]; mode: Mode; scan: () => void; begin: (ctx: any) => void }
/** 一个扩展实例。mode：silent = 收下但不确认；sync = 在 sendMessage 里就确认；throw = 同步抛错。 */
function host(m: any = mod): Host {
	const h: Host = {
		handlers: {}, sent: [], opts: [], mode: "silent", scan: () => { throw new Error("还没有扫描定时器"); },
		begin: (ctx) => {
			const real = globalThis.setInterval;
			(globalThis as any).setInterval = (f: () => void) => ((h.scan = f), real(() => {}, 3600_000));
			try { h.handlers.session_start!({}, ctx); } finally { globalThis.setInterval = real; }
		},
	};
	m.default({
		on: (ev: string, f: any) => (h.handlers[ev] = f),
		sendMessage: (msg: any, o: any) => {
			if (h.mode === "throw") throw new Error("模拟注入失败");
			h.sent.push(msg);
			h.opts.push(o);
			if (h.mode === "sync") confirm(h, msg);
		},
		events: { emit: () => {} },
	});
	hosts.push(h);
	return h;
}
const confirm = (h: Host, msg: any, over: object = {}) => h.handlers.message_end!({ type: "message_end", message: { role: "custom", ...msg, ...over } });
/** 会话上下文；idle 不给 = 宿主没有 isIdle */
const ctx = (id: string, idle?: () => boolean, extra: object = {}) => ({ mode: "rpc", cwd: "/w", ...(idle ? { isIdle: idle } : {}), sessionManager: { getSessionId: () => id }, ...extra });
const busy = () => false, idle = () => true;
function job(name: string, owner: string, files: Record<string, string>) {
	const d = join(jobs, name);
	mkdirSync(d);
	for (const [f, v] of Object.entries({ owner, log: "ok", "run.sh": "", ...files })) writeFileSync(join(d, f), v);
	return (f: string) => (existsSync(join(d, f)) ? readFileSync(join(d, f), "utf8") : null);
}
const verdict = (word: string) => JSON.stringify({ attemptId: "legacy", run: "completed", acceptance: word, reason: { code: word === "pass" ? "passed" : "gate" }, attention: [], verdict: { word, text: word } });
const done = (name: string, owner: string, word = "pass") => job(name, owner, { state: "x done rc=0", rc: "0", "result.json": verdict(word) });

test("三种通知都等确认才落标记；确认在扫描之间到也当场生效，之后不再发", () => {
	const h = host();
	h.begin(ctx("k3", busy));
	const end = done("k3-done", "k3");
	const gone = job("k3-gone", "k3", { state: "x running", heartbeat: `${Math.floor(now / 1000) - 600} 0 0 0\t\n` });
	const stall = job("k3-stall", "k3", { state: "x running", stall_sec: "1", heartbeat: `${Math.floor(now / 1000)} 1 1 1\tsleep 9\n` });
	const mtime = Math.floor(now / 1000) - 3600;
	utimesSync(join(jobs, "k3-stall", "log"), mtime, mtime);
	h.scan(); // 卡住的那条这一轮才开始跟踪指纹
	tick(2000);
	h.scan();
	const keys = ["job:k3-done:done:0", "job:k3-gone:gone", `job:k3-stall:stalled:${mtime * 1000}`];
	expect(h.sent.map((m) => m.details.deliveryKey)).toEqual(keys);
	expect(h.sent.map((m) => m.customType)).toEqual(["job-done", "job-done", "job-done"]);
	expect(h.opts[0]).toEqual({ triggerTurn: true, deliverAs: "steer" });
	h.scan();
	expect([end("notified"), gone("notified"), stall("stalled")]).toEqual([null, null, null]);

	confirm(h, h.sent[2]);
	expect([end("notified"), gone("notified"), stall("stalled")]).toEqual([null, null, String(mtime * 1000)]); // 只认自己那条
	confirm(h, h.sent[0]);
	confirm(h, h.sent[1]);
	expect(end("notified")).not.toBeNull();
	expect(gone("notified")).not.toBeNull();
	h.begin(ctx("k3", idle));
	tick(20_000);
	h.scan();
	expect(h.sent.length).toBe(3);
});

test("重发要明确空闲且距上次发出满 10 秒，仍用同一个 key；拿不到 isIdle 或忙时等多久都不发", () => {
	const h = host();
	let isIdle: (() => boolean) | undefined;
	const c = ctx("gate");
	Object.defineProperty(c, "isIdle", { get: () => isIdle });
	h.begin(c);
	const f = done("gate", "gate");
	h.scan();
	expect(h.sent.length).toBe(1); // 首次不看空闲
	tick(60_000);
	h.scan();
	isIdle = busy;
	h.scan();
	expect(h.sent.length).toBe(1);
	isIdle = idle;
	h.scan();
	expect(h.sent.length).toBe(2);
	tick(9_999); // 从第二次发出重新计时
	h.scan();
	expect(h.sent.length).toBe(2);
	tick(1);
	h.scan();
	expect(h.sent.length).toBe(3);
	expect(new Set(h.sent.map((m) => m.details.deliveryKey))).toEqual(new Set(["job:gate:done:0"]));
	expect(f("notified")).toBeNull();
});

test("超时下限 100 毫秒：环境变量给得再小也不低于它", () => {
	const h = host(low);
	h.begin(ctx("floor", idle));
	done("floor", "floor");
	h.scan();
	tick(99);
	h.scan();
	expect(h.sent.length).toBe(1);
	tick(1);
	h.scan();
	expect(h.sent.length).toBe(2);
});

test("重发之后第一次的确认才到、第二次的随后也到：只生效一次", () => {
	const h = host();
	let popups = 0;
	const ui = { notify: () => {}, custom: () => (popups++, new Promise(() => {})) };
	h.begin(ctx("late", idle, { mode: "tui", hasUI: true, ui }));
	const f = done("late", "late", "waiting");
	h.scan();
	tick(10_000);
	h.scan();
	expect(h.sent.length).toBe(2);
	expect(popups).toBe(0);
	confirm(h, h.sent[0]);
	const mark = f("notified");
	expect(mark).toBe(new Date(now).toISOString());
	tick(5_000);
	confirm(h, h.sent[1]);
	tick(20_000);
	h.scan();
	expect(f("notified")).toBe(mark); // 没有再写一遍
	expect(popups).toBe(1);
	expect(h.sent.length).toBe(2);
});

test("首次就在 sendMessage 里确认：当场落标记，不再发", () => {
	const h = host();
	h.begin(ctx("insync", idle));
	const f = done("insync", "insync");
	h.mode = "sync";
	h.scan();
	expect(f("notified")).not.toBeNull();
	tick(20_000);
	h.scan();
	expect(h.sent.length).toBe(1);
});

test("重发那次在 sendMessage 里就确认：当场落标记，不再发", () => {
	const h = host();
	h.begin(ctx("resync", idle));
	const f = done("resync", "resync");
	h.scan();
	tick(10_000);
	h.mode = "sync";
	h.scan();
	expect(f("notified")).not.toBeNull();
	tick(20_000);
	h.scan();
	expect(h.sent.length).toBe(2);
});

test("不是这条的 message_end 都不算：别的角色、别的 customType、没有 key、key 不同", () => {
	const h = host();
	h.begin(ctx("alien", busy));
	const f = done("alien", "alien");
	h.scan();
	const m = h.sent[0];
	for (const over of [
		{ role: "assistant" }, { role: "user" }, { customType: "session-inbound" }, { customType: "feishu-inbound" }, { customType: undefined },
		{ details: undefined }, { details: {} }, { details: { deliveryKey: 1 } }, { details: { deliveryKey: "job:alien:gone" } }, { details: { deliveryKey: "job:alien2:done:0" } },
	]) confirm(h, m, over);
	h.handlers.message_end!({ type: "message_end" });
	expect(f("notified")).toBeNull();
	confirm(h, m);
	expect(f("notified")).not.toBeNull();
});

test("还没发出就见到同 key 的确认：不记，照常通知", () => {
	const h = host();
	h.begin(ctx("early", busy));
	confirm(h, { customType: "job-done", details: { deliveryKey: "job:early:done:0" } });
	const f = done("early", "early");
	h.scan();
	expect(h.sent.length).toBe(1);
	expect(f("notified")).toBeNull();
});

test("同步抛错不算发出：忙时、时间没走也在下一轮就再发", () => {
	const h = host();
	h.begin(ctx("thr", busy));
	const f = done("thr", "thr");
	h.mode = "throw";
	h.scan();
	expect(f("notified")).toBeNull();
	h.mode = "silent";
	h.scan();
	expect(h.sent.length).toBe(1);
	h.scan();
	expect(h.sent.length).toBe(1); // 这次发出了，回到等确认
	confirm(h, h.sent[0]);
	expect(f("notified")).not.toBeNull();
});

test("现状：重发时抛错会忘掉第一次，第一次的确认这时才到不认，下一轮马上再发", () => {
	const h = host();
	let idling = true;
	h.begin(ctx("rethrow", () => idling));
	const f = done("rethrow", "rethrow");
	h.scan();
	tick(10_000);
	h.mode = "throw";
	h.scan();
	h.mode = "silent";
	confirm(h, h.sent[0]);
	expect(f("notified")).toBeNull();
	idling = false;
	h.scan();
	expect(h.sent.length).toBe(2);
	confirm(h, h.sent[1]);
	expect(f("notified")).not.toBeNull();
});

test("换会话、关会话都忘掉没确认的：旧确认晚到不认，回到原会话马上补发；同一个 ctx 再来一次 session_start 则接着等", () => {
	const h = host();
	const c1 = ctx("sw1", busy);
	h.begin(c1);
	const f = done("sw", "sw1");
	h.scan();
	expect(h.sent.length).toBe(1);

	h.begin(c1); // 同一个 ctx：没换会话
	h.scan();
	expect(h.sent.length).toBe(1);

	h.begin(ctx("sw2", busy));
	h.scan(); // 别的会话不替它发
	confirm(h, h.sent[0]);
	expect(f("notified")).toBeNull();
	h.begin(ctx("sw1", busy));
	h.scan();
	expect(h.sent.length).toBe(2);

	h.handlers.session_shutdown!({});
	confirm(h, h.sent[1]);
	expect(f("notified")).toBeNull();
	h.begin(ctx("sw1", busy));
	h.scan();
	expect(h.sent.length).toBe(3);
	confirm(h, h.sent[2]);
	expect(f("notified")).not.toBeNull();
	expect(new Set(h.sent.map((m) => m.details.deliveryKey)).size).toBe(1);
});

test("同一个 ctx 关掉再开：也忘掉没确认的，马上补发", () => {
	const h = host();
	const c = ctx("reopen", busy);
	h.begin(c);
	done("reopen", "reopen");
	h.scan();
	h.handlers.session_shutdown!({});
	h.begin(c);
	h.scan();
	expect(h.sent.length).toBe(2);
});

test("新的扩展实例（宿主换会话、/reload 都会重建）：没确认的不等空闲、不等超时，马上补发", () => {
	const h = host();
	h.begin(ctx("fresh", busy));
	const f = done("fresh", "fresh");
	h.scan();
	h.handlers.session_shutdown!({});
	const h2 = host();
	h2.begin(ctx("fresh", busy));
	h2.scan();
	expect(h2.sent.map((m) => m.details.deliveryKey)).toEqual(["job:fresh:done:0"]);
	confirm(h2, h2.sent[0]);
	expect(f("notified")).not.toBeNull();
});

// 同名重跑 = bgjob 删掉任务目录再建
const kinds = {
	结束: { make: (n: string, extra: Record<string, string>) => job(n, n, { state: "x done rc=0", rc: "0", "result.json": verdict("pass"), ...extra }), marker: "notified" },
	消失: { make: (n: string, extra: Record<string, string>) => job(n, n, { state: "x running", heartbeat: `${Math.floor(now / 1000) - 600} 0 0 0\t\n`, ...extra }), marker: "notified" },
	卡住: {
		make: (n: string, extra: Record<string, string>) => {
			const f = job(n, n, { state: "x running", stall_sec: "1", heartbeat: `${Math.floor(now / 1000)} 1 1 1\tsleep 9\n`, ...extra });
			utimesSync(join(jobs, n, "log"), 1_700_000_000, 1_700_000_000);
			return f;
		},
		marker: "stalled",
	},
};
for (const [kind, { make, marker }] of Object.entries(kinds)) {
	for (const [label, first, second] of [["有 attempt", { attempt: "aaa" }, { attempt: "bbb" }], ["没有 attempt 的旧任务", {}, {}]] as const) {
		test(`${kind}通知排队时同名重跑（${label}）：旧确认不落标记，新一次照常通知、只认自己的确认`, () => {
			const h = host();
			const n = `rerun-${Object.keys(kinds).indexOf(kind)}-${Object.keys(first).length}`;
			h.begin(ctx(n, busy));
			const run = () => { h.scan(); if (kind === "卡住") { tick(2000); h.scan(); } };
			make(n, first);
			run();
			expect(h.sent.length).toBe(1);
			rmSync(join(jobs, n), { recursive: true });
			const f = make(n, second);
			confirm(h, h.sent[0]);
			expect(f(marker)).toBeNull();
			run();
			expect(h.sent.length).toBe(2);
			expect(h.sent[1].details.deliveryKey).not.toBe(h.sent[0].details.deliveryKey);
			confirm(h, h.sent[0]);
			expect(f(marker)).toBeNull();
			confirm(h, h.sent[1]);
			expect(f(marker)).not.toBeNull();
		});
	}
}

test("醒来等待：睡过之后 60 秒内结束通知不发、不落标记；放行后的扫描补上", () => {
	const savedEnv = process.env.PI_WAKE_HOLD_SEC;
	delete process.env.PI_WAKE_HOLD_SEC; // 缺省 60 秒
	const h = host();
	if (savedEnv !== undefined) process.env.PI_WAKE_HOLD_SEC = savedEnv;
	const real = globalThis.setInterval;
	let beat = () => { throw new Error("会话开始没有起拍"); };
	(globalThis as any).setInterval = (f: any, ms: number) => {
		if (ms === 5000) beat = f;
		else h.scan = f;
		return real(() => {}, 3600_000);
	};
	try { h.handlers.session_start!({}, ctx("wake", idle)); } finally { globalThis.setInterval = real; }
	tick(3_600_000); // 合盖；这一轮扫描比醒来那一拍先跑
	const f = done("wake", "wake");
	h.scan();
	for (let i = 0; i < 11; i++) { beat(); tick(5000); }
	beat();
	h.scan();
	expect([h.sent.length, f("notified")]).toEqual([0, null]);
	tick(5000);
	beat();
	h.scan();
	expect(h.sent.map((m) => m.details.deliveryKey)).toEqual(["job:wake:done:0"]);
	h.handlers.session_shutdown!({});
});
