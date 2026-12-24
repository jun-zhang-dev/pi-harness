// pi-worker 的单写者与 run_dir 复用（2026-11-11 状态机检查）：同一会话同时只有一个写者，
// 崩溃、停止、bgjob 重跑之后不多出会话、不白调模型。每条用例自己一个 run_dir；“还在跑”由假 pi 停在 FAKE_HOLD 上造出来，不靠睡。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync } from "node:fs";
import { installFakePi } from "./lib/fake-pi.ts";
import { BGJOB, BUILD_MS, PI_WORKER, sandbox, until, word } from "./lib/sandbox.ts";
import { killAll, processesOf } from "./lib/sweep.ts";

setDefaultTimeout(150_000);
type Env = Record<string, string>;
const box = sandbox("pi-worker-fsm");
installFakePi(box, `
# FAKE_ARGS=<文件>：记下参数，NUL 分隔
[ -z "\${FAKE_ARGS:-}" ] || printf '%s\\0' "\${args[@]}" >"$FAKE_ARGS"
# FAKE_BACKGROUND=<文件>：留一个后台进程。标准输入输出要断开（占着输出 pi-worker 会一直等它），从 pi-worker 继承来的其他 fd 照样带着
if [ -n "\${FAKE_BACKGROUND:-}" ]; then tail -f "$FAKE_BACKGROUND" </dev/null >/dev/null 2>&1 & fi
# FAKE_SLOW_TERM=1：收到 TERM 后还拖 1 秒再写一行才退
[ -z "\${FAKE_SLOW_TERM:-}" ] || trap 'sleep 1; log after-term; exit 143' TERM
# FAKE_HOLD=<文件>：写下 <文件>.up（父进程号，即持锁的 pi-worker），停在这里等 <文件> 出现
if [ -n "\${FAKE_HOLD:-}" ]; then echo $PPID >"$FAKE_HOLD.up"; while [ ! -e "$FAKE_HOLD" ]; do sleep 0.05; done; fi
`);
const prompt = box.write("c.md", "x\n");
beforeAll(() => box.build(PI_WORKER, BGJOB), BUILD_MS);

const start = (run: string, env: Env = {}, file = prompt) => box.start([PI_WORKER, "--model", "x/y", box.path(run), file], { env });
const fresh = (run: string, env: Env = {}, file = prompt) => start(run, env, file).done;
const startResume = (run: string, question: string, env: Env = {}) => box.start([PI_WORKER, "resume", box.path(run), question], { env });
const resume = (run: string, question: string, env: Env = {}) => startResume(run, question, env).done;
/** 跑好一个正常结束的会话，作为用例的起点。 */
async function finished(run: string): Promise<void> {
	expect(await fresh(run)).toMatchObject({ rc: 0 });
	expect(sessions(run)).toHaveLength(1);
}
/** 假 pi 停在 hold 上了：会话已经开写，锁在 pi-worker 手里。返回持锁的进程号。 */
const held = async (hold: string): Promise<number> => Number(await until(`假 pi 停在 ${hold}`, () => box.exists(`${hold}.up`) && box.read(`${hold}.up`).trim()));

const sessions = (run: string): string[] => readdirSync(box.path(run, "session")).filter((f) => f.endsWith(".jsonl"));
const resumes = (run: string): string[] => readdirSync(box.path(run)).filter((f) => /^resume-\d+\.jsonl$/.test(f)).sort();
/** 唯一的会话文件里依次写了什么。写者按出现次序编号：没有交错就是 1 1 2 2 …… */
function written(run: string): string[] {
	const files = sessions(run), writers: number[] = [];
	expect(files).toHaveLength(1);
	return box.read(`${run}/session/${files[0]}`).trim().split("\n").map((line) => {
		const { type, pid } = JSON.parse(line) as { type: string; pid: number };
		if (!writers.includes(pid)) writers.push(pid);
		return `${type} ${writers.indexOf(pid) + 1}`;
	});
}
const busy = { rc: 75, out: expect.stringContaining("正被另一个 pi-worker 使用") };

test("F1 两个续问并发：恰好一个跑，编号不撞，会话只有一个写者", async () => {
	await finished("f1");
	const first = startResume("f1", "q1", { FAKE_HOLD: box.path("f1.go") });
	await held("f1.go");
	expect(await resume("f1", "q2"), "F1 后到的续问 exit 75 并说明原因").toMatchObject(busy);
	box.write("f1.go", "");
	expect(await first.done, "F1 先到的续问正常结束").toMatchObject({ rc: 0 });
	expect(resumes("f1"), "F1 只产生 resume-1，没有撞号").toEqual(["resume-1.jsonl"]);
	expect(box.read("f1/resume-1.jsonl"), "F1 只产生 resume-1，没有撞号").toContain("agent_settled");
	expect(written("f1"), "F1 会话文件没有交错写入").toEqual(["session 1", "message 1", "session 2", "message 2"]);
});

test("F2 原任务未结束时续问被拒（75）", async () => {
	const first = start("f2", { FAKE_HOLD: box.path("f2.go") });
	await held("f2.go");
	expect(await resume("f2", "q"), "F2 原任务未结束时续问被拒（75）").toMatchObject(busy);
	box.write("f2.go", "");
	expect(await first.done).toMatchObject({ rc: 0 });
	expect(written("f2")).toEqual(["session 1", "message 1"]);
});

test("F3 重跑到已有会话的 run_dir：不新建第二个会话文件，之后仍能续问", async () => {
	await finished("f3");
	expect(await fresh("f3"), "F3 重跑到已有会话的 run_dir：exit 2 并指向 resume").toMatchObject({ rc: 2, out: expect.stringContaining("pi-worker resume") });
	expect(written("f3"), "F3 仍只有 1 个会话文件，resume 照常").toEqual(["session 1", "message 1"]);
	expect(await resume("f3", "q3"), "F3 仍只有 1 个会话文件，resume 照常").toMatchObject({ rc: 0 });
	expect(written("f3"), "F3 仍只有 1 个会话文件，resume 照常").toEqual(["session 1", "message 1", "session 2", "message 2"]);
});

test("F4 worker 留下的后台进程不占锁", async () => {
	await finished("f4");
	const background = box.write("f4.background", "");
	expect(await resume("f4", "q4", { FAKE_BACKGROUND: background })).toMatchObject({ rc: 0 });
	const left = processesOf(background);
	expect(left, "pi-worker 已退出，后台进程此刻还活着").toMatchObject([{ command: `tail -f ${background}` }]);
	expect(await resume("f4", "q5"), "F4 worker 留下的后台进程不占锁").toMatchObject({ rc: 0 });
	expect(processesOf(background), "续问跑完时后台进程仍是同一个").toEqual(left);
});

test("F5 持锁者被 kill -9 后不留死锁", async () => {
	await finished("f5");
	const first = startResume("f5", "q6", { FAKE_HOLD: box.path("f5.go") });
	process.kill(await held("f5.go"), "SIGKILL");
	expect(await first.done).toMatchObject({ rc: "SIGKILL" });
	box.write("f5.go", "");
	await until("失去父进程的假 pi 自己跑完，免得两个写者", () => processesOf(box.path("f5/session")).length === 0);
	expect(await resume("f5", "q7"), "F5 持锁者被 kill -9 后不留死锁").toMatchObject({ rc: 0 });
	expect(written("f5")).toEqual(["session 1", "message 1", "session 2", "message 2", "session 3", "message 3"]);
});

test("F6 bgjob stop 返回时整棵树（含不理 TERM 的 pi）已死，立刻续问不会有两个写者", async () => {
	await finished("f6");
	expect(await box.run([BGJOB, "f6", `FAKE_SLOW_TERM=1 FAKE_HOLD=${box.path("f6.go")} ${word(PI_WORKER)} resume ${box.path("f6")} long`])).toMatchObject({ rc: 0 });
	await held("f6.go");
	expect(await box.run([BGJOB, "stop", "f6"])).toMatchObject({ rc: 0 });
	expect(await resume("f6", "after-stop"), "F6 stop 返回后立刻续问：拿到锁正常结束").toMatchObject({ rc: 0 });
	expect(written("f6"), "F6 被停的那次（收到 TERM 后还拖 1 秒再写）写完在先，续问写在后，没有交错")
		.toEqual(["session 1", "message 1", "session 2", "after-term 2", "session 3", "message 3"]);
});

test("F7 上次已跑完，bgjob 重跑（rc 丢了）：不再调模型", async () => {
	await finished("f7");
	expect(await fresh("f7", { BGJOB_RERUN: "1" }), "F7 上次已跑完：exit 0、说明不再调模型").toMatchObject({ rc: 0, out: expect.stringContaining("上一次已跑完") });
	expect({ written: written("f7"), resumes: resumes("f7") }, "F7 没有新会话、没有新续问").toEqual({ written: ["session 1", "message 1"], resumes: [] });
});

test("F8 上次没跑完（事件流被截断），bgjob 重跑：自动续问原会话", async () => {
	await finished("f8");
	box.write("f8/run.jsonl", "");
	expect(await fresh("f8", { BGJOB_RERUN: "1" }), "F8 上次没跑完：自动续问并正常结束").toMatchObject({ rc: 0, out: expect.stringContaining("续问原会话") });
	expect(box.read("f8/resume-1.jsonl"), "F8 上次没跑完：自动续问并正常结束").toContain("agent_settled");
	expect(box.read("f8/meta.tsv"), "F8 上次没跑完：自动续问并正常结束").toContain("上一轮被中断了");
	expect(written("f8"), "F8 仍只有 1 个会话文件").toEqual(["session 1", "message 1", "session 2", "message 2"]);
});

test("F9 提示文件不同：exit 2", async () => {
	await finished("f9");
	expect(await fresh("f9", { BGJOB_RERUN: "1" }, box.write("other.md", "y\n")), "F9 提示文件不同：exit 2").toMatchObject({ rc: 2, out: expect.stringContaining("提示文件与上次不同") });
	expect(written("f9")).toEqual(["session 1", "message 1"]);
});

test("F10 续问任务的重跑：同一条已跑完就不再跑，换一条照常", async () => {
	await finished("f10");
	expect(await resume("f10", "same-q")).toMatchObject({ rc: 0 });
	expect(await resume("f10", "same-q", { BGJOB_RERUN: "1" }), "F10 同一条续问已跑完：重跑 exit 0、不再调模型").toMatchObject({ rc: 0, out: expect.stringContaining("已跑完") });
	expect(resumes("f10"), "F10 同一条续问已跑完：重跑 exit 0、不再调模型").toEqual(["resume-1.jsonl"]);
	expect(written("f10"), "F10 同一条续问已跑完：重跑 exit 0、不再调模型").toEqual(["session 1", "message 1", "session 2", "message 2"]);
	expect(await resume("f10", "other-q", { BGJOB_RERUN: "1" }), "F10 不同的续问照常执行").toMatchObject({ rc: 0 });
	expect(resumes("f10"), "F10 不同的续问照常执行").toEqual(["resume-1.jsonl", "resume-2.jsonl"]);
});

test("F11 宿主崩溃后 bgjob --attach 重跑：自动续问原会话，验收照常", async () => {
	const check = `pi-ok -q ${box.path("f11/resume-last.jsonl")}`;
	const command = `FAKE_HOLD=${box.path("f11.go")} ${word(PI_WORKER)} --model x/y ${box.path("f11")} ${prompt}`;
	expect(await box.run([BGJOB, "--check", check, "f11", command])).toMatchObject({ rc: 0 });
	await held("f11.go");
	killAll(box.dir);
	expect(box.exists("jobs/f11/rc"), "执行体没来得及写 rc，才是崩溃").toBe(false);
	box.write("f11.go", ""); // 重跑的那次不用再停
	expect(await box.run([BGJOB, "--attach", "--check", check, "f11", command])).toMatchObject({ rc: 0 });
	await box.jobDone("f11");
	expect(box.verdict("f11"), "F11 --attach 重跑后 verdict=pass、续问了原会话").toBe("pass");
	expect(resumes("f11"), "F11 --attach 重跑后 verdict=pass、续问了原会话").toEqual(["resume-1.jsonl"]);
	expect(written("f11"), "F11 --attach 重跑后 verdict=pass、续问了原会话").toEqual(["session 1", "session 2", "message 2"]);
});

test("F12 普通派发不带 BGJOB_RERUN（调用方环境里有也不继承）", async () => {
	expect(await box.run([BGJOB, "f12", 'echo "R=${BGJOB_RERUN:-none}"'], { env: { BGJOB_RERUN: "1" } })).toMatchObject({ rc: 0 });
	await box.jobDone("f12");
	expect(box.read("jobs/f12/log").split("\n"), "F12 普通派发不带 BGJOB_RERUN（调用方环境里有也不继承）").toContain("R=none");
});

test("F13 档位：没写 --thinking 用 pi 设置的缺省并显式传给 pi，写了以它为准", async () => {
	box.write("agent-high/settings.json", '{"defaultThinkingLevel": "high"}\n');
	const run = async (name: string, ...flags: string[]) => {
		const args = box.path(`${name}.args`);
		const r = await box.run([PI_WORKER, "--model", "x/y", ...flags, box.path(name), prompt], { env: { PI_CODING_AGENT_DIR: box.path("agent-high"), FAKE_ARGS: args } });
		const given = box.read(args).split("\0");
		return { ...r, meta: box.read(`${name}/meta.tsv`), given: given.slice(given.indexOf("--thinking")).slice(0, 2) };
	};
	expect(await run("f13"), "F13 未写 --thinking：用全局默认 high 并显式传给 pi").toMatchObject({
		rc: 0, out: expect.stringContaining("thinking=high（global）"), meta: expect.stringContaining("thinking=high\tthinking_src=global"), given: ["--thinking", "high"],
	});
	expect(await run("f13-explicit", "--thinking", "low"), "F13 写了 --thinking：以它为准（来源 explicit）").toMatchObject({
		rc: 0, meta: expect.stringContaining("thinking=low\tthinking_src=explicit"), given: ["--thinking", "low"],
	});
});
