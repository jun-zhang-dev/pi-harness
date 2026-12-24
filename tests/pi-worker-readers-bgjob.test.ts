// 下游读者契约：bgjob 读 pi-worker 写的东西——结论文件（BGJOB_VERDICT_FILE → verdict、账本）、结论出处 .src（verdict_src）、
// 关联声明（BGJOB_LINKS_FILE → 账本 links）、只重验的退出码与总结行（bgjob recheck）、它进程树里的提交（commits.jsonl）。
// 任务是真 pi-worker dispatch 派进真 bgjob 跑出来的，见 tests/lib/reader-jobs.ts 的 rd-*。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { Jobs } from "./lib/jobs.ts";
import { type Name, readerJobs, RELAYED, runOf, workOf } from "./lib/reader-jobs.ts";
import { BUILD_MS, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("pi-worker-readers-bgjob");
let jobs: Jobs;
beforeAll(async () => { jobs = await readerJobs(box, ...RELAYED); }, BUILD_MS);

/** 每个任务各取一样东西。 */
const each = <T>(get: (name: (typeof RELAYED)[number]) => T): Record<string, T> => Object.fromEntries(RELAYED.map((name) => [name, get(name)]));

test("B1–B5 bgjob 采用 pi-worker 自报的结论，并认出是它写的", () => {
	const ended = each((name) => ({ rc: jobs.read(name, "rc"), verdict: jobs.read(name, "verdict") }));
	expect(ended["rd-pass"], "B1 带验收全过：rc=0、verdict=pass（bgjob 采用了 pi-worker 自报的 pass，提交点 pi-worker verdict --since 核对通过）").toEqual({ rc: "0", verdict: "pass" });
	expect(ended["rd-rk"], "B1 另一个全过的").toEqual({ rc: "0", verdict: "pass" });
	expect(ended["rd-gate"], "B2 停在 gate：rc=78、verdict 以「waiting 03-g：」开头").toEqual({ rc: "78", verdict: expect.stringMatching(/^waiting 03-g：.+/) });
	expect(ended["rd-hole"], "B3 验收漏洞停下：rc=77、verdict 以「unknown 01-all：」开头").toEqual({ rc: "77", verdict: expect.stringMatching(/^unknown 01-all：.+/) });
	expect(ended["rd-fail"], "B4 重试用尽：rc=71、verdict 以「fail 01-all：」开头").toEqual({ rc: "71", verdict: expect.stringMatching(/^fail 01-all：.+/) });
	const booked = each((name) => { const { verdict, rc, verdict_src } = jobs.row(name); return { rc: String(rc), verdict, src: verdict_src }; });
	expect(booked, "B5 账本 verdict_src 全是 pi-worker（.src 的哈希与结论文件对得上）").toEqual(each((name) => ({ rc: ended[name]?.rc ?? "", verdict: ended[name]?.verdict, src: "pi-worker" })));
});

test("B6 账本里的关联与派发时给的一致", () => {
	const link = (name: Name, mode: string) => [expect.objectContaining({ kind: "pi-worker", mode, run_dir: runOf(box, name), dir: `${workOf(box, name)}/work`, model: "x/y", contract: "001", attempt: jobs.read(name, "attempt") })];
	expect(each((name) => jobs.row(name).links), "B6 账本 links：每个任务恰一条 kind=pi-worker，mode / run_dir / dir / model 与派发一致；版本号是字符串 001")
		.toEqual({ "rd-pass": link("rd-pass", "check"), "rd-gate": link("rd-gate", "segs"), "rd-hole": link("rd-hole", "check"), "rd-fail": link("rd-fail", "check"), "rd-rk": link("rd-rk", "check") });
	expect(jobs.row("rd-gate").links, "B6 segs 的段目录也是绝对路径").toEqual([expect.objectContaining({ segs: `${workOf(box, "rd-gate")}/segs` })]);
});

test("B7 B8 bgjob recheck 读只重验的退出码与总结行", () => {
	expect([jobs.rechecked("rd-pass"), jobs.rechecked("rd-rk")], "B7 bgjob recheck 读只重验退出码：全过 → ok，验收 exit 77 → unknown").toEqual(["ok", "unknown"]);
	expect(jobs.read("rd-rk", "recheck"), "B8 recheck 附注取只重验的最后一行（pi-worker 的总结行）").toEndWith("pi-worker: 只重验——1 个判不了、0 个没过 → exit 77");
});

test("B9 worker 的提交记在任务名下", () => {
	const label = "B9 worker 在 pi-worker 进程树里的提交进 commits.jsonl 与账本 git_commits", commit = expect.objectContaining({ subject: "rd-pass 的提交" });
	expect((jobs.read("rd-pass", "commits.jsonl") ?? "").split("\n").map((line): unknown => JSON.parse(line)), label).toEqual([commit]);
	expect(jobs.row("rd-pass").git_commits, label).toHaveLength(1);
	expect(jobs.read("rd-fail", "commits.jsonl"), "没提交的任务是空的").toBe("");
});

test("B10 每个任务都收了尾", async () => {
	const status = await Promise.all(RELAYED.map((name) => jobs.status(name)));
	expect(status, "B10 bgjob status 对每个任务都是 done（rc 与提交点都写完）").toEqual(RELAYED.map(() => "done"));
});
