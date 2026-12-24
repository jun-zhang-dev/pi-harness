// pi-worker 带验收模式：worker 报告「验收漏洞」且验收没过 → 停下记 unknown（exit 77），不再重试（2026-11-28）。
// 每条做 / 重试消息里用反引号给出 <run_dir>/holes/<段或段/单位>.md；这次会话期间该文件新增了以「验收漏洞：」开头的行
//（行首可有空白、"- " / "* "、反引号，冒号全角半角均可）且验收没过 → 停。验收通过时不停；会话之前就有的旧行不算。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Chain, PASSED } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-hole");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

/** 假 worker 不带参数的 hole 写的那一行。 */
const LINE = "验收漏洞：x.check — 写错了";
const stopped = { rc: 77, verdict: `unknown a：worker 报告验收漏洞（${LINE}）`, state: "停下：a 停下：worker 报告验收漏洞" };
const gaveUp = { rc: 71, verdict: "fail a：做这一段时验收未过（验收退出码 1，重试 1 次后仍不过）" };

test("H1 验收没过 + 报了漏洞：停下，不重试", async () => {
	const c = new Chain(box, "h1", "a"), run = c.start({ act: "hole" });
	expect(await run.done, "H1 exit 77、只调 1 次、不重试").toMatchObject({ ...stopped, calls: ["start a"], events: ["a:start", "a:unknown"] });
	const told = "H1 结论 unknown a：…验收漏洞…；chain.tsv 附注与 PROGRESS 提到验收漏洞和 holes 文件", p = c.progress();
	expect(c.note("a", "unknown"), told).toBe(`worker 做完后的验收：验收没过，worker 报告验收漏洞（${LINE}）`);
	expect(p.segs, told).toEqual({ a: "停下：worker 报告验收漏洞" });
	expect(p.stop, told).toContain(LINE);
	expect(p.stop, told).toContain(`漏洞记录：${c.run}/holes/a.md`);
	expect(run.calls()[0]?.message, "H1 消息里的路径是 <run_dir>/holes/a.md（绝对路径、反引号包住）").toContain(`\`${c.run}/holes/a.md\``);
	expect(c.read("run/holes/a.md")).toBe(`${LINE}\n`);
});

test("H2 报了漏洞但验收通过：照常通过", async () => {
	const c = new Chain(box, "h2", "a");
	expect(await c.go({ act: "hole; finish" }), "H2 验收通过时不停：exit 0").toMatchObject({ ...PASSED, calls: ["start a"], events: ["a:start", "a:pass", "a:final-pass"] });
	expect(c.read("run/holes/a.md")).toBe(`${LINE}\n`);
});

test("H3–H5 重试中才报；之后重发时旧行不算；修好后通过", async () => {
	const c = new Chain(box, "h3", "a"), run = c.start({ act: "[ $n = 1 ] || hole" });
	expect(await run.done, "H3 重试中报告 → exit 77，共 2 次调用").toMatchObject({ ...stopped, calls: ["start a", "resume a"], events: ["a:start", "a:retry", "a:unknown"] });
	expect(c.note("a", "unknown")).toStartWith("第 1 次重试后的验收：");
	expect(run.calls()[1]?.message, "H3 重试消息也带 holes 路径").toContain(`\`${c.run}/holes/a.md\``);
	expect(await c.go({ act: "true" }), "H4 旧的验收漏洞行不触发：重试用尽 exit 71（1+2 次）").toMatchObject({ rc: 71, calls: ["resume a", "resume a", "resume a"], events: ["a:resume", "a:retry", "a:retry", "a:fail"] });
	expect(c.read("run/holes/a.md"), "旧行还在").toBe(`${LINE}\n`);
	expect(await c.go(), "H5 修好后重发通过").toMatchObject({ ...PASSED, calls: ["resume a"] });
});

test("H6、H7 哪些行算：列表符、反引号、半角冒号算，行中间提到不算", async () => {
	const c = new Chain(box, "h6", "a"), listed = "- `验收漏洞:x.check — 错`";
	expect(await c.go({ act: `hole '${listed}'` }), "H6 「- `验收漏洞:…`」也触发：exit 77").toMatchObject({ rc: 77, calls: ["start a"], verdict: `unknown a：worker 报告验收漏洞（${listed}）` });
	const d = new Chain(box, "h7", "a"), mentioned = "我没发现验收漏洞：一切正常", label = "H7 非行首前缀不触发：重试用尽 exit 71";
	expect(await d.go({ act: `hole ${mentioned}`, flags: ["--retries", "1"] }), label).toMatchObject({ ...gaveUp, calls: ["start a", "resume a"] });
	expect(d.read("run/holes/a.md"), label).toBe(`${mentioned}\n${mentioned}\n`);
});

test("H8 并行单位：只停报漏洞的那个", async () => {
	const c = new Chain(box, "h8").units("g", "x", "y"), run = c.start({ act: "if [ $seg = g/x ]; then hole; else finish; fi" }), r = await run.done;
	const label = "H8 并行：x 只调 1 次、y 做完、exit 77", told = "H8 单位的路径是 <run_dir>/holes/g/x.md；结论 unknown 点名 x";
	expect({ ...r, calls: r.calls.sort(), events: r.events.sort() }, label).toMatchObject({ rc: 77, calls: ["start g/x", "start g/y"], events: ["g/x:start", "g/x:unknown", "g/y:pass", "g/y:start"] });
	for (const call of run.calls()) expect(call.message, told).toContain(`\`${c.run}/holes/${call.seg}.md\``);
	expect(r.verdict, told).toBe(`unknown g/x：worker 报告验收漏洞（${LINE}）`);
	expect(c.read("run/holes/g/x.md"), told).toBe(`${LINE}\n`);
});

test("H9 终检修复时报告：不用尽修复额度", async () => {
	const c = new Chain(box, "h9", "a", "b");
	expect(await c.go({ act: "case $n in 1) finish;; 2) finish; rm a.done;; *) hole;; esac" }), "H9 终检修复中报告 → exit 77，修复只调 1 次")
		.toMatchObject({ ...stopped, calls: ["start a", "resume b", "resume a"], events: ["a:start", "a:pass", "b:resume", "b:pass", "a:final-fail", "a:retry", "a:unknown"] });
});

test("H10 只写进 NOTES.md 不触发", async () => {
	const c = new Chain(box, "h10", "a"), label = "H10 只写 NOTES.md 不触发：exit 71";
	expect(await c.go({ act: `echo '${LINE}' >>NOTES.md`, flags: ["--retries", "1"] }), label).toMatchObject({ ...gaveUp, calls: ["start a", "resume a"] });
	expect(c.read("work/NOTES.md"), label).toBe(`${LINE}\n${LINE}\n`);
});
