// 共存：两个 bgjob 同时读写同一个任务根。
// A 是 BGJOB_TEST_BIN（缺省 bin/bgjob-rs），B 是 BGJOB_TEST_BIN_B（缺省同上）。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { openSync, statSync, utimesSync, writeSync } from "node:fs";
import { Jobs } from "./lib/jobs.ts";
import { BUILD_MS, type Done, REPO, sandbox, until } from "./lib/sandbox.ts";
import { processesOf } from "./lib/sweep.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-coexist");
Object.assign(box.env, { BGJOB_NO_GIT_TRACE: "1", PI_SESSION_ID: "owner-A" });
const BIN_A = process.env.BGJOB_TEST_BIN || `${REPO}/bin/bgjob-rs`, BIN_B = process.env.BGJOB_TEST_BIN_B || `${REPO}/bin/bgjob-rs`;
beforeAll(() => box.build(BIN_A, BIN_B), BUILD_MS);

/** 每条用例一个任务根，两边都用它。tmux server 是共用的，任务名不要重。 */
function pair(scene: string): [a: Jobs, b: Jobs] {
	const a = new Jobs(box, { root: box.path(scene), bin: BIN_A });
	return [a, a.with({ bin: BIN_B })];
}
const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);
/** 给 n 个命令用的闸：放了 wait 的停住，open 之后一起走。等在管道上，不反复起 sleep：几十个一起轮询会把机器拖慢。 */
function gate(name: string, n: number): { wait: string; open: () => void } {
	const pipe = box.path(name);
	execFileSync("mkfifo", [pipe]);
	const fd = openSync(pipe, "r+"); // 一直开着：晚来的也读得到自己那一行
	return { wait: `read -r _ <${pipe}`, open: () => { writeSync(fd, "\n".repeat(n)); } };
}
/** 这个任务有几个执行体在跑：命令行是 `<bgjob> run <任务目录>/run.sh`，起它的 shell 与 tmux 不算。 */
function executors(jobs: Jobs, job: string): number {
	const tail = ` run ${jobs.path(job, "run.sh")}`, found = processesOf(tail).filter((p) => p.command.endsWith(tail) && !p.command.startsWith("tmux "));
	return found.filter((p) => !found.some((parent) => parent.pid === p.ppid)).length;
}

test("K1 两边各 20 个任务同一时刻结束：账本每个任务恰一行，没有交错的坏行", async () => {
	const [a, b] = pair("k1"), go = gate("k1.go", 40), pad = "x".repeat(12_000);
	const names = range(20).flatMap((i) => [`k1A${i}`, `k1B${i}`]);
	await Promise.all(names.map((n, i) => (i % 2 ? b : a).dispatch(n, `${go.wait}; echo ${n}${i % 4 < 2 ? ` # ${pad}` : ""}`)));
	await Promise.all(names.map((n) => a.running(n)));
	go.open();
	await Promise.all(names.map((n) => a.done(n)));
	// ledger() 遇到坏行、没写完的行就抛
	const rows = a.ledger(), label = "K1 两个实现各 20 个任务同一时刻结束：账本恰 40 行、没有坏行（含 >8KB 的行）";
	expect(rows.length, label).toBe(40);
	expect(rows.map((row) => `${row.name} ${row.rc}`).sort(), "K1 每个任务恰一行、rc=0").toEqual(names.map((n) => `${n} 0`).sort());
	expect(names.filter((n) => a.read(n, "rc") !== "0"), "K1 每个任务恰一行、rc=0").toEqual([]);
	expect(rows.filter((row) => JSON.stringify(row).length > 8192).length, "K1 长行确实 >8KB（不然测不到分段写）").toBe(20);
});

test("K2 两边同时派同一个名字：只有一边派成，会话、执行体、账本都只有一份", async () => {
	const [a, b] = pair("k2"), go = gate("k2.go", 6);
	// 两边都停在“派发文件写好、tmux 还没起”，再一起放行，抢的就是会话名。先起的会话被后来者删掉目录是已知窗口（coexist.md W1），这里不测
	const round = async (name: string, bothPastGate: boolean) => {
		const sides = [["A", a], ["B", b]] as const, holds = sides.map(([side]) => a.hold(`${name}${side}`, "dispatch")), ended = new Set<string>(), runs: Promise<Done>[] = [];
		for (const [i, [side, jobs]] of sides.entries()) {
			runs.push(jobs.with({ env: holds[i]?.env ?? {} }).run(name, `echo by${side}; ${go.wait}`).finally(() => ended.add(side)));
			if (bothPastGate && side === "A") {
				await holds[i]?.reached();
				utimesSync(a.path(name, "starting"), 0, 0); // 让 B 的闸门以为这一路早死了
			}
		}
		await until(`${name} 两边都停住或已被拒`, () => sides.every(([side]) => ended.has(side) || box.exists(`${a.root}.hold-${name}${side}/dispatch.held`)));
		const reached = 2 - ended.size;
		for (const hold of holds) hold.release();
		const results = await Promise.all(runs);
		await a.running(name);
		return { name, reached, ok: results.filter((r) => r.rc === 0).length, refused: results.filter((r) => r.rc === 1 && r.stdout === "").length, session: a.session(name), executors: executors(a, name) };
	};
	const names = range(6).map((i) => `k2dup${i}`);
	const rounds = await Promise.all(names.map((name, i) => round(name, i >= 4)));
	const label = "K2 同名同时派发 6 轮：每轮恰一个 exit 0，同名会话与执行体至多一个";
	expect(rounds.map(({ reached: _, ...r }) => r), label).toEqual(names.map((name) => ({ name, ok: 1, refused: 1, session: true, executors: 1 })));
	expect(rounds.slice(4).map((r) => r.reached), "后两轮两边都过了闸门，靠 tmux 会话名分出胜负").toEqual([2, 2]);
	go.open();
	await Promise.all(names.map((name) => a.done(name)));
	await until("执行体都退了", () => names.every((name) => !a.session(name)));
	expect(a.ledger().map((row) => row.name).sort(), "K2 每个名字账本恰一行，账本仍没有坏行").toEqual(names);
});

test("K2 对方在跑：同名重派被拒，--attach 同命令接管、不同命令 exit 3", async () => {
	const [a, b] = pair("k2b"), label = "K2 对方在跑：同名重派 exit 1；--attach 同命令接管（exit 0）；不同命令 exit 3；执行体始终一个";
	await a.dispatch("k2busy", "sleep 600");
	await a.running("k2busy");
	const now = () => ({ executors: executors(a, "k2busy"), cmd: a.read("k2busy", "cmd.sh"), pid: a.read("k2busy", "pid") }), before = now();
	expect(before, label).toMatchObject({ executors: 1, cmd: "sleep 600" });
	expect(await b.run("k2busy", "echo other"), label).toMatchObject({ rc: 1, out: expect.stringContaining("job-k2busy 仍在运行") });
	expect(await b.run("--attach", "k2busy", "sleep 600"), label).toMatchObject({ rc: 0, out: expect.stringContaining("已接管未重跑") });
	expect(await b.run("--attach", "k2busy", "sleep 601"), label).toMatchObject({ rc: 3 });
	expect(now(), label).toEqual(before);
});

test("K3 一边连着 gc、一边在跑：启动中、在跑、收尾中的都不标 lost，真丢了的才标", async () => {
	const [a, b] = pair("k3"), running = range(6).map((i) => `k3run${i}`), live = [...running, "k3start", "k3fin"];
	const starting = a.hold("start", "dispatch"), finishing = a.hold("fin", "commit");
	const dispatching = a.with({ env: starting.env }).start("k3start", "sleep 600");
	await Promise.all([...running, "k3crash"].map((n) => a.dispatch(n, "sleep 600")).concat(a.with({ env: finishing.env }).dispatch("--check", "true", "k3fin", "true")));
	await Promise.all([...running.map((n) => a.running(n)), a.crash("k3crash"), starting.reached(), finishing.reached()]);
	const stop = a.start("stop", "k3fin");
	await a.becomes("k3fin", "finishing");

	for (const r of await Promise.all(range(5).map(() => b.run("gc")))) expect(r).toMatchObject({ rc: 0 });
	expect((await a.run("status", ...live)).stdout, "K3 B 连续 gc 5 次期间：在跑 / 启动中 / 收尾中的一个都没被标 lost，状态不变")
		.toBe([...running.map((n) => `${n}\trunning\n`), "k3start\tstarting\n", "k3fin\tfinishing\n"].join(""));
	expect(live.filter((n) => a.has(n, "lost")), "K3 B 连续 gc 5 次期间：一个都没被标 lost").toEqual([]);
	// 到这时账本里只有 gc 补记的行。并发的 gc 可能重复补记（coexist.md W2），所以只看是谁的
	const booked = a.ledger().map(({ name, gc, state }) => ({ name, gc, state }));
	expect(booked.filter((row) => row.name !== "k3crash"), "K3 账本里它们没有 gc 补记行").toEqual([]);
	expect({ lost: a.has("k3crash", "lost"), booked: booked[0] }, "K3 kill -9 的任务被标 lost、补记账本（并发 gc 可能重复补记：coexist.md W2，只断言至少一行）").toEqual({ lost: true, booked: { name: "k3crash", gc: true, state: "lost" } });

	starting.release();
	finishing.release();
	expect(await dispatching.done).toMatchObject({ rc: 0 });
	await stop.done;
	const label = "K3 放行后：启动中的起来了（running）、收尾中的自己写完 rc 与账本一行";
	expect({ start: await a.status("k3start"), fin: await a.status("k3fin"), rc: a.read("k3fin", "rc"), lost: a.has("k3fin", "lost") }, label).toEqual({ start: "running", fin: "done", rc: "0", lost: false });
	expect(a.row("k3fin"), label).toMatchObject({ rc: 0, verdict: "pass", ended_by: "exit" });
});

test("K4 A 派的任务由 B 看、由 B 停，两边读到的一样", async () => {
	const [a, b] = pair("k4");
	await Promise.all(["k4a", "k4b", "k4c"].map((n) => a.dispatch(n, "sleep 600")));
	await Promise.all(["k4a", "k4b", "k4c"].map((n) => a.running(n)));
	const byOwner = "K4 A 派的任务：B 判 running；B 以发起会话停 → 两边都读 stopped、stopped 标记在、账本 owner-stop";
	expect(await b.status("k4a"), byOwner).toBe("running");
	expect(await b.run("stop", "k4a"), byOwner).toMatchObject({ rc: 0 });
	expect({ a: await a.status("k4a"), b: await b.status("k4a"), marked: a.has("k4a", "stopped"), by: a.row("k4a").ended_by }, byOwner).toEqual({ a: "stopped", b: "stopped", marked: true, by: "owner-stop" });

	const byOther = "K4 别的会话经 B 停 A 的任务 → killed、没有 stopped 标记";
	expect(await b.with({ env: { PI_SESSION_ID: "owner-B" } }).run("stop", "k4b"), byOther).toMatchObject({ rc: 0 });
	expect({ a: await a.status("k4b"), b: await b.status("k4b"), marked: a.has("k4b", "stopped"), by: a.row("k4b").ended_by }, byOther).toEqual({ a: "killed", b: "killed", marked: false, by: "signal" });

	const list = await a.ls(), same = "K4 A、B 的 bgjob ls 状态列逐行一致";
	expect(Object.entries(list).map(([name, row]) => `${name} ${row.status}`), same).toEqual(["k4a stopped", "k4b killed", "k4c running"]);
	expect(await b.ls(), same).toEqual(list);
});

test("K5 A 在重验：B 同名重派被拒，B 重验同一个任务是 busy", async () => {
	const [a, b] = pair("k5"), slow = box.path("k5.slow"), inside = box.path("k5.in"), go = box.path("k5.go");
	const check = `if [ -f ${slow} ]; then touch ${inside}; until [ -e ${go} ]; do sleep 0.05; done; fi`;
	await a.finish("--check", check, "k5", "true");
	const inode = statSync(a.path("k5")).ino, label = "K5 A 重验中：B 同名重派被拒（提示含 recheck），B 重验同一任务 → busy；A 的重验照常 ok";
	box.write(slow, "");
	const rechecking = a.start("recheck", "k5");
	await until("A 的重验跑进验收", () => box.exists(inside));
	expect(await b.run("--check", check, "k5", "true"), label).toMatchObject({ rc: 1, stdout: "", out: expect.stringContaining("k5 正在被 bgjob recheck 重验，未重派") });
	expect(await b.run("recheck", "k5"), label).toMatchObject({ rc: 1, out: expect.stringMatching(/^busy +k5 /) });
	box.write(go, "");
	expect(await rechecking.done, label).toMatchObject({ rc: 0, out: expect.stringMatching(/^ok +k5 /) });
	expect([a.rechecked("k5"), statSync(a.path("k5")).ino], label).toEqual(["ok", inode]);
});
