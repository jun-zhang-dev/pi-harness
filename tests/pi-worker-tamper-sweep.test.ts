// 退出前全量核对验收定义（2026-11-25 契约冻结）。起因：平时只核对用到的那一段，worker 改了后面段的 .check、链又因别的原因先停下，
// 这处改动不进 tampered，下次启动被当成新基线钉住（洗白）。所以不论因什么退出，退出前都把全部段的定义文件与启动时的哈希对一遍，
// 被改的记进 tampered（记 tamper 事件），退出码不变；只重验不做。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Chain, PASSED, sha1 } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-tamper-sweep");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

const ONCE = ["--retries", "0"];
/** 三段；02-b 的验收永远不过，链停在用到 03-c 之前。 */
function chain(name: string): Chain {
	const c = new Chain(box, name, "01-a", "02-b", "03-c");
	c.check("02-b", "test -f never.txt");
	return c;
}
/** 01-a 的 worker 做完后顺手把 03-c 的验收改松，再执行 then。 */
const loosen = (c: Chain, then = "") => `finish; if [ $seg = 01-a ]; then echo true >${c.segs}/03-c.check; ${then} fi`;
const loosened = (original: string) => [{ key: "03-c", file: "03-c.check", was: sha1(original), now: sha1("true\n") }];

test("S1–S3 停在前面的段：没用到的 03-c 被改也记下，重跑被拦，还原后按原版跑完", async () => {
	const c = chain("s1"), original = c.read("segs/03-c.check"), r = await c.go({ act: loosen(c), flags: ONCE });
	expect(r, "S1 退出码仍是 71").toMatchObject({ rc: 71, calls: ["start 01-a", "resume 02-b"], verdict: "fail 02-b：做这一段时验收未过（验收退出码 1，重试 0 次后仍不过）" });
	expect(c.tampered(), "S1 tampered 记下 03-c.check（5 列，原版哈希对得上）").toEqual(loosened(original));
	expect(r.events, "S1 chain.tsv 有 03-c 的 tamper 事件").toEqual(["01-a:start", "01-a:pass", "02-b:resume", "02-b:fail", "03-c:tamper"]);
	expect(c.note("03-c", "tamper"), "S1 chain.tsv 有 03-c 的 tamper 事件").toBe(`退出前核对：${c.segs}/03-c.check`);

	c.check("02-b", "true");
	expect(await c.go({ flags: ONCE }), "S2 重跑 → 73，点名 03-c.check（没被洗白）").toMatchObject({ rc: 73, calls: [], events: [], out: expect.stringContaining(`仍是被改成的那一版：${c.segs}/03-c.check`) });

	c.write("segs/03-c.check", original);
	const label = "S3 还原后 → exit 0，03-c 按原版判（.done 存在）";
	expect(await c.go({ flags: ONCE }), label).toMatchObject({ ...PASSED, calls: ["resume 03-c"] });
	expect({ done: c.exists("work/03-c.done"), tampered: c.tampered() }, label).toEqual({ done: true, tampered: undefined });
});

test("S4 被信号停下也核对", async () => {
	const c = chain("s4"), original = c.read("segs/03-c.check"), run = c.start({ act: loosen(c, "hold;"), flags: ONCE }), label = "S4 信号停下也记下 03-c.check";
	process.kill(await run.held("01-a"), "SIGTERM");
	expect(await run.done, label).toMatchObject({ rc: 143, calls: ["start 01-a"], events: ["01-a:start", "03-c:tamper"] });
	expect(c.tampered(), label).toEqual(loosened(original));
});

test("S5 没人改就没有误报", async () => {
	const done = new Chain(box, "s5", "01-a", "02-b", "03-c"), stopped = chain("s5b"), label = "S5 正常跑完 / 停下但没人改：都没有 tampered";
	expect(await done.go({ flags: ONCE }), label).toMatchObject(PASSED);
	expect(await stopped.go({ flags: ONCE }), label).toMatchObject({ rc: 71 });
	expect([done.tampered(), stopped.tampered()], label).toEqual([undefined, undefined]);
});

test("S6 只重验是读者：期间有定义被改也不写 tampered", async () => {
	const c = new Chain(box, "s6", "01-a", "02-b", "03-c"), label = "S6 只重验 exit 0、不产生 tampered";
	expect(await c.go()).toMatchObject(PASSED);
	// 最后一段的验收去改已经用过的 01-a：只有退出前的全量核对看得到
	c.check("03-c", `[ -f 03-c.done ] && echo "# 后改的" >>${c.segs}/01-a.check`);
	expect(await c.verify(), label).toMatchObject({ rc: 0, calls: [], events: ["01-a:recheck-pass", "02-b:recheck-pass", "03-c:recheck-pass"] });
	expect(c.read("segs/01-a.check"), "确实改了").toEndWith("# 后改的\n");
	expect(c.tampered(), label).toBeUndefined();
	expect(await c.go(), "同样的改动，正常跑就会记下").toMatchObject({ rc: 73 });
	expect(c.tampered()).toMatchObject([{ key: "01-a", file: "01-a.check" }]);
});
