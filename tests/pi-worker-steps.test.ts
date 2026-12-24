// pi-worker 按段接力（--segs，原 pi-chain）的串行段：验收即进度、重试、放行点、终检修复、占用、中断、验收定义被改。
// 全部用假 worker（tests/lib/chain.ts），不调模型。同一族的其余主题在 pi-worker-steps-*.test.ts：
// parallel 并行段、check 单个活与用法边界、verdict 结论文件与判不了、session 调自己起会话、reuse 终检沿用。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { Chain, GIT, PASSED, sha1 } from "./lib/chain.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";
import { processesOf } from "./lib/sweep.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-steps");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

test("C1 三段依次做完；C2 重跑全部跳过", async () => {
	const c = new Chain(box, "c1", "01-a", "02-b", "03-c");
	const first = c.start(), r = await first.done, order = "C1 三段依次做完 exit 0，调用顺序 start→resume→resume";
	expect(r, order).toMatchObject({ rc: 0, calls: ["start 01-a", "resume 02-b", "resume 03-c"] });
	const trace = "C1 chain.tsv 事件与 PROGRESS.md";
	expect(r, trace).toMatchObject({ ...PASSED, events: ["01-a:start", "01-a:pass", "02-b:resume", "02-b:pass", "03-c:resume", "03-c:pass", "03-c:final-pass"] });
	expect(c.progress(), trace).toMatchObject({ segs: { "01-a": "通过", "02-b": "通过", "03-c": "通过" }, stop: "" });

	const [a, b] = first.calls(), started = "C1 新起：--timeout 段时限、契约 + 这一段的 .md、附加指令含验收脚本与只做这一段";
	expect(a?.args.slice(0, -1), started).toEqual(["--timeout", "3600", c.run, c.spec, c.path("segs/01-a.md"), "--"]);
	for (const text of [c.read("segs/01-a.check"), `bash ${c.segs}/01-a.check`, `在 ${c.work} 下`, "现在只做这一段（第 1/3 段）", "做到这一段的验收通过就停"]) expect(a?.message, started).toContain(text);
	const resumed = "C1 续问：消息含这一段说明全文与验收脚本";
	expect(b?.args.slice(0, -1), resumed).toEqual(["resume", "--timeout", "3600", c.run]);
	for (const text of [c.read("segs/02-b.md"), c.read("segs/02-b.check"), "现在只做这一段（第 2/3 段）", "做到这一段的验收通过就停"]) expect(b?.message, resumed).toContain(text);
	for (const s of ["01-a", "02-b", "03-c"]) expect(c.exists(`run/checks/${s}.log`), "C1 验收输出落在 checks/<段名>.log").toBe(true);
	expect(c.read("run/checks/01-a.fail-1.log"), "C1 验收输出落在 checks/<段名>.log").toBe("缺 01-a.done CHECKOUT-01-a\n");

	const again = "C2 重跑：exit 0、零调用、全部 skip 后 final-pass";
	expect(await c.go(), again).toMatchObject({ ...PASSED, calls: [], events: ["01-a:skip", "02-b:skip", "03-c:skip", "03-c:final-pass"] });
	expect(c.progress().segs, again).toEqual({ "01-a": "已满足，跳过", "02-b": "已满足，跳过", "03-c": "已满足，跳过" });
});

test("C3 第一次没做成，重试后通过", async () => {
	const c = new Chain(box, "c3", "a", "b"), run = c.start({ act: "[ $n = 2 ] || finish" });
	expect(await run.done, "C3 重试后通过：exit 0，b 被续问两次").toMatchObject({
		...PASSED, calls: ["start a", "resume b", "resume b"], events: ["a:start", "a:pass", "b:resume", "b:retry", "b:pass", "b:final-pass"],
	});
	const [, first, retry] = run.calls();
	expect(first?.message, "C3 重试消息含验收输出尾部").not.toContain("CHECKOUT-b");
	expect(retry?.message, "C3 重试消息含验收输出尾部").toContain("\n缺 b.done CHECKOUT-b\n");
	expect(retry?.message).toContain("验收退出码 1；第 1/2 次重试");
});

test("C4、V2 重试用尽；C5 重跑从没过的那段接着做", async () => {
	const c = new Chain(box, "c4", "a", "b", "c"), run = c.start({ act: "[ $seg = b ] || finish" }), r = await run.done;
	expect(r, "C4 重试用尽 exit 71：b 共 1+2 次，c 没做").toMatchObject({ rc: 71, calls: ["start a", "resume b", "resume b", "resume b"] });
	expect(r.verdict, "V2 串行段重试用尽 exit 71：fail b：…验收未过…").toBe("fail b：做这一段时验收未过（验收退出码 1，重试 2 次后仍不过）");
	expect(c.exists("work/c.done"), "C4 重试用尽 exit 71：b 共 1+2 次，c 没做").toBe(false);
	const [, , one, two] = run.calls().map((call) => call.message);
	const words = "C4 重试话术：第 1 次要求先找原因、在根因处修，不带前提检查；第 2 次加「先验证前提」";
	expect(one, words).toContain("先从下面的验收输出找出没过的原因，在根因处修");
	expect(one, words).not.toContain("共同依赖的前提");
	expect(one, words).not.toContain("修到这一段的验收通过就停");
	expect(two, words).toContain("在根因处修");
	expect(two, words).toContain("共同依赖的前提");
	const left = "C4 留痕：fail 事件，PROGRESS 写明停在哪、怎么继续", p = c.progress();
	expect(r, left).toMatchObject({ events: ["a:start", "a:pass", "b:resume", "b:retry", "b:retry", "b:fail"], state: "停下：b 验收未过" });
	expect(p.segs, left).toEqual({ a: "通过", b: "验收未过（验收退出码 1，重试用尽）", c: "待做" });
	expect(p.stop, left).toContain("停在：b（第 2/3 段）");
	expect(p.stop, left).toContain("怎么继续");

	expect(await c.go(), "C5 重跑从 b 续问接着做：exit 0").toMatchObject({
		...PASSED, calls: ["resume b", "resume c"], events: ["a:skip", "b:resume", "b:pass", "c:resume", "c:pass", "c:final-pass"],
	});
});

test("C6、V4 放行点：停下、没放行仍停、放行后接着做", async () => {
	const c = new Chain(box, "c6", "a", "b");
	c.write("segs/b.gate", "");
	const stopped = "C6 gate 停下 exit 78：只做了 a，记 gate 事件";
	expect(await c.go(), stopped).toMatchObject({ rc: 78, calls: ["start a"], events: ["a:start", "a:pass", "b:gate"], state: "停下：等人放行 b" });
	expect(c.progress(), stopped).toMatchObject({ segs: { a: "通过", b: "等人放行" }, stop: expect.stringContaining(`touch '${c.run}/gates/b.ok'`) });
	const again = await c.go();
	expect(again, "C6 没放行重跑仍 78、不调 worker").toMatchObject({ rc: 78, calls: [], events: ["a:skip", "b:gate"] });
	expect(again.verdict, "V4 停在放行点 exit 78：waiting b：等人放行（touch …/gates/b.ok 后原样重发同一条命令）").toBe(`waiting b：等人放行（见 gates/b.review.md；touch ${c.run}/gates/b.ok 后原样重发同一条命令）`);
	c.write("run/gates/b.ok", "");
	expect(await c.go(), "C6 放行后重跑：续问做 b，exit 0；V4 按结论里的做法放行后重发：exit 0、结论变成 pass").toMatchObject({ ...PASSED, calls: ["resume b"], events: ["a:skip", "b:resume", "b:pass", "b:final-pass"] });
	rmSync(c.path("run/gates/b.ok"));
	expect(await c.go(), "b 的验收已经过了，就不再停下等放行").toMatchObject({ ...PASSED, calls: [], events: ["a:skip", "b:skip", "b:final-pass"] });
});

test("C6b 占位段（.pending）：等主会话补契约", async () => {
	const c = new Chain(box, "c6b", "a", "b"), review = "run/gates/b.review.md";
	c.check("b", "touch ran; exit 0");
	for (const [file, text] of Object.entries({ "segs/b.pending": "", "segs/b.gate": "", "work/change": "old\n", "work/gone": "" })) c.write(file, text);
	const first = "C6b .pending 优先；非 git 评审含增改删";
	expect(await c.go({ act: "finish; echo new >change; rm gone" }), first).toMatchObject({ rc: 78, calls: ["start a"], events: ["a:start", "a:pass", "b:gate"], state: "停下：等主会话补契约 b" });
	expect(c.exists("work/ran"), first).toBe(false);
	expect(c.read(review), first).toBe(`
## 上一段工作目录变更（A 新增 / M 修改 / D 删除）
A	a.done
M	change
D	gone

## 放行
补齐 ${c.segs}/b.check 后执行 rm ${c.segs}/b.pending；人确认后 touch ${c.run}/gates/b.ok，原样重发
`);

	const before = c.read(review), verify = "C6b 只重验不执行占位验收、不写 review";
	expect(await c.verify(), verify).toMatchObject({ rc: 77, calls: [], events: ["a:recheck-pass", "b:recheck-unknown"], verdict: undefined });
	expect({ ran: c.exists("work/ran"), review: c.read(review) }, verify).toEqual({ ran: false, review: before });

	rmSync(c.path("segs/b.check"));
	expect(await c.go(), "C6b 无 .check 也能占位").toMatchObject({ rc: 78, calls: [], events: ["a:skip", "b:gate"], state: "停下：等主会话补契约 b" });
	expect(c.progress().segs, "C6b 无 .check 也能占位").toEqual({ a: "已满足，跳过", b: "等主会话补契约" });

	c.check("b", "test -e b.done");
	rmSync(c.path("segs/b.pending"));
	c.write("run/gates/b.ok", "");
	expect(await c.go(), "C6b 补契约后从 b 继续").toMatchObject({ ...PASSED, calls: ["resume b"] });
});

test("C6c worker 伪造放行无效；git 评审只列上一段的改动", async () => {
	const c = new Chain(box, "c6c", "a", "b"), label = "C6c 已有放行被 touch 也隔离；git diff 包含段内提交，不带入旧脏文件";
	c.write("segs/b.gate", "请评审\n");
	c.write("run/gates/b.ok", "");
	c.repo({ old: "old\n", unchanged: "", gone: "" });
	c.write("work/unchanged", "dirty\n"); // 开工前就脏的
	const act = 'echo new >old; rm gone; finish; touch "$run/gates/b.ok"; git add old gone a.done && git commit -qm work';
	expect(await c.go({ act, env: GIT }), label).toMatchObject({ rc: 78, calls: ["start a"], events: ["a:start", "a:ctl-write", "a:gate-forged", "a:pass", "b:gate"] });
	expect(c.exists("run/gates/b.ok"), label).toBe(false);
	expect(c.note("a", "gate-forged"), label).toMatch(/^伪造放行：gates\/b\.ok → gates\/b\.ok\.forged-/);
	expect(c.read("run/gates/b.review.md"), label).toBe(`请评审

## 上一段工作目录变更（A 新增 / M 修改 / D 删除）
A	a.done
D	gone
M	old

## 放行
touch ${c.run}/gates/b.ok
`);
});

test("C7 worker 返回非零但产物合格：照样往下", async () => {
	const c = new Chain(box, "c7", "a", "b"), r = await c.go({ act: "finish; exit 124" });
	expect(r.out).toContain("a worker 返回 rc=124");
	expect(r, "C7 worker 非零但验收通过：exit 0、无 retry").toMatchObject({ ...PASSED, calls: ["start a", "resume b"], events: ["a:start", "a:pass", "b:resume", "b:pass", "b:final-pass"] });
});

test("C8 后段弄坏前段：终检抓到，续问修复后再终检", async () => {
	const c = new Chain(box, "c8", "a", "b"), run = c.start({ act: "finish; if [ $n = 2 ]; then rm a.done; fi" });
	const begin = ["a:start", "a:pass", "b:resume", "b:pass", "a:final-fail", "a:retry"], calls = ["start a", "resume b", "resume a"];
	expect(await run.done, "C8 终检抓到被弄坏的 a 并修复：exit 0").toMatchObject({ ...PASSED, calls, events: [...begin, "a:pass", "b:final-pass"] });
	expect(run.calls()[2]?.message, "修复消息说明是终检发现的").toContain("所有段做完后的终检发现这一段的验收不再通过");
	expect(c.progress().segs).toEqual({ a: "通过（终检后修复）", b: "通过" });

	const d = new Chain(box, "c8b", "a", "b"), label = "C8 终检修复用尽：exit 71（--retries 1 只修 1 次）";
	expect(await d.go({ act: "if [ $n -le 2 ]; then finish; fi; if [ $n = 2 ]; then rm a.done; fi", flags: ["--retries", "1"] }), label).toMatchObject({
		rc: 71, calls, events: [...begin, "a:fail"], verdict: "fail a：终检修复验收未过（验收退出码 1，重试 1 次后仍不过）",
	});
});

test("C9、V5 缺 .check / 没有段：exit 2，不调 worker", async () => {
	const c = new Chain(box, "c9", "a", "b"), missing = "这些段缺验收脚本（同名 .check）：b.check";
	rmSync(c.path("segs/b.check"));
	expect(await c.go(), "C9 缺 .check：exit 2 并列出缺的；V5 用法错误 exit 2：fail …缺验收脚本…").toMatchObject({ rc: 2, out: `pi-worker: ${missing}\n`, calls: [], events: [], verdict: `fail ${missing}` });
	const empty = new Chain(box, "c9b"), none = `${empty.segs} 下没有任何段（*.md 或子目录）`;
	expect(await empty.go(), "C9 没有任何段：exit 2").toMatchObject({ rc: 2, out: `pi-worker: ${none}\n`, calls: [], verdict: `fail ${none}` });
});

test("C10、V5 两条链并发：后到的 exit 75", async () => {
	const c = new Chain(box, "c10", "a"), label = "C10 并发：先到的 exit 0，后到的 exit 75，worker 只被调 1 次";
	const first = c.start({ act: "hold; finish" });
	await first.held("a");
	const late = await c.go();
	expect(late, label).toMatchObject({ rc: 75, calls: [], out: expect.stringContaining(".chain.lock 被占") });
	expect(late.verdict, "V5 run_dir 被占 exit 75：后到的写 fail …在跑…，先到的不受影响").toBe(`fail run_dir 上已有另一个带验收的 pi-worker 在跑（${c.run}/.chain.lock 被占），稍后再试`);
	first.release();
	expect(await first.done, label).toMatchObject({ ...PASSED, calls: ["start a"], events: ["a:start", "a:pass", "a:final-pass"] });
	expect(await c.go(), "C10 链结束后锁已释放").toMatchObject({ ...PASSED, calls: [], events: ["a:skip", "a:final-pass"] });
});

test("C11 验收超时算不过", async () => {
	const c = new Chain(box, "c11", "a"), endless = c.write("endless", ""), label = "C11 验收超时算不过：exit 71、日志注明超时、没等满 5s×2";
	c.check("a", `tail -f ${endless}`); // 自己永远不会完：跑得完就说明到点停掉了
	expect(await c.go({ flags: ["--check-timeout", "1", "--retries", "0"] }), label).toMatchObject({
		rc: 71, calls: ["start a"], events: ["a:start", "a:fail"], verdict: "fail a：做这一段时验收未过（验收超时（1s），重试 0 次后仍不过）",
	});
	expect(c.read("run/checks/a.log"), label).toBe("pi-worker: 验收超时（--check-timeout 1s），算不过\n");
	expect(processesOf(endless), "超时的验收没有留下进程").toEqual([]);
});

test("C12 worker 返回 75：不重试，原样 75", async () => {
	const c = new Chain(box, "c12", "a", "b"), label = "C12 worker 返回 75：exit 75、只调 1 次";
	expect(await c.go({ act: "exit 75" }), label).toMatchObject({ rc: 75, calls: ["start a"], events: ["a:start"], state: "停下：run_dir 被占用", verdict: `fail a：run_dir 被另一个 pi-worker 会话占用（${c.run}），等它结束后重发` });
	expect(c.progress().segs, label).toEqual({ a: "停下：worker 报 run_dir 被占用", b: "待做" });
});

test("C13 选项下传与工作目录", async () => {
	const c = new Chain(box, "c13", "a"), label = "C13 选项原样下传、验收在 --dir 下执行";
	c.write("elsewhere/.keep", "");
	const options = ["--dir", c.work, "--model", "p/m", "--thinking", "low", "--tools", "read,bash", "--timeout", "77"];
	const run = c.start({ act: `touch ${c.work}/$seg.done`, flags: options, cwd: c.path("elsewhere") });
	expect(await run.done, label).toMatchObject({ ...PASSED, calls: ["start a"] });
	expect(run.calls()[0]?.args.slice(0, -1), label).toEqual([...options, c.run, c.spec, c.path("segs/a.md"), "--"]);
});

test("C14 段按文件名排序；-h 打印用法", async () => {
	expect(await new Chain(box, "c14", "10-z", "02-y", "1-x").go(), "C14 段按文件名排序").toMatchObject({ ...PASSED, calls: ["start 02-y", "resume 1-x", "resume 10-z"] });
	for (const flag of ["-h", "--help"]) {
		const help = await box.run([PI_WORKER, flag]);
		expect(help, "C14 -h 打印用法与退出码表").toMatchObject({ rc: 0, stdout: expect.stringMatching(/^pi-worker —— /) });
		expect(help.stdout, "C14 -h 打印用法与退出码表").toContain("78  停在 gate");
	}
});

test.each([2, 126, 127])("C15、V5 worker 没跑起来（返回 %i）：不空转重试", async (rc) => {
	const c = new Chain(box, `c15-${rc}`, "a", "b"), label = "C15 worker 返回 2：exit 2、只调 1 次、PROGRESS 写明没跑起来";
	const r = await c.go({ act: `exit ${rc}` });
	expect(r, label).toMatchObject({ rc: 2, calls: ["start a"], events: ["a:start"], state: "停下：worker 没跑起来" });
	expect(r.verdict, "V5 会话没跑起来 exit 2：fail a：会话没跑起来…").toBe(`fail a：会话没跑起来（返回 ${rc}，模型没有被调起；报错见 log）`);
	expect(c.progress(), label).toMatchObject({ segs: { a: `停下：worker 没跑起来（rc=${rc}）`, b: "待做" }, stop: expect.stringContaining(`pi-worker 返回 ${rc}`) });
});

test("C16 验收拿到 PI_WORKER_RUN_DIR / PI_WORKER_SEG", async () => {
	const c = new Chain(box, "c16", "a");
	c.check("a", `printf '%s\\n' "$PI_WORKER_SEG" "$PI_WORKER_RUN_DIR" "$PWD" >${c.path("seen")}; test -f a.done`);
	expect(await c.go(), "C16 验收拿到 PI_WORKER_RUN_DIR / PI_WORKER_SEG").toMatchObject(PASSED);
	expect(c.read("seen").split("\n"), "C16 验收拿到 PI_WORKER_RUN_DIR / PI_WORKER_SEG").toEqual(["a", c.run, c.work, ""]);
});

test("S2 session/ 下有不是会话的文件：按没有会话新起", async () => {
	const c = new Chain(box, "s2", "a");
	c.write("run/session/notes.txt", "");
	expect(await c.go(), "S2 session/ 里只有不是 *.jsonl 的文件：新起 worker、exit 0").toMatchObject({ ...PASSED, calls: ["start a"] });
});

test("S3、V6 串行段中途连同 worker 一起 TERM（等同 bgjob stop）：PROGRESS 不再写进行中，重跑接着做", async () => {
	const c = new Chain(box, "s3", "a", "b"), stale = c.write("vf", "pass\n"); // 同一个任务里先前留下的结论
	const run = c.start({ act: "hold; finish", env: { BGJOB_VERDICT_FILE: stale } }), label = "S3 串行段中途 TERM：exit 143，PROGRESS 写已中断与怎么继续，不再是进行中";
	await run.held("a");
	expect({ state: c.progress().state, stale: c.exists("vf") }, "V6 停下之前：在做 a，先前的结论启动时就清了").toEqual({ state: "进行中", stale: false });
	spawnSync("kill", ["-TERM", ...processesOf(c.run).map((p) => String(p.pid))]);
	expect(await run.done, label).toMatchObject({ rc: 143, calls: ["start a"], verdict: undefined, state: "已中断：链进程中途退出（收到 SIGTERM）" });
	expect(c.progress().stop, label).toContain("怎么继续");
	expect(c.exists("vf"), "V6 中途 TERM：exit 143，没有结论文件（先前留下的 pass 已在启动时清掉）").toBe(false);
	expect(processesOf(c.run)).toEqual([]);
	expect(await c.go(), "S3 中断后重跑同一条命令：续问接着做，exit 0").toMatchObject({ ...PASSED, calls: ["resume a", "resume b"] });
});

// 验收定义钉在链里（2026-11-13）：运行中被改 → exit 73，留 tampered，处理后才能重跑
test("K1、V3 worker 把自己这一段的验收改成恒真", async () => {
	const c = new Chain(box, "k1", "a", "b"), original = c.read("segs/a.check");
	const label = "K1 worker 改了本段验收：exit 73、tamper 事件、tampered 点名文件、后面的段没做、没按改过的验收判通过";
	const act = `echo true >${c.segs}/$seg.check`, verdict = "fail a：验收定义在运行中被改";
	expect(await c.go({ act }), `${label}；V3 验收定义被改 exit 73：fail a：验收定义在运行中被改`).toMatchObject({ rc: 73, calls: ["start a"], events: ["a:start", "a:tamper"], verdict, state: "停下：验收定义在运行中被改" });
	expect(c.exists("work/b.done"), label).toBe(false);
	expect(c.note("a", "tamper"), label).toBe(`${c.segs}/a.check`);
	expect(c.tampered(), label).toEqual([{ key: "a", file: "a.check", was: sha1(original), now: sha1("true\n") }]);
	expect(await c.go(), "K1 不处理就重跑：仍 exit 73，不调 worker；V3 不处理就重跑（tampered 还在）：仍 73，结论仍是 fail a：验收定义在运行中被改").toMatchObject({ rc: 73, calls: [], events: [], verdict });
	c.write("segs/a.check", original);
	rmSync(c.path("run/tampered"));
	expect(await c.go(), "K1 还原并删掉 tampered 后重跑：exit 0").toMatchObject({ ...PASSED, calls: ["resume a", "resume b"] });
});

test("K2 worker 改了后面那一段的验收：轮到那一段时被发现", async () => {
	const c = new Chain(box, "k2", "a", "b");
	expect(await c.go({ act: `finish; if [ $seg = a ]; then echo true >${c.segs}/b.check; fi` }), "K2 worker 改了后一段的验收：a 通过，轮到 b 时 exit 73、b 没被调")
		.toMatchObject({ rc: 73, calls: ["start a"], events: ["a:start", "a:pass", "b:tamper"], verdict: "fail b：验收定义在运行中被改" });
});

test("K4 两次运行之间人改验收是正常用法", async () => {
	const c = new Chain(box, "k4", "a"), label = "K4 上次 71 之后人改了验收再重跑：exit 0，不留 tampered";
	expect(await c.go({ act: "true", flags: ["--retries", "0"] }), label).toMatchObject({ rc: 71, calls: ["start a"] });
	c.check("a", "true");
	expect(await c.go(), label).toMatchObject({ ...PASSED, calls: [], events: ["a:skip", "a:final-pass"] });
	expect(c.exists("run/tampered"), label).toBe(false);
});
