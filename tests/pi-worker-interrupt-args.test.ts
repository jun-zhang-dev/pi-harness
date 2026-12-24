// pi-worker 给 pi 拼参数：用户消息以 - 或 @ 开头也原样送到，不被当成选项或文件；
// 收到 TERM 后把模型的子孙全收掉，另起会话（setsid）、脱离进程组的也不例外。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { Chain } from "./lib/chain.ts";
import { installFakePi, piCalls } from "./lib/fake-pi.ts";
import { BUILD_MS, PI_WORKER, sandbox, until } from "./lib/sandbox.ts";
import { processesOf } from "./lib/sweep.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-interrupt-args");
// bgjob 里的任务由 bgjob 杀整棵树，pi-worker 看到这两个变量就不管；这里测的是它自己管的时候
delete box.env.AGENT_JOBS_DIR;
delete box.env.BGJOB_TMUX_L;
Object.assign(box.env, { PI_WORKER_NO_NOTE: "1", PI_WORKER_NO_GATE: "1" });
/** 一段 bash：起一个另立会话、不停往 $MARK 写字的子孙，等它写起来，记下“起会话的进程 自己 子孙”三个进程号，然后不走，收到 TERM 以 143 退。 */
const LINGER = `perl -MPOSIX -e 'POSIX::setsid() >= 0 or die; $| = 1; open F, ">>", $ARGV[0]; select F; $| = 1; while (1) { print "x"; select undef, undef, undef, 0.02 }' "$MARK" &
while [ ! -s "$MARK" ]; do sleep 0.02; done
trap 'exit 143' HUP INT TERM
echo "$PPID $$ $!" >"$MARK.up.tmp"; mv "$MARK.up.tmp" "$MARK.up"
while :; do sleep 0.05; done`;
installFakePi(box, `if [ -n "\${MARK:-}" ]; then ${LINGER}; fi`);
const prompt = box.write("prompt.md", "提示\n");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

test("args 用户消息原样送到 pi", async () => {
	const run = box.path("run"), env = { FAKE_PI_LOG: box.path("pi") };
	expect(await box.run([PI_WORKER, "--model", "x/y", run, prompt, "--", "- initial"], { env })).toMatchObject({ rc: 0 });
	expect(await box.run([PI_WORKER, "resume", run, "@literal-message"], { env })).toMatchObject({ rc: 0 });
	const [first, again, ...more] = piCalls(env.FAKE_PI_LOG).map(({ args }) => ({ tail: args.slice(-2), separators: args.filter((arg) => arg === "--").length }));
	expect(first, "args：新起时以 - 开头的消息经 -- 原样传给 pi，-- 恰一个").toEqual({ tail: ["--", "- initial"], separators: 1 });
	expect(again, "args：续问时以 @ 开头的消息前加空格、经 -- 传，-- 恰一个").toEqual({ tail: ["--", " @literal-message"], separators: 1 });
	expect(more).toEqual([]);
});

/** 等子孙写起来，确认它真的脱离了进程组，返回 pi-worker 的进程号。 */
async function lingering(mark: string): Promise<number> {
	const [worker = 0, session, child = 0] = (await until("会话的子孙写起来", () => box.exists(`${mark}.up`) && box.read(`${mark}.up`))).trim().split(" ").map(Number);
	const group = (pid: number | undefined) => spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
	expect({ child: group(child), apart: group(child) !== group(session) }, "前提：子孙另立了会话").toEqual({ child: String(child), apart: true });
	return worker;
}
/** 子孙不在了，文件也就不再变长。收不掉的会一直在。 */
async function swept(mark: string, label: string): Promise<void> {
	await until(label, () => processesOf(mark).length === 0, 30_000);
	const size = statSync(mark).size;
	expect(size, label).toBeGreaterThan(0);
	await Bun.sleep(100);
	expect(statSync(mark).size, label).toBe(size);
}

test("signal 一次会话模式收到 TERM", async () => {
	const mark = box.path("mark"), run = box.start([PI_WORKER, "--model", "x/y", box.path("slow"), prompt], { env: { MARK: mark } });
	process.kill(await lingering(mark), "SIGTERM");
	expect(await run.done, "signal：一次会话模式收 TERM → rc=143").toMatchObject({ rc: 143 });
	await swept(mark, "signal：pi 另行 setsid 的子孙也被收掉，不再写文件");
});

test("chain signal 带验收模式收到 TERM", async () => {
	const c = new Chain(box, "chain"), mark = c.path("mark"), run = c.start({ act: LINGER, check: "[ -f 01-all.done ]", env: { MARK: mark } });
	process.kill(await lingering(mark), "SIGTERM");
	expect(await run.done, "chain signal：带验收模式收 TERM → rc=143").toMatchObject({ rc: 143, calls: ["start 01-all"], state: "已中断：链进程中途退出（收到 SIGTERM）" });
	await swept(mark, "chain signal：worker 另行 setsid 的子孙也被收掉，不再写文件");
});
