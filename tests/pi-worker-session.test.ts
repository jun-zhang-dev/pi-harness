// pi-worker 会话的两件事（假 pi，不调模型）：默认模型取自本机配置 <agent 目录>/pi-worker.json；会话结束后事件流与 err.log 打码。
// 配置怎么解析在 rust/piworker/src/model.rs 的单元测试里，打码怎么读写在 tests/redact-file.test.ts。跑法：bun test ./tests/pi-worker-session.test.ts
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { word } from "./lib/sandbox.ts";

setDefaultTimeout(120_000);
const repo = resolve(import.meta.dir, "..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "pws-")));
const sock = `pws-${process.pid}`;
const K = ["gwtok", "a8Kd93mQz", "71LpWx02RtYv"].join("Z"), MARK = "[REDACTED-known:GW_TOKEN]";
const FAKE = `#!/usr/bin/env bash
[ -z "\${FAKE_IGNORE_TERM:-}" ] || trap '' TERM
printf '%s\\n' "$@" >"$FAKE_ARGS"
while [ $# -gt 0 ]; do [ "$1" = --session-dir ] && { mkdir -p "$2"; echo '{}' >"$2/s.jsonl"; }; shift; done
echo '{"type":"session","id":"s"}'
echo '{"type":"tool_execution_update","partialResult":"v ${K} x"}'
echo "stderr ${K}" >&2
[ -z "\${FAKE_SLEEP:-}" ] || { echo $$ >"$FAKE_ARGS.up"; sleep "$FAKE_SLEEP" & wait; exit 143; }
echo '{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"回复 ${K}"}]}}'
echo '{"type":"agent_end","messages":[]}'; echo '{"type":"agent_settled","aborted":false}'
exit \${FAKE_RC:-0}
`;
let T = "", n = 0;
// 外层 bgjob / pi-worker / pi 会话的环境不漏进来
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BGJOB_|PI_|AGENT_JOBS_DIR|TMUX|FAKE)/.test(k))) as Record<string, string>;
const env = (x: Record<string, string>) => ({
	...clean, PI_WORKER_NO_NOTE: "1", PI_CODING_AGENT_DIR: join(T, "agent"), PI_CRED_GUARD_SOURCES: join(root, "keys"),
	PI_WORKER_TEST_PI: join(root, "pi"), FAKE_ARGS: join(T, "args"), BGJOB_NO_CAFFEINATE: "1", ...x,
});
const start = (args: string[], x: Record<string, string> = {}, bin = "pi-worker") => Bun.spawn([join(repo, "bin", bin), ...args], { cwd: T, env: env(x), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
async function run(args: string[], x: Record<string, string> = {}, bin = "pi-worker") {
	const p = start(args, x, bin);
	const [out, err, rc] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	return { rc, out, err };
}
const text = (p: string) => readFileSync(join(T, p), "utf8");
const config = (o: unknown) => writeFileSync(join(T, "agent/pi-worker.json"), typeof o === "string" ? o : JSON.stringify(o));
const arg = (k: string) => { const a = text("args").split("\n"), i = a.indexOf(k); return i < 0 ? undefined : a[i + 1]; };
const meta = (run = "run") => Object.fromEntries(text(`${run}/meta.tsv`).split("\n")[0]!.split("\t").slice(1).map((f) => f.split(/=(.*)/s).slice(0, 2)));
const OPUS = { PI_WORKER_OPUS_DEFAULT: "swap", PI_PROVIDER: "anthropic", PI_MODEL: "claude-opus-5-5", PI_REASONING_LEVEL: "medium" };
async function until(ok: () => boolean) {
	for (let i = 0; i < 400; i++) { if (ok()) return; await Bun.sleep(50); }
	throw new Error("等不到");
}

beforeAll(async () => {
	writeFileSync(join(root, "keys"), `GW_TOKEN=${K}\n`);
	writeFileSync(join(root, "pi"), FAKE, { mode: 0o755 });
	T = root;
	await run(["-h"]); // 先把二进制编好
	await run(["-h"], {}, "bgjob");
});
beforeEach(() => { T = join(root, `t${++n}`); mkdirSync(join(T, "agent"), { recursive: true }); mkdirSync(join(T, "w")); writeFileSync(join(T, "spec.md"), "做\n"); });
afterAll(async () => {
	Bun.spawnSync(["tmux", "-L", sock, "kill-server"]);
	rmSync(root, { recursive: true, force: true });
});

// ---- 本机配置 ----
test("来源记 config：meta.tsv、输出、账本关联声明；带验收模式同样", async () => {
	config({ model: "p1/m1", thinking: "low" });
	const r = await run(["run", "spec.md"], { ...OPUS, BGJOB_LINKS_FILE: join(T, "l1") });
	expect(r).toMatchObject({ rc: 0, out: expect.stringContaining("model=p1/m1（config）thinking=low（config）") });
	const want = { model: "p1/m1", thinking: "low", model_src: "config", thinking_src: "config" };
	expect(meta()).toMatchObject(want);
	expect(JSON.parse(text("l1").split("\n")[0]!)).toMatchObject({ mode: "session", ...want });
	const c = await run(["--dir", "w", "--check", "test -e ../ok || { touch ../ok; false; }", "chain", "spec.md"], { BGJOB_LINKS_FILE: join(T, "l2") });
	expect(c.rc, c.err).toBe(0);
	expect(meta("chain")).toMatchObject(want);
	expect(JSON.parse(text("l2").split("\n")[0]!)).toMatchObject({ mode: "check", ...want });
});

test("只配档位：模型照旧（含 opus → Astra），档位用配置；只给 --model：档位仍用配置", async () => {
	config({ thinking: "low" });
	expect((await run(["run", "spec.md"], OPUS)).rc).toBe(0);
	expect(meta()).toMatchObject({ model: "openai-codex/gpt-6.3-astra", model_src: "astra-default", thinking: "low", thinking_src: "config" });
	expect((await run(["--model", "p2/m2", "r2", "spec.md"], OPUS)).rc).toBe(0);
	expect(meta("r2")).toMatchObject({ model: "p2/m2", model_src: "explicit", thinking: "low", thinking_src: "config" });
});

test("续问沿用 meta.tsv：配置改了、写坏了都不影响", async () => {
	config({ model: "p1/m1", thinking: "low" });
	expect((await run(["run", "spec.md"])).rc).toBe(0);
	for (const c of [{ model: "p9/m9", thinking: "max" }, "{"]) {
		config(c);
		expect((await run(["resume", "run", "再看看"])).rc).toBe(0);
		expect([arg("--model"), arg("--thinking")]).toEqual(["p1/m1", "low"]);
	}
});

test("config 来源的模型失败不换模型，配的就是 Astra 也不换", async () => {
	config({ model: "openai-codex/gpt-6.3-astra" });
	const r = await run(["run", "spec.md"], { ...OPUS, FAKE_RC: "3" });
	expect(r.rc).toBe(3);
	expect(r.out).not.toContain("回退");
	expect(meta()).toMatchObject({ model: "openai-codex/gpt-6.3-astra", model_src: "config" });
});

test("坏配置：带验收与 dispatch 都 exit 2 点名文件、不起任务；只重验不受影响", async () => {
	const jobs = { AGENT_JOBS_DIR: join(T, "jobs"), BGJOB_TMUX_L: sock };
	const chain = ["--dir", "w", "--check", "true", "run", "spec.md"];
	expect((await run(["--model", "p/m", ...chain])).rc).toBe(0);
	config({ model: "nope" });
	const vf = join(T, "vf");
	const r = await run(["--dir", "w", "--check", "true", "r2", "spec.md"], { BGJOB_VERDICT_FILE: vf });
	expect(r).toMatchObject({ rc: 2, err: expect.stringContaining(join(T, "agent/pi-worker.json")) });
	expect(readFileSync(vf, "utf8")).toStartWith("fail 本机配置");
	expect(await run(["dispatch", "j", ...chain], jobs)).toMatchObject({ rc: 2, err: expect.stringContaining("pi-worker.json") });
	expect(existsSync(join(T, "jobs/j"))).toBe(false);
	expect((await run(chain, { PI_WORKER_VERIFY_ONLY: "1" })).rc).toBe(0);
});

// ---- 打码 ----
const M = ["--model", "p/m"];
const redacted = (run: string, stem = "") => {
	for (const f of [`${stem || "run"}.jsonl`, stem ? `${stem}.err.log` : "err.log"]) {
		const t = text(`${run}/${f}`);
		expect(t, f).not.toContain(K);
		expect(t, f).toContain(MARK);
		if (f.endsWith(".jsonl")) for (const l of t.trim().split("\n")) JSON.parse(l);
	}
	expect(readdirSync(join(T, run)).filter((f) => f.includes("redact"))).toEqual([]); // 没有剩下的临时文件
};

test("正常、续问、--report、超时", async () => {
	expect((await run([...M, "--report", "rep.md", "run", "spec.md"])).rc).toBe(0);
	redacted("run");
	expect(text("rep.md")).toBe(`回复 ${MARK}\n`);
	expect((await run(["resume", "run", "再看看"])).rc).toBe(0);
	redacted("run", "resume-1");
	expect((await run([...M, "--timeout", "1", "slow", "spec.md"], { FAKE_SLEEP: "30" })).rc).toBe(124);
	redacted("slow");
});

for (const [name, hosted] of [["独立运行", false], ["bgjob 隔离环境里", true]] as const)
	test(`只给 pi-worker 发 TERM（${name}）：打码后退出`, async () => {
		const p = start([...M, "run", "spec.md"], { FAKE_SLEEP: "30", ...(hosted ? { AGENT_JOBS_DIR: join(T, "jobs"), BGJOB_TMUX_L: sock } : {}) });
		await until(() => existsSync(join(T, "args.up")) && text("args.up") !== "");
		p.kill("SIGTERM");
		await p.exited;
		redacted("run");
		const pi = Number(text("args.up"));
		if (hosted) process.kill(-pi, "SIGKILL"); // 隔离环境里 pi 由 bgjob 收，pi-worker 不管
		else expect(() => process.kill(pi, 0)).toThrow();
	});

test("链被 TERM：给正在跑的会话打码，仍是 143；pi 不理 TERM 也一样", async () => {
	for (const [dir, ignore] of [["c1", ""], ["c2", "1"]] as const) {
		rmSync(join(T, "args.up"), { force: true });
		const p = start([...M, "--dir", "w", "--check", "false", dir, "spec.md"], { FAKE_SLEEP: "30", FAKE_IGNORE_TERM: ignore });
		await until(() => existsSync(join(T, "args.up")) && text("args.up") !== "");
		p.kill("SIGTERM");
		expect(await p.exited).toBe(143);
		redacted(dir);
	}
});

test("bgjob stop：真的停任务后也不留明文", async () => {
	const jobs = { AGENT_JOBS_DIR: join(T, "jobs"), BGJOB_TMUX_L: sock, FAKE_SLEEP: "30" };
	for (const [name, args] of [["one", [...M, "run", "spec.md"]], ["chain", [...M, "--dir", "w", "--check", "false", "c", "spec.md"]]] as const) {
		rmSync(join(T, "args.up"), { force: true });
		expect((await run([name, [word(join(repo, "bin/pi-worker")), ...args].join(" ")], jobs, "bgjob")).rc).toBe(0);
		await until(() => existsSync(join(T, "args.up")) && text("args.up") !== "");
		expect((await run(["stop", name], jobs, "bgjob")).rc).toBe(0);
		redacted(name === "one" ? "run" : "c");
	}
});

test("打不了码（找不到 bun）：警告一行，结论与退出码不变，原文件不动", async () => {
	const r = await run([...M, "run", "spec.md"], { PI_BUN: "/nonexistent/bun", PI_WORKER_NO_GATE: "1" }); // pi-ok 自己也要 bun
	expect(r.rc).toBe(0);
	const warn = r.err.split("\n").filter((l) => l.includes("没有打码"));
	expect(warn).toHaveLength(1);
	expect(warn[0]).toContain(join(T, "run/run.jsonl"));
	expect(text("run/run.jsonl")).toContain(K);
});
