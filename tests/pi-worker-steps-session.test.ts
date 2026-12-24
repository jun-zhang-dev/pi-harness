// pi-worker 不注入会话命令、自己起会话（tests/lib/fake-pi.ts 的假 pi）：带验收模式里单位各自的会话、一次会话的边界、
// 关联声明 BGJOB_LINKS_FILE（顶层调用写一行，内部会话与验收拿不到，只重验不写）。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { Chain, PASSED, sha1 } from "./lib/chain.ts";
import { installFakePi, meta, option, piCalls } from "./lib/fake-pi.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-steps-session");
// FAKE_PI_ACT：一段 bash，代替“模型干活”；$mode 是 start / resume
installFakePi(box, `
case " \${args[*]} " in *" --session "*) mode=resume;; *) mode=start;; esac
eval "\${FAKE_PI_ACT:-}"
`);
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

/** 用例的环境：不注入会话命令，假 pi 记在 <用例>/pi，关联声明写到 <用例>/links.jsonl。 */
const selfRun = (c: Chain, act = "", env: Record<string, string> = {}) => ({ PI_WORKER_SESSION_CMD: "", FAKE_PI_ACT: act, FAKE_PI_LOG: c.path("pi"), BGJOB_LINKS_FILE: c.path("links.jsonl"), ...env });
const links = (c: Chain): unknown[] => c.read("links.jsonl").trimEnd().split("\n").map((line) => JSON.parse(line) as unknown);
/** 验收把自己看到的 BGJOB_LINKS_FILE 记进 <用例>/check-saw，然后看产物在不在。 */
const watching = (c: Chain, done: string) => `echo "\${BGJOB_LINKS_FILE-unset}" >>${c.path("check-saw")}; [ -f ${done} ]`;

test("P12 并行单位各自一个会话 run_dir，续问走 resume", async () => {
	const c = new Chain(box, "p12").units("g", "x", "y"), label = "P12 调自己起会话 + 假 pi：exit 0，x 新起一次，y 新起 + 续问一次，各有自己的 meta.tsv 与单个会话文件";
	const act = '[ "$mode $PI_WORKER_SEG" = "start g/y" ] || touch "$PI_WORKER_SEG.done"'; // y 第一次不做，续问时才做
	expect(await c.go({ env: selfRun(c, act), flags: ["--model", "x/y"] }), label).toMatchObject(PASSED);
	const calls = piCalls(c.path("pi"));
	expect(calls.map((call) => `${option(call, "--session") ? "resume" : "start"} ${call.env.PI_WORKER_SEG} ${call.env.PI_WORKER_RUN_DIR} ${call.env.PI_WORKER}`).sort(), label)
		.toEqual(["resume g/y", "start g/x", "start g/y"].map((what) => `${what} ${c.run} 1`));
	for (const u of ["x", "y"]) {
		expect(meta(c.path(`run/units/g/${u}`)), label).toMatchObject({ model: "x/y", dir: c.work });
		expect([...new Bun.Glob("*").scanSync(c.path(`run/units/g/${u}/session`))], label).toHaveLength(1);
	}
	expect(c.read("run/units/g/y/resume-1.jsonl"), label).toContain("agent_settled");
	expect(c.exists("run/units/g/x/resume-1.jsonl"), label).toBe(false);
	expect(c.exists("run/session"), label).toBe(false);
});

test("M5 一次会话（不带验收）：附加指令照旧传给 pi，不留 PROGRESS 与结论文件", async () => {
	const c = new Chain(box, "m5"), verdict = c.write("vf", "pass\n"); // 启动前就有人写了 pass
	const label = "M5 一次会话：exit 0，附加指令传给 pi，无 PROGRESS，结束时不留结论文件（有人写了也清掉），pi 拿不到 BGJOB_VERDICT_FILE";
	const act = `echo pass >${verdict}`; // 会话里又有人摸到路径写一次
	expect(await c.go({ command: [PI_WORKER, "--model", "x/y", c.run, c.spec, "--", "附加一句 EXTRA"], env: selfRun(c, act, { BGJOB_VERDICT_FILE: verdict }) }), label)
		.toMatchObject({ rc: 0, verdict: undefined, state: undefined });
	const calls = piCalls(c.path("pi"));
	expect(calls, label).toHaveLength(1);
	expect(calls[0]?.args.slice(-3), label).toEqual([`@${c.spec}`, "--", "附加一句 EXTRA"]);
	expect(calls[0]?.env, label).not.toHaveProperty("BGJOB_VERDICT_FILE");
});

test("U10 一次会话 / resume 不接受只重验", async () => {
	const c = new Chain(box, "u10"), label = "U10 一次会话 / resume 里设了 VERIFY_ONLY → exit 2，pi 没被调";
	const fresh = [PI_WORKER, "--model", "x/y", c.run, c.spec], resume = [PI_WORKER, "resume", c.run, "追问"];
	const refused = { rc: 2, out: expect.stringContaining("PI_WORKER_VERIFY_ONLY") };
	expect(await c.verify({ command: fresh, env: selfRun(c) }), label).toMatchObject(refused);
	expect(piCalls(c.path("pi")), label).toEqual([]);
	expect(await c.go({ command: fresh, env: selfRun(c) }), "同一条命令不设 VERIFY_ONLY 就会调 pi").toMatchObject({ rc: 0 });
	expect(await c.verify({ command: resume, env: selfRun(c) }), label).toMatchObject(refused);
	expect(piCalls(c.path("pi")), label).toHaveLength(1);
});

test("L1 --segs（串行 + 并行 + 内部重试）只写一行关联声明", async () => {
	const c = new Chain(box, "l1", "01-a").units("02-g", "x"), label = "L1 --segs 写且只写 1 行、字段与 meta.tsv 一致、内部 pi 与验收拿不到 BGJOB_LINKS_FILE";
	c.check("01-a", watching(c, "01-a.done"));
	c.check("02-g/x", watching(c, "02-g/x.done"));
	const act = 'if [ -z "${PI_WORKER_SEG:-}" ]; then touch 01-a.done; elif [ $mode = resume ]; then touch 02-g/x.done; fi';
	const env = selfRun(c, act, { PI_PROVIDER: "anthropic", PI_MODEL: "claude-fable-5-2", PI_REASONING_LEVEL: "high" });
	expect(await c.go({ flags: ["--dir", c.work], env }), label).toMatchObject(PASSED);
	const session = { dir: c.work, model: "anthropic/claude-fable-5-2", thinking: "high", model_src: "inherited", thinking_src: "inherited" };
	expect(links(c), label).toMatchObject([{ kind: "pi-worker", t: expect.any(Number), mode: "segs", run_dir: c.run, segs: c.segs, ...session }]);
	for (const run of [c.run, `${c.run}/units/02-g/x`]) expect(meta(run), label).toMatchObject(session);
	expect(piCalls(c.path("pi")).map((call) => call.env.BGJOB_LINKS_FILE), label).toEqual([undefined, undefined, undefined]);
	expect(new Set(c.read("check-saw").trimEnd().split("\n")), label).toEqual(new Set(["unset"]));
});

test("L2 --check（含重试）只写一行关联声明", async () => {
	const c = new Chain(box, "l2"), label = "L2 --check 写且只写 1 行、segs=null、字段与 meta.tsv 一致、内部 pi 与验收拿不到";
	const flags = ["--dir", c.work, "--model", "p/m", "--thinking", "low"];
	expect(await c.go({ check: watching(c, "01-all.done"), flags, env: selfRun(c, "[ $mode = start ] || touch 01-all.done") }), label).toMatchObject(PASSED);
	const session = { dir: c.work, model: "p/m", thinking: "low", model_src: "explicit", thinking_src: "explicit" };
	expect(links(c), label).toMatchObject([{ kind: "pi-worker", t: expect.any(Number), mode: "check", run_dir: c.run, segs: null, ...session }]);
	expect(meta(c.run), label).toMatchObject(session);
	expect(piCalls(c.path("pi")).map((call) => call.env.BGJOB_LINKS_FILE), label).toEqual([undefined, undefined]);
	expect(new Set(c.read("check-saw").trimEnd().split("\n")), label).toEqual(new Set(["unset"]));
});

test("L3 一次会话与 resume 各写一行；只重验不写", async () => {
	const c = new Chain(box, "l3"), label = "L3 session 与 resume 各写 1 行、字段与 meta.tsv 一致、pi 拿不到", env = selfRun(c);
	expect(await c.go({ command: [PI_WORKER, "--dir", c.work, "--model", "p/m", "--thinking", "high", c.run, c.spec], env }), label).toMatchObject({ rc: 0 });
	expect(await c.go({ command: [PI_WORKER, "resume", c.run, "继续"], env }), label).toMatchObject({ rc: 0 });
	const session = { dir: c.work, model: "p/m", thinking: "high", model_src: "explicit", thinking_src: "explicit" };
	expect(links(c), label).toMatchObject(["session", "resume"].map((mode) => ({ kind: "pi-worker", t: expect.any(Number), mode, run_dir: c.run, segs: null, ...session })));
	expect(meta(c.run), label).toMatchObject(session);
	expect(piCalls(c.path("pi")).map((call) => call.env.BGJOB_LINKS_FILE), label).toEqual([undefined, undefined]);

	const v = new Chain(box, "l3v", "a"), only = "L3 PI_WORKER_VERIFY_ONLY 不写 BGJOB_LINKS_FILE", file = { BGJOB_LINKS_FILE: v.path("links.jsonl") };
	v.write("work/a.done", "");
	expect(await v.verify({ env: file }), only).toMatchObject({ rc: 0, events: ["a:recheck-pass"] });
	expect(existsSync(file.BGJOB_LINKS_FILE), only).toBe(false);
	// 验收定义被改过、启动就拦下时，正常跑照样声明关联；只重验走的是同一段代码，也不许写
	const hash = sha1(v.read("segs/a.check"));
	v.write("run/tampered", `2026-11-25 00:00:00\ta\t${v.segs}/a.check\t0000\t${hash}\n`);
	expect(await v.verify({ env: file }), only).toMatchObject({ rc: 73, events: [] });
	expect(existsSync(file.BGJOB_LINKS_FILE), only).toBe(false);
	expect(await v.go({ env: file }), "同一条命令正常跑就会写").toMatchObject({ rc: 73, events: [] });
	expect(links(v)).toMatchObject([{ mode: "segs", run_dir: v.run }]);
});
