// `pmap verify` 的正反例，加上 `pmap run` 用假 pi（PMAP_PI）跑出的摘要与 verify 一致。不调模型。
// 守的是：结果缺了、重了、坏了却报收齐。
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { REPO, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(60_000);
const box = sandbox("pmap-verify");
const PMAP = join(REPO, "bin/pmap");
let seq = 0;
const jsonl = (rows: unknown[]) => rows.map((r) => `${typeof r === "string" ? r : JSON.stringify(r)}\n`).join("");

interface Opts { fields?: string; accepted?: number; rawInput?: string }
/** 手搭一个输出目录：inputs 是 id 列表，results 原样写进 results.jsonl（对象会序列化）。 */
function make(inputs: unknown[], results: unknown[], { fields = "", accepted, rawInput }: Opts = {}) {
	const top = box.path(`s${++seq}`), out = join(top, "out"), src = join(top, "items.jsonl");
	mkdirSync(out, { recursive: true });
	box.write(src, rawInput ?? jsonl(inputs.map((id) => ({ id, text: "t" }))));
	box.write(join(out, "results.jsonl"), jsonl(results));
	box.write(join(out, "report.json"), JSON.stringify({ input: src, fields, expected: inputs.length, accepted: accepted ?? inputs.length, n_missing: 0, missing: [], rejected: 0, failed_batches: [], calls: 1, cached_batches: 0, usage: {} }));
	return { top, out };
}
const verify = (out: string) => box.run([PMAP, "verify", out]);
async function pass(out: string, n: number) {
	const r = await verify(out);
	expect(r.rc, r.out).toBe(0);
	expect(r.stdout.startsWith(`pmap PASS: ${n}/${n} 收齐, `), r.stdout).toBe(true);
	expect(r.stdout).not.toContain("FAIL");
}
async function fail(out: string, head: string, ...needles: string[]) {
	const r = await verify(out);
	expect(r.rc, r.out).not.toBe(0);
	expect(r.stdout.startsWith(`pmap FAIL: ${head} 收齐, `), r.out).toBe(true);
	for (const s of ["PASS", "Traceback"]) expect(r.out).not.toContain(s);
	for (const s of needles) expect(r.stdout).toContain(s);
	return r.stdout;
}
const ids = (...list: string[]) => list.map((id) => ({ id }));

describe("放行", () => {
	test("正好收齐", () => pass(make(["a", "b"], ids("a", "b")).out, 2));
	test("顺序打乱", () => pass(make(["a", "b", "c"], ids("c", "a", "b")).out, 3));
	test("数字与字符串 id 互认", () => pass(make([], [{ id: "1" }, { id: 2 }, { id: "x" }], { rawInput: jsonl([{ id: 1, text: "t" }, { id: "2", text: "t" }, { id: "x", text: "t" }]) }).out, 3));
	test("输入与结果里的空行不算", () => pass(make([], ["", '{"id": "a"}', "   ", '{"id": "b"}', ""], { rawInput: '\n{"id": "a", "text": "t"}\n\n{"id": "b", "text": "t"}\n  \n' }).out, 2));
	test("字段合法", () => pass(make(["a", "b"], [{ id: "a", role: "x", why: "w" }, { id: "b", role: "y", why: "" }], { fields: "role=x|y;why" }).out, 2));
	test("空输入空结果", () => pass(make([], []).out, 0));
	test("report.json 里的旧数字不参与判定", () => pass(make(["a"], ids("a"), { accepted: 0 }).out, 1));
});

describe("不放行", () => {
	test("缺条目：点名缺哪些", async () => void (await fail(make(["a", "b", "c"], ids("a")).out, "1/3", "缺 2", "缺失 2 个", "b, c")));
	test("结果为空不能照抄 report.json 说收齐", async () => {
		expect(await fail(make(["a"], [], { accepted: 1 }).out, "0/1", "缺 1", "缺失 1 个")).not.toContain("1/1");
	});
	test("重复", async () => void (await fail(make(["a"], ids("a", "a")).out, "1/1", "重复 1", "重复 1 个 id", ": a")));
	test("数字与字符串写的同一个 id 算重复", async () => void (await fail(make(["1", "2"], [{ id: 1 }, { id: "1" }, { id: "2" }]).out, "2/2", "重复 1 个 id")));
	test("多出来的 id", async () => void (await fail(make(["a"], ids("a", "zz")).out, "1/1", "多余 1", "多余 1 个 id", "zz")));
	test("多余的顶了缺的位置：条数对也不行", async () => void (await fail(make(["a", "b"], ids("a", "zz")).out, "1/2", "缺失 1 个", "多余 1 个")));
	test("字段缺失：点名哪行哪个字段", async () => void (await fail(make(["a", "b"], [{ id: "a", role: "x" }, { id: "b" }], { fields: "role=x|y" }).out, "1/2", "缺 0", "字段不合法 1 行", "b（role）")));
	test("字段取值不在枚举里", async () => void (await fail(make(["a"], [{ id: "a", role: "q" }], { fields: "role=x|y" }).out, "0/1", "字段不合法 1 行")));
	test("行里没有 id 或是 null", async () => void (await fail(make(["a"], [{ id: "a" }, { x: 1 }, { id: null }]).out, "1/1", "字段不合法 2 行", "缺 id")));
	test("坏行：给出行号", async () => void (await fail(make(["a", "b"], ['{"id": "a"}', '{"id": "b"', "not json", "[1]"]).out, "1/2", "行损坏 3 行", "行号: 2, 3, 4", "缺失 1 个")));
	test("坏字节", async () => {
		const { out } = make(["a"], ids("a"));
		appendFileSync(join(out, "results.jsonl"), Buffer.from([0xff, 0xfe, 0x00, 0x7b, 0x0a]));
		await fail(out, "1/1", "行损坏 1 行");
	});
	test("结果文件没了", async () => {
		const { out } = make(["a"], ids("a"));
		unlinkSync(join(out, "results.jsonl"));
		await fail(out, "0/?", "无法核对");
	});
	test("report.json 读不懂", async () => {
		const { out } = make(["a"], ids("a"));
		box.write(join(out, "report.json"), "{");
		await fail(out, "0/?", "无法核对");
	});
	test("目录不存在", async () => void (await fail(box.path("nope"), "0/?", "无法核对")));
});

test.each([["好结果", ids("a"), 0], ["坏结果", [{ id: "a" }, { id: "a" }, "garbage"], 1]])("verify 只读，什么都不改：%s", async (_label, results, rc) => {
	const { top, out } = make(["a"], results);
	const tree = () => (readdirSync(top, { recursive: true }) as string[]).sort().map((f) => { const p = join(top, f), s = statSync(p, { bigint: true }); return [f, s.mtimeNs, s.isFile() ? readFileSync(p, "base64") : ""]; });
	const before = tree();
	expect((await verify(out)).rc, "前提：真的核对过了").toBe(rc);
	expect(tree()).toEqual(before);
});

describe("pmap run 的摘要与 verify 一致", () => {
	/** 假 pi：按提示里的 id 逐个回一行；STUB_DROP 里的不回。 */
	const stub = box.write("pi-stub", `#!${process.execPath}
const ids = [...process.argv.at(-1).matchAll(/^- id=(.*)$/gm)].map((m) => m[1]);
const drop = new Set((process.env.STUB_DROP || "").split(",").filter(Boolean));
const text = ids.filter((i) => !drop.has(i)).map((id) => JSON.stringify({ id, role: "a" })).join("\\n");
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: text || "none" }], usage: { input: 1, output: 1 } } }));
`, 0o755);
	async function runPmap(drop: string) {
		const top = box.path(`s${++seq}`), out = join(top, "out");
		const src = box.write(join(top, "items.jsonl"), jsonl(["a", "b", "c"].map((id) => ({ id, text: "t" })))), prompt = box.write(join(top, "p.md"), "p");
		const r = await box.run([PMAP, "run", "--prompt", prompt, "--in", src, "--out", out, "--model", "x/y", "--fields", "role=a|b", "--rounds", "2"], { env: { PMAP_PI: stub, STUB_DROP: drop } });
		const report = JSON.parse(box.read(join(out, "report.json")));
		return { out, r, report };
	}
	test("收齐：退 0，report.json 数字对，verify 也过", async () => {
		const { out, r, report } = await runPmap("");
		expect(r.rc, r.out).toBe(0);
		expect(r.stdout.startsWith("pmap PASS: 3/3 收齐, 缺 0, 拒收 0 行, 失败批次 0, 调用 1（缓存命中 0）"), r.stdout).toBe(true);
		expect(report).toMatchObject({ expected: 3, accepted: 3, n_missing: 0, missing: [] });
		await pass(out, 3);
	});
	test("缺一条：退 1，report.json 点名，verify 也不过", async () => {
		const { out, r, report } = await runPmap("b");
		expect(r.rc, r.out).toBe(1);
		expect(r.stdout.startsWith("pmap FAIL: 2/3 收齐, 缺 1, "), r.stdout).toBe(true);
		expect(report).toMatchObject({ accepted: 2, n_missing: 1, missing: ["b"] });
		await fail(out, "2/3", "缺 1", "缺失 1 个", ": b");
	});
});
