// pi-worker 验收漏洞通道的修复回归（2026-11-28 形式化复核）：
//   K 链在“worker 写了漏洞行、链还没以 77 停下”时被杀，原样重跑不丢信号、不调模型
//   W 按行内容而不是条数判新行（覆盖写、插在开头、旧行缺结尾换行）
//   G 并行组因漏洞停下时 PROGRESS 不写成“验收 exit 77 / 没有调模型”；判不了与漏洞并存时分开计
//   X 验收 exit 77 与新漏洞行同时出现：结论仍按 77，PROGRESS 附上漏洞行
//   M 判据与 config/hole-re.txt逐行一致
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { Chain, PASSED } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, REPO, sandbox, until } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-hole2");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

const ONE_RETRY = ["--retries", "1"];
const reported = (key: string, line: string) => ({ rc: 77, verdict: `unknown ${key}：worker 报告验收漏洞（${line}）` });

// TERM 之后停住等链来收，验收就一定没跑成；KILL 之后链已经没了
test.each([
	["k1", "KILL", "", "SIGKILL", "K1 SIGKILL 后重跑：exit 77、零调用、结论报 k1 那条"],
	["k2", "TERM", "; hold", 143, "K2 SIGTERM 后重跑：exit 77、零调用"],
])("%s 写了漏洞行后链被 %s：重跑不丢这条", async (name, signal, then, rc, label) => {
	const c = new Chain(box, name, "a"), line = `验收漏洞：${name} 那条`;
	expect(await c.go({ act: `hole '${line}'; kill -${signal} $PPID${then}`, flags: ONE_RETRY }), label).toMatchObject({ rc, calls: ["start a"], events: ["a:start"], verdict: undefined });
	expect(await c.go({ act: "true", flags: ONE_RETRY }), label).toMatchObject({ ...reported("a", line), calls: [], events: ["a:unknown"] });
	expect(c.note("a", "unknown"), label).toStartWith("开工前的预检（上次运行里 worker 报了验收漏洞，链没来得及停下就中断了）");
});

test("K3 并行：x 已因漏洞结束、y 还在跑时链被杀；重跑不丢 x 的那条", async () => {
	const c = new Chain(box, "k3").units("g", "x", "y"), label = "K3 并行被杀后重跑：exit 77、x 零调用、y 做完、结论点名 x 与漏洞";
	const run = c.start({ act: "if [ $seg = g/x ]; then hole '验收漏洞：k3 x 那条'; else hold; fi" });
	const pid = await run.held("g/y");
	await until("x 因漏洞结束", () => c.exists("run/checks/g/x.rc") && c.read("run/checks/g/x.rc") === "77\n");
	process.kill(pid, "SIGTERM");
	expect(await run.done, label).toMatchObject({ rc: 143, verdict: undefined });
	expect(await c.go(), label).toMatchObject({ ...reported("g/x", "验收漏洞：k3 x 那条"), calls: ["resume g/y"], events: ["g/x:unknown", "g/y:resume", "g/y:pass"] });
	expect(c.exists("work/g/y.done"), label).toBe(true);
});

test("K4 完整停下后，人原样重发：旧行不拦", async () => {
	const c = new Chain(box, "k4", "a"), label = "K4 完整停下后重发：旧行不拦，续问一次做成 exit 0";
	expect(await c.go({ act: "hole", flags: ONE_RETRY }), label).toMatchObject({ rc: 77, calls: ["start a"] });
	expect(await c.go({ flags: ONE_RETRY }), label).toMatchObject({ ...PASSED, calls: ["resume a"], events: ["a:resume", "a:pass", "a:final-pass"] });
});

test("K5 验收通过时写的漏洞行，链被杀后重跑也不误触发", async () => {
	const c = new Chain(box, "k5", "a", "b"), label = "K5 a 通过时写的行不在之后误触发：重跑 exit 0", line = "验收漏洞：k5 通过时写的";
	expect(await c.go({ act: `if [ $seg = a ]; then hole '${line}'; finish; else kill -KILL $PPID; fi`, flags: ONE_RETRY }), label).toMatchObject({ rc: "SIGKILL", events: ["a:start", "a:pass", "b:resume"] });
	expect(c.read("run/holes/a.md")).toBe(`${line}\n`);
	rmSync(c.path("work/a.done")); // 让 a 的预检没过：它过了的话根本不看漏洞行
	expect(await c.go({ flags: ONE_RETRY }), label).toMatchObject({ ...PASSED, calls: ["resume a", "resume b"], events: ["a:resume", "a:pass", "b:resume", "b:pass", "b:final-pass"] });
});

/** 上次已因 old 这一行完整停下；这次 worker 执行 act。 */
async function after(name: string, old: string, act: string) {
	const c = new Chain(box, name, "a");
	expect(await c.go({ act: `printf %s '${old}' >"$holes"`, flags: ONE_RETRY })).toMatchObject({ ...reported("a", old.trimEnd()), calls: ["start a"] });
	return { c, r: await c.go({ act, flags: ONE_RETRY }) };
}

test("W1–W4 新行按内容认：覆盖写、插在开头、粘在缺换行的旧行后都算，原样重写不算", async () => {
	const OLD = "验收漏洞：旧的一条\n", NEW = "验收漏洞：新的一条", stopped = { ...reported("a", NEW), calls: ["resume a"], events: ["a:resume", "a:unknown"] };
	expect((await after("w1", OLD, `echo '${NEW}' >"$holes"`)).r, "W1 覆盖写：exit 77、只调 1 次、报新行").toMatchObject(stopped);
	const first = await after("w2", OLD, `{ echo '${NEW}'; cat "$holes"; } >"$holes.t" && mv "$holes.t" "$holes"`), label = "W2 插在开头：exit 77、结论与 chain.tsv 报新行不报旧行";
	expect(first.r, label).toMatchObject(stopped);
	expect(first.c.read("run/holes/a.md"), label).toBe(`${NEW}\n${OLD}`);
	expect(first.c.note("a", "unknown"), label).toBe(`worker 做完后的验收：验收没过，worker 报告验收漏洞（${NEW}）`);
	expect((await after("w3", "验收漏洞：旧的，无换行", `hole '${NEW}'`)).r, "W3 缺结尾换行：第一次照常停；追加后当轮停、只调 1 次").toMatchObject(stopped);
	expect((await after("w4", OLD, 'cp "$holes" "$holes.t" && mv "$holes.t" "$holes"')).r, "W4 内容没变：不停，重试用尽 exit 71").toMatchObject({ rc: 71, calls: ["resume a", "resume a"] });
});

test("G1、G2 并行组的汇总：漏洞与判不了分开说", async () => {
	const act = "if [ $seg = g/x ]; then hole; else finish; fi", c = new Chain(box, "g1").units("g", "x", "y"), only = "G1 组汇总文字：exit 77，PROGRESS 状态说验收漏洞，不出现判不了的单位那句";
	expect(await c.go({ act }), only).toMatchObject({ rc: 77, state: "停下：并行段 g 有单位 worker 报告验收漏洞" });
	expect(c.progress().text, only).not.toMatch(/判不了的单位|没有调模型/);
	const d = new Chain(box, "g2").units("g", "x", "y"), both = "G2 判不了与漏洞并存：exit 77，结论同时提到判不了和验收漏洞";
	d.check("g/y", "[ -f g/y.done ] || { echo 缺; exit 1; }; exit 77");
	expect(await d.go({ act }), both).toMatchObject({
		rc: 77, verdict: "unknown g：1 个单位验收判不了（y）、1 个单位 worker 报告验收漏洞（x）", state: "停下：并行段 g 有单位判不了（验收 exit 77）、有单位 worker 报告验收漏洞",
	});
	expect(d.progress().text, "这时才有判不了那句").toContain("判不了的单位（验收 exit 77：g/y）");
});

test("X1 验收 exit 77 与新漏洞行同时出现：按判不了报", async () => {
	const c = new Chain(box, "x1", "a"), label = "X1 77 优先：exit 77、结论判不了；PROGRESS 提到 x1 那条";
	c.check("a", "[ -f a.done ] || { echo 缺; exit 1; }; echo 服务不通; exit 77");
	expect(await c.go({ act: "hole '验收漏洞：x1 那条'; finish" }), label).toMatchObject({ rc: 77, calls: ["start a"], verdict: "unknown a：验收判不了（服务不通）", state: "停下：a 判不了（验收 exit 77）" });
	expect(c.progress().stop, label).toContain("worker 这次还报告了验收漏洞（验收漏洞：x1 那条）");
});

test("M 认行的判据与 config/hole-re.txt 逐行一致", async () => {
	const rule = new RegExp(readFileSync(`${REPO}/config/hole-re.txt`, "utf8").trimEnd()), label = "M 与 config/hole-re.txt 逐行一致（9 行）";
	const lines: [line: string, counts: boolean][] = [
		["　验收漏洞：全角空格缩进", true], [" \u00a0验收漏洞：NBSP 缩进", true], ["验收漏洞：", false], ["验收漏洞：   ", true], ["- 验收漏洞：列表", true],
		["* `验收漏洞:反引号半角`", true], ["\t验收漏洞：制表符", true], ["我没发现验收漏洞：中间", false], ["验收漏洞 ：空格在冒号前", false],
	];
	for (const [i, [line, counts]] of lines.entries()) {
		const c = new Chain(box, `m${i}`, "a"), r = await c.go({ act: 'hole "$HOLE_LINE"', env: { HOLE_LINE: line }, flags: ["--retries", "0"] });
		expect(c.read("run/holes/a.md")).toBe(`${line}\n`);
		expect({ line, ruleMine: rule.test(line), rc: r.rc }, label).toEqual({ line, ruleMine: counts, rc: counts ? 77 : 71 });
	}
});

test("E 用法里写明漏洞行由谁写无法核实", async () => {
	expect(await box.run([PI_WORKER, "-h"]), "E -h 写明漏洞行的写者无法核实").toMatchObject({ rc: 0, out: expect.stringContaining("无法核实") });
});
