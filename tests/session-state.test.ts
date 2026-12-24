// 会话状态机（lib/session-state.ts）与“只有这一份”的源码扫描。跑法：bun test ./tests/session-state.test.ts
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseSessionState, SessionStateTracker, trackSessionState } from "../lib/session-state.ts";

const make = () => {
	const clock = { t: 1000 };
	const t = new SessionStateTracker(() => clock.t);
	const at = (ms: number, f: () => void) => {
		clock.t = ms;
		f();
		return t.current;
	};
	return { t, at };
};
const said = (stopReason: string) => [{ role: "user" }, { role: "assistant", stopReason }, { role: "toolResult" }];

test("一轮：说完 / 出错 / 被打断；重试与排队的消息不重写 since", () => {
	const { t, at } = make();
	expect(t.current).toEqual({ name: "idle", since: 1000 });
	const w = at(2000, () => t.agentStart());
	expect(w).toEqual({ name: "working", since: 2000 });
	at(2100, () => t.agentEnd(said("error")));
	expect(at(2200, () => t.agentStart())).toBe(w); // 自动重试：还是同一轮
	at(2300, () => t.agentEnd(said("stop")));
	expect(t.current).toBe(w); // settled 才下结论
	expect(at(2400, () => t.settled(false))).toEqual({ name: "done", since: 2400 });
	at(3000, () => t.agentStart());
	at(3100, () => t.agentEnd(said("error")));
	expect(at(3200, () => t.settled(false))).toEqual({ name: "error", since: 3200 });
	at(4000, () => t.agentStart());
	expect(at(4100, () => t.settled(true))).toEqual({ name: "idle", since: 4100 });
});

test("弹窗：嵌套全关完才算离开；关掉后是底下此刻的状态，since 用它原来的；多出来的 end 不算", () => {
	const { t, at } = make();
	const w = at(2000, () => t.agentStart());
	expect(at(3000, () => t.promptStart(" 要删吗？ "))).toEqual({ name: "blocked", since: 3000, prompt: "要删吗？" });
	const b = t.current;
	expect(at(3100, () => t.promptStart("里层"))).toBe(b);
	expect(at(3200, () => t.promptEnd())).toBe(b);
	expect(at(3300, () => t.promptEnd())).toBe(w);
	expect(at(3400, () => t.promptEnd())).toBe(w);
	expect(at(3500, () => t.promptStart())).toEqual({ name: "blocked", since: 3500 }); // 没标题
	at(3600, () => t.settled(false)); // 弹窗还开着，底下那轮结束了
	expect(t.current.name).toBe("blocked");
	expect(at(3700, () => t.promptEnd())).toEqual({ name: "done", since: 3600 });
});

test("重载后按会话记录接上：说完、出错接得上；被打断、停在工具上、最后是别人的话都是 idle", () => {
	const at = (role: string, stopReason?: string) => ({ type: "message", timestamp: "2026-12-23T00:00:00.000Z", message: { role, timestamp: 5000, ...(stopReason ? { stopReason } : {}) } });
	const after = (...entries: unknown[]) => {
		const t = new SessionStateTracker(() => 9000);
		t.restore(entries);
		return t.current;
	};
	expect(after(at("user"), at("assistant", "stop"))).toEqual({ name: "done", since: 5000 });
	expect(after(at("assistant", "length"), { type: "custom" }, null)).toEqual({ name: "done", since: 5000 }); // 后面的扩展记录不算消息
	expect(after(at("assistant", "error"))).toEqual({ name: "error", since: 5000 });
	for (const entries of [[], [at("assistant", "aborted")], [at("assistant", "toolUse")], [at("assistant", "stop"), at("user")], [at("assistant", "stop"), at("toolResult")]])
		expect(after(...entries)).toEqual({ name: "idle", since: 9000 });
});

test("接 pi 的事件：状态换了才叫", () => {
	const h: Record<string, (e: unknown, ctx: string) => void> = {};
	const calls: string[] = [];
	const t = trackSessionState<string>({ on: (ev: string, f: never) => (h[ev] = f) }, (ctx) => calls.push(`${ctx}:${t.current.name}`));
	h.agent_start!({}, "a");
	h.agent_start!({}, "b");
	h.agent_end!({ messages: said("error") }, "c");
	h.agent_settled!({ aborted: false }, "d");
	h.ui_prompt_start!({ title: "x" }, "e");
	h.ui_prompt_start!({ title: "y" }, "f");
	h.ui_prompt_end!({}, "g");
	h.ui_prompt_end!({}, "h");
	expect(calls).toEqual(["a:working", "d:error", "e:blocked", "h:error"]);
});

test("读名册字段：形状不对、不认识的名字当没有", () => {
	expect(parseSessionState({ name: "blocked", since: 5, prompt: "问" })).toEqual({ name: "blocked", since: 5, prompt: "问" });
	expect(parseSessionState({ name: "done", since: 5, prompt: "多余" })).toEqual({ name: "done", since: 5 });
	for (const bad of [undefined, null, "done", [], {}, { name: "done" }, { name: "done", since: "5" }, { name: "sleeping", since: 5 }]) expect(parseSessionState(bad)).toBeUndefined();
});

test("弹窗与一轮起止只有 lib/session-state.ts 订阅：别处要状态就用 trackSessionState 或读名册", () => {
	const repo = resolve(import.meta.dir, "..");
	const re = /["'`]ui_prompt_(?:start|end)["'`]/;
	expect(re.test('pi.on("ui_prompt_start", f)')).toBe(true);
	const hit: string[] = [];
	let files = 0;
	for (const dir of ["lib", "pi-extensions", "bin"])
		for (const f of readdirSync(join(repo, dir), { recursive: true, encoding: "utf8" })) {
			if (!f.endsWith(".ts") || /\.test\.ts$|\.d\.ts$|node_modules/.test(f)) continue;
			files++;
			if (re.test(readFileSync(join(repo, dir, f), "utf8"))) hit.push(join(dir, f));
		}
	expect(files).toBeGreaterThan(30);
	expect(hit).toEqual(["lib/session-state.ts"]);
});
