// bin/pi-ok：从 pi 的事件流判这次调用成没成（pi 自己退出码恒为 0）。合成事件流覆盖每种判定。
// 守的是：provider 报错、被杀、截断的调用被报成通过。
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { REPO, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(60_000);
const box = sandbox("pi-ok");
const PI_OK = join(REPO, "bin/pi-ok");
const ev = (type: string, more: object = {}) => JSON.stringify({ type, ...more });
const asst = (stopReason: string, errorMessage?: string) => ev("message_end", { message: { role: "assistant", content: [{ type: "text", text: "x" }], stopReason, errorMessage } });
const USER = ev("message_end", { message: { role: "user", content: [{ type: "text", text: "q" }] } });
const UPD = ev("message_update", { message: { role: "assistant", content: [] } });
const END = ev("agent_end"), SETTLED = ev("agent_settled", { aborted: false });
const CASES: Record<string, string[]> = {
	ok: [ev("session"), USER, UPD, asst("stop"), END, SETTLED],
	error: [ev("session"), USER, asst("error", "400 bad model"), END, SETTLED], // provider 报错：aborted 仍是 false
	length: [USER, asst("length"), END, SETTLED],
	aborted: [USER, asst("stop"), END, ev("agent_settled", { aborted: true })],
	unsettled: [ev("session"), USER, UPD, UPD], // 被 timeout 杀掉
	empty: [],
	ok_multi: [USER, asst("toolUse"), ev("message_end", { message: { role: "toolResult" } }), asst("stop"), SETTLED], // 以最后一条回复为准
	error_after_tool: [USER, asst("stop"), asst("error", "429"), SETTLED],
	arch: [USER, asst("stop"), END], // 归档时过滤掉了 agent_settled
};
const text = (name: string) => CASES[name]!.map((l) => `${l}\n`).join("");
beforeAll(() => { for (const name of Object.keys(CASES)) box.write(`${name}.jsonl`, text(name)); });

const piOk = (...args: string[]) => box.run([PI_OK, ...args]);
async function verdict(file: string, ...extra: string[]) {
	const r = await piOk("--json", ...extra, file);
	return [JSON.parse(r.stdout.split("\n")[0]!).verdict, r.rc];
}

test.each([["ok", "ok"], ["error", "error"], ["length", "length"], ["aborted", "aborted"], ["unsettled", "unsettled"], ["empty", "empty"], ["ok_multi", "ok"], ["error_after_tool", "error"]])("判定与退出码：%s", async (name, want) => {
	expect(await verdict(`${name}.jsonl`)).toEqual([want, want === "ok" ? 0 : 1]);
});
describe("--expect", () => {
	test("份数够了退 0", async () => {
		expect((await piOk("--expect", "2", "ok.jsonl", "ok_multi.jsonl")).rc).toBe(0);
	});
	test("少一份退 1 并说缺几个", async () => {
		expect(await piOk("--expect", "3", "ok.jsonl", "ok_multi.jsonl")).toMatchObject({ rc: 1, out: expect.stringContaining("缺 1") });
	});
	test("清单读空了（期望 0 个、一个文件都没有）不算过", async () => {
		expect(await piOk("--expect", "0")).toMatchObject({ rc: 1, out: expect.stringContaining("清单") });
	});
	test("同一个文件给两次不能凑数", async () => {
		expect(await piOk("--expect", "2", "ok.jsonl", "./ok.jsonl")).toMatchObject({ rc: 1, out: expect.stringContaining("重复") });
	});
});
test("文件不存在按没通过退 1，并点名", async () => {
	expect(await piOk("nope.jsonl")).toMatchObject({ rc: 1, out: expect.stringContaining("nope.jsonl") });
});
test("不给文件是用法错，退 2", async () => {
	expect((await piOk()).rc).toBe(2);
});
test("读得了 gzip", async () => {
	writeFileSync(box.path("ok.jsonl.gz"), Bun.gzipSync(text("ok")));
	expect(await verdict("ok.jsonl.gz")).toEqual(["ok", 0]);
});
test.each([["ok", 0], ["error", 1]])("从标准输入读：%s", async (name, rc) => {
	const r = await box.run(["/bin/sh", "-c", '"$0" --json - <"$1"', PI_OK, `${name}.jsonl`]);
	expect([JSON.parse(r.stdout.split("\n")[0]!).verdict, r.rc]).toEqual([name, rc]);
});
test("默认没有 agent_settled 就不算通过；--accept-agent-end 放行过滤过的归档", async () => {
	expect(await verdict("arch.jsonl")).toEqual(["unsettled", 1]);
	expect(await verdict("arch.jsonl", "--accept-agent-end")).toEqual(["ok", 0]);
});
test("放宽后被杀的流（没有 agent_end）仍判失败", async () => {
	expect(await verdict("unsettled.jsonl", "--accept-agent-end")).toEqual(["unsettled", 1]);
});
