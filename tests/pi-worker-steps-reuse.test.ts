// pi-worker 终检沿用最后一段的结果（2026-11-23）：最后一段是串行段、上次验收通过、之后工作目录指纹没变也没再调过 worker → 终检不重跑它的验收。
// 验收跑了几次记在工作目录外（<用例>/ran-<段>），不影响指纹。b 是最后一段：沿用时共 2 次（预检 + 做完），重跑时 3 次（多一次终检）。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { Chain, type Outcome, PASSED } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-steps-reuse");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

/** 验收每跑一次记一笔。extra 是插在验收前面的一行。 */
function counted(c: Chain, key: string, extra = ":"): void { c.check(key, `echo x >>${c.path(`ran-${key.replace("/", "-")}`)}; ${extra}\n${c.read(`segs/${key}.check`)}`); }
const ran = (c: Chain, key: string): number => c.read(`ran-${key}`).split("\n").length - 1;
/** 两段 a、b，都记次数；a、b 各自可以带一行 extra。 */
function twoSegs(name: string, a?: string, b?: string): Chain {
	const c = new Chain(box, name, "a", "b");
	counted(c, "a", a);
	counted(c, "b", b);
	return c;
}
const NORMAL = ["a:start", "a:pass", "b:resume", "b:pass", "b:final-pass"], REUSED = "（b 沿用刚才的通过结果：工作目录指纹未变，没有重跑）";
/** 通过了，且 b 的验收在终检里重跑过（或沿用了）。 */
function finalCheck(label: string, c: Chain, r: Outcome, how: "重跑" | "沿用", events = NORMAL): void {
	expect(r, label).toMatchObject({ ...PASSED, events });
	expect({ ran: ran(c, "b"), note: c.note("b", "final-pass"), told: r.out.includes("终检沿用 b") }, label)
		.toEqual(how === "沿用" ? { ran: 2, note: `contract=001 全部 2 段验收通过${REUSED}`, told: true } : { ran: 3, note: "contract=001 全部 2 段验收通过", told: false });
}

test("R1 工作目录没变：沿用最后一段的结果，前面的段照常重跑", async () => {
	const c = twoSegs("r1"), label = "R1 最后一段终检沿用：exit 0，b 的验收共 2 次（预检 + 做完），a 共 3 次（预检 + 做完 + 终检）";
	finalCheck(label, c, await c.go(), "沿用");
	expect(ran(c, "a"), label).toBe(3);
});

test("R2、R3 验收自己改了工作目录：不沿用", async () => {
	const a = twoSegs("r2", "echo y >>stamp"), b = twoSegs("r3", undefined, "echo z >>stamp-b");
	finalCheck("R2 终检中工作目录变了：b 重跑（共 3 次），final-pass 不写沿用", a, await a.go(), "重跑");
	finalCheck("R3 最后一段的验收改了工作目录：b 重跑（共 3 次）", b, await b.go(), "重跑");
});

test("R4 PI_WORKER_FINAL_REUSE=0：全量重跑", async () => {
	const c = twoSegs("r4");
	finalCheck("R4 PI_WORKER_FINAL_REUSE=0：b 重跑（共 3 次）", c, await c.go({ env: { PI_WORKER_FINAL_REUSE: "0" } }), "重跑");
});

test("R5 终检修好前面的段之后：最后一段必须重跑", async () => {
	const c = twoSegs("r5"), r = await c.go({ act: "finish; if [ $seg = b ]; then rm a.done; fi" });
	finalCheck("R5 修 a 后重新终检：b 重跑（共 3 次）", c, r, "重跑", ["a:start", "a:pass", "b:resume", "b:pass", "a:final-fail", "a:retry", "a:pass", "b:final-pass"]);
});

test("R6 最后一段是并行段：单位不沿用", async () => {
	const c = new Chain(box, "r6", "a").units("b", "x", "y"), label = "R6 最后一段是并行段：单位终检照常重跑（各 3 次）";
	for (const u of ["b/x", "b/y"]) counted(c, u);
	expect(await c.go(), label).toMatchObject(PASSED);
	expect({ x: ran(c, "b-x"), y: ran(c, "b-y") }, label).toEqual({ x: 3, y: 3 });
});

test("R7、R8 git 工作目录：没变就沿用，被跟踪的文件变了就重跑", async () => {
	const same = twoSegs("r7"), changed = twoSegs("r8", "echo more >>f");
	for (const c of [same, changed]) c.repo({ f: "base\n" });
	finalCheck("R7 git 工作目录：b 终检沿用（共 2 次）", same, await same.go(), "沿用");
	finalCheck("R8 git 工作目录、终检里被跟踪文件变了：b 重跑（共 3 次）", changed, await changed.go(), "重跑");
});

// exit 0 ⇒ 每段验收在结束时的状态上都过。验收依赖工作目录外的文件，指纹看不到：做 b 时弄坏 a，终检修 a 时又弄坏 b，再修 b
test("R9 终检修复动了工作目录外的文件：最后一段必须重跑", async () => {
	const c = twoSegs("r9"), ok = c.path("ext/a.ok"), bad = c.path("ext/bad"), label = "R9 终检修复改了工作目录外的文件：exit 0 时 b 的验收在结束状态上也过（修复之后 b 必须重跑）";
	c.write("ext/.keep", "");
	c.check("a", `[ -f ${ok} ] || exit 1`);
	counted(c, "b", `[ ! -e ${bad} ] || { echo ext-bad; exit 1; }`);
	const act = `case $n in 1) touch ${ok};; 2) finish; rm ${ok};; 3) touch ${ok} ${bad};; 4) rm ${bad};; esac`;
	expect(await c.go({ act }), label).toMatchObject({
		...PASSED, calls: ["start a", "resume b", "resume a", "resume b"],
		events: ["a:start", "a:pass", "b:resume", "b:pass", "a:final-fail", "a:retry", "a:pass", "b:final-fail", "b:retry", "b:pass", "b:final-pass"],
	});
	expect(existsSync(bad), label).toBe(false);
	expect(await box.run(["bash", c.path("segs/b.check")], { cwd: c.work }), label).toMatchObject({ rc: 0 });
});
