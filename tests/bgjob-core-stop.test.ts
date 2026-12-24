// bgjob 的停止与对账：谁停的记成什么（发起会话 / 别的会话 / pi 退出）、状态怎么答、gc 标 lost 时写什么、逃逸的后台进程记在哪。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { Jobs, tree } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, REPO, sandbox, until } from "./lib/sandbox.ts";
import { processesOf } from "./lib/sweep.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-core-stop");
Object.assign(box.env, { PI_SESSION_ID: "owner-A" });
beforeAll(() => box.build(BGJOB), BUILD_MS);

/** 每条用例自己一个任务根（gc、ls、stop --on-exit 都看整个根）。tmux server 是共用的，任务名不要重。 */
const jobsOf = (name: string): Jobs => new Jobs(box, { root: box.path(name) });
/** 这个任务是怎么停的，散在各处的记录一起看。 */
const ending = (jobs: Jobs, job: string) => {
	const { ended_by, rc, state } = jobs.row(job);
	return { state: jobs.state(job), rc: jobs.read(job, "rc"), stopped: jobs.has(job, "stopped"), killed: jobs.has(job, "killed"), ledger: { ended_by, rc, state } };
};
const byOwner = { state: "stopped sig=HUP", rc: "129", stopped: true, killed: false, ledger: { ended_by: "owner-stop", rc: 129, state: "stopped sig=HUP" } };

test("T3 发起会话停自己的任务：记 stopped；已结束的再停什么都不动", async () => {
	const jobs = jobsOf("t3");
	await jobs.dispatch("t3", "sleep 600");
	await jobs.running("t3");
	expect(await jobs.run("stop", "t3"), "T3 stop 返回 rc").toMatchObject({ rc: 0, out: "bgjob t3 已停止：rc=129（stopped sig=HUP）\n" });
	expect(ending(jobs, "t3"), "T3 写 stopped；T3 state=stopped；T3 账本 ended_by=owner-stop").toEqual(byOwner);
	expect(jobs.session("t3"), "tmux 会话也没了").toBe(false);

	const before = tree(jobs.root);
	expect(await jobs.run("stop", "t3"), "T3 已结束再 stop 无副作用").toMatchObject({ rc: 0, out: "bgjob t3 已结束：rc=129，无需停止\n" });
	expect(tree(jobs.root), "T3 已结束再 stop 无副作用").toEqual(before);
});

test("T4 别的会话停：不写 stopped，记 killed（发起会话会收到“被信号终止”）", async () => {
	const jobs = jobsOf("t4");
	await jobs.dispatch("t4", "sleep 600");
	await jobs.running("t4");
	expect(await jobs.with({ env: { PI_SESSION_ID: "other-B" } }).run("stop", "t4")).toMatchObject({ rc: 0, out: expect.stringContaining("已停止：rc=129（killed sig=HUP）") });
	expect(ending(jobs, "t4"), "T4 非 owner 停：无 stopped；T4 非 owner 停：state=killed").toEqual({
		state: "killed sig=HUP", rc: "129", stopped: false, killed: false, ledger: { ended_by: "signal", rc: 129, state: "killed sig=HUP" },
	});
});

test("停止信号都不理的子进程：等一会儿后强制结束，不留在机器上", async () => {
	const jobs = jobsOf("stubborn"), kept = box.write("stubborn-kept", "");
	await jobs.dispatch("stubborn", `trap '' HUP INT TERM; tail -f ${kept} & wait`);
	const [left] = await until("那个子进程起来", () => { const found = processesOf(`tail -f ${kept}`).filter((p) => p.command === `tail -f ${kept}`); return found.length > 0 && found; });
	spawnSync("kill", ["-TERM", String(left?.pid)]);
	await Bun.sleep(100);
	expect(processesOf(left?.pid ?? 0), "前提：它确实不理 TERM").toHaveLength(1);
	expect(await jobs.run("stop", "stubborn")).toMatchObject({ rc: 0 });
	expect(ending(jobs, "stubborn")).toEqual(byOwner);
	expect(processesOf(left?.pid ?? 0), "写下 rc 时它已经被结束").toEqual([]);
});

test("T15 status 与 ls 的 STATUS 列是同一个判定", async () => {
	const jobs = jobsOf("t15");
	await jobs.dispatch("t15", "sleep 600");
	await jobs.running("t15");
	expect([await jobs.run("status", "t15"), (await jobs.ls()).t15?.status], "T15 在跑：status=running，与 ls 一致").toMatchObject([{ rc: 0, out: "running\n" }, "running"]);
	await jobs.run("stop", "t15");
	expect([await jobs.run("status", "t15"), (await jobs.ls()).t15?.status], "T15 停止后：status=stopped").toMatchObject([{ rc: 0, out: "stopped\n" }, "stopped"]);
	expect(await jobs.run("status", "t15-nope"), "T15 无此任务：打印 none、exit 1").toMatchObject({ rc: 1, out: "none\n" });
});

test("T24 任务结束后还活着的后台进程记进 leaked；没留的不记", async () => {
	const jobs = jobsOf("t24"), kept = box.write("t24-kept", "");
	await Promise.all([jobs.finish("t24a", `nohup tail -f ${kept} >/dev/null 2>&1 & echo started`), jobs.finish("t24b", "echo plain")]);
	const label = "T24 nohup 留下的后台进程（原 sleep 40）记进 leaked（一行、含命令）、账本 leaked=1；干净任务 leaked=0、无文件";
	expect(jobs.read("t24a", "leaked"), label).toMatch(new RegExp(`^\\d+\\ttail -f ${kept}$`));
	expect([jobs.row("t24a").leaked, jobs.has("t24b", "leaked"), jobs.row("t24b").leaked], label).toEqual([1, false, 0]);
	const pid = Number(jobs.read("t24a", "leaked")?.split("\t")[0]);
	expect(() => process.kill(pid, 0), "只报不杀：它还活着").not.toThrow();
});

test("T-gc-notified gc 标 lost：没通知过的写空的 notified，送达过的不覆盖", async () => {
	const jobs = jobsOf("gcn");
	for (const name of ["gcn-new", "gcn-old"]) box.write(`gcn/${name}/meta.json`, JSON.stringify({ name, dir: jobs.path(name), cmd: "true", cmd_len: 4 }));
	box.write("gcn/gcn-old/notified", "2026-01-01T00:00:00Z\n");
	expect(await jobs.run("gc", "--days", "9999")).toMatchObject({ rc: 0 });
	const marks = ["gcn-new", "gcn-old"].map((name) => ({ lost: jobs.has(name, "lost"), notified: jobs.read(name, "notified"), state: jobs.row(name).state }));
	expect(marks, "T-gc-notified 没通知过的写空、送达过的不覆盖").toEqual([{ lost: true, notified: "", state: "lost" }, { lost: true, notified: "2026-01-01T00:00:00Z", state: "lost" }]);
});

test("T25 stop --on-exit：只停这个会话名下没结束的，记 killed 不记 stopped", async () => {
	const jobs = jobsOf("t25"), other = jobs.with({ env: { PI_SESSION_ID: "owner-B" } }), nobody = jobs.with({ env: { PI_SESSION_ID: "" } });
	await Promise.all([jobs.finish("t25done", "true"), ...["t25a", "t25b"].map((n) => jobs.dispatch(n, "sleep 600")), other.dispatch("t25other", "sleep 600"), nobody.dispatch("t25none", "sleep 600")]);
	await Promise.all(["t25a", "t25b", "t25other", "t25none"].map((n) => jobs.running(n)));
	const status = async (...names: string[]) => (await jobs.run("status", ...names)).stdout;

	expect(await jobs.run("stop", "--on-exit", ""), "T25 空的会话 id 是用法错，不会去停没有归属的任务").toMatchObject({ rc: 2 });
	expect(await status("t25none", "t25a"), "T25 空的会话 id 是用法错，不会去停没有归属的任务").toBe("t25none\trunning\nt25a\trunning\n");

	// 选实现的开关在入口壳里，所以这一条固定走仓库的 bin/bgjob
	const retired = jobs.with({ bin: `${REPO}/bin/bgjob`, env: { BGJOB_IMPL: "go" } });
	expect(await retired.run("ls"), "前提：选了退役实现时别的子命令都被拒").toMatchObject({ rc: 2 });
	expect(await retired.run("stop", "--on-exit", "owner-A"), "T25 会话选了退役实现也照停（固定走默认实现）").toMatchObject({ rc: 0, out: "" });
	await Promise.all([jobs.done("t25a"), jobs.done("t25b")]);
	expect(await status("t25a", "t25b"), "T25 名下两个：status=killed、写 killed 不写 stopped").toBe("t25a\tkilled\nt25b\tkilled\n");
	const byExit = { state: "killed sig=HUP", rc: "129", stopped: false, killed: true, ledger: { ended_by: "pi-exit", rc: 129, state: "killed sig=HUP" } };
	expect([ending(jobs, "t25a"), ending(jobs, "t25b")], "T25 名下两个：写 killed 不写 stopped；T25 账本 ended_by=pi-exit").toEqual([byExit, byExit]);

	const untouched = "T25 别的会话的、没有归属的、已结束的都不动";
	expect(await status("t25other", "t25none", "t25done"), untouched).toBe("t25other\trunning\nt25none\trunning\nt25done\tdone\n");
	expect(["t25other", "t25none", "t25done"].filter((n) => jobs.has(n, "killed")), untouched).toEqual([]);
	expect(await jobs.run("stop", "--on-exit", "owner-A"), "T25 名下没有要停的：exit 0").toMatchObject({ rc: 0, out: "" });
});

test("T25 tmux 挂住：约 7 秒收手，说明哪些没停；再来一次照样停掉", async () => {
	const jobs = jobsOf("t25h"), asked = box.path("t25h-asked");
	await Promise.all(["t25c", "t25d"].map((n) => jobs.dispatch(n, "sleep 600")));
	await Promise.all(["t25c", "t25d"].map((n) => jobs.running(n)));
	const hang = box.write("hang", `#!/bin/sh\necho "$@" >>${asked}\nexec tail -f ${asked}\n`, 0o755);
	const t0 = Date.now(), r = await jobs.with({ env: { BGJOB_TEST_TMUX: hang } }).run("stop", "--on-exit", "owner-A"), t1 = Date.now();
	const label = "T25 tmux 挂住：约 7s 收手、exit 1、说明哪些没停";
	expect(r, label).toMatchObject({ rc: 1, out: ["t25c", "t25d"].map((n) => `bgjob stop --on-exit: ${n} 的 tmux 7s 没回应，放弃；可能还在跑\n`).join("") });
	expect(box.read(asked).trim().split("\n").sort(), "两个都发过停止，一个挂住没耽误另一个").toEqual(["t25c", "t25d"].map((n) => `-L ${box.env.BGJOB_TMUX_L} kill-session -t =job-${n}`));
	expect(t1 - t0, label).toBeGreaterThan(6_900);
	expect(t1 - statSync(asked).birthtimeMs, `${label}（从第一次问 tmux 算起，不含 bgjob 自己启动）`).toBeLessThan(10_000);
	expect((await jobs.run("status", "t25c", "t25d")).stdout, "确实还没停").toBe("t25c\trunning\nt25d\trunning\n");

	expect(await jobs.run("stop", "--on-exit", "owner-A")).toMatchObject({ rc: 0 });
	await Promise.all([jobs.done("t25c"), jobs.done("t25d")]);
	expect((await jobs.run("status", "t25c", "t25d")).stdout, "T25 再来一次照样停掉（标记已在不碍事）").toBe("t25c\tkilled\nt25d\tkilled\n");
});
