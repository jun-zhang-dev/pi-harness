// pi-worker 给外面用的两个子命令：verdict（chain.tsv 的唯一对外读法：退出码 0/1/2，只读）与 dispatch（拼出 bgjob 的参数）。
// bgjob 用记参数的桩，不派任务。bgjob 那一侧（--verify-env、recheck、提交点核对）在 iface-bgjob.test.ts。
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tree } from "./lib/jobs.ts";
import { copyRepo } from "./lib/layout.ts";
import { BGJOB, BUILD_MS, type Done, type Env, REPO, sandbox, quoted } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("iface"), PW = join(REPO, "bin/pi-worker");
beforeAll(() => box.build(PW, BGJOB), BUILD_MS);

describe("V：pi-worker verdict", () => {
	const T0 = 1_796_000_000, HOURS = 8, TZ = "Asia/Shanghai"; // chain.tsv 记本地时间；故意不用 UTC，按 UTC 读就会差 8 小时
	const at = (s: number): string => new Date((T0 + s + HOURS * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ");
	const chain = (name: string, ...rows: (string | [seconds: number, event: string])[]): string => {
		box.write(`runs/${name}/chain.tsv`, rows.map((r) => `${typeof r === "string" ? r : `${at(r[0])}\t01-all\t${r[1]}\t附注`}\n`).join(""));
		return box.path("runs", name);
	};
	const verdict = (args: string[], env: Env = {}): Promise<Done> => box.run([PW, "verdict", ...args], { env: { TZ, ...env } });
	const code = async (...args: string[]) => (await verdict(args)).rc;
	const since = (seconds: number, run: string) => code("--since", `${T0 + seconds}`, run);

	test("有 final-pass（在 --since 之后）→ 0，没有 → 1", async () => {
		const pass = chain("pass", [-120, "start"], [-100, "final-pass"]), v1 = "V1 有 final-pass 不给 since → 0；since 在前 → 0；since 在后 → 1";
		expect([await code(pass), await since(-101, pass), await since(-100, pass), await since(-99, pass)], v1).toEqual([0, 0, 0, 1]);
		const two = chain("two", [-900, "final-pass"], [-500, "final-fail"], [-10, "final-pass"]), v2 = "V2 多次 final-pass：只要有一次 ≥ since 就算（中间的 final-fail 不影响）";
		expect([await since(-60, two), await since(-5, two)], v2).toEqual([0, 1]);
		const last = chain("fail-last", [-10, "final-pass"], [-5, "final-fail"]);
		expect(await since(-60, last), `${v2}；后面又 final-fail 也不影响`).toBe(0);
		const none = chain("none", [-120, "fail"], [-100, "final-fail"], "坏行"), v3 = "V3 只有 final-fail / 坏行 → 1；没有 chain.tsv / run_dir 不存在 → 1";
		mkdirSync(box.path("runs/empty"));
		expect([await code(none), await code(box.path("runs/empty")), await code(box.path("runs/nosuch"))], v3).toEqual([1, 1, 1]);
	});

	test("用法错、读不了 → 2，与没过（1）分开；-h 打印用法", async () => {
		const run = chain("usage", [-10, "final-pass"]), v4 = "V4 用法错 → 2：缺 run_dir、多给参数、--since 非整数 / 缺值、不认识的选项";
		for (const args of [[], [run, "extra"], ["--since", "-1", run], ["--since", "abc", run], ["--since"], ["--bogus", run]]) expect(await verdict(args), `${v4}：${args}`).toMatchObject({ rc: 2, stdout: "", out: expect.stringContaining("pi-worker verdict") });
		const usage = "用法：pi-worker verdict [--since <epoch秒>] [--attempt <编号>] <run_dir>   # 有 final-pass（符合所给条件）→ 0，没有 → 1，用法错 → 2\n";
		expect(await verdict(["-h"]), "W2 pi-worker verdict -h 打印用法、exit 0").toMatchObject({ rc: 0, stdout: usage });
		if (process.getuid?.() === 0) return; // root 读得了 000 的文件，造不出“读不了”
		const unreadable = chain("unreadable", [-10, "final-pass"]);
		expect(await code(unreadable), "前提：读得了的时候是 0").toBe(0);
		chmodSync(join(unreadable, "chain.tsv"), 0);
		expect(await verdict([unreadable]), "V5 chain.tsv 读不了 → 2（不是 1：核对不了与没过分开）").toMatchObject({ rc: 2, out: expect.stringContaining("读不了") });
	});

	test("只读，也不理会重验与结论文件的环境变量", async () => {
		const run = chain("readonly", [-10, "final-pass"]), before = tree(run), file = box.path("verdict-file");
		expect(await verdict([run], { PI_WORKER_VERIFY_ONLY: "1", BGJOB_VERDICT_FILE: file }), "V6 PI_WORKER_VERIFY_ONLY / BGJOB_VERDICT_FILE 在环境里也照常（在环境处理之前分流）").toMatchObject({ rc: 0, out: "" });
		expect(existsSync(file), "V6 不写结论文件").toBe(false);
		expect(Object.keys(before)).toEqual(["chain.tsv"]);
		expect(tree(run), "V7 只读：run_dir 下没有多出文件（不建 .chain.lock）").toEqual(before);
	});
});

/** 记参数的 bgjob 桩：第一项是它自己的路径。放在 path，返回路径。 */
const stub = (path: string): string => box.write(path, `#!/usr/bin/env bash\nprintf '%s\\0' "$0" "$@" >"$STUB_OUT"\necho "stub:$STUB_TAG"; exit "\${STUB_RC:-0}"\n`, 0o755);
interface Sent extends Done { called: boolean; by: string; options: string[]; name: string; command: string }
let sent = 0;
/** pi-worker dispatch 一次，看桩收到了什么。 */
async function dispatch(args: string[], { env = {}, cwd = box.dir, pw = PW }: { env?: Env; cwd?: string; pw?: string } = {}): Promise<Sent> {
	const out = box.path(`stub-${++sent}`), r = await box.run([pw, "dispatch", ...args], { cwd, env: { STUB_OUT: out, STUB_TAG: "x", BGJOB_BIN: box.path("stub"), ...env } });
	const argv = existsSync(out) ? readFileSync(out, "utf8").split("\0").slice(0, -1) : [];
	return { ...r, called: argv.length > 0, by: argv[0] ?? "", options: argv.slice(1, -2), name: argv.at(-2) ?? "", command: argv.at(-1) ?? "" };
}
const FIXED = ["--strict", "--self-verdict", "--verify-env", "PI_WORKER_VERIFY_ONLY=1"], SELF = join(REPO, "bin/pi-worker-rs"); // dispatch 把选中的实现写进命令，重验不再重新选

describe("D：pi-worker dispatch", () => {
	beforeAll(() => { stub("stub"); for (const d of ["w/a dir", "w/cwd"]) mkdirSync(box.path(d), { recursive: true }); });
	const cwd = box.path("w/cwd"), up = box.path("w");

	test("参数原样往返，与 locale 无关", async () => {
		const weird = "it's \"q\" $HOME `id` \\ 中文\ttab\n换行 * ? [x] ~ ! #", args = ["--check", weird, "--dir", box.path("w/a dir"), "--retries", "1", "rel/run", "spec 1.md", "", "-x"];
		const r = await dispatch(["n1", ...args], { cwd });
		const back = await box.run(["bash", "-c", `printf '%s\\0' ${r.command}`]);
		expect(back.stdout.split("\0").slice(0, -1), "D1 参数原样往返（引号 / $ / 反引号 / 中文 / 制表符 / 换行 / glob / 空串 / 相对路径）").toEqual([SELF, ...args]);
		expect([r.rc, r.options, r.name], "D2 bgjob 参数顺序：--strict --self-verdict --verify-env PI_WORKER_VERIFY_ONLY=1 --watch <--dir 绝对路径> <名> <命令>").toEqual([0, [...FIXED, "--watch", box.path("w/a dir")], "n1"]);
		for (const LC_ALL of ["C", "en_US.UTF-8", "zh_CN.UTF-8"]) expect((await dispatch(["n1", ...args], { cwd, env: { LC_ALL } })).command, `D3 生成的命令与 locale 无关（C / en_US.UTF-8 / zh_CN.UTF-8 逐字节相同）：${LC_ALL}`).toBe(r.command);
	});

	test("安全的字符不加引号；--watch 的缺省、给定与不要", async () => {
		const plain = await dispatch(["n2", "--check", "test -f x", "--model", "a/b", "run", "spec.md"], { cwd });
		expect(plain.command, "D4 安全字符不加引号，便于人读").toBe(`${quoted(SELF)} --check 'test -f x' --model a/b run spec.md`);
		expect(plain.options, "D5 没有 --dir → --watch 当前目录").toEqual([...FIXED, "--watch", cwd]);
		const given = await dispatch(["--attach", "--stall", "0", "--watch", "cwd", "--watch", "a dir", "n3", "--dir", "cwd", "--segs", "s", "run"], { cwd: up });
		expect([given.options, given.name], "D6 --attach / --stall 0 透传；给了 --watch 只用给的（相对路径转绝对、可重复）").toEqual([[...FIXED, "--attach", "--stall", "0", "--watch", cwd, "--watch", box.path("w/a dir")], "n3"]);
		const none = await dispatch(["--no-watch", "n4", "--dir", "cwd", "--segs", "s", "run"], { cwd: up });
		expect([none.options, none.name], "D7 --no-watch → 不带 --watch").toEqual([FIXED, "n4"]);
	});

	test("用法错 → 2，不调 bgjob", async () => {
		const wrong: [label: string, args: string[], why: string][] = [
			["D8 名字前给 pi-worker 的选项 → exit 2（选项放名字后）", ["--dir", "cwd", "n5", "--check", "x", "run", "spec.md"], "不认识的选项 --dir"],
			["D9 --check 只出现在位置参数之后（不是选项）→ 仍算没有 --check，exit 2，不调 bgjob", ["n6", "--dir", "cwd", "run", "spec.md", "--", "--check", "x"], "只用于带验收模式"],
			["D10 --watch 与 --no-watch 同给 / 缺名字 → exit 2", ["--watch", "cwd", "--no-watch", "n7", "--segs", "s", "run"], "--watch 与 --no-watch 不能同时给"],
			["D10 --watch 与 --no-watch 同给 / 缺名字 → exit 2", [], "用法：pi-worker dispatch"],
		];
		for (const [label, args, why] of wrong) expect(await dispatch(args, { cwd: up }), label).toMatchObject({ rc: 2, stdout: "", called: false, out: expect.stringContaining(why) });
		expect(await dispatch(["n5", "--dir", "cwd", "--check", "x", "run", "spec.md"], { cwd: up }), "写对了就会调").toMatchObject({ rc: 0, called: true });
	});

	test("bgjob 的输出与退出码原样透传", async () => {
		// 不显式选实现：显式选时入口会往标准错误多打一行“dispatch 走 … 版”
		const r = await box.run(["env", "-u", "PI_WORKER_IMPL", PW, "dispatch", "n8", "--check", "true", "run", "spec.md"], { env: { STUB_OUT: box.path("d11"), STUB_TAG: "rc5", STUB_RC: "5", BGJOB_BIN: box.path("stub") } });
		expect(r, "D11 bgjob 的输出与退出码原样透传").toMatchObject({ rc: 5, out: "stub:rc5\n" });
	});

	test("用哪个 bgjob：BGJOB_BIN → 与 pi-worker 真身同目录 → PATH", async () => {
		copyRepo(box.path("real"), ["bin/pi-worker", "bin/pi-worker-rs", "bin/bgjob-launch-rs.sh"], ["piworker", "agentrt"]);
		symlinkSync(box.path("real/bin/pi-worker"), box.path("link-pw"));
		const beside = stub("real/bin/bgjob"), onPath = stub("pathbin/bgjob"), PATH = `${box.path("pathbin")}:${box.env.PATH}`, args = ["n9", "--check", "true", "run", "spec.md"];
		const go = (env: Env) => dispatch(args, { env: { PATH, BGJOB_BIN: "", ...env }, pw: box.path("link-pw") });
		expect(await go({ BGJOB_BIN: box.path("stub") }), "前提：给了 BGJOB_BIN 就用它").toMatchObject({ rc: 0, by: box.path("stub") });
		const real = await go({});
		expect(real, "D12 没设 BGJOB_BIN：用 pi-worker 真身（跟软链接）同目录的 bgjob，不用 PATH 上的").toMatchObject({ rc: 0, by: beside, command: `${box.path("real/bin/pi-worker-rs")} --check true run spec.md` });
		rmSync(beside);
		expect(await go({}), "D13 真身同目录没有 bgjob → 走 PATH").toMatchObject({ rc: 0, by: onPath });
		expect(await go({ BGJOB_BIN: box.path("nosuch") }), "D14 BGJOB_BIN 指向不存在的文件 → exit 2").toMatchObject({ rc: 2, called: false, out: expect.stringContaining("找不到 bgjob") });
	});
});

test("W1 -h：两边的帮助都写着这几个接口", async () => {
	const pw = await box.run([PW, "-h"]), bg = await box.run([BGJOB, "-h"]), label = "W1 -h：pi-worker 有 dispatch / verdict，bgjob 有 --verify-env";
	expect([pw.rc, bg.rc], label).toEqual([0, 0]);
	for (const word of ["pi-worker dispatch", "pi-worker verdict"]) expect(pw.stdout, label).toContain(word);
	expect(bg.stdout, label).toContain("--verify-env");
});
