// bgjob recheck：已结束、verdict=pass 的任务把验收原样再跑一遍。查什么算过、结果写在哪、ls 与 stale 怎么跟着变，以及带验收的 pi-worker 任务只重验不调模型。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { Jobs } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, PI_WORKER, sandbox, until, word } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-core-recheck");
Object.assign(box.env, { PI_SESSION_ID: "owner-A", PI_WORKER_NO_NOTE: "1", PI_WORKER_NO_GATE: "1" });
const jobs = new Jobs(box);
beforeAll(() => box.build(BGJOB, PI_WORKER), BUILD_MS);

/** recheck 的退出码与每个任务一行的 “词 任务名”。 */
async function recheck(...args: string[]): Promise<{ rc: number | string; lines: string[]; out: string }> {
	const r = await jobs.run("recheck", ...args);
	return { rc: r.rc, lines: [...r.stdout.matchAll(/^(\w+) +(\S+)  （/gm)].map((m) => `${m[1]} ${m[2]}`), out: r.out };
}
const listed = async (job: string) => (await jobs.ls())[job]?.verdict;

test("T19 重验：过、没过、恢复、判不了，ls 与 stale 跟着变", async () => {
	const flag = box.write("t19.flag", ""), code = box.write("t19.code", "0\n"), dir = box.path("t19w");
	box.write("t19w/keep", "");
	await Promise.all([
		jobs.finish("--check", `test -f ${flag}`, "--watch", dir, "r19a", "true"),
		jobs.finish("--check", `exit $(cat ${code})`, "r19b", "true"),
		jobs.finish("--check", "exit 1", "r19c", "true"),
	]);
	const all = "T19 全部通过：exit 0、每个 pass 任务一行 ok，fail 的不重验；写 recheck 与 recheck.log";
	expect(await recheck("r19"), all).toMatchObject({ rc: 0, lines: ["ok r19a", "ok r19b"] });
	expect(["r19a", "r19b", "r19c"].map((n) => [jobs.rechecked(n), jobs.has(n, "recheck.log")]), all).toEqual([["ok", true], ["ok", true], [undefined, false]]);

	rmSync(flag);
	const outside = "T19 外部变了（目录没变）：fail、exit 1；ls 显示 pass·recheck-fail，stale 拦下并写明 recheck 失败";
	expect(await recheck("r19a"), outside).toMatchObject({ rc: 1, lines: ["fail r19a"] });
	expect(await listed("r19a"), outside).toBe("pass·recheck-fail");
	expect(await jobs.run("stale", "r19a"), outside).toMatchObject({ rc: 1, out: expect.stringMatching(/^stale +r19a .*recheck 失败/) });
	expect(jobs.read("r19a", "recheck"), "T19 recheck 文件：<时间> fail <附注>，只留一行").toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d{4} fail 验收 exit=1$/);

	box.write(flag, "");
	box.write("t19w/new", "x\n"); // 目录也变了：重验通过后应按现在的样子算
	const back = "T19 恢复后 recheck ok：exit 0、stale 放行（watch.fp 按现在的目录重算）、ls 不再显示 recheck";
	expect(await listed("r19a"), "前提：目录变了也看得出来").toBe("pass·stale·recheck-fail");
	expect(await recheck("r19a"), back).toMatchObject({ rc: 0, lines: ["ok r19a"] });
	expect([await jobs.run("stale", "r19a"), await listed("r19a")], back).toMatchObject([{ rc: 0 }, "pass"]);

	box.write(code, "77\n");
	const unknown = "T19 判不了：unknown、exit 1、ls 显示 pass·recheck-unknown，stale 拦下";
	expect(await recheck("r19b"), unknown).toMatchObject({ rc: 1, lines: ["unknown r19b"] });
	expect([await listed("r19b"), await jobs.run("stale", "r19b")], unknown).toMatchObject(["pass·recheck-unknown", { rc: 1 }]);

	expect(await recheck("r19c"), "T19 G20 前缀只含非 pass 任务（r19c）：recheck exit 1").toMatchObject({ rc: 1, lines: [], out: expect.stringContaining("前缀 r19c 下没有已结束且 verdict=pass 的任务，没有要重验的") });
});

test("T19 G20 一个任务都没匹配上：给了前缀不算通过，没给前缀照常 exit 0", async () => {
	const label = "T19 G20 前缀 0 匹配：recheck/stale 都说明并 exit 1";
	expect(await jobs.run("recheck", "nosuch"), label).toMatchObject({ rc: 1, out: expect.stringContaining("没有要重验") });
	expect(await jobs.run("stale", "nosuch"), label).toMatchObject({ rc: 1, out: expect.stringContaining("没有任何任务") });
	mkdirSync(box.path("empty"));
	for (const root of ["missing", "empty"]) {
		const none = new Jobs(box, { root: box.path(root) });
		expect([(await none.run("stale")).rc, (await none.run("recheck")).rc], `T19 G20 无前缀全量扫描、无任务：stale/recheck 仍 exit 0（${root}）`).toEqual([0, 0]);
	}
	expect(await jobs.run("recheck", "--timeout", "x", "r19"), "T19 --timeout 校验").toMatchObject({ rc: 2, out: "bgjob recheck: --timeout 要正整数秒\n" });
});

test("T19 超时算 fail；同一任务并发重验，后来的直接 busy", async () => {
	const slow = box.path("slow"), started = box.path("slow.started"), go = box.path("slow.go");
	await jobs.finish("--check", `if [ -f ${slow} ]; then touch ${started}; until [ -e ${go} ]; do sleep 0.05; done; fi`, "r20", "true");
	box.write(slow, "");
	expect(await recheck("--timeout", "1", "r20"), "T19 超时算 fail").toMatchObject({ rc: 1, lines: ["fail r20"], out: expect.stringContaining("验收超时（1s）") });

	rmSync(started, { force: true });
	const first = recheck("r20");
	await until("第一个重验跑进验收", () => box.exists(started));
	const label = "T19 同一任务并发 recheck：第二个直接 busy（exit 1），第一个照常 ok、recheck 文件归第一个";
	expect(await recheck("r20"), label).toMatchObject({ rc: 1, lines: ["busy r20"] });
	expect(jobs.rechecked("r20"), "busy 的没去写结果").toBe("fail");
	box.write(go, "");
	expect(await first, label).toMatchObject({ rc: 0, lines: ["ok r20"] });
	expect(jobs.rechecked("r20"), label).toBe("ok");
});

test("T19 验收原样重跑：钉住的文件没变、在派发时的目录、用调用方的环境", async () => {
	const ran = box.path("pin.ran"), pinned = box.write("pin.sh", `touch ${ran}\n`), cwd = box.path("cwd19");
	mkdirSync(cwd);
	await Promise.all([
		jobs.finish("--check", `bash ${pinned}`, "--pin", pinned, "r21", "true"),
		jobs.with({ cwd }).finish("--check", 'echo "$PWD ${R19_ENV:-没设}"; test "${R19_ENV:-}" != bad', "r22", "true"),
	]);
	expect(box.exists(ran)).toBe(true);
	rmSync(ran);
	box.write(pinned, `touch ${ran} # 改过\n`);
	expect(await recheck("r21"), "T19 pin 不符：fail check-changed，验收没跑").toMatchObject({ rc: 1, lines: ["fail r21"], out: expect.stringContaining(`check-changed：验收文件在派发后被改：${pinned}`) });
	expect(box.exists(ran), "T19 pin 不符：fail check-changed，验收没跑").toBe(false);

	const label = "T19 在派发时的 cwd 下、用 recheck 调用方的环境跑";
	expect([await jobs.with({ env: { R19_ENV: "bad" } }).run("recheck", "r22"), jobs.read("r22", "recheck.log")], label).toMatchObject([{ rc: 1 }, `${cwd} bad`]);
	expect([await jobs.run("recheck", "r22"), jobs.read("r22", "recheck.log")], label).toMatchObject([{ rc: 0 }, `${cwd} 没设`]);
});

test("T19 自报 pass 的普通命令没有可单独重跑的验收：unknown，命令不重跑", async () => {
	const runs = box.path("r23.runs"), label = "T19 --self-verdict 的普通命令：不重跑（unknown），命令只跑过一次";
	await jobs.finish("--self-verdict", "r23", `echo x >>${runs}; echo pass >"$BGJOB_VERDICT_FILE"`);
	expect(await recheck("r23"), label).toMatchObject({ rc: 1, lines: ["unknown r23"] });
	expect([jobs.read("r23", "verdict"), box.read(runs)], label).toEqual(["pass", "x\n"]);
});

test("T19 带验收的 pi-worker 任务：重验只跑验收，不调模型、不补产物；run_dir 被占是 busy", async () => {
	const work = box.path("pw/work"), run = box.path("pw/run"), calls = box.path("pw/calls");
	mkdirSync(work, { recursive: true });
	const spec = box.write("pw/spec.md", "契约\n");
	// 假会话：每次被调记一笔，并做出产物
	const worker = box.write("pw/worker", `#!/usr/bin/env bash
echo x >>${calls}
[ "\${1:-}" = resume ] && shift
while :; do case \${1:-} in --*) shift 2;; *) break;; esac; done
mkdir -p "$1/session"; : >"$1/session/s.jsonl"; touch made
`, 0o755);
	const pw = jobs.with({ cwd: work, env: { PI_WORKER_SESSION_CMD: worker } });
	await pw.finish("--strict", "r24", `${word(PI_WORKER)} --check 'test -f made' ${run} ${spec}`);
	const verify = async () => ({ ...(await recheck("r24")), calls: box.read(calls), made: box.exists("pw/work/made") });

	const ok = "T19 pi-worker 任务 recheck ok，没调模型，recheck.log 里是只重验的输出";
	expect([jobs.read("r24", "verdict"), box.read(calls)], ok).toEqual(["pass", "x\n"]);
	expect(await verify(), ok).toMatchObject({ rc: 0, lines: ["ok r24"], calls: "x\n", made: true });
	expect(jobs.read("r24", "recheck.log"), ok).toContain("只重验");
	rmSync(`${work}/made`);
	expect(await verify(), "T19 pi-worker 任务产物没了：fail，没调模型、没补回").toMatchObject({ rc: 1, lines: ["fail r24"], calls: "x\n", made: false });

	// 占住 run_dir 的锁，直到放行
	const locked = box.path("pw/locked"), go = box.path("pw/go");
	const holder = box.start(["/usr/bin/python3", "-c", `import fcntl, os, time
f = open(${JSON.stringify(`${run}/.chain.lock`)}, "a"); fcntl.flock(f, fcntl.LOCK_EX); open(${JSON.stringify(locked)}, "w")
while not os.path.exists(${JSON.stringify(go)}): time.sleep(0.05)`]);
	await until("锁占住了", () => box.exists(locked));
	const busy = "T19 pi-worker 的 run_dir 被占（75）→ busy，ls 显示 pass·recheck-busy";
	expect(await verify(), busy).toMatchObject({ rc: 1, lines: ["busy r24"], calls: "x\n" });
	expect(await listed("r24"), busy).toBe("pass·recheck-busy");
	box.write(go, "");
	expect(await holder.done).toMatchObject({ rc: 0 });
});
