// pi-worker --check：单个活（原 --one）；以及带验收模式的用法边界（2026-11-13 合并时加的）：什么组合拒绝、控制面不进工作目录。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync } from "node:fs";
import { Chain, PASSED } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-steps-check");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

/** 输出 ONE-CHECKOUT；脚本原文里没有这个连写。 */
const CHECK = `[ -f 01-all.done ] || { echo "还没做完 ONE-CHECK"OUT; exit 1; }`;

test("O1 --check 通过", async () => {
	const c = new Chain(box, "o1"), run = c.start({ check: CHECK, flags: ["--timeout", "66"] }), label = "O1 --check 通过：exit 0，新起一次，契约 + 生成的 01-all.md，消息带验收命令";
	expect(await run.done, label).toMatchObject({ ...PASSED, calls: ["start 01-all"], events: ["01-all:start", "01-all:pass", "01-all:final-pass"] });
	const [call] = run.calls();
	expect(call?.args.slice(0, -1), label).toEqual(["--timeout", "66", c.run, c.spec, `${c.run}/one-segs/01-all.md`, "--"]);
	expect(call?.message, label).toContain(`\n${CHECK}\n`);
	expect(call?.message, label).toContain("按契约完成全部工作，做到下面的验收通过就停");
	const made = "O1 生成的段：说明是按契约完成全部工作，验收就是给定命令";
	expect({ md: c.read("run/one-segs/01-all.md"), check: c.read("run/one-segs/01-all.check") }, made).toEqual({ md: "按契约完成全部工作。\n", check: `${CHECK}\n` });
});

test("O2 --check 没过带输出重试", async () => {
	const c = new Chain(box, "o2"), run = c.start({ check: CHECK, act: "[ $n = 1 ] || finish" }), label = "O2 --check 验收没过带输出重试：exit 0，续问一次且消息含验收输出";
	expect(await run.done, label).toMatchObject({ ...PASSED, calls: ["start 01-all", "resume 01-all"], events: ["01-all:start", "01-all:retry", "01-all:pass", "01-all:final-pass"] });
	expect(run.calls()[1]?.message, label).toMatch(/验收输出尾部（.*）：\n-----\n还没做完 ONE-CHECKOUT\n-----/);
});

test("O3 --check 重试用尽；重跑时换了验收命令", async () => {
	const c = new Chain(box, "o3");
	expect(await c.go({ check: "exit 1", act: "true", flags: ["--retries", "1"] }), "O3 --check 重试用尽 exit 71").toMatchObject({ rc: 71, calls: ["start 01-all", "resume 01-all"] });
	const label = "O3 重跑时命令变了就覆盖验收";
	expect(await c.go({ check: "true" }), label).toMatchObject({ ...PASSED, calls: [] });
	expect(c.read("run/one-segs/01-all.check"), label).toBe("true\n");
});

/** 用法错：exit 2、说清原因、没调 worker、没建 run_dir。args 是 pi-worker 后面的全部参数。 */
async function refused(label: string, c: Chain, args: string[], message: string, cwd = c.work): Promise<void> {
	const r = await c.go({ command: [PI_WORKER, ...args], cwd });
	expect(r, label).toMatchObject({ rc: 2, calls: [] });
	expect(r.out, label).toContain(message);
	expect(c.exists("run"), label).toBe(false);
}

test("O4、M1–M3 不成立的参数组合", async () => {
	const c = new Chain(box, "o4", "a"), gone = c.path("nope.md");
	const both = "O4 --check 与 --segs 同给：exit 2，不调 worker", contract = "O4 --check 没给契约 / 契约不存在：exit 2";
	await refused(both, c, ["--check", "true", "--segs", c.segs, c.run, c.spec], "--check 与 --segs 不能同时给");
	await refused(contract, c, ["--check", "true", c.run], "--check 至少要一个契约文件");
	await refused(contract, c, ["--check", "true", c.run, gone], `契约文件不存在：${gone}`);
	const extra = "M1 带验收模式给 -- 附加指令：exit 2，提示写进契约或段说明，不调 worker、不建 run_dir";
	await refused(extra, c, ["--segs", c.segs, c.run, c.spec, "--", "多说一句"], "写进契约或段说明");
	await refused(extra, c, ["--check", "true", c.run, c.spec, "--", "多说一句"], "写进契约或段说明");
	await refused("M2 --check 后面的契约是目录：exit 2，指向 --segs", c, ["--check", "true", c.run, c.segs, c.spec], `${c.segs} 是目录（--check 与段目录不能同时给；按段做用 --segs <段目录>）`);
	const alone = "M3 --retries 不带验收 / 段目录不存在 / --check 缺值 / --segs 缺 run_dir：都 exit 2";
	await refused(alone, c, ["--retries", "1", c.run, c.spec], "只在带验收模式");
	await refused(alone, c, ["--segs", c.path("nope"), c.run, c.spec], `段目录不存在：${c.path("nope")}`);
	await refused(alone, c, ["--check"], "--check");
	await refused(alone, c, ["--segs", c.segs], "用法");
});

test("M4 --segs 不给契约也行", async () => {
	const c = new Chain(box, "m4", "a"), run = c.start({ command: [PI_WORKER, "--segs", c.segs, c.run] }), label = "M4 --segs 不给契约：exit 0，新起时只带这一段的 .md";
	expect(await run.done, label).toMatchObject({ ...PASSED, calls: ["start a"] });
	expect(run.calls()[0]?.args.slice(0, -1), label).toEqual(["--timeout", "3600", c.run, c.path("segs/a.md"), "--"]);
});

test("M6 控制面（段目录、契约）不许放在工作目录里", async () => {
	const c = new Chain(box, "m6", "a"), label = "M6 段目录 / 契约在 --dir 之内：exit 2，点名 PI_WORKER_ALLOW_CONTROL_IN_DIR，不调 worker、不建 run_dir";
	cpSync(c.segs, c.path("work/segs"), { recursive: true });
	c.write("work/spec.md", "契约\n");
	c.write("elsewhere/.keep", "");
	const hint = (what: string) => `控制面在工作目录里（${what}）：移到 --dir 之外`;
	await refused(label, c, ["--dir", c.work, "--segs", `${c.work}/segs`, c.run, c.spec], hint("segs"), c.path("elsewhere"));
	await refused(label, c, ["--check", "true", c.run, `${c.work}/spec.md`], hint("spec.md"));

	const inside = [PI_WORKER, "--segs", `${c.work}/segs`, c.run, c.spec], short = "M6 结论行前 200 字符（bgjob 截断处）里有怎么改：放行变量与相对名 segs";
	const head = (await c.go({ command: inside })).verdict?.slice(0, 200);
	expect(head, short).toContain("PI_WORKER_ALLOW_CONTROL_IN_DIR=1");
	expect(head, short).toContain("（segs）");

	const allowed = "M6 放行变量设了 / 控制面在 --dir 外：exit 0";
	expect(await c.go({ command: inside, env: { PI_WORKER_ALLOW_CONTROL_IN_DIR: "1" } }), allowed).toMatchObject({ ...PASSED, calls: ["start a"] });
	const outside = new Chain(box, "m6-outside", "a");
	expect(await outside.go({ flags: ["--dir", outside.work] }), allowed).toMatchObject({ ...PASSED, calls: ["start a"] });
});

// 两个 --check 抢同一个 run_dir：后到的拿不到锁，不许动先到那条链的验收命令（2026-11-12）
test("S1 后到的 --check 不改先到那条链的验收", async () => {
	const c = new Chain(box, "s1"), label = "S1 后到的 --check exit 75 且没改先到那条链的验收；先到的照常通过";
	const first = c.start({ check: CHECK, act: "hold; finish" });
	await first.held("01-all");
	expect(await c.go({ check: "false" }), label).toMatchObject({ rc: 75, calls: [] });
	expect(c.read("run/one-segs/01-all.check"), label).toBe(`${CHECK}\n`);
	first.release();
	expect(await first.done, label).toMatchObject({ ...PASSED, calls: ["start 01-all"] });
});
