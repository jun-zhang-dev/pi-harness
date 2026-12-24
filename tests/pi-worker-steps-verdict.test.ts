// pi-worker 带验收模式的结论：退出前往 BGJOB_VERDICT_FILE 写一行（V；各退出码写什么，多数随场景在 steps 的别的文件里查）、
// 验收判不了（exit 77，U1–U8，2026-11-14）、只重验 PI_WORKER_VERIFY_ONLY=1（U9），以及放进真 bgjob 后 verdict 直接采用它（B）。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, readdirSync, rmSync } from "node:fs";
import { Chain, PASSED, type Round } from "./lib/chain.ts";
import { BGJOB, BUILD_MS, type Done, PI_WORKER, sandbox, word } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-steps-verdict");
box.env.BGJOB_HB_SEC = "1";
beforeAll(() => box.build(PI_WORKER, BGJOB), BUILD_MS);

const sorted = (list: string[]): string[] => [...list].sort();

test("V1 通过时写一行 pass；会话与验收都拿不到这个变量", async () => {
	const c = new Chain(box, "v1", "01-a").units("02-g", "x"), saw = (file: string) => `echo "\${BGJOB_VERDICT_FILE-unset}" >>${c.path(file)}`;
	c.check("01-a", `${saw("check-saw")}; [ -f 01-a.done ]`);
	c.check("02-g/x", `${saw("check-saw")}; [ -f 02-g/x.done ]`);
	expect(await c.go({ act: `${saw("worker-saw")}; finish` }), "V1 exit 0：结论文件只有一行 pass").toMatchObject(PASSED);
	const hidden = "V1 会话（串行段与并行单位）和验收脚本都拿不到 BGJOB_VERDICT_FILE";
	expect(c.read("worker-saw"), hidden).toBe("unset\n".repeat(2));
	expect(c.read("check-saw"), hidden).toBe("unset\n".repeat(6)); // 每段：预检、做完、终检
	expect(await new Chain(box, "v1b").go({ check: "[ -f 01-all.done ]" }), "V1 --check 单个活 exit 0：pass").toMatchObject(PASSED);
});

test("V1c、V1d 结论写不进：说出来，退出码照旧，不留半截", async () => {
	const c = new Chain(box, "v1c"), gone = c.path("nodir/vf"), missing = "V1c 结论目录不在：exit 0 照旧、stderr 说结论写不进并给路径";
	expect(await c.go({ check: "[ -f 01-all.done ]", env: { BGJOB_VERDICT_FILE: gone } }), missing).toMatchObject({ rc: 0, out: expect.stringContaining(`结论写不进 ${gone}`), state: PASSED.state });
	expect(c.exists("nodir"), missing).toBe(false);
	const d = new Chain(box, "v1d"), locked = "V1d 结论目录只读 + 验收没过：退出码仍是 71、stderr 说结论写不进、目录里什么都没留下";
	d.write("ro/.keep", "");
	chmodSync(d.path("ro"), 0o555);
	const r = await d.go({ check: "false", flags: ["--retries", "0"], env: { BGJOB_VERDICT_FILE: d.path("ro/vf") } });
	chmodSync(d.path("ro"), 0o755);
	expect(r, locked).toMatchObject({ rc: 71, out: expect.stringContaining(`结论写不进 ${d.path("ro/vf")}`) });
	expect(readdirSync(d.path("ro")), locked).toEqual([".keep"]);
});

test("V7 不在 bgjob 里（没有 BGJOB_VERDICT_FILE）：照常跑，不多出文件", async () => {
	const files = (c: Chain) => sorted([...new Bun.Glob("{run,work}/**").scanSync({ cwd: c.dir, dot: true })].map((f) => f.replace(c.dir, "")));
	const plain = new Chain(box, "v7", "a"), inJob = new Chain(box, "v7-job", "a"), label = "V7 不在 bgjob 里：exit 0，run_dir 与工作目录里没有多出结论文件";
	expect(await box.run([PI_WORKER, "--segs", plain.segs, plain.run, plain.spec], { cwd: plain.work, env: plain.round().env }), label).toMatchObject({ rc: 0 });
	expect(await inJob.go(), label).toMatchObject(PASSED);
	expect(files(plain), label).toContain("work/a.done");
	expect(files(plain), label).toEqual(files(inJob)); // 带着变量跑的那次，结论写在 run/ 与 work/ 之外
	expect(files(plain).filter((f) => /verdict|vf/.test(f)), label).toEqual([]);
});

test("U1 预检就判不了：立即停下，不调模型", async () => {
	const c = new Chain(box, "u1", "a", "b"), r = await (c.check("a", "echo 连不上服务 x.example; echo; exit 77"), c.go());
	expect(r, "U1 预检 77 → exit 77、没调模型、后面的段没做").toMatchObject({ rc: 77, calls: [], events: ["a:unknown"], state: "停下：a 判不了（验收 exit 77）" });
	expect(r.verdict, "U1 结论 unknown a：验收判不了（连不上服务 x.example）").toBe("unknown a：验收判不了（连不上服务 x.example）");
	const p = c.progress(), label = "U1 PROGRESS 写判不了、验收输出在哪、环境问题、原样重发";
	expect(p.segs, label).toEqual({ a: "判不了（验收 exit 77）", b: "待做" });
	for (const text of [`${c.run}/checks/a.log`, "这多半是环境 / 凭证 / 依赖服务的问题", "重跑同一条命令即可"]) expect(p.stop, label).toContain(text);
});

test("U2、U3 做完后、重试后判不了：不再续问", async () => {
	const c = new Chain(box, "u2", "a", "b");
	c.check("a", "[ -f a.done ] || exit 1; echo 凭证过期; exit 77");
	expect(await c.go(), "U2 做完后 77 → exit 77，只调 1 次、没有 retry、b 没做").toMatchObject({ rc: 77, calls: ["start a"], events: ["a:start", "a:unknown"], verdict: "unknown a：验收判不了（凭证过期）" });
	const d = new Chain(box, "u3", "a");
	d.check("a", "[ -f a.done ] || exit 1; exit 77");
	expect(await d.go({ act: "[ $n = 1 ] || finish", flags: ["--retries", "5"] }), "U3 重试后 77 → exit 77，共调 2 次")
		.toMatchObject({ rc: 77, calls: ["start a", "resume a"], events: ["a:start", "a:retry", "a:unknown"], verdict: "unknown a：验收判不了（验收 exit 77）" });
});

test("U4 终检判不了：不进入终检修复", async () => {
	const c = new Chain(box, "u4", "a", "b");
	c.check("a", "[ -f a.done ] || exit 1; [ -f b.done ] && exit 77; exit 0");
	expect(await c.go(), "U4 终检 77 → exit 77，只调了两段各一次，结论 unknown a")
		.toMatchObject({ rc: 77, calls: ["start a", "resume b"], events: ["a:start", "a:pass", "b:resume", "b:pass", "a:unknown"], verdict: "unknown a：验收判不了（验收 exit 77）" });
});

test("U5 并行段：只停判不了的单位，别的照做", async () => {
	const c = new Chain(box, "u5", "02-b").units("01-g", "x", "y", "z");
	c.check("01-g/x", "exit 77");
	c.check("01-g/y", "[ -f 01-g/y.done ] || exit 1; exit 77");
	const r = await c.go(), label = "U5 结论 unknown 01-g：2 个单位验收判不了（x y）；PROGRESS 两个单位都写判不了";
	expect({ ...r, calls: sorted(r.calls) }, "U5 并行段：exit 77，x 没调模型、y 只调 1 次、z 做完，02-b 没做").toMatchObject({ rc: 77, calls: ["start 01-g/y", "start 01-g/z"] });
	expect(r.verdict, label).toBe("unknown 01-g：2 个单位验收判不了（x y）");
	expect(c.progress().segs, label).toEqual({ "01-g/x（并行单位）": "判不了（验收 exit 77）", "01-g/y（并行单位）": "判不了（验收 exit 77）", "01-g/z（并行单位）": "通过", "02-b": "待做" });
});

test("U6、U7 几种没过并存时以谁为准", async () => {
	const c = new Chain(box, "u6").units("01-g", "x", "y");
	c.check("01-g/x", "echo 依赖服务 503; exit 77");
	expect(await c.go({ act: "true", flags: ["--retries", "0"] }), "U6 判不了 + 没过：exit 77，unknown 01-g/x：… 另有 1 个单位没过（y）")
		.toMatchObject({ rc: 77, calls: ["start 01-g/y"], verdict: "unknown 01-g/x：验收判不了（依赖服务 503）；另有 1 个单位没过（y）" });
	const d = new Chain(box, "u7").units("01-g", "x", "y"), label = "U7 73 与 77 并存 → exit 73";
	d.check("01-g/x", "exit 77");
	expect(await d.go({ act: `finish; echo true >${d.segs}/01-g/y.check` }), label).toMatchObject({ rc: 73, events: ["01-g/x:unknown", "01-g/y:start", "01-g/y:tamper"], verdict: "fail 01-g：验收定义在运行中被改" });
});

test("U8 修好环境后原样重跑：已过的跳过", async () => {
	const c = new Chain(box, "u8", "a", "b"), label = "U8 修好后重跑：exit 0，a 不再调模型";
	c.check("b", "exit 77");
	expect(await c.go(), label).toMatchObject({ rc: 77, calls: ["start a"], events: ["a:start", "a:pass", "b:unknown"] });
	c.check("b", "[ -f b.done ]");
	expect(await c.go(), label).toMatchObject({ ...PASSED, calls: ["resume b"], events: ["a:skip", "b:resume", "b:pass", "b:final-pass"] });
});

test("U9 只重验：把全部验收从头跑一遍，永不调模型", async () => {
	const c = new Chain(box, "u9", "01-a").units("02-g", "x");
	expect(await c.go()).toMatchObject(PASSED);
	const before = c.progress().text, all = "U9 VERIFY_ONLY 全过 → 0；不调模型、不写结论文件、不改 PROGRESS、chain.tsv 记 recheck-pass";
	expect(await c.verify(), all).toMatchObject({ rc: 0, calls: [], verdict: undefined, events: ["01-a:recheck-pass", "02-g/x:recheck-pass"] });
	expect(c.progress().text, all).toBe(before);

	rmSync(c.path("work/01-a.done"));
	const missing = "U9 产物没了 → 71，不调模型、不补产物";
	expect(await c.verify(), missing).toMatchObject({ rc: 71, calls: [], verdict: undefined, events: ["01-a:recheck-fail", "02-g/x:recheck-pass"] });
	expect(c.exists("work/01-a.done"), missing).toBe(false);
	c.check("02-g/x", "exit 77");
	expect(await c.verify(), "U9 有判不了（同时有没过）→ 77").toMatchObject({ rc: 77, calls: [], events: ["01-a:recheck-fail", "02-g/x:recheck-unknown"] });
	c.check("02-g/x", "[ -f 02-g/x.done ]");

	// 正常跑会停在放行点上（78），只重验照样把验收跑到底
	const gate = "U9 不看 gate（没放行也照验）→ 0";
	c.write("segs/01-a.gate", "");
	expect(await c.go(), gate).toMatchObject({ rc: 78, calls: [], events: ["01-a:gate"] });
	expect(await c.verify(), gate).toMatchObject({ rc: 71, calls: [], events: ["01-a:recheck-fail", "02-g/x:recheck-pass"] });
	c.write("work/01-a.done", "");
	expect(await c.verify(), gate).toMatchObject({ rc: 0, calls: [], events: ["01-a:recheck-pass", "02-g/x:recheck-pass"] });
	expect(c.exists("run/gates/01-a.ok"), gate).toBe(false);

	for (const file of ["segs/01-a.gate", "work/01-a.done"]) rmSync(c.path(file));
	const busy = c.start({ act: "hold; finish" });
	await busy.held("01-a");
	expect(await c.verify(), "U9 run_dir 被占 → 75").toMatchObject({ rc: 75, calls: [] });
	busy.release();
	expect(await busy.done).toMatchObject(PASSED);
});

/** 在用例的工作目录里把 pi-worker 放进真 bgjob，等它结束。args 是 bgjob 的选项。 */
async function inJob(c: Chain, job: string, round: Round, args: string[], command: string): Promise<Done> {
	const r = await box.run([BGJOB, "--strict", ...args, job, command], { cwd: c.work, env: round.env });
	expect(r).toMatchObject({ rc: 0 });
	await box.jobDone(job);
	return r;
}
const inBgjob = (job: string) => ({ rc: box.read(`jobs/${job}/rc`).trim(), verdict: box.read(`jobs/${job}/verdict`).trimEnd() });

test("B1 放进 bgjob：停在放行点是 waiting，放行后原样重发变 pass", async () => {
	const c = new Chain(box, "b1", "a", "b"), command = `${word(PI_WORKER)} --dir ${c.work} --segs ${c.segs} ${c.run} ${c.spec}`, watch = ["--watch", c.work];
	c.write("segs/b.gate", "");
	const first = c.round(), sent = await inJob(c, "b1", first, watch, command);
	expect(inBgjob("b1"), "B1 bgjob 里停在放行点：rc=78，verdict 是 pi-worker 写的 waiting 行（不是 skipped task-exit=78）")
		.toEqual({ rc: "78", verdict: `waiting b：等人放行（见 gates/b.review.md；touch ${c.run}/gates/b.ok 后原样重发同一条命令）` });
	expect(first.calls().map((x) => `${x.mode} ${x.seg}`)).toEqual(["start a"]);
	expect(sent.out, "B1 派发提示说明结论来自 pi-worker 自带的验收").toContain("自带验收");
	c.write("run/gates/b.ok", "");
	const second = c.round(), label = "B1 放行后原样重发：rc=0、verdict=pass、有指纹、bgjob stale 放行；只续问做了 b";
	await inJob(c, "b1", second, watch, command);
	expect(inBgjob("b1"), label).toEqual({ rc: "0", verdict: "pass" });
	expect(box.read("jobs/b1/watch.fp").trim(), label).not.toBe("");
	expect(await box.run([BGJOB, "stale", "b1"], { cwd: c.work }), label).toMatchObject({ rc: 0 });
	expect(second.calls().map((x) => `${x.mode} ${x.seg}`), label).toEqual(["resume b"]);
});

test("B2 bgjob 里验收没过：verdict 是 pi-worker 的 fail 行", async () => {
	const c = new Chain(box, "b2", "a", "b"), label = "B2 bgjob 里验收没过：rc=71，verdict=fail b：…（给了 bgjob --check 也不是 skipped）";
	await inJob(c, "b2", c.round("[ $seg = b ] || finish"), ["--check", "true"], `${word(PI_WORKER)} --dir ${c.work} --retries 0 --segs ${c.segs} ${c.run} ${c.spec}`);
	expect(inBgjob("b2"), label).toEqual({ rc: "71", verdict: "fail b：做这一段时验收未过（验收退出码 1，重试 0 次后仍不过）" });
	expect(box.exists("jobs/b2/check.log"), label).toBe(false);
});

test("B3 bgjob 里 --check 单个活；worker 改验收、自己写 pass 都拿不到 pass", async () => {
	const command = (c: Chain) => `${word(PI_WORKER)} --dir ${c.work} --check '[ -f 01-all.done ]' ${c.run} ${c.spec}`;
	const good = new Chain(box, "b3"), bad = new Chain(box, "b3b"), selfPass = box.path("jobs/b3b/cmd-verdict");
	await inJob(good, "b3", good.round(), [], command(good));
	expect(inBgjob("b3"), "B3 bgjob 里 --check 单个活通过：rc=0、verdict=pass（没给 bgjob --check）").toEqual({ rc: "0", verdict: "pass" });
	const label = "B3 worker 改了验收还自己往结论文件写 pass：rc=73，verdict=fail 01-all：验收定义在运行中被改";
	await inJob(bad, "b3b", bad.round(`echo true >${bad.run}/one-segs/01-all.check; echo pass >${selfPass}; cp ${selfPass} ${bad.path("wrote")}`), [], command(bad));
	expect(bad.read("wrote"), "worker 真的写过 pass").toBe("pass\n");
	expect(inBgjob("b3b"), label).toEqual({ rc: "73", verdict: "fail 01-all：验收定义在运行中被改" });
});
