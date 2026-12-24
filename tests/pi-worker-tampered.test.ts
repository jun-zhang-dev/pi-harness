// tampered 标记不比它防的状况活得久（2026-11-25 契约冻结）。起因：粘住的失败标记把一次事故变成持续故障（Armin《Abolish Lock Poisoning》）。
// 每行记：时间、段或单位、文件、启动时（人认可的）哈希、被改成的哈希。下次启动逐个文件判：仍是被改成的那版 → 照旧 73；
// 已还原成原版 → 自动解除；第三种内容（链停后人改的）→ 接受、解除。旧格式（没有哈希）照旧 73。
// 只重验（PI_WORKER_VERIFY_ONLY）按同样规则判拦不拦，但不清除标记，也不写新的。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { Chain, PASSED, sha1 } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-tampered");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

const LOOSE = "true\n", chain = (name: string) => new Chain(box, name, "01-a", "02-b");
/** 01-a 的 worker 把 02-b 的验收改松 → 链用到 02-b 时 73。返回改之前的验收。 */
async function tamper(c: Chain, label: string): Promise<string> {
	const original = c.read("segs/02-b.check");
	expect(await c.go({ act: `finish; if [ $seg = 01-a ]; then echo true >${c.segs}/02-b.check; fi` }), label)
		.toMatchObject({ rc: 73, calls: ["start 01-a"], events: ["01-a:start", "01-a:pass", "02-b:tamper"], verdict: "fail 02-b：验收定义在运行中被改" });
	expect(c.tampered(), label).toEqual([{ key: "02-b", file: "02-b.check", was: sha1(original), now: sha1(LOOSE) }]);
	return original;
}
/** 手写一条记录，像上次运行留下的。 */
const record = (c: Chain, was: string, now: string) => c.write("run/tampered", `2026-11-25 00:00:00\t02-b\t${c.segs}/02-b.check\t${was}\t${now}\n`);

test("T1–T3 运行中被改 → 73；改过的版本还在仍 73；还原后自动解除", async () => {
	const c = chain("t1");
	const original = await tamper(c, "T1 运行中改了 02-b.check → 73；T1 tampered 每行 5 列，含文件名与两个哈希（原版 = 改前内容的哈希）");
	expect(await c.go(), "T2 worker 改的版本还在 → 仍 73，提示含 02-b.check").toMatchObject({ rc: 73, calls: [], events: [], out: expect.stringContaining(`仍是被改成的那一版：${c.segs}/02-b.check`) });
	c.write("segs/02-b.check", original);
	const label = "T3 还原后重跑 → exit 0，标记解除";
	expect(await c.go(), label).toMatchObject({ ...PASSED, calls: ["resume 02-b"], events: ["02-b:tamper-cleared", "01-a:skip", "02-b:resume", "02-b:pass", "02-b:final-pass"] });
	expect(c.tampered(), label).toBeUndefined();
	expect(c.note("02-b", "tamper-cleared"), label).toStartWith(`${c.segs}/02-b.check：已还原（标记挪到 tampered.resolved-`);
	expect(c.exists("work/02-b.done"), "T3 02-b 按原版验收判（.done 存在）").toBe(true);
});

test("T4 人改成第三种内容 → 接受，按新内容判", async () => {
	const c = chain("t4"), label = "T4 人改成第三种内容 → exit 0，标记解除";
	await tamper(c, label);
	c.check("02-b", "[ -f 02-b.done ] && [ -f 01-a.done ]");
	expect(await c.go(), label).toMatchObject({ ...PASSED, calls: ["resume 02-b"] });
	expect(c.tampered(), label).toBeUndefined();
	expect(c.note("02-b", "tamper-cleared"), label).toStartWith(`${c.segs}/02-b.check：人改过（标记挪到 `);
});

test("T5 旧格式的记录（没有哈希）→ 照旧 73", async () => {
	const c = chain("t5"), label = "T5 旧格式 tampered → 照旧 73";
	expect(await c.go(), label).toMatchObject(PASSED);
	c.write("run/tampered", `2026-11-01 00:00:00\t02-b\t${c.segs}/02-b.check\n`);
	expect(await c.go(), label).toMatchObject({ rc: 73, calls: [], events: [], out: expect.stringContaining("旧格式记录，判不了") });
});

test("T6 只重验按同样规则判拦不拦，但不清除标记", async () => {
	const c = chain("t6"), current = sha1(c.read("segs/02-b.check"));
	expect(await c.go()).toMatchObject(PASSED);
	const kept = "T6 只重验 + 已还原（现状 = 原版）→ 正常验收 exit 0，标记保留（读者不清除）";
	record(c, current, "deadbeef");
	const before = c.read("run/tampered");
	expect(await c.verify(), kept).toMatchObject({ rc: 0, calls: [], events: ["01-a:recheck-pass", "02-b:recheck-pass"] });
	expect(c.read("run/tampered"), kept).toBe(before);
	record(c, "0000", current);
	expect(await c.verify(), "T6 只重验 + 被改的版本还在 → 73").toMatchObject({ rc: 73, calls: [], events: [] });
});

test("T7 人删掉 tampered → 接受 worker 的改动", async () => {
	const c = chain("t7"), label = "T7 手动删除 tampered → 继续（按改过的验收）exit 0";
	await tamper(c, label);
	rmSync(c.path("run/tampered"));
	expect(await c.go(), label).toMatchObject({ ...PASSED, calls: [], events: ["01-a:skip", "02-b:skip", "02-b:final-pass"] });
});

test("T8 只重验期间段定义被并发改动 → 73，但什么都不写", async () => {
	const c = chain("t8"), label = "T8 只重验期间段定义被改 → exit 73，不写 tampered、不改 PROGRESS.md、不记 tamper 事件";
	expect(await c.go()).toMatchObject(PASSED);
	const before = c.progress().text;
	c.check("01-a", `[ -f 01-a.done ] && echo "# concurrent edit" >>${c.segs}/02-b.check`);
	expect(await c.verify(), label).toMatchObject({ rc: 73, calls: [], events: ["01-a:recheck-pass"], verdict: undefined });
	expect(c.read("segs/02-b.check")).toEndWith("# concurrent edit\n");
	expect({ tampered: c.tampered(), progress: c.progress().text }, label).toEqual({ tampered: undefined, progress: before });
});
