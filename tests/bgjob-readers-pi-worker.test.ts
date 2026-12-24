// 下游读者契约：bin/pi-worker 读 bgjob 给它的环境。
//   BGJOB_VERDICT_FILE：把结论写进去，另写 <文件>.src（哈希）证明是它写的，bgjob 采用为 verdict；
//   BGJOB_LINKS_FILE：追加一行 kind=pi-worker 的关联，bgjob 并进账本；这两个变量读到就收起来，它起的会话拿不到；
//   PI_WORKER_VERIFY_ONLY=1（bgjob recheck 按 verify-env 带上）：只验收不调模型；
//   BGJOB_RERUN=1（--attach 重跑崩溃的任务时才有）：一次会话据此续上原会话，而不是报“已有会话”。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { option, piCalls } from "./lib/fake-pi.ts";
import type { Jobs } from "./lib/jobs.ts";
import { readerJobs, workOf } from "./lib/reader-jobs.ts";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-readers-pi-worker");
let jobs: Jobs;
beforeAll(async () => { jobs = await readerJobs(box, "p-pass", "b-rerun", "p-rerun"); }, BUILD_MS);

test("W1–W4 pi-worker 的结论与关联经 bgjob 给的两个文件落进任务和账本，会话拿不到它们", async () => {
	const run = `${workOf(box, "p-pass")}/run`;
	const hash = createHash("sha256").update(readFileSync(jobs.path("p-pass", "cmd-verdict"))).digest("hex");
	expect({ verdict: jobs.read("p-pass", "verdict"), src: jobs.read("p-pass", "cmd-verdict.src")?.split("\t")[0] }, "W1 pi-worker 写的结论被 bgjob 采用：verdict=pass，cmd-verdict.src 的哈希与 cmd-verdict 一致").toEqual({ verdict: "pass", src: hash });
	const row = jobs.row("p-pass"), links = (jobs.read("p-pass", "links.jsonl") ?? "").split("\n").map((line): unknown => JSON.parse(line));
	expect(row, "W2 账本：verdict_src=pi-worker，verdict=pass，rc=0").toMatchObject({ verdict_src: "pi-worker", verdict: "pass", rc: 0 });
	const label = "W3 BGJOB_LINKS_FILE：pi-worker 写了一行 kind=pi-worker、mode=check、run_dir=<链的 run_dir>，账本 links 里是同一个对象";
	expect(links, label).toEqual([expect.objectContaining({ kind: "pi-worker", mode: "check", run_dir: run })]);
	expect(row.links, label).toEqual(links);

	// p-pass 不是重跑的，它的会话本来就没有 BGJOB_RERUN；另跑一次，三个变量都给 pi-worker
	mkdirSync(box.path("again/work"), { recursive: true });
	const given = { BGJOB_VERDICT_FILE: box.path("again/verdict"), BGJOB_LINKS_FILE: box.path("again/links"), BGJOB_RERUN: "1", PI_WORKER_SESSION_CMD: `${workOf(box, "p-pass")}/worker` };
	expect(await box.run([PI_WORKER, "--model", "x/y", "--check", "test -f made.txt", box.path("again/run"), `${workOf(box, "p-pass")}/spec.md`], { cwd: box.path("again/work"), env: given })).toMatchObject({ rc: 0 });
	expect(box.read("again/verdict"), "前提：pi-worker 自己用上了").toStartWith("pass");
	for (const dir of [workOf(box, "p-pass"), box.path("again")]) {
		const seen = box.read(`${dir}/session-env`).trimEnd().split("\n").map((line) => line.split("=")[0]);
		expect(seen, "会话的环境确实记下了").toContain("BGJOB_TMUX_L");
		expect(seen.filter((name) => name && name in given), "W4 pi-worker 起的会话拿不到 BGJOB_VERDICT_FILE / BGJOB_LINKS_FILE / BGJOB_RERUN").toEqual([]);
	}
});

test("W5 bgjob recheck 让 pi-worker 只重验，不再起会话", () => {
	const dir = workOf(box, "p-pass"), events = box.read(`${dir}/run/chain.tsv`).trimEnd().split("\n").map((line) => line.split("\t")[2]);
	expect({ env: jobs.read("p-pass", "verify-env"), recheck: jobs.rechecked("p-pass"), last: events.at(-1), sessions: box.read(`${dir}/calls`) }, "W5 verify-env 写的是 PI_WORKER_VERIFY_ONLY=1；bgjob recheck → ok，chain.tsv 末行 recheck-pass，没有再起会话")
		.toEqual({ env: "PI_WORKER_VERIFY_ONLY=1", recheck: "ok", last: "recheck-pass", sessions: "x\n" });
});

test("W6 BGJOB_RERUN 只在 --attach 重跑时给", () => {
	expect([jobs.read("b-rerun", "log.prev"), jobs.read("b-rerun", "log")], "W6 BGJOB_RERUN：--attach 重跑时命令看到 BGJOB_RERUN=1，第一次（log.prev）看不到").toEqual(["rerun=无", "rerun=1"]);
});

test("W7 pi-worker 一次会话认 BGJOB_RERUN：续上原会话", () => {
	const label = "W7 pi-worker 一次会话认 BGJOB_RERUN：续问原会话（假 pi 调用 start → resume），不报「已有会话」，rc=0";
	const dir = workOf(box, "p-rerun"), sessions = readdirSync(`${dir}/run/session`).filter((f) => f.endsWith(".jsonl"));
	expect(sessions, label).toHaveLength(1);
	expect(piCalls(`${dir}/pi`).map((call) => [option(call, "--session-dir"), option(call, "--session")]), label).toEqual([[`${dir}/run/session`, undefined], [undefined, `${dir}/run/session/${sessions[0]}`]]);
	expect(jobs.read("p-rerun", "rc"), label).toBe("0");
	expect(jobs.read("p-rerun", "log"), label).toContain("bgjob 重跑——上一次没跑完");
	expect(jobs.read("p-rerun", "log"), label).not.toContain("已有会话");
});
