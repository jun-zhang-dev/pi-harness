// `bgjob status --json` 与它的 TS 读法 lib/job-status.ts：与 `status <名>`、`ls` 同一答案，每个 tmux socket 只问一次，只读；问不到时给原因。
// 跑法：bun test ./tests/job-status.test.ts（会开一个私有 tmux socket，用完关掉）
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readJobStatuses, STATUSES } from "../lib/job-status.ts";

setDefaultTimeout(60_000);
const repo = resolve(import.meta.dir, "..");
const T = mkdtempSync(join(tmpdir(), "jstat-")), jobs = join(T, "jobs"), sock = `jstat-${process.pid}`;
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BGJOB_|PI_|TMUX)/.test(k))) as Record<string, string>;
const bg = (args: string[], x: Record<string, string> = {}) => {
	const r = Bun.spawnSync([join(repo, "bin/bgjob"), ...args], { cwd: T, env: { ...clean, AGENT_JOBS_DIR: jobs, ...x } });
	return { rc: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const rows = (s: string) => s.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { name: string; status: string; mark?: string | null });
const old = new Date(Date.now() - 3_600_000);
const job = (n: string, files: Record<string, string>) => {
	mkdirSync(join(jobs, n), { recursive: true });
	for (const [f, v] of Object.entries(files)) {
		writeFileSync(join(jobs, n, f), v);
		utimesSync(join(jobs, n, f), old, old);
	}
};
const LIVE = { state: "t running\n", tmux_socket: `${sock}\n` };
beforeAll(() => {
	job("live", LIVE);
	job("live.0", LIVE); // tmux 把点后面当窗格号：答案要与逐个问的一样
	job("live.x", LIVE);
	job("prefix-liv", LIVE);
	job("dead", { ...LIVE, pid: "999999\n", heartbeat: `${Math.floor(Date.now() / 1000)} 0 0 0\t\n` });
	job("default-server", { state: "t running\n" });
	job("gone", { ...LIVE, lost: "x\n" });
	job("ok", { rc: "0\n", state: "t done rc=0\n", verdict: "pass\n", recheck: "t fail exit=1\n" });
	job("fail", { rc: "1\n", state: "t done rc=1\n", verdict: "fail exit=1\n" });
	job("hup", { rc: "129\n", state: "t killed sig=HUP\n" });
	job("stop", { rc: "129\n", state: "t killed sig=HUP\n", stopped: "x\n" });
	job("new", { tmux_socket: `${sock}\n` });
	writeFileSync(join(jobs, "new/starting"), "");
	writeFileSync(join(jobs, "ledger.jsonl"), "{}\n");
	Bun.spawnSync(["tmux", "-L", sock, "new-session", "-d", "-s", "job-live", "sleep 300"], { env: clean });
	bg(["-h"]);
});
afterAll(() => {
	Bun.spawnSync(["tmux", "-L", sock, "kill-server"], { stderr: "ignore" });
	rmSync(T, { recursive: true, force: true });
});

test("--all 与逐个 status、ls 的集合 / 顺序 / 状态 / 标记一致", () => {
	const all = rows(bg(["status", "--json", "--all", "--marks"]).out);
	const by = Object.fromEntries(all.map((r) => [r.name, r.status]));
	expect(by).toMatchObject({ live: "running", "live.x": "lost?", "prefix-liv": "lost?", dead: "lost?", gone: "lost", ok: "done", fail: "done", hup: "killed", stop: "stopped", new: "starting" });
	const names = all.map((r) => r.name);
	expect(bg(["status", ...names]).out).toBe(all.map((r) => `${r.name}\t${r.status}\n`).join(""));
	const ls = bg(["ls"]).out.trimEnd().split("\n").slice(1).map((l) => l.trim().split(/\s+/));
	expect(ls.map((c) => [c[0]!, c[1]!, /^pass·(.+)$/.exec(c[3]!)?.[1] ?? null])).toEqual(all.map((r) => [r.name, r.status, r.mark!]));
	expect(all.find((r) => r.name === "ok")?.mark).toBe("recheck-fail");
});

test("形状不对 exit 2、一行用法；不碰 --json 的老形状不变", () => {
	for (const a of [["--json"], ["--all"], ["--marks", "ok"], ["--json", "--all", "ok"], ["--json", "--marks"], ["--json", "-x", "ok"]]) {
		const r = bg(["status", ...a]);
		expect(r, a.join(" ")).toMatchObject({ rc: 2, out: "" });
		expect(r.err.trimEnd().split("\n")).toHaveLength(1);
	}
	expect(bg(["status", "-x"])).toEqual({ rc: 1, out: "none\n", err: "" });
});

test("每个 socket 只问一次 tmux；不写任何文件", () => {
	const log = join(T, "tmux.log"), fake = join(T, "tmux");
	writeFileSync(fake, `#!/bin/sh\necho "$*" >>"${log}"\nexec tmux "$@"\n`);
	chmodSync(fake, 0o755);
	const snap = () => readdirSync(jobs, { recursive: true }).sort().map((p) => `${p} ${statSync(join(jobs, String(p))).mtimeMs}`);
	const before = snap();
	expect(rows(bg(["status", "--json", "--all"], { BGJOB_TEST_TMUX: fake }).out).find((r) => r.name === "live")?.status).toBe("running");
	expect(readFileSync(log, "utf8").trim().split("\n").map((l) => l.replace(/ ?list-panes.*/, "")).sort()).toEqual(["", `-L ${sock}`]);
	expect(snap()).toEqual(before);
});

test("readJobStatuses：全部 / 指定名字；不存在的不在结果里", () => {
	const all = readJobStatuses(jobs);
	expect(all.ok && [all.jobs.get("live"), all.jobs.get("dead"), all.jobs.size]).toEqual(["running", "lost?", 12]);
	const some = readJobStatuses(jobs, ["ok", "没有", "live"]);
	expect(some.ok && [...some.jobs]).toEqual([["ok", "done"], ["live", "running"]]);
	expect(readJobStatuses(join(T, "nope"))).toEqual({ ok: true, jobs: new Map() });
});

test("readJobStatuses：起不来、超时、报错、看不懂、漏答，都给原因不猜", () => {
	const stub = (body: string) => {
		const p = join(T, `stub-${Math.random().toString(36).slice(2)}`);
		writeFileSync(p, `#!/bin/sh\n${body}\n`);
		chmodSync(p, 0o755);
		return p;
	};
	// 只有测超时的那条用 1 秒：机器忙时，刚写下的脚本第一次执行就能超过 1 秒
	const why = (bin: string, names?: string[], timeoutMs = 20_000) => {
		const r = readJobStatuses(jobs, names, { bin, timeoutMs });
		return r.ok ? "问到了" : r.why;
	};
	expect(why(join(T, "没有这个文件"))).toContain("起不来");
	expect(why(stub("exec sleep 20"), undefined, 1000)).toContain("超过 1 秒");
	expect(why(stub("echo 编译失败 >&2; exit 2"))).toBe("bgjob status 退出码 2：编译失败");
	expect(why(stub("exit 1"))).toContain("退出码 1"); // --all 没有“不存在”一说
	expect(why(stub(`echo '{"name":"a","status":"以后才有的"}'`))).toContain("看不懂");
	expect(why(stub("printf -- '--json\\tnone\\nok\\tdone\\n'; exit 1"), ["ok"])).toContain("看不懂"); // 不认识 --json 的旧版
	expect(why(stub("exit 0"), ["ok"])).toContain("没有回答 ok");
});

test("词表与 proto/vocab 一致", () => {
	expect([...STATUSES].sort()).toEqual(readFileSync(join(repo, "proto/vocab/job-status.txt"), "utf8").trim().split("\n").sort() as never);
});
