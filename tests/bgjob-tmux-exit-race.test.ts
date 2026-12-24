// socket 上最后一个会话结束时 tmux server 自己退出，新任务正好撞上：new-session 报 “server exited unexpectedly”，会话没建成。
// 2026-12-23 上线前全量测试撞到一次。用 BGJOB_TEST_TMUX 换成会按次数报错的假 tmux，造出这个时刻
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(120_000);
const REPO = resolve(import.meta.dir, "..");
const T = realpathSync(mkdtempSync(join(tmpdir(), "tmux-exit-")));
const SOCKET = `tmux-exit-${process.pid}`;
const env: Record<string, string | undefined> = { ...process.env };
for (const k of Object.keys(env)) if (/^(BGJOB_|PI_SESSION|PI_JOB|PI_WORKER)/.test(k)) delete env[k];
Object.assign(env, { AGENT_JOBS_DIR: join(T, "jobs"), BGJOB_TMUX_L: SOCKET, BGJOB_NO_CAFFEINATE: "1", BGJOB_WAIT_OK: "1" });
mkdirSync(join(T, "jobs"));
afterAll(() => {
	Bun.spawnSync(["tmux", "-L", SOCKET, "kill-server"]);
	rmSync(T, { recursive: true, force: true });
});

/** 前 times 次 new-session 报 message、不建会话，之后如实执行。 */
function dispatch(name: string, times: number, message: string) {
	const shim = join(T, `${name}.tmux`);
	const count = join(T, `${name}.count`);
	writeFileSync(shim, `#!/bin/bash\ncase " $* " in *" new-session "*) n=$(cat ${count} 2>/dev/null || echo 0); echo $((n+1)) >${count}; [ "$n" -lt ${times} ] && { echo "${message}" >&2; exit 1; };; esac\nexec tmux "$@"\n`);
	chmodSync(shim, 0o755);
	const p = Bun.spawnSync([join(REPO, "bin/bgjob"), name, `echo run >>${join(T, name)}.ran`], { env: { ...env, BGJOB_TEST_TMUX: shim } });
	return { rc: p.exitCode, err: p.stderr.toString(), calls: Number(readFileSync(count, "utf8")) };
}
const ran = async (name: string) => {
	for (let i = 0; i < 100 && !existsSync(join(T, "jobs", name, "rc")); i++) await Bun.sleep(100);
	return existsSync(join(T, `${name}.ran`)) ? readFileSync(join(T, `${name}.ran`), "utf8") : "";
};

test("撞上 server 退出：等一下重试，任务只跑一遍，不留报错", async () => {
	const r = dispatch("hit", 2, "server exited unexpectedly");
	expect([r.rc, r.calls, r.err.includes("server exited")]).toEqual([0, 3, false]);
	expect(await ran("hit")).toBe("run\n");
});

test("一直报：至多 5 次，报错原样给出，退出非 0", () => {
	const r = dispatch("always", 99, "server exited unexpectedly");
	expect([r.rc, r.calls]).toEqual([1, 5]);
	expect(r.err).toContain("server exited unexpectedly");
});

test("别的 tmux 错误不重试", () => {
	const r = dispatch("other", 99, "duplicate session: job-other");
	expect([r.rc, r.calls]).toEqual([1, 1]);
	expect(r.err).toContain("duplicate session");
});
