// bgjob 与 pi-worker 的约定，bgjob 这一侧：--verify-env 落盘与 recheck 的判定顺序（check.sh > verify-env > 升级前的旧分支 > unknown）、
// 自动识别手写的 pi-worker --check、自报 pass 在提交点经 pi-worker verdict 核对。真 bgjob、真 pi-worker、假 worker，不调模型。
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { Chain } from "./lib/chain.ts";
import { Jobs } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, PI_WORKER, REPO, sandbox, word } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("iface-bgjob");
Object.assign(box.env, { PI_WORKER_NO_NOTE: "1", PI_WORKER_NO_GATE: "1" });
const jobs = new Jobs(box);
beforeAll(() => box.build(BGJOB, PI_WORKER), BUILD_MS);

/** 重验一个任务：退出码与 recheck 文件里的词。任务名不要是别的任务名的开头，recheck 按前缀找。 */
async function recheck(job: string): Promise<[rc: number | string, word: string | undefined, out: string]> {
	const r = await jobs.run("recheck", job);
	return [r.rc, jobs.rechecked(job), r.out];
}

describe("E：--verify-env 与 recheck", () => {
	/** 一个自报结论的命令：平时记 full、写 ok、报 pass；带着 MYV=1 只重验，记 verify 与看到的结论文件、关联文件变量。 */
	function self(name: string): { command: string; log: () => string[]; ok: string } {
		const dir = box.path("e", name), ok = join(dir, "ok"), log = join(dir, "log");
		const script = box.write(join(dir, "vw.sh"), `if [ "\${MYV:-}" = 1 ]; then echo "verify \${BGJOB_VERDICT_FILE:-novf} \${BGJOB_LINKS_FILE:-nolf}" >>'${log}'; [ -f '${ok}' ]; exit; fi\necho "full \${BGJOB_LINKS_FILE:+有关联文件}" >>'${log}'; touch '${ok}'; echo pass >"$BGJOB_VERDICT_FILE"\n`);
		return { command: `bash ${script}`, log: () => readFileSync(log, "utf8").trimEnd().split("\n"), ok };
	}
	const FULL = "full 有关联文件", VERIFY = "verify novf nolf";

	test("带着声明的变量原样重跑；没有声明就 unknown，不重跑；有 check.sh 时只跑它", async () => {
		const a = self("a"), b = self("b"), c = self("c");
		const byCheck = box.path("e/bycheck");
		await Promise.all([
			jobs.finish("--self-verdict", "--verify-env", "MYV=1", "e1", a.command), jobs.finish("--self-verdict", "e4", b.command),
			jobs.finish("--self-verdict", "--verify-env", "MYV=1", "--check", `echo bycheck >>'${byCheck}'`, "e3", c.command),
		]);
		const e1 = "E1 verify-env 落盘一行；recheck 带变量原样重跑，去掉结论文件与关联文件变量";
		expect(box.read(jobs.path("e1", "verify-env")), e1).toBe("MYV=1\n");
		expect((await recheck("e1")).slice(0, 2), e1).toEqual([0, "ok"]);
		expect(a.log(), e1).toEqual([FULL, VERIFY]);
		rmSync(a.ok);
		expect((await recheck("e1")).slice(0, 2), "E1 重跑没过就是 fail").toEqual([1, "fail"]);

		const e5 = "E5 只有 --self-verdict：unknown，不重跑；没有 verify-env 文件";
		expect(jobs.has("e4", "verify-env"), e5).toBe(false);
		expect((await recheck("e4")).slice(0, 2), e5).toEqual([1, "unknown"]);
		expect(b.log(), e5).toEqual([FULL]);

		const e4 = "E4 有 check.sh 时先于 verify-env：recheck 跑 check.sh，不重跑命令";
		expect(box.read(byCheck), `${e4}（前提：派发那次跑过一遍）`).toBe("bycheck\n");
		expect((await recheck("e3")).slice(0, 2), e4).toEqual([0, "ok"]);
		expect([c.log(), box.read(byCheck)], e4).toEqual([[FULL], "bycheck\nbycheck\n"]);
	});

	test("重跑说判不了、在忙，就照记；结果文件整个换掉，不在原地改写；内容坏了是 unknown", async () => {
		const code = box.write("e/code", "77");
		await jobs.finish("--self-verdict", "--verify-env", "MYV=1", "e2", `if [ -n "\${MYV:-}" ]; then exit $(cat ${code}); else echo pass >"$BGJOB_VERDICT_FILE"; fi`);
		expect((await recheck("e2")).slice(0, 2), "E2 verify-env 重跑 exit 77 → unknown").toEqual([1, "unknown"]);
		// 旧结果的硬链接应始终读到旧版本；原地改写会同时改变它看到的内容
		const previous = box.path("e/previous-recheck"), old = box.read(jobs.path("e2", "recheck"));
		linkSync(jobs.path("e2", "recheck"), previous);
		box.write(code, "75");
		expect((await recheck("e2"))[1], "E3 verify-env 重跑 exit 75 → busy").toBe("busy");
		expect(readFileSync(previous, "utf8"), "E3a recheck 原子替换，不覆盖原 inode").toBe(old);
		expect(statSync(previous).ino, "E3a recheck 原子替换，不覆盖原 inode").not.toBe(statSync(jobs.path("e2", "recheck")).ino);
		box.write(code, "0");
		expect((await recheck("e2")).slice(0, 2), "前提：声明没坏时重跑得过").toEqual([0, "ok"]);
		box.write(jobs.path("e2", "verify-env"), "garbage\n");
		const [rc, word, out] = await recheck("e2");
		expect([rc, word], "E8 verify-env 内容坏了 → unknown（不当成 pi-worker 去猜）").toEqual([1, "unknown"]);
		expect(out, "E8 说明是格式不对").toContain("verify-env 格式不对");
	});

	test("写错的 --verify-env → 2，不建任务目录；--attach 时它也算同一个任务的一部分", async () => {
		const e6 = "E6 --verify-env 校验：不配 --self-verdict、没有 =、名字非法、给两次、缺值 → exit 2，不建任务目录";
		const wrong: [label: string, args: string[], why: string][] = [
			[e6, ["--verify-env", "A=1", "e5", "true"], "--verify-env 须配 --self-verdict"], [e6, ["--self-verdict", "--verify-env", "A", "e5", "true"], "--verify-env 要 NAME=VALUE"],
			[e6, ["--self-verdict", "--verify-env", "1A=1", "e5", "true"], "--verify-env 要 NAME=VALUE"], [e6, ["--self-verdict", "--verify-env", "A=1", "--verify-env", "B=1", "e5", "true"], "--verify-env 只能给一次"],
			[e6, ["--self-verdict", "--verify-env"], "bgjob"], ["E7 选项放在名字后（cmd 以 --verify-env 开头）→ exit 2", ["e5", "--verify-env", "A=1"], "--verify-env"],
		];
		for (const [label, args, why] of wrong) expect(await jobs.run(...args), `${label}：${args.join(" ")}`).toMatchObject({ rc: 2, stdout: "", out: expect.stringContaining(why) });
		expect(existsSync(jobs.path("e5")), `${e6}；E7`).toBe(false);

		const s = self("attach"), e9 = "E9 --attach：verify-env 不同 → exit 3；相同 → 已完成未重跑", attach = (value: string) => jobs.run("--attach", "--self-verdict", "--verify-env", `MYV=${value}`, "e9", s.command);
		await jobs.finish("--self-verdict", "--verify-env", "MYV=1", "e9", s.command);
		expect(await attach("2"), e9).toMatchObject({ rc: 3, out: expect.stringContaining("名字 e9 已被不同的") });
		expect(await attach("1"), e9).toMatchObject({ rc: 0, out: expect.stringContaining("未重跑") });
		expect(s.log(), e9).toEqual([FULL]);
	});
});

describe("A：带验收的 pi-worker 任务", () => {
	const CHECK = "test -f made.txt";
	/** 一个活：假 worker 在工作目录里写 made.txt，验收就是看它在不在。hand 是手写的整条命令。 */
	function work(name: string) {
		const c = new Chain(box, name), round = c.round("touch work/made.txt"), own = jobs.with({ env: round.env, cwd: c.dir });
		return { c, own, calls: () => round.calls().length, hand: `${word(PI_WORKER)} --model x/y --check '${CHECK}' --dir ${c.work} ${c.run} ${c.spec}`, env: round.env };
	}
	const VERIFY_ONLY = "PI_WORKER_VERIFY_ONLY=1";

	test("手写 pi-worker --check 也认得出；升级前的目录（没有 verify-env）照旧重验、照旧接得上", async () => {
		const w = work("hand");
		await w.own.finish("--strict", "a1", w.hand);
		const a1 = "A1 手写 'pi-worker --check …'：pass，派发时写下 selfverdict 与 verify-env=PI_WORKER_VERIFY_ONLY=1";
		expect([box.verdict("a1"), jobs.has("a1", "selfverdict"), jobs.read("a1", "verify-env"), w.calls()], a1).toEqual(["pass", true, VERIFY_ONLY, 1]);

		rmSync(jobs.path("a1", "verify-env")); // 变成升级前的目录
		const a4 = "A4 升级前的 pi-worker 目录（无 verify-env）：recheck 走旧分支只重验，不调 worker";
		expect((await recheck("a1")).slice(0, 2), a4).toEqual([0, "ok"]);
		rmSync(w.c.path("work/made.txt"));
		expect((await recheck("a1")).slice(0, 2), `${a4}；真的又验了一遍`).toEqual([1, "fail"]);
		expect(w.calls(), a4).toBe(1);
		expect(await w.own.run("--attach", "--strict", "a1", w.hand), "A5 升级前的目录：同一条命令 --attach → 已完成未重跑（不因缺 verify-env 判成不同任务）").toMatchObject({ rc: 0, out: expect.stringContaining("未重跑") });
		expect(w.calls(), "A5 未重跑").toBe(1);
	});

	test("显式给的 --verify-env 优先；不是 pi-worker 带验收的命令不写、也不猜", async () => {
		const w = work("explicit");
		await Promise.all([
			w.own.finish("--strict", "--verify-env", "CUSTOM=1", "a2", w.hand), jobs.finish("--strict", "a3", "echo pi-worker run"), jobs.finish("--self-verdict", "a5", 'echo pass >"$BGJOB_VERDICT_FILE"'),
		]);
		expect([jobs.read("a2", "verify-env"), box.verdict("a2")], "A2 自动识别时显式给的 --verify-env 优先（不配 --self-verdict 也行）").toEqual(["CUSTOM=1", "pass"]);
		expect([jobs.has("a3", "verify-env"), jobs.has("a3", "selfverdict"), jobs.state("a3")], "A3 不是 pi-worker 带验收的命令不写 verify-env / selfverdict").toEqual([false, false, "done rc=0"]);
		expect([box.verdict("a5"), ...(await recheck("a5")).slice(0, 2)], "A6 旧分支只认命令文本里的 pi-worker：别的 --self-verdict 命令仍 unknown").toEqual(["pass", 1, "unknown"]);
	});

	test("pi-worker dispatch 走完全程，重验不调 worker", async () => {
		const w = work("dispatched"), a7 = "A7 dispatch 端到端：pass、verify-env 落盘、recheck ok 且不调 worker";
		const r = await box.run([PI_WORKER, "dispatch", "a7", "--model", "x/y", "--check", CHECK, "--dir", "work", "run", "spec.md"], { cwd: w.c.dir, env: { ...w.env, BGJOB_BIN: BGJOB } });
		expect(r.rc, r.out).toBe(0);
		await jobs.done("a7");
		expect([box.verdict("a7"), jobs.read("a7", "verify-env"), w.calls()], a7).toEqual(["pass", VERIFY_ONLY, 1]);
		expect([...(await recheck("a7")).slice(0, 2), w.calls()], a7).toEqual([0, "ok", 1]);
	});
});

describe("X：自报 pass 在提交点经 pi-worker verdict 核对", () => {
	/** 自报 pass、并说自己跑过 run 这个 run_dir（mode 是带不带验收）的命令；before 在自报之前做。 */
	const claims = (mode: string, run: string, before = ""): string => `printf '{"kind":"pi-worker","t":1,"mode":"${mode}","run_dir":"${run}"}\\n' >>"$BGJOB_LINKS_FILE"; ${before} echo pass >"$BGJOB_VERDICT_FILE"`;
	/** 现在往 run 的 chain.tsv 写一条 final-pass。 */
	const passNow = (run: string): string => `printf '%s\\t01-all\\tfinal-pass\\t新\\n' "$(date '+%F %T')" >${run}/chain.tsv;`;
	const run = (name: string): string => { mkdirSync(box.path("x", name), { recursive: true }); return box.path("x", name); };
	const MISMATCH = (dir: string, why = ""): string => `fail 自报 pass，但 1 个带验收的 run_dir 没有匹配本次执行的 final-pass（自报 pass 与 run_dir 记录不符：${dir}${why}）`;

	test("本次执行期间有 final-pass 才认；一次会话的关联不核对", async () => {
		const old = run("old"), fresh = run("fresh");
		box.write(join(old, "chain.tsv"), "2026-01-01 00:00:00\t01-all\tfinal-pass\t旧的\n");
		await Promise.all([jobs.finish("--self-verdict", "x1", claims("check", old)), jobs.finish("--self-verdict", "x2", claims("segs", fresh, passNow(fresh))), jobs.finish("--self-verdict", "x3", claims("session", old))]);
		expect(box.verdict("x1"), "X2 final-pass 在任务开始之前 → fail …不符").toBe(MISMATCH(old));
		expect(box.verdict("x2"), "X3 任务开始之后有 final-pass（mode=segs）→ pass").toBe("pass");
		expect(jobs.read("x3", "links.jsonl"), "前提：关联真的记下了").toContain('"mode":"session"');
		expect(box.verdict("x3"), "X4 mode 不是 check/segs 的关联（一次会话）不核对 → pass").toBe("pass");
		expect(jobs.read("x2", "run.sh")?.split("\n"), "X5 run.sh 头部写着与 bgjob 同目录的 pi-worker（PW_BIN）").toContain(`PW_BIN=${word(`${REPO}/bin/pi-worker`)}`);
	});

	test("chain.tsv 读不了：按不符记 fail，注明核对不了", async () => {
		if (process.getuid?.() === 0) return; // root 读得了 000 的文件，造不出“读不了”
		const dir = run("unreadable");
		await jobs.finish("--self-verdict", "x4", claims("check", dir, `${passNow(dir)} chmod 000 ${dir}/chain.tsv;`));
		expect(box.verdict("x4"), "X6 pi-worker verdict exit ≥ 2（chain.tsv 读不了）→ 按不符记 fail，注明核对不了").toBe(MISMATCH(dir, "（pi-worker verdict exit 2，核对不了）"));
		chmodSync(join(dir, "chain.tsv"), 0o644);
	});

	test("找不到 pi-worker：按不符记 fail", async () => {
		// 单独拷出来的 bgjob 二进制，旁边没有 pi-worker；PATH 换成几个系统目录加一个只有常用工具的目录
		const printed = (await box.run([BGJOB], { env: { BGJOB_RS_PRINT_BIN: "1" } })).stdout.trim(), bin = box.path("no-pw/bin", basename(printed)), tools = box.path("no-pw/tools"), dir = run("no-pw");
		for (const d of [box.path("no-pw/bin"), tools]) mkdirSync(d, { recursive: true });
		copyFileSync(printed, bin);
		for (const tool of ["bash", "tmux", "git"]) symlinkSync(Bun.which(tool) ?? "", join(tools, tool));
		const PATH = `${tools}:/usr/bin:/bin:/usr/sbin:/sbin`, alone = jobs.with({ bin, env: { PATH } });
		expect((await box.run(["/bin/sh", "-c", "command -v bash && command -v pi-worker"], { env: { PATH } })).out, "X7 （前提）副本 PATH 里没有 pi-worker").toBe(`${tools}/bash\n`);
		await alone.finish("--self-verdict", "x5", claims("check", dir, passNow(dir)));
		const x8 = "X8 找不到 pi-worker → fail …不符（找不到 pi-worker）；run.sh 头部 PW_BIN 为空";
		expect(box.verdict("x5"), x8).toBe(MISMATCH(dir, "（找不到 pi-worker，核对不了）"));
		expect(jobs.read("x5", "run.sh")?.split("\n"), x8).toContain("PW_BIN=''");
	});

	test("bgjob 自己不读 chain.tsv，只经 pi-worker verdict", () => {
		const src = join(REPO, "rust/bgjob/src"), files = readdirSync(src).filter((f) => f.endsWith(".rs"));
		expect(files, "前提：找对了地方").toContain("runner.rs");
		expect(files.filter((f) => readFileSync(join(src, f), "utf8").includes("chain.tsv")), "X1 bgjob 执行体源码（rust/bgjob/src）不再出现 chain.tsv（注释也没有）").toEqual([]);
	});
});
