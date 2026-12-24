// bgjob 的两个窗口：任务过了提交点、正在写结果（finishing），与派发文件写好、tmux 还没起（starting）。
// 这时来的 stop、gc、--attach 都不能改写结果、标 lost 或重跑。用停点（BGJOB_TEST_HOLD）停在窗口里，放行由用例决定。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { type Hold, Jobs } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, type Running, sandbox, until } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-core-windows");
Object.assign(box.env, { PI_SESSION_ID: "owner-A" });
beforeAll(() => box.build(BGJOB), BUILD_MS);

const jobsOf = (name: string): Jobs => new Jobs(box, { root: box.path(name) });

/** 派一个带验收的任务，停在提交点之后，再叫它停：tmux 会话已经没了，执行体还活着、还没写结果。 */
async function stoppedLate(jobs: Jobs, job: string, ...flags: string[]): Promise<{ hold: Hold; stop: Running }> {
	const hold = jobs.hold(job, "commit");
	await jobs.with({ env: hold.env }).dispatch("--check", "true", ...flags, job, "echo done");
	await hold.reached();
	const stop = jobs.start("stop", job);
	await jobs.becomes(job, "finishing");
	return { hold, stop };
}
/** 任务按自己的结果写完了：停止没有改写它，账本只有一行。 */
function expectIntact(jobs: Jobs, job: string, label: string): void {
	const { ended_by, rc, verdict, state } = jobs.row(job);
	expect({ rc: jobs.read(job, "rc"), verdict: jobs.read(job, "verdict"), state: jobs.state(job), lost: jobs.has(job, "lost"), ledger: { ended_by, rc, verdict, state } }, label)
		.toEqual({ rc: "0", verdict: "pass", state: "done rc=0", lost: false, ledger: { ended_by: "exit", rc: 0, verdict: "pass", state: "done rc=0" } });
}

test("T8 提交点之后到达的 stop 不改写结果", async () => {
	const jobs = jobsOf("t8"), { hold, stop } = await stoppedLate(jobs, "t8");
	hold.release();
	expect(await stop.done, "T8 stop 提示已自行结束").toMatchObject({ rc: 0, out: "bgjob t8 在停止信号生效前已自行结束：rc=0 verdict=pass（结果有效；完成通知照常发出）\n" });
	expectIntact(jobs, "t8", "T8 stop 落在提交点后：rc=0、verdict=pass、state=done；T8 账本只一行且 ended_by=exit");
});

test("T8b 验收还在跑时 stop：是真停", async () => {
	const jobs = jobsOf("t8b"), checking = box.path("t8b.checking");
	await jobs.dispatch("--check", `touch ${checking}; sleep 600`, "t8b", "true");
	await until("验收跑起来", () => box.exists(checking));
	expect(await jobs.run("stop", "t8b")).toMatchObject({ rc: 0, out: "bgjob t8b 已停止：rc=129（stopped sig=HUP）\n" });
	const { ended_by, verdict } = jobs.row("t8b");
	expect({ verdict: jobs.read("t8b", "verdict"), state: jobs.state("t8b"), ledger: { ended_by, verdict } }, "T8b 验收中被停仍记 owner-stop")
		.toEqual({ verdict: "skipped stopped", state: "stopped sig=HUP", ledger: { ended_by: "owner-stop", verdict: "skipped stopped" } });
});

test("T13 收尾中：ls 显示 finishing，gc 不标 lost", async () => {
	const jobs = jobsOf("t13g"), { hold, stop } = await stoppedLate(jobs, "t13gc");
	expect(await jobs.ls(), "T13 提交点后被 stop：ls 显示 finishing（旧版 lost?）").toEqual({ t13gc: { status: "finishing", rc: "-", verdict: "-" } });
	// 同一次 gc 里放一个真丢了的任务作对照
	box.write("t13g/t13dead/state", "2026-11-28T18:00:00+0800 running\n");
	expect(await jobs.run("gc"), "T13 gc 不标 lost").toMatchObject({ rc: 0, out: expect.stringMatching(/^lost {3}t13dead\nbgjob gc: 标 lost 1 个，删除目录 0 个，/) });
	hold.release();
	await stop.done;
	expectIntact(jobs, "t13gc", "T13 gc 不标 lost、账本只一行");
});

test("T13 收尾中 --attach：等旧执行体写完再交结果，不重跑", async () => {
	const jobs = jobsOf("t13a"), watched = box.write("t13a.watch/f", "x").replace(/\/f$/, "");
	const { hold, stop } = await stoppedLate(jobs, "t13attach", "--watch", watched);
	expect(await jobs.status("t13attach")).toBe("finishing");
	// 记下 --attach 什么时候问过会话：问到“没了”之后它才开始等
	const asked = box.path("t13a.asked"), shim = box.write("t13a.tmux", `#!/usr/bin/env bash\ntmux "$@"; r=$?\necho "$r" >>${asked}; exit $r\n`, 0o755);
	let returned = false;
	const attach = jobs.with({ env: { BGJOB_TEST_TMUX: shim } }).run("--attach", "--check", "true", "--watch", watched, "t13attach", "echo done").finally(() => { returned = true; });
	await until("--attach 问过会话在不在", () => box.exists(asked) && box.read(asked).includes("\n"));
	expect(box.read(asked)).toBe("1\n");
	await Bun.sleep(300); // 不等的实现几毫秒就会返回；等的实现放行前永远不会返回
	expect(returned, "放行前一直在等").toBe(false);
	hold.release();
	expect(await attach, "T13 --attach 等到的是结果：exit 0、报已完成").toMatchObject({ rc: 0, out: expect.stringContaining("bgjob t13attach 已完成，未重跑：rc=0 verdict=pass") });
	await stop.done;
	expect(jobs.has("t13attach", "log.prev"), "T13 --attach 等旧执行体写完、不重跑").toBe(false);
	expectIntact(jobs, "t13attach", "T13 --attach 等旧执行体写完、不重跑");
});

test("T13 收尾拖过宽限：--attach 交还调用方，仍不重跑", async () => {
	const jobs = jobsOf("t13s"), { hold, stop } = await stoppedLate(jobs, "t13stuck");
	const label = "T13 收尾拖过宽限：--attach exit 1、说明仍在收尾、不重跑", pid = jobs.read("t13stuck", "pid");
	const r = await jobs.with({ env: { BGJOB_FINISH_GRACE: "1" } }).run("--attach", "--check", "true", "t13stuck", "echo done");
	expect(r, label).toMatchObject({ rc: 1, stdout: "", out: expect.stringContaining(`t13stuck 的旧执行体（pid ${pid}）仍在收尾、1s 内未写 rc，未重跑`) });
	expect([jobs.has("t13stuck", "log.prev"), jobs.read("t13stuck", "pid"), await jobs.status("t13stuck")], label).toEqual([false, pid, "finishing"]);
	hold.release();
	await stop.done;
	expectIntact(jobs, "t13stuck", "T13 收尾拖过宽限：旧执行体照常写完，账本只一行");
});

test("T13 gc 查完 rc、问会话时任务写完 rc 退出：不标 lost", async () => {
	const label = "T13 接缝：_status 期间写完 rc 退出，gc 不标 lost、账本只一行";
	// 两个一样的任务，差别只在问会话的那一刻 rc 有没有写下
	const gc = async (name: string, meanwhile: string) => {
		const jobs = jobsOf(name), job = `${name}/r1`;
		box.write(`${job}/meta.json`, JSON.stringify({ name: "r1", dir: jobs.path("r1"), cwd: box.dir, start: "2026-11-28T18:00:00+0800" }));
		box.write(`${job}/state`, "2026-11-28T18:00:00+0800 done rc=0\n");
		box.write(`${job}/tmux_socket`, box.env.BGJOB_TMUX_L ?? "");
		box.write(`${job}/pid`, "999999\n");
		box.write(`${name}/ledger.jsonl`, '{"name":"r1","rc":0,"state":"done rc=0"}\n');
		const shim = box.write(`${name}.tmux`, `#!/usr/bin/env bash\n${meanwhile}\nexit 1\n`, 0o755);
		expect(await jobs.with({ env: { BGJOB_TEST_TMUX: shim } }).run("gc")).toMatchObject({ rc: 0 });
		return { rc: jobs.read("r1", "rc"), lost: jobs.has("r1", "lost"), states: jobs.rows("r1").map((row) => row.state) };
	};
	expect(await gc("t13r", `echo 0 >${box.path("t13r/r1/rc")}`), label).toEqual({ rc: "0", lost: false, states: ["done rc=0"] });
	expect(await gc("t13l", ":"), "对照：没写 rc 的标 lost").toEqual({ rc: undefined, lost: true, states: ["done rc=0", "lost"] });
});

test("T-start 正在启动的任务：状态是 starting，并发 gc 不标 lost", async () => {
	const jobs = jobsOf("ts"), hold = jobs.hold("tstart", "dispatch");
	const dispatching = jobs.with({ env: hold.env }).start("tstart", "sleep 600");
	await hold.reached();
	expect(await jobs.status("tstart"), "T-start 启动窗口内 status=starting").toBe("starting");
	box.write("ts/tdead/state", "2026-11-28T18:00:00+0800 running\n");
	expect(await jobs.run("gc", "--days", "9999"), "T-start 并发 gc 不标 lost").toMatchObject({ rc: 0, out: expect.stringMatching(/^lost {3}tdead\nbgjob gc: 标 lost 1 个，/) });
	expect([jobs.has("tstart", "lost"), jobs.rows("tstart")], "T-start 并发 gc 不标 lost").toEqual([false, []]);
	hold.release();
	expect(await dispatching.done).toMatchObject({ rc: 0 });
	expect([await jobs.status("tstart"), jobs.has("tstart", "starting")], "T-start 启动完成后 running 且 starting 标记已清").toEqual(["running", false]);
});
