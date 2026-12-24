// bgjob 的结果归谁（2026-11-25 契约的 F3、F4、F7）：
//   F3 重验进行中同名重派 → 拒绝（提示含 recheck），旧结果不会写进新目录
//   F4/F7 命令自报 pass 时，links 里每个带验收的 run_dir 都要在本任务开始之后有 final-pass，否则不是 pass
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { BGJOB, BUILD_MS, PI_WORKER, sandbox, until, word } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-owner");
Object.assign(box.env, {
	BGJOB_HB_SEC: "1", PI_WORKER_NO_NOTE: "1", PI_WORKER_NO_GATE: "1",
	// 假会话命令：新跑时建一个空会话文件，什么也不做
	PI_WORKER_SESSION_CMD: box.fake("session", `#!/usr/bin/env bash
mode=start; [ "\${1:-}" = resume ] && { mode=resume; shift; }
while :; do case \${1:-} in --*) shift 2;; *) break;; esac; done
[ $mode = start ] && { mkdir -p "$1/session"; : >"$1/session/s.jsonl"; }
exit 0
`),
});
const spec = box.write("spec.md", "契约\n");
beforeAll(() => box.build(PI_WORKER, BGJOB), BUILD_MS);

/** 用例自己的工作目录：<用例>/work。 */
const work = (name: string): string => { box.write(`${name}/work/.keep`, ""); return box.path(name, "work"); };
const bgjob = (cwd: string, ...args: string[]) => box.run([BGJOB, ...args], { cwd });
/** 派一个任务并等它结束。 */
async function dispatch(cwd: string, ...args: string[]): Promise<void> {
	expect(await bgjob(cwd, ...args)).toMatchObject({ rc: 0 });
	await box.jobDone(args.at(-2) ?? "");
}
/** 重验结论的词（recheck 文件第一行第二栏）。 */
const recheck = (job: string): string | undefined => box.read(`jobs/${job}/recheck`).split("\n")[0]?.split(" ")[1];

test("C0 正常任务 pass、recheck ok", async () => {
	const cwd = work("c0");
	box.write("c0/work/a.txt", "");
	await dispatch(cwd, "t0", `${word(PI_WORKER)} --check 'test -f a.txt' ${box.path("c0/run")} ${spec}`);
	expect(box.verdict("t0"), "C0 正常任务 pass、recheck ok").toBe("pass");
	expect(await bgjob(cwd, "recheck", "t0"), "C0 正常任务 pass、recheck ok").toMatchObject({ rc: 0 });
	expect(recheck("t0"), "C0 正常任务 pass、recheck ok").toBe("ok");
});

test("F3 重验中同名重派被拒，旧结果只写在旧任务上；重验结束后可以重派", async () => {
	const cwd = work("f3"), at = (name: string) => box.path("f3", name);
	// 验收平时通过；有 phase2 时报到、等放行、然后失败
	const check = `if [ -f ${at("phase2")} ]; then touch ${at("inrecheck")}; until [ -e ${at("go")} ]; do sleep 0.05; done; exit 1; fi`;
	await dispatch(cwd, "--check", check, "f3t", "echo run");
	expect(box.verdict("f3t")).toBe("pass");
	box.write("f3/phase2", "");
	const rechecking = box.start([BGJOB, "recheck", "f3t"], { cwd });
	await until("重验跑进验收命令", () => box.exists("f3/inrecheck"));
	rmSync(at("phase2")); // 之后再跑的验收都通过
	expect(await bgjob(cwd, "--check", check, "f3t", "echo run"), "F3 重验中同名重派被拒，提示含 recheck").toMatchObject({ rc: 1, out: expect.stringMatching(/recheck/i) });
	box.write("f3/go", "");
	await rechecking.done;
	expect({ recheck: recheck("f3t"), verdict: box.verdict("f3t") }, "F3 旧任务记 fail，verdict 仍是旧的 pass").toEqual({ recheck: "fail", verdict: "pass" });

	const again = "F3 重验结束后再重派：新任务 pass、没有旧 recheck、stale 放行";
	await dispatch(cwd, "--check", check, "f3t", "echo run");
	expect({ verdict: box.verdict("f3t"), recheck: box.exists("jobs/f3t/recheck") }, again).toEqual({ verdict: "pass", recheck: false });
	expect(await bgjob(cwd, "stale", "f3t"), again).toMatchObject({ rc: 0 });
});

/** 命令最后写进结论文件的话。先确认它真是 pass，下面的 fail 才说明 bgjob 核对过。 */
const selfReport = (job: string): string => box.read(`jobs/${job}/cmd-verdict`).trim();

test("F4 pi-worker 没过，后面的步骤往结论文件写 pass → 不是 pass", async () => {
	const cwd = work("f4"), run = box.path("f4/run");
	const pretender = box.write("f4/pretender.sh", 'echo pass >"$BGJOB_VERDICT_FILE"\n');
	await dispatch(cwd, "ta", `${word(PI_WORKER)} --retries 0 --check 'test -f never.txt' ${run} ${spec}; echo "pi-worker=$?"; bash ${pretender}`);
	expect(box.read("jobs/ta/log")).toContain("pi-worker=71\n");
	expect(selfReport("ta")).toBe("pass");
	expect(box.verdict("ta"), "F4 pi-worker 71 之后别的步骤写 pass → verdict 以 fail 开头").toStartWith("fail ");
	expect(box.verdict("ta"), "点名没过的 run_dir").toContain(run);
});

test("F7 两个 pi-worker 并行，A 没过 B 过 → 不是 pass", async () => {
	const cwd = work("f7"), a = box.path("f7/runA"), b = box.path("f7/runB"), aDone = box.path("f7/a-done");
	// B 的验收等 A 整个结束，所以结论文件里最后留下的是 B 的 pass
	await dispatch(cwd, "tp", `{ ${word(PI_WORKER)} --retries 0 --check 'test -f never.txt' ${a} ${spec}; echo "A=$?"; touch ${aDone}; } & ${word(PI_WORKER)} --check 'until [ -e ${aDone} ]; do sleep 0.05; done' ${b} ${spec} & wait`);
	expect(box.read("jobs/tp/log")).toContain("A=71\n");
	expect(selfReport("tp")).toBe("pass");
	expect(box.verdict("tp"), "F7 并行 A 没过、B 过 → verdict 以 fail 开头").toStartWith("fail ");
	expect(box.verdict("tp"), "只点名 A").toContain(a);
	expect(box.verdict("tp"), "只点名 A").not.toContain(b);
});

test("F4 保护：串接两个 pi-worker 都过 → pass", async () => {
	const cwd = work("f4-both");
	await dispatch(cwd, "tq", ["one", "two"].map((run) => `${word(PI_WORKER)} --check true ${box.path("f4-both", run)} ${spec}`).join(" && "));
	expect(box.verdict("tq"), "F4 保护：串接两个 pi-worker 都过 → pass").toBe("pass");
});
