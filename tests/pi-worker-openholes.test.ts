// pi-worker 写结论时把还没交付的「验收漏洞」行写进 <run_dir>/open-holes，再记进 holes-delivered.tsv（2026-11-29；第二版：不论结论是什么都交）。
// 每条恰好交一次：各条退出路径（通过、71/77、73、链内 75、没跑起来、拿锁后的用法错误、不在 bgjob 里），中断后不丢，重发不重复，只重验不动记录。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync, statSync } from "node:fs";
import { Chain, PASSED } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-openholes");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

const LINE = (what: string) => `验收漏洞：a.check — ${what}`;
/** open 是这次结论交出去的行，delivered 是历来交过的；没有文件是空的。 */
function holes(c: Chain): { open: string[]; delivered: string[] } {
	const lines = (file: string) => (c.exists(file) ? c.read(file).trimEnd().split("\n") : []);
	return { open: lines("run/open-holes"), delivered: lines("run/holes-delivered.tsv") };
}

test("E1 终检修复里报的漏洞随通过交付", async () => {
	const c = new Chain(box, "e1", "a", "b"), line = `a\t${LINE("终检修复时报的")}`;
	const r = await c.go({ act: `if [ $seg = b ]; then rm a.done; elif [ $mode = resume ]; then hole '${LINE("终检修复时报的")}'; fi; finish` });
	expect(r, "E1 终检修复里报的漏洞 → pass 且进 open-holes").toMatchObject({ ...PASSED, events: ["a:start", "a:pass", "b:resume", "b:pass", "a:final-fail", "a:retry", "a:pass", "b:final-pass"] });
	expect(holes(c), "E1 终检修复里报的漏洞 → pass 且进 open-holes；E1 已交付记录与 open-holes 一致").toEqual({ open: [line], delivered: [line] });
});

test("E2 停下时交一条；重发时续问又报一条，只交新的", async () => {
	const c = new Chain(box, "e2", "a"), [first, second] = [`a\t${LINE("L1")}`, `a\t${LINE("L2")}`];
	expect(await c.go({ act: `hole '${LINE("L1")}'` }), "E2a 漏洞+没过 → 77，L1 写进 open-holes 并记为已交付").toMatchObject({ rc: 77 });
	expect(holes(c), "E2a 漏洞+没过 → 77，L1 写进 open-holes 并记为已交付").toEqual({ open: [first], delivered: [first] });
	expect(await c.go({ act: `hole '${LINE("L2")}'; finish` }), "E2b 重发续问通过 → open-holes 只有 L2").toMatchObject({ ...PASSED, calls: ["resume a"] });
	expect(holes(c), "E2b 重发续问通过 → open-holes 只有 L2").toEqual({ open: [second], delivered: [first, second] });
});

test("E3 被 TERM 中断没有结论：不算交付；重跑时补交，之后不重复", async () => {
	const c = new Chain(box, "e3", "a"), line = `a\t${LINE("被杀前写的")}`, cut = "E3a TERM 中断：exit 143、没有 open-holes、未记已交付";
	expect(await c.go({ act: `hole '${LINE("被杀前写的")}'; kill -TERM $PPID; hold` }), cut).toMatchObject({ rc: 143, calls: ["start a"], verdict: undefined });
	expect(c.read("run/holes/a.md"), cut).toBe(`${LINE("被杀前写的")}\n`);
	expect(holes(c), cut).toEqual({ open: [], delivered: [] });
	const again = "E3b 重跑：预检按漏洞停（77、不调模型），这时记为已交付";
	expect(await c.go(), again).toMatchObject({ rc: 77, calls: [] });
	expect(holes(c), again).toEqual({ open: [line], delivered: [line] });
	expect(await c.go(), "E3c 再重发通过：那条不再进 open-holes").toMatchObject({ ...PASSED, calls: ["resume a"] });
	expect(holes(c), "E3c 再重发通过：那条不再进 open-holes").toEqual({ open: [], delivered: [line] });
});

test("E4 做完才被中断：重跑全跳过，通过时交付", async () => {
	const c = new Chain(box, "e4", "a"), line = `a\t${LINE("做完才被杀")}`, cut = "E4a TERM 中断：没有 open-holes";
	expect(await c.go({ act: `hole '${LINE("做完才被杀")}'; finish; kill -TERM $PPID; hold` }), cut).toMatchObject({ rc: 143, verdict: undefined });
	expect(holes(c), cut).toEqual({ open: [], delivered: [] });
	expect(await c.go(), "E4b 重跑全 skip 通过 → 交付那条").toMatchObject({ ...PASSED, calls: [], events: ["a:skip", "a:final-pass"] });
	expect(holes(c), "E4b 重跑全 skip 通过 → 交付那条").toEqual({ open: [line], delivered: [line] });
});

test("E5 判不了（77）与漏洞并存：也交付，修好环境后不再出现", async () => {
	const c = new Chain(box, "e5", "a"), line = `a\t${LINE("与 77 并存")}`;
	c.check("a", "[ -f env.bad ] && exit 77; [ -f a.done ] || exit 1");
	expect(await c.go({ act: `hole '${LINE("与 77 并存")}'; finish; touch env.bad` }), "E5a 77 + 漏洞 → 77，已交付").toMatchObject({ rc: 77, verdict: "unknown a：验收判不了（验收 exit 77）" });
	expect(holes(c), "E5a 77 + 漏洞 → 77，已交付").toEqual({ open: [line], delivered: [line] });
	rmSync(c.path("work/env.bad"));
	expect(await c.go(), "E5b 修好环境重发通过 → 不再出现").toMatchObject({ ...PASSED, calls: [] });
	expect(holes(c), "E5b 修好环境重发通过 → 不再出现").toEqual({ open: [], delivered: [line] });
});

test("E6 并行单位：键是 段/单位，重发只交新的那条", async () => {
	const c = new Chain(box, "e6").units("g", "x", "y"), [first, second] = [`g/x\t${LINE("第一条")}`, `g/x\t${LINE("第二条")}`];
	expect(await c.go({ act: `if [ $seg = g/x ]; then hole '${LINE("第一条")}'; else finish; fi` }), "E6a 并行单位漏洞停 → 77，g/x 第一条已交付").toMatchObject({ rc: 77 });
	expect(holes(c), "E6a 并行单位漏洞停 → 77，g/x 第一条已交付").toEqual({ open: [first], delivered: [first] });
	expect(await c.go({ act: `hole '${LINE("第二条")}'; finish` }), "E6b 重发通过 → open-holes 只有 g/x 第二条").toMatchObject({ ...PASSED, calls: ["resume g/x"] });
	expect(holes(c), "E6b 重发通过 → open-holes 只有 g/x 第二条").toEqual({ open: [second], delivered: [first, second] });
});

test("E7 重复的行只交一次；只重验不动记录", async () => {
	const c = new Chain(box, "e7", "a"), line = `a\t${LINE("重复")}`, added = `a\t${LINE("人手补的")}`, first = { open: [line], delivered: [line] };
	expect(await c.go({ act: `hole '${LINE("重复")}'; hole '${LINE("重复")}'; finish` }), "E7a 重复行只交一次").toMatchObject(PASSED);
	expect(holes(c), "E7a 重复行只交一次").toEqual(first);
	c.write("run/holes/a.md", `${c.read("run/holes/a.md")}${LINE("人手补的")}\n`);
	expect(await c.verify(), "E7b 只重验：exit 0、已交付记录与 open-holes 都不变").toMatchObject({ rc: 0 });
	expect(holes(c), "E7b 只重验：exit 0、已交付记录与 open-holes 都不变").toEqual(first);
	expect(await c.go(), "E7c 之后正常重发：只交新补的那条").toMatchObject(PASSED);
	expect(holes(c), "E7c 之后正常重发：只交新补的那条").toEqual({ open: [added], delivered: [line, added] });
});

test("E8 验收定义被改（73）也交付", async () => {
	const c = new Chain(box, "e8", "a"), original = c.read("segs/a.check"), line = `a\t${LINE("改定义前报的")}`, label = "E8a exit 73，open-holes 含那条、已交付";
	expect(await c.go({ act: `hole '${LINE("改定义前报的")}'; echo true >${c.segs}/a.check` }), label).toMatchObject({ rc: 73, verdict: "fail a：验收定义在运行中被改" });
	expect(holes(c), label).toEqual({ open: [line], delivered: [line] });
	c.write("segs/a.check", original);
	expect(await c.go(), "E8b 还原后重发通过 → 不再出现").toMatchObject({ ...PASSED, calls: ["resume a"] });
	expect(holes(c), "E8b 还原后重发通过 → 不再出现").toEqual({ open: [], delivered: [line] });
});

test("E9、E10 会话锁被占（75）、没跑起来（2）也交付", async () => {
	const c = new Chain(box, "e9", "a"), line = `a\t${LINE("75 前报的")}`, busy = "E9a 链内 exit 75，open-holes 含那条、已交付";
	expect(await c.go({ act: `hole '${LINE("75 前报的")}'; exit 75` }), busy).toMatchObject({ rc: 75, verdict: expect.stringMatching(/^fail a：/) });
	expect(holes(c), busy).toEqual({ open: [line], delivered: [line] });
	const again = "E9b 重发：照常续做通过，那条不再出现"; // 结论写下后快照已删，所以不再按那条漏洞停
	expect(await c.go(), again).toMatchObject({ ...PASSED, calls: ["resume a"], events: ["a:resume", "a:pass", "a:final-pass"] });
	expect(holes(c), again).toEqual({ open: [], delivered: [line] });

	const d = new Chain(box, "e10", "a"), other = `a\t${LINE("没跑起来前报的")}`, label = "E10 exit 2，open-holes 含那条、已交付";
	expect(await d.go({ act: `hole '${LINE("没跑起来前报的")}'; exit 2` }), label).toMatchObject({ rc: 2, verdict: expect.stringMatching(/^fail a：会话没跑起来/) });
	expect(holes(d), label).toEqual({ open: [other], delivered: [other] });
});

test("E11 拿锁后的用法错误：上次留下的未交付行随这条 fail 交付", async () => {
	const c = new Chain(box, "e11", "a"), line = `a\t${LINE("上次留下的")}`, label = "E11 exit 2（缺 .check），open-holes 含上次留下的那条";
	c.write("run/holes/a.md", `${LINE("上次留下的")}\n`);
	rmSync(c.path("segs/a.check"));
	expect(await c.go(), label).toMatchObject({ rc: 2, verdict: "fail 这些段缺验收脚本（同名 .check）：a.check" });
	expect(holes(c), label).toEqual({ open: [line], delivered: [line] });
});

test("E12 不在 bgjob 里（没有结论文件）：照样交付", async () => {
	const c = new Chain(box, "e12", "a"), line = `a\t${LINE("无结论文件")}`, label = "E12 没有 BGJOB_VERDICT_FILE：exit 0，open-holes 含那条、已交付";
	const round = c.round(`hole '${LINE("无结论文件")}'; finish`);
	expect(await box.run([PI_WORKER, "--segs", c.segs, c.run, c.spec], { cwd: c.work, env: round.env }), label).toMatchObject({ rc: 0 });
	expect(round.verdict(), label).toBeUndefined();
	expect(holes(c), label).toEqual({ open: [line], delivered: [line] });
});

// job-notify 读到结论时要能读到 open-holes；结论写下之后才算交付
test("E13 先写 open-holes，再写结论，最后记已交付", async () => {
	const c = new Chain(box, "e13", "a"), run = c.start({ act: `hole '${LINE("顺序")}'; finish` }), label = "E13 open-holes 不晚于结论写下";
	expect(await run.done, label).toMatchObject(PASSED);
	const files = { open: c.path("run/open-holes"), verdict: run.verdictFile, delivered: c.path("run/holes-delivered.tsv") };
	const written = Object.entries(files).map(([name, file]) => ({ name, at: statSync(file, { bigint: true }).mtimeNs })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
	expect(written.map((w) => w.name), label).toEqual(["open", "verdict", "delivered"]);
});
