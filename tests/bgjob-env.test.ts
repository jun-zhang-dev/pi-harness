// 同一个 tmux server 上先后两次派发：命令和验收看到的都是自己那次派发的环境，不是 server 从第一次带来的。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { Jobs, tree } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, type Env, sandbox, until } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-env");
const jobs = new Jobs(box);
beforeAll(() => box.build(BGJOB), BUILD_MS);

const HOME = process.env.HOME ?? "";
/** 派发者的全部环境：只留编译缓存和工具链，会话、密钥、外层任务的变量一个不带。 */
const base: Env = {
	PATH: process.env.PATH ?? "", HOME: box.path("home"), TMPDIR: box.path("tmp"),
	XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || `${HOME}/.cache`, CARGO_HOME: process.env.CARGO_HOME || `${HOME}/.cargo`, RUSTUP_HOME: process.env.RUSTUP_HOME || `${HOME}/.rustup`,
	AGENT_JOBS_DIR: jobs.root, BGJOB_TMUX_L: box.env.BGJOB_TMUX_L ?? "", BGJOB_NO_CAFFEINATE: "1",
};
/** 只带 base 与 extra 起一条命令。 */
const clean = (extra: Env, ...cmd: string[]) => box.run(["/usr/bin/env", "-i", ...Object.entries({ ...base, ...extra }).map(([k, v]) => `${k}=${v}`), ...cmd]);
/** `env -0` 落的文件；bash 自己设的几个不看。 */
const seen = (file: string): Env => Object.fromEntries(box.read(file).split("\0").filter(Boolean).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)] as const).filter(([k]) => !["_", "SHLVL", "PWD", "OLDPWD"].includes(k)));

test("[rs] 命令与验收环境隔离、收尾正常、无有效 env 时拒绝执行", async () => {
	for (const dir of ["home", "tmp"]) mkdirSync(box.path(dir));
	const go = box.path("go"), firstVars = { FIRST_ONLY: "one", PI_MODEL: "old", TERM: "first-term" };
	expect(await clean(firstVars, BGJOB, "first", `env -0 >first.env; touch ready; until [ -e ${go} ]; do sleep 0.05; done`)).toMatchObject({ rc: 0 });
	await until("第一个任务在跑", () => box.exists("ready"));
	expect(seen("first.env"), "第一次的命令看到自己的环境").toMatchObject(firstVars);
	expect(await clean({}, "tmux", "-L", base.BGJOB_TMUX_L ?? "", "show-environment", "-g", "FIRST_ONLY"), "前提：server 里留着第一次派发的环境").toMatchObject({ rc: 0, out: "FIRST_ONLY=one\n" });

	// 外层任务的变量都带上，一个也不该传到命令和验收里
	const outer = Object.fromEntries(["BGJOB_RERUN", "BGJOB_ATTEMPT", "BGJOB_LINKS_FILE", "BGJOB_VERDICT_FILE", "GIT_TRACE2_EVENT"].map((k) => [k, "outer"]));
	expect(await clean({ ...outer, SECOND_ONLY: "two", PI_MODEL: "new", TERM: "" }, BGJOB, "--check", "env -0 >check.env", "second", "env -0 >cmd.env")).toMatchObject({ rc: 0 });
	await jobs.done("second");
	// PATH 会补上找工具的目录；TERM 是空的，由 tmux 的补上
	const own = { ...base, PATH: expect.stringContaining(base.PATH ?? ""), SECOND_ONLY: "two", PI_MODEL: "new", TERM: expect.stringMatching(/^(tmux|screen)/), TMUX: expect.stringContaining(base.BGJOB_TMUX_L ?? ""), TMUX_PANE: expect.stringMatching(/^%\d+$/) };
	expect(seen("check.env"), "验收的环境").toEqual(own);
	expect(seen("cmd.env"), "命令的环境：另有本任务自己的三个变量").toEqual({ ...own, BGJOB_ATTEMPT: jobs.read("second", "attempt") ?? "没有 attempt", BGJOB_LINKS_FILE: jobs.path("second", "links.jsonl"), GIT_TRACE2_EVENT: jobs.path("second", "git-trace") });

	box.write(go, "");
	await jobs.done("first");
	for (const job of ["second", "first"]) expect({ rc: jobs.read(job, "rc"), state: jobs.state(job), env: jobs.has(job, "env") }, `${job} 收尾正常，env 文件用完就删`).toEqual({ rc: "0", state: "done rc=0", env: false });
	expect(jobs.read("second", "verdict")).toBe("pass");

	// 直接再起一次旧的执行体：env 已经用掉了；再换成一个读不了的（目录，不靠权限位）
	for (const condition of ["没有 env", "env 读不了"]) {
		if (condition === "env 读不了") mkdirSync(jobs.path("second", "env"));
		const before = tree(jobs.root);
		expect(await clean({}, "bash", jobs.path("second", "run.sh")), condition).toMatchObject({ rc: 1, out: expect.stringContaining(`无法读取并删除 ${jobs.path("second", "env")}，未启动任务`) });
		expect(tree(jobs.root), `${condition}：旧结果没被覆盖`).toEqual(before);
	}
	expect(jobs.ledger().map((row) => row.name), "账本恰好两行").toEqual(["second", "first"]);
});
