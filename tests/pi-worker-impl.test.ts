// pi-worker 入口壳（bin/pi-worker）选实现：PI_WORKER_IMPL > 派发会话目录（PI_SESSION_FILE 首行的 cwd）下 .pi/pi-worker.json > rs。
// 只认 rs；bash、py、Go 已退役，与不认的值一样 exit 2 并点名，不落到别的实现。verdict 不看选择。
// I1–I9 用入口壳的副本加只报参数的假实现；I10–I13 用真的入口、bgjob 与假 pi。测的是入口壳，所以不走 PI_WORKER_BIN。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, mkdirSync, symlinkSync } from "node:fs";
import { installFakePi, piCalls } from "./lib/fake-pi.ts";
import { Jobs } from "./lib/jobs.ts";
import { BUILD_MS, type Env, REPO, sandbox, quoted } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-impl"), ENTRY = `${REPO}/bin/pi-worker`;
delete box.env.PI_WORKER_IMPL; // 沙箱固定了 rs；这里要测的正是它们
delete box.env.BGJOB_IMPL;
mkdirSync(box.path("bin"));
copyFileSync(ENTRY, box.path("bin/pi-worker"));
symlinkSync(box.path("bin/pi-worker"), box.path("link"));
/** 假实现：报名字和每个参数。退役的几个也放上，落到谁都看得出来。 */
for (const impl of ["rs", "py", "go", "bash"]) box.write(`bin/pi-worker-${impl}`, `#!/usr/bin/env bash\nprintf ${impl}; printf ' <%s>' "$@"; echo\n`, 0o755);
const run = (env: Env, ...args: string[]) => box.run([box.path("bin/pi-worker"), ...args], { env });
beforeAll(() => box.build(ENTRY, `${REPO}/bin/bgjob`), BUILD_MS);

/** 一个会话，目录配置里写着 impl。 */
function session(impl: string): Env {
	box.write(`at-${impl}/.pi/pi-worker.json`, JSON.stringify({ impl }));
	return { PI_SESSION_FILE: box.write(`at-${impl}/session.jsonl`, `${JSON.stringify({ type: "session", cwd: box.path(`at-${impl}`) })}\n{"x":1}\n`) };
}
/** 被拒：exit 2，标准输出是空的（没有交给任何实现），报错里有这些话。 */
const refused = (...words: string[]) => ({ rc: 2, stdout: "", out: expect.stringMatching(new RegExp(words.map((w) => `(?=[^]*${w})`).join(""))) });
const ARGS = ["a b", "", "c\nd", "'x'", "--", "*"], ECHOED = " <a b> <> <c\nd> <'x'> <--> <*>\n";

test("I1 I2 I5 选 rs：环境变量、目录配置，环境变量优先", async () => {
	expect(await run({ PI_WORKER_IMPL: "rs" }, "dispatch", "x", "--check", "true", "r", "s"), "I1 PI_WORKER_IMPL=rs → exec 同目录 pi-worker-rs dispatch，参数原样")
		.toMatchObject({ rc: 0, stdout: "rs <dispatch> <x> <--check> <true> <r> <s>\n", out: expect.stringContaining(`dispatch 走 rs 版（${box.path("bin/pi-worker-rs")}`) });
	expect(await run(session("rs"), "dispatch", "y"), "I2 派发会话目录 .pi/pi-worker.json impl=rs → 走 rs").toMatchObject({ rc: 0, out: "rs <dispatch> <y>\n" });
	expect(await run({ PI_WORKER_IMPL: "rs", ...session("py") }, "resume", "r", "msg"), "I5 direct 环境覆盖配置").toMatchObject({ rc: 0, out: "rs <resume> <r> <msg>\n" });
	expect(await run({ PI_WORKER_IMPL: "java", ...session("rs") }, "resume", "r", "msg"), "I5 反过来也是环境变量说了算").toMatchObject(refused("java"));
});

test("I4 I6 不认的与退役的实现：exit 2 并点名，不落到别的实现", async () => {
	expect(await run({ PI_WORKER_IMPL: "java" }, "dispatch", "y"), "I4 不认的值 exit 2 并点名，不落回 bash").toMatchObject(refused("不认的实现 'java'"));
	expect(await run(session("cobol"), "dispatch", "y"), "I4 目录配置里不认的值也一样").toMatchObject(refused("不认的实现 'cobol'"));
	const gone: [impl: string, label: string, words: string[]][] = [
		["go", "I4b 选 Go 已退役：exit 2、不落到 Rust；I4c 目录配置选 Go 同样拒绝（exit 2）", ["Go 版已退役"]],
		["py", "I6 py 退役", ["Python 版已退役（12-14）"]],
		["bash", "I6b bash 退役：exit 2、不落到别的实现", ["bash 版已退役"]],
	];
	for (const [impl, label, words] of gone) for (const env of [{ PI_WORKER_IMPL: impl }, { PI_WORKER_IMPL: "", ...session(impl) }]) {
		const r = await run(env, "dispatch", "y");
		expect(r, `${label}（${JSON.stringify(env)}）`).toMatchObject(refused(...words, "只认 rs（默认）"));
		expect(r.out, `${label}：不再把 bash 列成可选的`).not.toContain("bash|");
	}
});

test.each(["dispatch", "--segs", "--check", "resume", "--model"])("I7 软链默认 rs，%s 参数边界不变", async (mode) => {
	expect(await box.run([box.path("link"), mode, ...ARGS]), `I7 软链默认 rs，${mode} 参数边界不变`).toMatchObject({ rc: 0, out: `rs <${mode}>${ECHOED}` });
});

test("I8 verdict 不看选择，固定交给默认实现", async () => {
	const absent = box.path("absent"), label = "I8 verdict 不选实现";
	expect(await run({ PI_WORKER_IMPL: "java", ...session("py") }, "verdict", absent), label).toMatchObject({ rc: 0, out: `rs <verdict> <${absent}>\n` });
	for (const impl of ["java", "bash", "py"]) expect(await box.run([ENTRY, "verdict", absent], { env: { PI_WORKER_IMPL: impl } }), `${label}：真入口答“没有记录”`).toMatchObject({ rc: 1, out: "" });
});

test("I9 只重验也读会话配置", async () => {
	const args = ["--check", "true", "r", "s"], only = { PI_WORKER_VERIFY_ONLY: "1" };
	expect(await run({ ...only, ...session("py") }, ...args), "I9 只重验也读会话配置、拒绝 py").toMatchObject(refused("退役"));
	expect(await run({ ...only, ...session("rs") }, ...args), "I9 配置是 rs 就照常").toMatchObject({ rc: 0, out: "rs <--check> <true> <r> <s>\n" });
});

test("I10–I13 真的跑：退役的选择不调模型；rs 派进 bgjob，重验不重新选", async () => {
	installFakePi(box, "echo x >>calls");
	Object.assign(box.env, { PI_WORKER_NO_GATE: "1", PI_WORKER_NO_NOTE: "1", BGJOB_BIN: `${REPO}/bin/bgjob`, FAKE_PI_LOG: box.path("pi") });
	mkdirSync(box.path("work"));
	const what = ["--model", "x/y", "--dir", box.path("work"), "--retries", "0", "--check", "test -s calls"], spec = box.write("spec.md", "契约\n"), calls = () => piCalls(box.path("pi")).length;
	const direct = await box.run([ENTRY, ...what, box.path("direct"), spec], { env: session("bash") }), kept = "I10 目录选 bash（已退役）：直接调用 exit 2、没调模型、没建 run_dir";
	expect(direct, kept).toMatchObject(refused("bash 版已退役"));
	expect([calls(), box.exists("direct")], kept).toEqual([0, false]);

	const jobs = new Jobs(box, { bin: `${REPO}/bin/bgjob` }), chosen = session("rs"); // 只替 pi-worker 选了；bgjob 没选
	expect(await box.run([ENTRY, "dispatch", "rs", ...what, box.path("run"), spec], { env: chosen })).toMatchObject({ rc: 0 });
	await jobs.done("rs");
	expect({ verdict: jobs.read("rs", "verdict"), calls: calls() }, "I11 rs 实派，bgjob 独立默认 rs").toEqual({ verdict: "pass", calls: 1 });
	expect(jobs.read("rs", "run.sh"), "I11 rs 实派，bgjob 独立默认 rs").toContain("bgjob-rs 执行体");
	expect(jobs.read("rs", "cmd.sh"), "I12 默认命令固定 Rust 壳").toContain(`${quoted(`${REPO}/bin/pi-worker-rs`)} `);

	// 派完之后选择全变了：同样的环境直接调用会被拒，重验照旧
	const changed = { PI_WORKER_IMPL: "java", ...session("py") }, label = "I13 rs 重验不重新选实现、不调模型";
	expect(await box.run([ENTRY, ...what, box.path("run"), spec], { env: { PI_WORKER_VERIFY_ONLY: "1", ...changed } }), "前提").toMatchObject({ rc: 2 });
	expect(await jobs.with({ env: changed }).run("recheck", "rs"), label).toMatchObject({ rc: 0 });
	expect({ word: jobs.rechecked("rs"), last: box.read("run/chain.tsv").trimEnd().split("\n").at(-1)?.split("\t")[2], calls: calls() }, label).toEqual({ word: "ok", last: "recheck-pass", calls: 1 });
});
