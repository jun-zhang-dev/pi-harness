// bgjob 任务跑在自己的 tmux server 上：别处的裸 kill-server 杀不到它；没有 tmux_socket 的旧任务仍在默认 server 上看和停。
// TMUX_TMPDIR 指到沙箱里，所以这里的“默认 server”也是私有的。套接字路径最长 103 字节，文件名和下面的 socket 名都不能再长。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Jobs } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, sandbox, until } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-core-tmux");
Object.assign(box.env, { PI_SESSION_ID: "owner-A", TMUX_TMPDIR: box.dir, BGJOB_TMUX_L: "jobs" });
const jobs = new Jobs(box);
beforeAll(() => box.build(BGJOB), BUILD_MS);

/** 在沙箱的默认 server 上跑一条 tmux 命令，返回成没成。 */
const onDefault = async (...args: string[]): Promise<boolean> => (await box.run(["tmux", ...args])).rc === 0;

test("T1 新任务在独立 server 上；同名再派被拒", async () => {
	const out = await jobs.dispatch("t1", "sleep 600");
	expect(out, "T1 输出给出 -L attach 与 stop 提示").toContain("tmux -L jobs attach -t job-t1");
	expect(out, "T1 输出给出 -L attach 与 stop 提示").toContain("bgjob stop t1");
	expect(jobs.read("t1", "tmux_socket"), "T1 写 tmux_socket").toBe("jobs");
	expect(jobs.session("t1"), "T1 会话在独立 server 上").toBe(true);
	expect(await onDefault("has-session", "-t", "=job-t1"), "T1 会话在独立 server 上").toBe(false);
	expect(await jobs.ls(), "T1 bgjob ls 显示 running").toEqual({ t1: { status: "running", rc: "-", verdict: "-" } });

	await jobs.running("t1");
	const pid = jobs.read("t1", "pid");
	expect(await jobs.run("t1", "sleep 1"), "T1 同名重复启动被拒").toMatchObject({ rc: 1, out: expect.stringContaining("job-t1 仍在运行") });
	expect({ cmd: jobs.read("t1", "cmd.sh"), pid: jobs.read("t1", "pid"), session: jobs.session("t1") }, "T1 被拒时原任务没动").toEqual({ cmd: "sleep 600", pid, session: true });
});

test("T2 在默认 server 的 pane 里派任务，再执行裸 kill-server：只杀那个 server", async () => {
	const at = (name: string) => box.path(`t2-${name}`);
	// 只有确实在沙箱的 server 里才执行裸 kill-server，免得哪天环境没隔离好，杀到人的会话
	const pane = box.write("t2.sh", `"${BGJOB}" t2 'sleep 600' >${at("out")} 2>&1
echo "$TMUX" >${at("tmux")}; touch ${at("dispatched")}
until [ -e ${at("go")} ]; do sleep 0.05; done
case $TMUX in ${box.dir}/*) tmux kill-server;; esac
sleep 600
`);
	expect(await box.run(["tmux", "new-session", "-d", "-s", "outer", `bash ${pane}`])).toMatchObject({ rc: 0 });
	await until("pane 里派完任务", () => box.exists(at("dispatched")));
	expect(box.read(at("tmux")), "派发时 TMUX 指着沙箱的默认 server").toStartWith(`${box.dir}/tmux-${process.getuid?.()}/default,`);
	await jobs.running("t2");
	expect(await onDefault("has-session", "-t", "=outer")).toBe(true);
	box.write(at("go"), "");
	await until("T2 canary server 已被它自己的 kill-server 杀掉", async () => !(await onDefault("list-sessions")));
	expect({ session: jobs.session("t2"), rc: jobs.has("t2", "rc"), status: await jobs.status("t2") }, "T2 任务仍在跑").toEqual({ session: true, rc: false, status: "running" });
});

test("T7 没有 tmux_socket 的旧任务在默认 server 上，照样看得到、停得掉", async () => {
	// 旧执行体的样子：收到 HUP 写下 state 与 rc
	const legacy = box.write("jobs/legacy/run.sh", `d=${jobs.path("legacy")}
trap 'echo "2026-11-01T00:00:00+0800 stopped sig=HUP" >$d/state; echo 129 >$d/rc; exit' HUP
echo "2026-11-01T00:00:00+0800 running" >$d/state
while :; do sleep 0.05; done
`);
	box.write("jobs/legacy/cmd.sh", "sleep 30\n");
	box.write("jobs/legacy/owner", "owner-A\n");
	expect(await onDefault("new-session", "-d", "-s", "job-legacy", `bash ${legacy}`)).toBe(true);
	await jobs.running("legacy");
	// 调用方自己在别的 tmux server 里：找旧任务不能跟着 TMUX 走
	await jobs.dispatch("t7", "sleep 600");
	const inside = jobs.with({ env: { TMUX: `${box.dir}/tmux-${process.getuid?.()}/jobs,1,0` } });
	expect((await inside.ls()).legacy, "T7 旧任务 ls=running").toEqual({ status: "running", rc: "-", verdict: "-" });
	expect(await inside.run("stop", "legacy"), "T7 旧任务 stop").toMatchObject({ rc: 0, out: expect.stringContaining("已停止：rc=129（stopped sig=HUP）") });
	expect(await onDefault("has-session", "-t", "=job-legacy"), "T7 旧任务 stop 后默认 server 上会话已关").toBe(false);
	expect(jobs.session("t7"), "别的 server 上的任务没动").toBe(true);
});
