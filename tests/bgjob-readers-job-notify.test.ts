// 下游读者契约：job-notify（pi-extensions/job-notify/index.ts）用它真实的扫描循环读 bgjob 写的任务目录：
//   owner（归谁）、rc（结束）、state 第二个词（谁停的）、stopped / lost / notified 标记、result.json（文案）、heartbeat（停更才问 bgjob）、stall_sec（卡住阈值）。
// 看它发了哪些通知、写了哪些标记。扫描周期 2 秒是扩展自己的，照实等。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { readJobResult } from "../lib/job-result.ts";
import { blockedReason } from "../pi-extensions/job-notify/index.ts?readers"; // 单独一份：它在加载时就定下任务根，同一进程里还有它自己的测试
import type { Jobs } from "./lib/jobs.ts";
import { type Name, readerJobs } from "./lib/reader-jobs.ts";
import { BUILD_MS, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-readers-job-notify");
box.env.BGJOB_HB_SEC = "1"; // 心跳停更 3 个间隔后扩展才去问 bgjob
const ENDED = ["b-pass", "b-fail", "b-unk", "b-wait", "b-svfail", "b-rc3", "b-killed", "b-lostq", "p-pass"] as const;
let jobs: Jobs;
beforeAll(async () => { jobs = await readerJobs(box, ...ENDED, "b-stopped", "b-lost", "b-running", "b-other"); }, BUILD_MS);

/** 以某个会话的身份跑扩展，等到 marks 都写下；返回每个任务收到的通知。 */
async function session(owner: string, ...marks: string[]): Promise<Record<string, string[]>> {
	const env = { AGENT_JOBS_DIR: jobs.root, PI_GUARD_LOG_DIR: box.path("guard"), PI_SESSION_FORWARD_DIR: box.path("forward"), PI_SESSION_MAIL_DIR: box.path("mail") };
	const r = await box.run([process.execPath, `${import.meta.dir}/fixtures/job-notify-session.ts`, owner, ...marks], { env });
	expect(r, "N1 扩展加载、扫描跑通").toMatchObject({ rc: 0 });
	const got: Record<string, string[]> = {};
	for (const { name, text } of JSON.parse(r.stdout) as { name: string; text: string }[]) (got[name] ??= []).push(text);
	return got;
}
const marksOf = (name: Name): string[] => ["notified", "stalled"].filter((mark) => existsSync(jobs.path(name, mark)));

test("N1–N14 每种结局通知什么、通知几次、记什么标记", async () => {
	expect(marksOf("b-lost"), "前提：b-lost 的 notified 是 gc 写的").toEqual(["notified"]);
	const got = await session("owner-A", ...ENDED.map((n) => `${n}/notified`), "b-stopped/notified", "b-running/stalled");
	const once = (name: string, text: string) => [expect.stringContaining(text.replace("（log", `（log: ${jobs.path(name, "log")}`))];
	expect(got["b-pass"], "N2 --check 过：已结束 exit=0、验收通过（verdict=pass），只通知一次").toEqual(once("b-pass", "已结束 exit=0，验收通过（verdict=pass）"));
	expect(got["b-fail"], "N3 --check 没过：验收未通过（verdict=fail exit=1，输出见 --- bgjob check 段）").toEqual(once("b-fail", "已结束 exit=0，验收未通过（verdict=fail exit=1，输出见 log 末尾 --- bgjob check 段）"));
	expect(got["b-unk"], "N4 验收 exit 77：判不了（verdict=unknown check-exit=77）").toEqual(once("b-unk", "验收判不了（verdict=unknown check-exit=77）"));
	expect(got["b-wait"], "N5 命令自报 waiting：停在放行点（verdict=waiting 03-g：…）").toEqual(once("b-wait", "已结束 exit=78，停在放行点（verdict=waiting 03-g："));
	expect(blockedReason("b-wait", readJobResult(jobs.path("b-wait"))), "N5 blockedReason 取段名 03-g").toBe("bgjob b-wait 停在放行点 03-g");
	expect(got["b-svfail"], "N6 命令自报 fail：验收未通过、详见 log 末尾（不是 --check 段）").toEqual(once("b-svfail", "已结束 exit=71，验收未通过（verdict=fail 02-b：验收未过，详见 log 末尾）"));
	expect(got["b-rc3"], "N7 无验收、exit 3：已结束 exit=3，没有验收文案").toEqual(once("b-rc3", "已结束 exit=3（log"));
	expect(got["b-killed"], "N8 别的会话 stop（state=killed、无 stopped 标记）：被信号终止（killed sig=HUP，exit=129）").toEqual(once("b-killed", "被信号终止（killed sig=HUP，exit=129；"));
	expect([got["b-stopped"], marksOf("b-stopped")], "N9 发起会话 stop（state=stopped + stopped 标记）：不通知，只记 notified").toEqual([undefined, ["notified"]]);
	expect(got["b-lostq"], "N10 kill -9（无 rc、心跳停更、bgjob status=lost?）：进程已消失且没有 rc").toEqual(once("b-lostq", "进程已消失且没有 rc"));
	expect(got["b-lost"], "N11 gc 已标 lost（写了 notified）：不再通知").toBeUndefined();
	expect([got["b-running"], marksOf("b-running")], "N12 在跑、stall_sec=1：不报结束，报疑似卡住并写 stalled（心跳新鲜 = 在跑）").toEqual([once("b-running", "疑似卡住"), ["stalled"]]);
	expect([got["b-other"], marksOf("b-other")], "N13 owner 不是本会话（owner-B）：不通知、不写标记").toEqual([undefined, []]);
	expect(ENDED.map((name) => ({ name, times: got[name]?.length, marks: marksOf(name) })), "N14 每个已结束、owner-A 的任务都写了 notified（不会重复通知）").toEqual(ENDED.map((name) => ({ name, times: 1, marks: ["notified"] })));

	// 换成它自己的会话就会通知，而且只通知它
	expect(await session("owner-B", "b-other/notified"), "N13 b-other 归 owner-B").toEqual({ "b-other": once("b-other", "已结束 exit=0（未设验收命令") });
});
