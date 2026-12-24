// 任务结论（<任务目录>/result.json）：真 bgjob + 真 pi-worker（假 worker，不调模型）。
//   金样：每个已结束任务都有合 schema 的记录，删掉后由盘上文件推回同样的结论
//   bgjob：提交点各情形、写不进、同名重派、`bgjob result` 的退出码与补写
//   pi-worker：每种停法写进 <结论文件>.src 的原因代码与键
// 结论表逐行的分面在 rust/bgjob/src/result.rs 的单元测试里。跑法：bun test ./tests/result.test.ts（约 40s）
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { validate } from "./schema-lite.ts";

setDefaultTimeout(180_000);
const repo = resolve(import.meta.dir, "..");
const T = realpathSync(mkdtempSync(join(tmpdir(), "res-")));
const jobs = join(T, "jobs"), sock = `res-${process.pid}`;
const schema = JSON.parse(readFileSync(join(repo, "proto/result/result.schema.json"), "utf8"));
const text = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
const put = (p: string, s: string, mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); chmodSync(p, mode); return p; };

// 外层 bgjob / pi-worker / pi 会话的环境不漏进来
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BGJOB_|PI_|AGENT_JOBS_DIR|TMUX|FAKE)/.test(k))) as Record<string, string>;
Object.assign(base, { BGJOB_IMPL: "rs", PI_WORKER_IMPL: "rs", BGJOB_NO_CAFFEINATE: "1", BGJOB_NO_GIT_TRACE: "1", BGJOB_HB_SEC: "5", PI_WORKER_NO_NOTE: "1", PI_WORKER_NO_GATE: "1" });
type Run = { rc: number; out: string; err: string };
async function sh(argv: string[], env: Record<string, string> = {}, cwd = T): Promise<Run> {
	const p = Bun.spawn(argv, { env: { ...base, ...env }, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [out, err, rc] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	return { rc, out, err };
}
const bg = (args: string[], env: Record<string, string> = {}, cwd = T) => sh([join(repo, "bin/bgjob"), ...args], { AGENT_JOBS_DIR: jobs, BGJOB_TMUX_L: sock, ...env }, cwd);
const file = (n: string, f: string) => join(jobs, n, f);
async function ended(n: string) {
	for (let i = 0; i < 300; i++) { if (existsSync(file(n, "rc"))) return; await Bun.sleep(100); }
	throw new Error(`${n} 没有结束：${text(file(n, "log"))}`);
}
async function job(n: string, args: string[], cmd: string) {
	const r = await bg([...args, n, cmd]);
	if (r.rc) throw new Error(r.err);
	await ended(n);
	return record(n);
}
function record(n: string) {
	const r = JSON.parse(text(file(n, "result.json"))!);
	expect(validate(schema, r)).toEqual([]);
	expect(r.verdict.text).toBe(text(file(n, "verdict"))?.replace(/\n$/, "") ?? null);
	expect(r.attemptId).toBe(text(file(n, "attempt"))!.trim());
	return r;
}
const brief = (r: any) => [r.run, r.selfcheck, r.acceptance, r.reason.code, r.attention.join(",")].join(" ");

beforeAll(() => mkdirSync(jobs, { recursive: true }));
afterAll(async () => {
	await sh(["tmux", "-L", sock, "kill-server"]);
	rmSync(T, { recursive: true, force: true });
});

test("校验器自己会拒：缺字段、数字编号、词表外代码、等放行却不提醒", () => {
	const good = JSON.parse(text(join(repo, "proto/result/examples/timeout-artifact-pass.json"))!);
	expect(validate(schema, good)).toEqual([]);
	const { reason: _r, ...noReason } = good, { verdict: _v, ...noVerdict } = good;
	for (const bad of [noReason, noVerdict, { ...good, attemptId: 3 }, { ...good, reason: { code: "没有的" } }, { ...good, attention: ["interruption"] },
		{ ...good, reason: { code: "pending" } }, { ...good, evidence: {} }, { ...good, extra: 1 }]) expect(validate(schema, bad)).not.toEqual([]);
	expect(validate(schema, { ...good, reason: { code: "pending" }, attention: ["input"] })).toEqual([]);
});

test("原因词表与 schema 一致", () => {
	const words = text(join(repo, "proto/vocab/result-reason.txt"))!.trim().split("\n");
	expect(schema.properties.reason.properties.code.enum).toEqual(words);
});

test("金样：已结束的都有合 schema 的记录，删掉后推回来结论相同，影子草案不算记录", async () => {
	const out = join(T, "gold");
	const built = await sh(["bash", join(repo, "proto/build.sh"), out]);
	try {
		if (built.rc) throw new Error(built.err);
		const src = join(out, "jobs"), root = join(T, "copy");
		const done = readdirSync(src).filter((n) => existsSync(join(src, n, "rc")));
		expect(done.length).toBeGreaterThan(20);
		const was = new Map(done.map((n) => [n, JSON.parse(text(join(src, n, "result.json"))!)]));
		for (const [n, r] of was) expect([n, validate(schema, r)]).toEqual([n, []]);
		for (const n of readdirSync(src)) if (!was.has(n)) expect([n, existsSync(join(src, n, "result.json"))]).toEqual([n, false]);
		for (const n of done) cpSync(join(src, n), join(root, n), { recursive: true, filter: (p) => statSync(p).isFile() || statSync(p).isDirectory() });
		for (const n of done.slice(1)) rmSync(join(root, n, "result.json"));
		writeFileSync(join(root, done[1]!, "result.json"), JSON.stringify({ taskId: done[1], attemptId: 5, run: "completed" }));
		const fill = await bg(["result", "--backfill"], { AGENT_JOBS_DIR: root });
		expect(fill).toEqual({ rc: 0, out: `补写 ${done.length - 1} 个，已有 1 个，失败 0 个\n`, err: "" });
		for (const n of done) expect(JSON.parse(text(join(root, n, "result.json"))!)).toEqual(was.get(n));
	} finally {
		await sh(["bash", join(repo, "proto/build.sh"), "--cleanup", out]);
	}
});

test("提交点各情形", async () => {
	const pin = put(join(T, "pin.sh"), "true\n");
	const self = (line: string) => `echo '${line}' >"$BGJOB_VERDICT_FILE"`;
	const link = `echo '{"kind":"pi-worker","mode":"check","run_dir":"${T}/none"}' >>"$BGJOB_LINKS_FILE"`;
	const got = await Promise.all([
		job("self-pass", ["--self-verdict"], self("pass")),
		job("mismatch", ["--self-verdict"], `${self("pass")}; ${link}`),
		job("exit", [], "exit 3"),
		job("exit-check", ["--check", "true"], "exit 3"),
		job("t124", [], "exit 124"),
		job("t124-check", ["--check", "true"], "exit 124"),
		job("t124-self", ["--self-verdict"], `${self("fail 慢")}; exit 124`),
		job("reported", ["--self-verdict"], `${self("waiting 随便写的")}; exit 5`),
		job("pinned", ["--check", `bash ${pin}`, "--pin", pin], `echo false >${pin}`),
		job("ignored", ["--self-verdict"], self("fail 自报没过但 rc=0")),
	]);
	expect(got.map(brief)).toEqual([
		"completed pass unknown self-pass root_completion",
		"completed pass unknown self-pass-mismatch unverifiable",
		"failed unknown unknown task-exit failure",
		"failed unknown skipped task-exit failure",
		"timed_out unknown unknown timed-out interruption",
		"timed_out unknown skipped timed-out interruption",
		"timed_out fail unknown timed-out interruption",
		"completed unknown waiting reported approval",
		"completed unknown unknown check-changed unverifiable",
		"completed fail unknown no-check root_completion",
	]);
});

test("工作目录在启动前没了：照样有结论和退出码", async () => {
	const cwd = join(T, "vanish"), hold = join(T, "hold");
	mkdirSync(cwd); put(join(hold, "dispatch.hold"), "");
	const p = bg(["vanish", "true"], { BGJOB_TEST_HOLD: hold }, cwd);
	for (let i = 0; i < 100 && !existsSync(join(hold, "dispatch.held")); i++) await Bun.sleep(50);
	rmSync(cwd, { recursive: true }); rmSync(join(hold, "dispatch.hold"));
	await p; await ended("vanish");
	expect(text(file("vanish", "rc"))).toBe("1\n");
	expect(brief(record("vanish"))).toBe("failed unknown unknown start-failed failure");
});

test("result.json 写不进：log 里说明，verdict 与退出码照旧，之后能补", async () => {
	const d = join(jobs, "ro");
	expect((await bg(["--check", "exit 4", "ro", `mkdir ${d}/result.json.tmp`])).rc).toBe(0);
	await ended("ro");
	expect([text(join(d, "verdict")), text(join(d, "rc")), existsSync(join(d, "result.json"))]).toEqual(["fail exit=4\n", "0\n", false]);
	expect(text(join(d, "log"))).toContain("result.json 写入失败");
	const bad = await bg(["result", "--backfill"]);
	expect([bad.rc, bad.out]).toEqual([1, expect.stringMatching(/^补写 0 个，已有 \d+ 个，失败 1 个\n$/)]);
	rmSync(join(d, "result.json.tmp"), { recursive: true });
	const shown = await bg(["result", "ro"]);
	expect(brief(JSON.parse(shown.out))).toBe("completed unknown fail check-failed failure");
	expect(existsSync(join(d, "result.json"))).toBe(false);
	expect((await bg(["result", "--backfill"])).rc).toBe(0);
	expect(text(join(d, "result.json"))).toBe(shown.out);
});

test("同名重派清掉旧结论；没结束 / 没有 / 用法错的退出码；账本不多字段", async () => {
	const first = await job("again", ["--check", "false"], "true");
	expect((await bg(["again", "sleep 60"])).rc).toBe(0);
	expect(existsSync(file("again", "result.json"))).toBe(false);
	expect((await bg(["result", "again"])).rc).toBe(1);
	expect((await bg(["stop", "again"])).rc).toBe(0);
	const second = record("again");
	expect(brief(second)).toBe("interrupted unknown unknown stopped interruption");
	expect(second.attemptId).not.toBe(first.attemptId);
	const shown = await bg(["result", "again"]);
	expect(shown).toEqual({ rc: 0, out: text(file("again", "result.json"))!, err: "" });
	expect((await bg(["result", "没有"])).rc).toBe(1);
	for (const a of [[], ["a", "b"], ["--nope"], ["--backfill", "a"]]) expect((await bg(["result", ...a])).rc).toBe(2);
	const row = JSON.parse(text(join(jobs, "ledger.jsonl"))!.trim().split("\n").at(-1)!);
	expect(Object.keys(row).filter((k) => /^(result|reason|attempt)$/.test(k))).toEqual([]);
});

// ---------------- pi-worker 的原因 ----------------
const worker = put(join(T, "fake-worker"), `#!/usr/bin/env bash
seg=$(printf '%s\\n' "$@" | sed -n 's/.*【段 \\([^】]*\\)】.*/\\1/p' | head -1)
[ "$1" = resume ] && shift
while :; do case $1 in --*) shift 2;; *) break;; esac; done
run=$1; mkdir -p "$run/session"; : >"$run/session/s.jsonl"; name=\${seg##*/}
eval "$FAKE_ACT"
`, 0o755);
const spec = put(join(T, "spec.md"), "契约\n");
type Case = { segs?: Record<string, string>; act?: string; args?: string[]; prep?: (c: string) => void; env?: Record<string, string> };
async function chain(name: string, c: Case) {
	const d = join(T, "pw", name), vf = join(d, "vf");
	mkdirSync(join(d, "work"), { recursive: true }); mkdirSync(join(d, "segs"));
	for (const [f, s] of Object.entries(c.segs ?? { "a.md": "做", "a.check": "test -f a.done" })) put(join(d, "segs", f), s);
	c.prep?.(d);
	const r = await sh([join(repo, "bin/pi-worker"), "--retries", "0", ...(c.args ?? ["--segs", "../segs", "../run", spec])],
		{ PI_WORKER_SESSION_CMD: worker, FAKE_ACT: c.act ?? "touch $name.done", BGJOB_VERDICT_FILE: vf, SEGS: join(d, "segs"), ...c.env }, join(d, "work"));
	const src = (text(`${vf}.src`) ?? "").replace(/\n$/, "").split("\t");
	expect(src[0]).toBe(new Bun.CryptoHasher("sha256").update(readFileSync(vf)).digest("hex"));
	return [r.rc, text(vf)!.split(" ")[0]!.trim(), src[3], src[4]];
}
const seg = (...n: string[]) => Object.fromEntries(n.flatMap((k) => [[`${k}.md`, "做"], [`${k}.check`, `test -f ${k.split("/").at(-1)}.done`]]));

const table: Array<[string, Case, unknown[]]> = [
	["pass", {}, [0, "pass", "passed", ""]],
	["retries", { act: "true" }, [71, "fail", "retries-exhausted", "a"]],
	["unknown", { segs: { "a.md": "做", "a.check": "exit 77" } }, [77, "unknown", "check-unknown", "a"]],
	["hole", { act: 'mkdir -p "$run/holes"; echo "验收漏洞：写错" >>"$run/holes/a.md"' }, [77, "unknown", "hole", "a"]],
	["gate", { segs: { ...seg("a", "b"), "b.gate": "看" } }, [78, "waiting", "gate", "b"]],
	["pending", { segs: { ...seg("a"), "b.md": "做", "b.pending": "" } }, [78, "waiting", "pending", "b"]],
	["tampered", { act: 'echo true >"$SEGS/a.check"' }, [73, "fail", "tampered", "a"]],
	["usage", { args: ["--segs", "../没有", "../run", spec] }, [2, "fail", "usage", ""]],
	["no-contract", { args: ["--segs", "../segs", "../run", "../没有.md"] }, [2, "fail", "usage", ""]],
	["start-failed", { act: "exit 2" }, [2, "fail", "start-failed", "a"]],
	["busy", { act: "exit 75" }, [75, "fail", "busy", "a"]],
	["evidence", { prep: (d) => put(join(d, "run/contracts"), "占着目录的位置") }, [2, "fail", "evidence-write", ""]],
	["evidence-pass", { act: 'touch $name.done; rm -f "$run/chain.tsv"; mkdir "$run/chain.tsv"' }, [77, "unknown", "evidence-write", "a"]],
	["discover", { segs: { ...seg("a", "b"), "a.discover": "" }, act: 'touch $name.done; [ $name = a ] || rm -rf "$run/contracts"' }, [71, "fail", "discover-mismatch", "a"]],
	["one-unit", { segs: seg("g/x", "g/y"), act: "[ $name = x ] || touch $name.done" }, [71, "fail", "retries-exhausted", "g/x"]],
	["two-units", { segs: seg("g/x", "g/y"), act: "true" }, [71, "fail", "retries-exhausted", "g"]],
	["heaviest", { segs: seg("g/x", "g/y", "g/z"), act: "case $name in x) true;; y) exit 75;; z) exit 2;; esac" }, [2, "fail", "start-failed", "g/z"]],
	["unit-hole", { segs: seg("g/x", "g/y"), act: '[ $name = x ] || { mkdir -p "$PI_WORKER_RUN_DIR/holes/g"; echo "验收漏洞：写错" >>"$PI_WORKER_RUN_DIR/holes/g/y.md"; }' }, [77, "unknown", "hole", "g/y"]],
];
test("pi-worker 每种停法都带原因代码与键", async () => {
	const got = await Promise.all(table.map(async ([n, c]) => [n, await chain(n, c)]));
	expect(got).toEqual(table.map(([n, , want]) => [n, want]));
});
