// bgjob 子命令写错不误开任务（2026-12-16 `bgjob ls <参数>`、12-22 `bgjob status a b` 各开出过一个同名任务）。跑法：bun test ./tests/bgjob-subcommand.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(60_000);
const T = mkdtempSync(join(tmpdir(), "bgsub-")), jobs = join(T, "jobs"), sock = `bgsub-${process.pid}`;
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BGJOB_|PI_|TMUX)/.test(k))) as Record<string, string>;
const bg = (args: string[], x: Record<string, string> = {}) => {
	const r = Bun.spawnSync([resolve(import.meta.dir, "../bin/bgjob"), ...args], { cwd: T, env: { ...clean, AGENT_JOBS_DIR: jobs, BGJOB_TMUX_L: sock, BGJOB_NO_CAFFEINATE: "1", ...x } });
	return { rc: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
beforeAll(() => {
	for (const n of ["a", "b"]) { mkdirSync(join(jobs, n), { recursive: true }); writeFileSync(join(jobs, n, "rc"), "0\n"); writeFileSync(join(jobs, n, "state"), "t done rc=0\n"); }
	bg(["-h"]);
});
afterAll(() => { Bun.spawnSync(["tmux", "-L", sock, "kill-server"]); rmSync(T, { recursive: true, force: true }); });
const untouched = () => expect(readdirSync(jobs).sort()).toEqual(["a", "b"]);

const bad: [string[], string][] = [
	[["ls", "a"], "bgjob ls"], [["status"], "bgjob status <name>…"], [["stale", "a", "b"], "bgjob stale [名字前缀]"],
	[["recheck", "a", "b"], "bgjob recheck [--timeout 秒] [名字前缀]"], [["recheck", "--x"], "bgjob recheck"], [["result"], "bgjob result --backfill"],
	[["stop"], "bgjob stop <name>"], [["stop", "a", "b"], "bgjob stop <name>"],
	[["stop", "--on-exit"], "bgjob stop --on-exit <会话 id>"], [["stop", "--on-exit", ""], "bgjob stop --on-exit <会话 id>"], [["stop", "--on-exit", "a", "b"], "bgjob stop --on-exit"], [["gc", "a"], "bgjob gc [--days N] [--dry-run]"],
	[["run", "make"], "bgjob run <任务目录>/run.sh"], [["run"], "bgjob run"], [["help", "a"], "bgjob help"],
];
test.each(bad)("%p：一行正确用法，exit 2，不动任务根", (args, usage) => {
	const r = bg(args);
	expect(r).toMatchObject({ rc: 2, out: "" });
	expect(r.err.trimEnd().split("\n")).toHaveLength(1);
	expect(r.err).toContain(usage);
	untouched();
});

test("保留名不能当任务名：带前缀选项、--until 都拒绝", () => {
	for (const n of ["ls", "status", "stale", "recheck", "result", "stop", "gc", "run", "help"])
		for (const args of [["--check", "true", n, "echo 1"], ["--attach", n, "echo 1"], ["--until", "true", n]]) {
			const r = bg(args);
			expect(r.rc, args.join(" ")).toBe(2);
			expect(r.err).toContain(`${n} 是子命令名`);
		}
	untouched();
});

test("status 多个名字：每行一个，任一不存在 exit 1；一个名字照旧；会话选了退役实现也答得出", () => {
	expect(bg(["status", "a"])).toEqual({ rc: 0, out: "done\n", err: "" });
	expect(bg(["status", "zz"])).toEqual({ rc: 1, out: "none\n", err: "" });
	expect(bg(["status", "a", "b"], { BGJOB_IMPL: "go" })).toEqual({ rc: 0, out: "a\tdone\nb\tdone\n", err: "" });
	expect(bg(["status", "zz", "a"])).toEqual({ rc: 1, out: "zz\tnone\na\tdone\n", err: "" });
});

test("不受影响：单个普通参数仍报用法；help 同 -h；名字只是像保留名的照常派发", async () => {
	expect(bg(["foo"])).toMatchObject({ rc: 2, out: "" });
	expect(bg(["help"])).toEqual(bg(["-h"]));
	expect(bg(["help"]).rc).toBe(0);
	untouched();
	expect(bg(["status-x", "true"]).rc).toBe(0);
	for (let i = 0; i < 200 && !existsSync(join(jobs, "status-x/rc")); i++) await Bun.sleep(50);
	expect(existsSync(join(jobs, "status-x/rc"))).toBe(true);
});
