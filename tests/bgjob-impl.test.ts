// bgjob 入口壳（bin/bgjob）选实现：BGJOB_IMPL > 派发会话目录（PI_SESSION_FILE 首行的 cwd）下 .pi/bgjob.json > rs。
// 只认 rs；退役的与不认的值 exit 2 并点名，不落到别的实现。`status <名>` 不看选择。
// 除 I8 外都用入口壳的副本加一个只报参数的假 bgjob-rs；测的是壳，所以不走 BGJOB_TEST_BIN。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, mkdirSync, renameSync } from "node:fs";
import { Jobs } from "./lib/jobs.ts";
import { BUILD_MS, type Env, REPO, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-impl");
delete box.env.BGJOB_IMPL; // 沙箱固定了 rs；这里要测的正是它
const ENTRY = `${REPO}/bin/bgjob`;
mkdirSync(box.path("bin"));
copyFileSync(ENTRY, box.path("bin/bgjob"));
/** 假 bgjob-rs：每个参数一行，看得出参数有没有被拆开。 */
const stub = box.write("bin/bgjob-rs", "#!/usr/bin/env bash\nprintf 'rs'; printf ' <%s>' \"$@\"; echo\n", 0o755);
const run = (env: Env, ...args: string[]) => box.run([box.path("bin/bgjob"), ...args], { env });
beforeAll(() => box.build(ENTRY), BUILD_MS);

/** 一个会话，目录配置里写着 impl。 */
function session(impl: string): Env {
	box.write(`${impl}/.pi/bgjob.json`, JSON.stringify({ impl }));
	return { PI_SESSION_FILE: box.write(`${impl}/session.jsonl`, `${JSON.stringify({ type: "session", cwd: box.path(impl) })}\n{"x":1}\n`) };
}
/** 被拒：exit 2，报错里有 why，没有交给任何实现。 */
const refused = (why: string) => ({ rc: 2, stdout: "", out: expect.stringContaining(why) });

test("I1 I2 I6 选 rs：环境变量、目录配置、都不设，都交给同目录的 bgjob-rs，参数原样", async () => {
	expect(await run({ BGJOB_IMPL: "rs" }, "ls"), "I1 BGJOB_IMPL=rs → exec 同目录 bgjob-rs，参数原样").toMatchObject({ rc: 0, out: "rs <ls>\n" });
	expect(await run({ BGJOB_IMPL: "rs" }, "--check", "a b", "n1", "echo 'x y'"), "I1b 带空格与引号的参数原样转发").toMatchObject({ rc: 0, out: "rs <--check> <a b> <n1> <echo 'x y'>\n" });
	expect(await run(session("rs"), "gc", "--dry-run"), "I2 派发会话目录 .pi/bgjob.json impl=rs → 走 rs").toMatchObject({ rc: 0, out: "rs <gc> <--dry-run>\n" });
	expect(await run({}, "ls"), "I6 都不设：默认 rs").toMatchObject({ rc: 0, out: "rs <ls>\n" });
});

test("I3 I4 G1 G2 退役的和不认的实现：exit 2 并点名，不落到 rs", async () => {
	expect(await run({ BGJOB_IMPL: "bash", ...session("rs") }, "ls"), "I3 BGJOB_IMPL=bash 优先于目录配置，但 bash 版已退役：exit 2、不落到目录配置的 rs").toMatchObject(refused("bash 版已退役（2026-12-19）"));
	expect(await run(session("bash"), "ls"), "I3b 目录配置选 bash 同样 exit 2").toMatchObject(refused("bash 版已退役"));
	expect(await run({ BGJOB_IMPL: "rs", ...session("bash") }, "ls"), "反过来：环境变量选 rs 时不看目录配置").toMatchObject({ rc: 0 });
	expect(await run({ BGJOB_IMPL: "java" }, "ls"), "I4 不认的值 exit 2 并点名，不落回 bash").toMatchObject(refused("不认的实现 'java'"));
	expect(await run(session("cobol"), "ls"), "I4b 目录配置里不认的值同样 exit 2").toMatchObject(refused("不认的实现 'cobol'"));
	expect(await run({ BGJOB_IMPL: "go" }, "ls"), "G1 选 Go 已退役：exit 2").toMatchObject(refused("Go 版已退役"));
	expect(await run(session("go"), "ls"), "G2 目录配置选 Go 同样拒绝（exit 2），不落到 Rust").toMatchObject(refused("Go 版已退役"));
});

test("I7 status <名> 不看选择，固定交给默认实现", async () => {
	for (const impl of ["bash", "java"]) {
		expect(await run({ BGJOB_IMPL: impl }, "status", "s1"), "I7 status <名> 不看选择（job-notify 的判定入口不随调用方换实现）：选 bash / 不认的值也固定交给默认实现").toMatchObject({ rc: 0, out: "rs <status> <s1>\n" });
		expect(await run({ BGJOB_IMPL: impl }, "status"), "没给名字的不算").toMatchObject({ rc: 2 });
	}
});

test("I5 选了 rs 但壳不在：exit 2，说找不到", async () => {
	renameSync(stub, `${stub}.off`);
	try {
		expect(await run({ BGJOB_IMPL: "rs" }, "ls"), "I5 选了 rs 但壳不在：exit 2、说找不到").toMatchObject(refused(`找不到 ${box.path("bin")}/bgjob-rs`));
	} finally {
		renameSync(`${stub}.off`, stub);
	}
});

test("I8 真入口选 rs：Rust 版派发并跑完，status 谁来问都一样", async () => {
	const jobs = new Jobs(box, { bin: ENTRY, env: { BGJOB_IMPL: "rs" } }), label = "I8 真 bin/bgjob + BGJOB_IMPL=rs：Rust 版派发并跑完，入口 status 读出 done（选 bash / java 时也一样）";
	expect(await jobs.finish("e1", "echo hi"), label).toContain("已启动");
	expect({ rc: jobs.read("e1", "rc"), log: jobs.read("e1", "log"), run: jobs.read("e1", "run.sh") }, label).toEqual({ rc: "0", log: "hi", run: expect.stringContaining("bgjob-rs 执行体") });
	for (const BGJOB_IMPL of ["", "bash", "java"]) expect(await jobs.with({ env: { BGJOB_IMPL } }).run("status", "e1"), label).toMatchObject({ rc: 0, out: "done\n" });
});
