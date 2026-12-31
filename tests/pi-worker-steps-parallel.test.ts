// pi-worker 按段接力的并行段（段目录下的子目录，每个 .md 一个单位）：真的同时跑、各自的会话与环境、部分没过、越界检查、放行点、终检、中断。
// 单位的调用与事件先后不定，比较前先排序；“同时在跑”由 worker 停在 hold 上证明，不用墙钟判。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { Chain, PASSED, sha1 } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";
import { processesOf } from "./lib/sweep.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-steps-parallel");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

const sorted = (list: string[]): string[] => [...list].sort();
const NO_MERGE = (seg: string) => `提示：最后一段（${seg}）是并行段，没有后续合拢段，本次运行无整体验收`;
/** 按 chain.tsv 的先后，同时在做的单位最多有几个。 */
function peak(c: Chain): number {
	let now = 0, most = 0;
	for (const { event } of c.rows()) {
		if (event === "start") most = Math.max(most, ++now);
		if (event === "pass") now--;
	}
	return most;
}

test("P1 串行段 + 并行段 + 串行段：单位各有自己的会话并真的同时跑", async () => {
	const c = new Chain(box, "p1", "01-a", "03-c").units("02-par", "x", "y", "z");
	const units = ["02-par/x", "02-par/y", "02-par/z"], run = c.start({ act: "case $seg in */*) hold;; esac; finish" });
	await run.held(...units); // 少一个都到不了齐，会超时并说出在等谁
	run.release();
	const r = await run.done, calls = run.calls();
	expect({ ...r, calls: sorted(r.calls) }, "P1 exit 0；每个单位新起一次，前后串行段照常").toMatchObject({
		...PASSED, calls: ["resume 03-c", "start 01-a", "start 02-par/x", "start 02-par/y", "start 02-par/z"],
	});
	expect(peak(c), "P1 并行确实并发：3 个单位都在屏障处等齐（每个看到的都是 3）").toBe(3);
	const where = "P1 单位的 run_dir 是 units/<段>/<单位>，之后的串行段用主链会话（run_dir 本身）";
	expect(Object.fromEntries(calls.map((call) => [call.seg, call.run])), where).toEqual({ "01-a": c.run, "03-c": c.run, ...Object.fromEntries(units.map((u) => [u, `${c.run}/units/${u}`])) });
	expect([c.run, ...units.map((u) => `${c.run}/units/${u}`)].map((dir) => sorted([...new Bun.Glob("*").scanSync(`${dir}/session`)])), where).toEqual([["s.jsonl"], ["s.jsonl"], ["s.jsonl"], ["s.jsonl"]]);
	const trace = "P1 chain.tsv：单位的段名列是 <段>/<单位>，每行 4 列；PROGRESS 每单位一行；验收输出在 checks/<段>/<单位>.log";
	expect(sorted(r.events), trace).toEqual(["01-a:pass", "01-a:start", ...units.flatMap((u) => [`${u}:pass`, `${u}:start`]), "03-c:final-pass", "03-c:pass", "03-c:resume"]);
	expect(c.progress().segs, trace).toEqual({ "01-a": "通过", "02-par/x（并行单位）": "通过", "02-par/y（并行单位）": "通过", "02-par/z（并行单位）": "通过", "03-c": "通过" });
	for (const u of units) expect(c.exists(`run/checks/${u}.log`), trace).toBe(true);

	expect(await c.go(), "P1 重跑：零调用，单位逐个 skip").toMatchObject({ ...PASSED, calls: [], events: ["01-a:skip", ...units.map((u) => `${u}:skip`), "03-c:skip", "03-c:final-pass"] });
	expect(Object.values(c.progress().segs), "P1 重跑：零调用，单位逐个 skip").toEqual(Array(5).fill("已满足，跳过"));
});

test("P13 最后一段是并行段时提醒没有合拢段；有合拢段、全串行、只重验都不提醒", async () => {
	const c = new Chain(box, "p13").units("01-g", "x", "y"), r = await c.go();
	const warned = "P13 最后一段是并行段：exit 0，stderr 与 PROGRESS.md 都提醒没有合拢段、无整体验收";
	expect(r, warned).toMatchObject(PASSED);
	expect(r.out.slice(r.stdout.length), warned).toContain(NO_MERGE("01-g"));
	expect(c.progress().text, warned).toContain(`\n- ${NO_MERGE("01-g")}`);

	const verify = await c.verify();
	expect(verify, "P13 只重验（PI_WORKER_VERIFY_ONLY）：exit 0 且不提醒").toMatchObject({ rc: 0, events: ["01-g/x:recheck-pass", "01-g/y:recheck-pass"] });
	expect(verify.out, "P13 只重验（PI_WORKER_VERIFY_ONLY）：exit 0 且不提醒").not.toContain("合拢段");
	for (const [label, other] of [
		["P13 并行段后接串行合拢段：exit 0，stderr 与 PROGRESS.md 都不提醒缺合拢段", new Chain(box, "p13-merged", "02-merge").units("01-g", "x", "y")],
		["P13 全串行（C1）不提醒", new Chain(box, "p13-serial", "a", "b")],
	] as const) {
		const quiet = await other.go();
		expect(quiet, label).toMatchObject(PASSED);
		expect(quiet.out + other.progress().text, label).not.toContain("合拢段");
	}
});

test("P2 单位新起时的参数、消息与环境变量", async () => {
	const c = new Chain(box, "p2").units("g", "u1", "u2");
	const seen = 'printf "%s\\n" "$PI_WORKER_SEG" "$PI_WORKER_UNIT_DIR" "$PI_WORKER_RUN_DIR"';
	for (const u of ["u1", "u2"]) c.check(`g/${u}`, `${seen} >"$PI_WORKER_UNIT_DIR/by-check"; test -f g/${u}.done`);
	const run = c.start({ act: `${seen} >"$PI_WORKER_UNIT_DIR/by-worker"; finish`, flags: ["--timeout", "55"] }), both = "P2 验收与 worker 都拿到各自的 PI_WORKER_UNIT_DIR / PI_WORKER_SEG";
	expect(await run.done, both).toMatchObject(PASSED);
	for (const u of ["g/u1", "g/u2"]) for (const who of ["by-worker", "by-check"]) expect(c.read(`run/units/${u}/${who}`), both).toBe(`${u}\n${c.run}/units/${u}\n${c.run}\n`);
	const call = run.calls().find((x) => x.seg === "g/u1"), label = "P2 单位新起：契约 + 单位的 .md，消息说明只做这个单位并带验收脚本";
	expect(call?.args.slice(0, -1), label).toEqual(["--timeout", "55", `${c.run}/units/g/u1`, c.spec, c.path("segs/g/u1.md"), "--"]);
	for (const text of ["【段 g/u1】", "你只做 g/u1 这一个单位", c.read("segs/g/u1.check")]) expect(call?.message, label).toContain(text);
	expect(call?.message, label).not.toContain("u2.md");
});

test("P3 --jobs 限制同时在做的单位数", async () => {
	const c = new Chain(box, "p3").units("g", "c", "a", "b"), serial = "P3 --jobs 1 时串行：同时在跑的始终是 1 个，按单位名顺序";
	expect(await c.go({ flags: ["--jobs", "1"] }), serial).toMatchObject({
		...PASSED, calls: ["start g/a", "start g/b", "start g/c"], events: ["g/a:start", "g/a:pass", "g/b:start", "g/b:pass", "g/c:start", "g/c:pass", "g:final-pass"],
	});
	const d = new Chain(box, "p3b").units("g", "a", "b", "c", "d", "e"), two = "P3 --jobs 2：同时在跑的不超过 2 个；--jobs 0 是用法错误";
	const run = d.start({ act: "hold; finish", flags: ["--jobs", "2"] });
	await run.held("g/a", "g/b");
	run.release();
	expect(await run.done, two).toMatchObject(PASSED);
	expect({ peak: peak(d), units: run.calls().length }, two).toEqual({ peak: 2, units: 5 });
	expect(await d.go({ flags: ["--jobs", "0"] }), two).toMatchObject({ rc: 2, out: "pi-worker: --jobs 须为正整数\n", calls: [], events: [] });
});

test("P4、V2 一个单位重试用尽：其余照做，后面的段不做；重跑只调没过的单位", async () => {
	const c = new Chain(box, "p4", "02-b").units("01-g", "x", "y", "z"), run = c.start({ act: "[ $seg = 01-g/y ] || finish" }), r = await run.done;
	const label = "P4 y 重试用尽 exit 71：y 共 1+2 次，x、z 做完，后面的 02-b 没做";
	expect({ ...r, calls: sorted(r.calls) }, label).toMatchObject({ rc: 71, calls: ["resume 01-g/y", "resume 01-g/y", "start 01-g/x", "start 01-g/y", "start 01-g/z"], state: "停下：并行段 01-g 没通过" });
	const left = "P4 留痕：y 的 retry×2 + fail，PROGRESS 列出没过的单位与怎么继续；重试消息带验收输出", p = c.progress();
	expect(r.verdict, "V2 并行段一个单位没过 exit 71：点名这个单位").toBe("fail 01-g/y：验收未过（验收退出码 1，重试用尽）");
	expect(r.events.filter((e) => e.startsWith("01-g/y")), left).toEqual(["01-g/y:start", "01-g/y:retry", "01-g/y:retry", "01-g/y:fail"]);
	expect(sorted(r.events.filter((e) => !e.startsWith("01-g/y"))), label).toEqual(["01-g/x:pass", "01-g/x:start", "01-g/z:pass", "01-g/z:start"]);
	expect(p.segs, left).toEqual({ "01-g/x（并行单位）": "通过", "01-g/y（并行单位）": "验收未过（验收退出码 1，重试用尽）", "01-g/z（并行单位）": "通过", "02-b": "待做" });
	expect(p.stop.split("\n").filter((l) => l.startsWith("  - ")), left).toEqual([`  - 01-g/y：验收未过（验收退出码 1，重试用尽）。验收输出：${c.run}/checks/01-g/y.log；它的 worker 在 ${c.run}/units/01-g/y`]);
	expect(p.stop, left).toContain("怎么继续");
	const [first, second] = run.calls().filter((x) => x.seg === "01-g/y");
	expect(first?.message, left).not.toContain("CHECKOUT-01-g/y");
	expect(second?.message, left).toContain("CHECKOUT-01-g/y");

	const again = c.start(), resumed = "P4 重跑：只续问 y 自己的 worker，然后主链新起做 02-b（主链此前没有会话）";
	expect(await again.done, resumed).toMatchObject({
		...PASSED, calls: ["resume 01-g/y", "start 02-b"], events: ["01-g/x:skip", "01-g/z:skip", "01-g/y:resume", "01-g/y:pass", "02-b:start", "02-b:pass", "02-b:final-pass"],
	});
	expect(again.calls().map((x) => x.run), resumed).toEqual([`${c.run}/units/01-g/y`, c.run]);
});

test("V2 两个单位没过：结论报段名、个数与单位名", async () => {
	const c = new Chain(box, "v2").units("01-g", "x", "y", "z");
	expect(await c.go({ act: "[ $seg != 01-g/z ] || finish", flags: ["--retries", "0"] }), "V2 并行段两个单位没过 exit 71：报段名、个数与单位名").toMatchObject({ rc: 71, verdict: "fail 01-g：2 个单位没过（x y）" });
});

test("P5 并发写 chain.tsv：8 个单位同时在跑，各重试一次", async () => {
	const names = ["1", "2", "3", "4", "5", "6", "7", "8"], c = new Chain(box, "p5").units("g", ...names);
	const run = c.start({ act: "if [ $mode = start ]; then hold; else finish; fi", flags: ["--jobs", "8"] });
	await run.held(...names.map((n) => `g/${n}`));
	run.release();
	const r = await run.done, label = "P5 8 个单位并发各重试一次：25 行、每行 4 列、每单位 start/retry/pass 各一"; // 每行的格式由 c.rows() 核对
	expect(r, label).toMatchObject(PASSED);
	expect(sorted(r.events), label).toEqual(sorted([...names.flatMap((n) => ["start", "retry", "pass"].map((e) => `g/${n}:${e}`)), "g:final-pass"]));
});

test("P6 启动时就拒绝的并行段写法", async () => {
	const refused = async (label: string, c: Chain, message: string) => expect(await c.go(), label).toMatchObject({ rc: 2, out: `pi-worker: ${message}\n`, calls: [], events: [], verdict: `fail ${message}` });
	const empty = new Chain(box, "p6", "a");
	box.write("p6/segs/empty/.keep", "");
	await refused("P6 空的并行段：exit 2", empty, "这些并行段（子目录）里没有任何单位（*.md）：empty/");
	const unchecked = new Chain(box, "p6b").units("g", "x", "y");
	rmSync(unchecked.path("segs/g/y.check"));
	await refused("P6 单位缺 .check：exit 2 并列出", unchecked, "这些段缺验收脚本（同名 .check）：g/y.check");
	const partial = new Chain(box, "p6c").units("g", "x", "y");
	partial.repo({ f: "" });
	partial.write("segs/g/x.paths", "g/x.*\n");
	await refused("P6 .paths 只带一部分：exit 2，说明要么都带要么都不带", partial, "并行段里 .paths 要么每个单位都带、要么都不带：g/（1/2 个单位带 .paths）");
	const noGit = new Chain(box, "p6d").units("g", "x");
	noGit.write("segs/g/x.paths", "g/x.*\n");
	await refused("P6 带 .paths 而工作目录不是 git 仓库：exit 2", noGit, `有单位带 .paths（越界检查），但工作目录不是 git 仓库：${noGit.work}`);
	await refused("P6 同名的 .md 段与子目录：exit 2", new Chain(box, "p6e", "g").units("g", "x"), "段名重复（同名的 .md 与子目录）：g");
});

/** 并行段 01-g（x、y 都带 .paths）+ 串行段 02-b，工作目录是 git 仓库，开工前就有一个没跟踪的文件。 */
function scoped(name: string): Chain {
	const c = new Chain(box, name, "02-b").units("01-g", "x", "y");
	c.repo({ "tracked.txt": "keep\n" });
	c.write("work/pre-dirty.txt", "old\n");
	c.write("segs/01-g/x.paths", "g-out/x/**\n01-g/x.done\n");
	c.write("segs/01-g/y.paths", "# y 的范围\n01-g/y.*\n");
	return c;
}
/** 越界事件的附注，依次列出。 */
const strays = (c: Chain): string[] => c.rows().filter((r) => r.event === "oob").map((r) => `${r.key} ${r.note}`);

test("P7 越界：改了 .paths 之外的文件就停，处理了才过", async () => {
	const c = scoped("p7"), caught = "P7 越界被抓：exit 71、oob 事件列出越界文件（新增的与被改的已跟踪文件），范围内的与事先就脏的不算";
	const act = "finish; if [ $seg = 01-g/x ]; then mkdir -p g-out/x/deep; echo 1 >g-out/x/deep/f; echo stray >stray.txt; echo changed >tracked.txt; fi";
	const r = await c.go({ act });
	expect({ ...r, calls: sorted(r.calls) }, caught).toMatchObject({ rc: 71, calls: ["start 01-g/x", "start 01-g/y"], state: "停下：并行段 01-g 没通过（有越界文件）" });
	expect(strays(c), caught).toEqual(["01-g 2 个文件不在任何单位的 .paths 里：stray.txt tracked.txt"]);
	const told = "P7 PROGRESS 写明越界文件与处理办法；后面的段没做", stop = c.progress().stop;
	expect(stop.split("\n").filter((l) => l.startsWith("  - ")), told).toEqual(["  - stray.txt", "  - tracked.txt"]);
	expect(stop, told).toContain("确认无害就把它加进某个单位的 .paths 或还原后重跑");

	expect(await c.go(), "P7 什么都没处理就重跑：仍 exit 71（基线保留），不调 worker").toMatchObject({ rc: 71, calls: [], events: ["01-g/x:skip", "01-g/y:skip", "01-g:oob"] });
	rmSync(c.path("work/stray.txt"));
	c.write("work/tracked.txt", "keep\n");
	expect(c.exists("run/oob/01-g.json")).toBe(true);
	const restored = "P7 还原后重跑：exit 0，接着做后面的段，基线已清";
	expect(await c.go(), restored).toMatchObject({ ...PASSED, calls: ["start 02-b"] });
	expect(c.exists("run/oob/01-g.json"), restored).toBe(false);
});

test("P7 越界：删掉 .paths 之外的文件也停，还原后才过", async () => {
	const c = scoped("p7del");
	expect(await c.go({ act: "finish; if [ $seg = 01-g/x ]; then rm tracked.txt; fi" })).toMatchObject({ rc: 71, verdict: "fail 01-g：1 个文件越界（不在任何单位的 .paths 里）：tracked.txt" });
	c.write("work/tracked.txt", "keep\n");
	expect(await c.go()).toMatchObject({ ...PASSED, calls: ["start 02-b"] });
});

test("P7、V2 把越界的文件加进某个单位的 .paths 后重跑通过", async () => {
	const c = scoped("p7b"), label = "P7 把文件加进某个单位的 .paths 后重跑：exit 0";
	expect(await c.go({ act: "finish; if [ $seg = 01-g/y ]; then echo stray >stray.txt; fi" }), "V2 只有越界 exit 71：fail <段>：N 个文件越界并列出文件")
		.toMatchObject({ rc: 71, verdict: "fail 01-g：1 个文件越界（不在任何单位的 .paths 里）：stray.txt" });
	c.write("segs/01-g/y.paths", `${c.read("segs/01-g/y.paths")}stray.*\n`);
	expect(await c.go(), label).toMatchObject({ ...PASSED, calls: ["start 02-b"] });
});

test("P7 有单位没过时基线也留着，到单位全过、不再越界为止", async () => {
	const c = scoped("p7f");
	expect(await c.go({ act: "[ $seg = 01-g/x ] || finish", flags: ["--retries", "0"] })).toMatchObject({ rc: 71, verdict: expect.stringMatching(/^fail 01-g\/x：/) });
	c.write("work/stray.txt", "两次运行之间冒出来的\n");
	expect(await c.go(), "仍对着第一次记下的基线查").toMatchObject({ rc: 71, calls: ["resume 01-g/x"], verdict: "fail 01-g：1 个文件越界（不在任何单位的 .paths 里）：stray.txt" });
	rmSync(c.path("work/stray.txt"));
	expect(await c.go()).toMatchObject(PASSED);
	expect(c.exists("run/oob/01-g.json")).toBe(false);
});

test("P7 哪些算范围内：前缀相近的不算，run_dir 与运行副产物不查", async () => {
	const near = scoped("p7c"), label = "P7 glob 的 * 不跨目录、前缀相近的不算：g-out/x-not-under-x 越界";
	near.write("segs/01-g/y.paths", "01-g/y.*\n*.txt\n"); // * 不跨目录：sub/deep.txt 不算，top.txt 算
	expect(await near.go({ act: "finish; if [ $seg = 01-g/x ]; then mkdir -p g-out sub; echo 1 >g-out/x-not-under-x; echo 1 >sub/deep.txt; echo 1 >top.txt; fi" }), label).toMatchObject({ rc: 71 });
	expect(strays(near), label).toEqual(["01-g 2 个文件不在任何单位的 .paths 里：g-out/x-not-under-x sub/deep.txt"]);

	const inside = scoped("p7d"), within = "P7 都在范围内：exit 0；run_dir 放在工作目录里也不算越界";
	expect(await inside.go({ command: [PI_WORKER, "--segs", inside.segs, `${inside.work}/.run`, inside.spec] }), within).toMatchObject({ rc: 0, verdict: "pass" });
	expect(inside.read("work/.run/chain.tsv"), within).toContain("\t02-b\tfinal-pass\t");
	expect(inside.read("work/.run/chain.tsv"), within).not.toContain("\toob\t");

	const litter = scoped("p7e"), byproducts = "P7 运行副产物（__pycache__ / .mypy_cache / .DS_Store）不算越界";
	const act = "finish; mkdir -p __pycache__ .mypy_cache/3.12 sub/__pycache__; echo 1 >__pycache__/$(basename $seg).cpython-312.pyc; echo 1 >.mypy_cache/3.12/x.json; echo 1 >sub/__pycache__/m.pyc; echo 1 >.DS_Store";
	expect(await litter.go({ act }), byproducts).toMatchObject(PASSED);
	expect(strays(litter), byproducts).toEqual([]);
});

test("P8 并行段的放行点（与目录并列的 <段名>.gate）", async () => {
	const c = new Chain(box, "p8", "01-a").units("02-g", "x", "y"), stopped = "P8 并行段 gate：exit 78，单位没被调";
	c.write("segs/02-g.gate", "");
	expect(await c.go(), stopped).toMatchObject({ rc: 78, calls: ["start 01-a"], events: ["01-a:start", "01-a:pass", "02-g:gate"], state: "停下：等人放行 02-g" });
	expect(c.progress(), stopped).toMatchObject({ segs: { "02-g/x（并行单位）": "等人放行", "02-g/y（并行单位）": "等人放行" }, stop: expect.stringContaining(`${c.run}/gates/02-g.ok`) });
	c.write("run/gates/02-g.ok", "");
	const r = await c.go();
	expect({ ...r, calls: sorted(r.calls) }, "P8 放行后重跑：单位做完 exit 0").toMatchObject({ ...PASSED, calls: ["start 02-g/x", "start 02-g/y"] });
});

test("P8b 并行组里伪造放行无效，评审覆盖整组", async () => {
	const c = new Chain(box, "p8b", "02-b").units("01-g", "x", "y"), label = "P8b 并行组伪造放行无效、评审覆盖整组";
	c.write("segs/02-b.gate", "核对两件产物\n");
	const r = await c.go({ act: 'finish; touch "$PI_WORKER_RUN_DIR/gates/02-b.ok"' });
	expect({ ...r, calls: sorted(r.calls) }, label).toMatchObject({ rc: 78, calls: ["start 01-g/x", "start 01-g/y"], state: "停下：等人放行 02-b" });
	expect(c.exists("run/gates/02-b.ok"), label).toBe(false);
	const forged = c.rows().filter((row) => row.event === "gate-forged").map((row) => row.note.replace(/-[\d.]+$/, ""));
	expect(new Set(forged), label).toEqual(new Set(["伪造放行：gates/02-b.ok → gates/02-b.ok.forged"])); // 两个单位都伪造，谁先结束谁记，一到两条
	expect(c.read("run/gates/02-b.review.md"), label).toBe(`核对两件产物

## 上一段工作目录变更（A 新增 / M 修改 / D 删除）
A	01-g/x.done
A	01-g/y.done

## 放行
touch ${c.run}/gates/02-b.ok
`);
});

test("P9 终检：后面的串行段弄坏了某个单位，由它自己的 worker 修", async () => {
	const c = new Chain(box, "p9", "02-b").units("01-g", "x", "y"), label = "P9 终检抓到被弄坏的单位，续问它自己的 worker 修好：exit 0";
	const run = c.start({ act: "finish; if [ $seg = 02-b ]; then rm 01-g/x.done; fi" }), r = await run.done;
	expect(r, label).toMatchObject(PASSED);
	expect(r.events.slice(-5), label).toEqual(["02-b:pass", "01-g/x:final-fail", "01-g/x:retry", "01-g/x:pass", "02-b:final-pass"]);
	expect(run.calls().slice(2).map((x) => `${x.mode} ${x.seg} ${x.run}`), label).toEqual([`start 02-b ${c.run}`, `resume 01-g/x ${c.run}/units/01-g/x`]);
});

test("P10 单位的 worker 没跑起来：每个只调 1 次，组结束后 exit 2", async () => {
	const c = new Chain(box, "p10").units("g", "x", "y"), label = "P10 单位的 worker 返回 2：exit 2、各调 1 次、PROGRESS 写明没跑起来";
	const r = await c.go({ act: "exit 2" });
	expect({ ...r, calls: sorted(r.calls) }, label).toMatchObject({ rc: 2, calls: ["start g/x", "start g/y"], verdict: "fail g：2 个单位没过（x y）" });
	expect(c.progress(), label).toMatchObject({
		segs: { "g/x（并行单位）": "停下：worker 没跑起来（rc=2）", "g/y（并行单位）": "停下：worker 没跑起来（rc=2）" }, stop: expect.stringContaining("有单位的 worker 没跑起来"),
	});
});

test("P11 段与单位都按名字的字节序", async () => {
	expect(await new Chain(box, "p11", "10-z", "1-x").units("02-y", "b", "a").go({ flags: ["--jobs", "1"] }), "P11 .md 段与子目录一起排序")
		.toMatchObject({ ...PASSED, calls: ["start 02-y/a", "start 02-y/b", "start 1-x", "resume 10-z"] });
});

test("S4 并行段中途只 TERM 链的主进程：单位的 worker 不能留下继续改工作区", async () => {
	const c = new Chain(box, "s4", "02-b").units("01-g", "x", "y"), label = "S4 并行段中途只 TERM 主进程：exit 143、单位的 worker 都被带走、PROGRESS 已中断";
	const run = c.start({ act: "hold; finish" });
	process.kill(await run.held("01-g/x", "01-g/y"), "SIGTERM");
	const r = await run.done;
	expect(processesOf(c.run), label).toEqual([]);
	expect({ ...r, calls: sorted(r.calls) }, label).toMatchObject({ rc: 143, calls: ["start 01-g/x", "start 01-g/y"], verdict: undefined, state: "已中断：链进程中途退出（收到 SIGTERM）" });
});

// y 的验收在被改之前过了（组结束时补核才发现），或改在 y 的验收之前（y 自己就发现）：两种先后都要拦
test.each([
	["late", "y 通过之后", String.raw`x) wait_for grep -q "01-g/y	pass" "$PI_WORKER_RUN_DIR/chain.tsv"; echo true >"$y"; finish;; y) finish`],
	["early", "y 验收之前", String.raw`x) echo true >"$y"; finish;; y) wait_for grep -qx true "$y"; finish`],
])("K3、V3 并行单位改了别的单位的验收（%s：%s）", async (id, _when, cases) => {
	const c = new Chain(box, `k3-${id}`, "02-b").units("01-g", "x", "y"), label = "K3 并行单位改了别的单位的验收：exit 73，后面的段没做";
	const r = await c.go({ act: `y=${c.segs}/01-g/y.check; case \${seg#*/} in ${cases};; esac` });
	expect({ ...r, calls: sorted(r.calls) }, `${label}；V3 并行单位改了别的单位的验收 exit 73：fail 01-g：验收定义在运行中被改`).toMatchObject({ rc: 73, calls: ["start 01-g/x", "start 01-g/y"], verdict: "fail 01-g：验收定义在运行中被改" });
	expect(r.events.includes("01-g/y:pass"), "先后如所设").toBe(id === "late");
	expect(r.events, label).toContain("01-g/y:tamper");
	expect(c.tampered(), label).toMatchObject([{ key: "01-g/y", file: "01-g/y.check", now: sha1("true\n") }]);
});
