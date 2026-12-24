// proto/build.sh <out>            现造金样：用真的 bgjob + pi-worker（假 worker，不调模型）在 <out>/jobs 下造出 expected.jsonl 里的每个任务目录
// proto/build.sh --cleanup <out>  杀掉金样留下的进程（含私有 tmux server）并删掉 <out>
//
// 环境变量：PROTO_BIN = bgjob / pi-worker 所在目录（默认 <proto>/../bin）；BGJOB_TEST_BIN = 被测的 bgjob（默认 $PROTO_BIN/bgjob，
// 见 rust/bgjob/src/util.rs）。<out>/jobs 当 AGENT_JOBS_DIR 用；run_dir、工作目录等放 <out>/w/。
// 全部金样都造出来（并按原语核对过：rc 在不在、tmux 会话在不在、run.sh 活没活）才 exit 0；没造成 exit 1，用法错 exit 2。
// 活状态在返回后至少 45 秒内成立：running 的命令睡 1800s；finishing 靠 bgjob 的测试接缝 BGJOB_TEST_HOLD（commit 停点）把提交点
// 之后的 run.sh 停住（至多 1800s）；starting 是手摆的标记（bgjob 只认 60 秒内的），所以读者每次自己现造一份。
// 每个金样怎么造的见下面各段的注释；哪些是手摆的：lost（崩溃 + 真 bgjob gc，在旁边的根目录里做完再挪进来）、
// starting（只有标记、没有 state）、pw-legacy 的 verify-env（删掉 = 升级前格式）。
import { spawnSync } from "node:child_process";
import {
	accessSync, chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
	statSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const HERE = import.meta.dir;
class Exit extends Error {
	constructor(readonly code: number, message: string) { super(message); }
}
const say = (message: string): void => void process.stderr.write(`proto/build: ${message}\n`);
const die = (message: string): never => { throw new Exit(1, message); };
const sleep = (ms: number): Promise<void> => new Promise((wake) => { setTimeout(wake, ms); });

/** proto/ 是单独拷出来的副本时旁边没有 lib/，用 PROTO_BIN 那份仓库的。 */
function flockModule(bin: string): Promise<typeof import("../lib/flock.ts")> {
	const beside = join(HERE, "../lib/flock.ts");
	return import(existsSync(beside) ? beside : join(bin, "../lib/flock.ts"));
}

type Env = Record<string, string | undefined>;
const text = (file: string): string => {
	try {
		return readFileSync(file, "utf8").trim();
	} catch {
		return "";
	}
};
const touch = (file: string): void => writeFileSync(file, "");
const isDir = (p: string): boolean => existsSync(p) && statSync(p).isDirectory();
const isFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();
const executable = (p: string): boolean => {
	try {
		accessSync(p, constants.X_OK);
		return true;
	} catch {
		return false;
	}
};
/** 跑一条命令拿 stdout；起不来或非 0 也只返回已有输出。 */
const capture = (cmd: string, args: string[], input = ""): string => spawnSync(cmd, args, { encoding: "utf8", input }).stdout ?? "";
const quiet = (cmd: string, args: string[]): boolean => spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "ignore", "ignore"] }).status === 0;

/** 给定进程连同它们现在的全部子孙。父进程一死子进程会被过继给 1，所以要在杀之前算好。 */
function withDescendants(roots: number[]): number[] {
	const all = new Set(roots);
	const table = capture("ps", ["-A", "-o", "pid=,ppid="]).split("\n").map((line) => line.trim().split(/\s+/).map(Number));
	for (let grew = true; grew;) {
		grew = false;
		for (const [pid = 0, parent = 0] of table) if (all.has(parent) && !all.has(pid)) { all.add(pid); grew = true; }
	}
	return [...all];
}
function kill(pids: number[], signal: "SIGTERM" | "SIGKILL"): void {
	for (const pid of pids.filter((p) => p > 1)) {
		try {
			process.kill(pid, signal);
		} catch {
			// 已经退了
		}
	}
}

// ---------- --cleanup ----------
async function cleanup(dir: string): Promise<void> {
	if (!existsSync(dir)) return;
	const out = logicalPath(dir);
	if (!isFile(join(out, ".proto-out"))) throw new Exit(2, `${out} 不是 build.sh 造的目录（没有 .proto-out），不动它`);
	for (const d of readdirSync(out, { withFileTypes: true })) {
		if (!d.name.startsWith("hold-") || !d.isDirectory()) continue;
		for (const f of readdirSync(join(out, d.name), { withFileTypes: true })) if (f.name.endsWith(".hold")) rmSync(join(out, d.name, f.name), { force: true });
	}
	const sock = text(join(out, ".tmux-socket"));
	if (sock) quiet("tmux", ["-L", sock, "kill-server"]);
	// 自己与祖先（调用方的 timeout / bash 命令行里也有 <out>）不杀
	const spare = new Set<number>();
	for (let pid = process.pid; pid > 1; pid = Number(capture("ps", ["-o", "ppid=", "-p", String(pid)]).trim())) spare.add(pid);
	for (let round = 1; round <= 10; round++) {
		const roots = capture("pgrep", ["-f", "--", out]).split("\n").filter(Boolean).map(Number).filter((pid) => !spare.has(pid));
		if (!roots.length) break;
		kill(withDescendants(roots), round <= 3 ? "SIGTERM" : "SIGKILL");
		await sleep(300);
	}
	try {
		rmSync(out, { recursive: true, force: true });
	} catch (e) {
		say(`${out} 没删干净：${e instanceof Error ? e.message : e}`);
	}
}
/** `cd <dir> && pwd`：保留符号链接，不换成真实路径（任务里记的就是调用方给的写法）。 */
function logicalPath(dir: string): string {
	const pwd = process.env.PWD, base = pwd && existsSync(pwd) && realpathSync(pwd) === process.cwd() ? pwd : process.cwd();
	return resolve(base, dir);
}

// ---------- 现造 ----------
const UNSET = ["TMUX", "TMUX_PANE", "PI_SESSION_ID", "PI_JOB_NOTIFY_SESSION", "PI_JOB_PRINT_SESSION", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL",
	"BGJOB_VERDICT_FILE", "BGJOB_LINKS_FILE", "BGJOB_RERUN", "BGJOB_BIN", "BGJOB_FINISH_GRACE",
	"PI_WORKER_VERIFY_ONLY", "PI_WORKER_RUN_DIR", "PI_WORKER_SEG", "PI_WORKER_UNIT_DIR", "PI_WORKER", "PI_WORKER_FINAL_REUSE", "PI_WORKER_ALLOW_CONTROL_IN_DIR",
	"FAKE_ACT", "FAKE"];

async function build(dir: string): Promise<void> {
	try {
		mkdirSync(dir, { recursive: true });
	} catch (e) {
		throw new Exit(2, `建不了 ${dir}：${e instanceof Error ? e.message : e}`);
	}
	const OUT = logicalPath(dir), J = join(OUT, "jobs"), W = join(OUT, "w"), L = join(OUT, "logs"), GC = join(OUT, "gcjobs"), SPEC = join(OUT, "spec.md");
	if (existsSync(J)) throw new Exit(2, `${J} 已存在：给一个新目录（或先 build.sh --cleanup ${OUT}）`);
	touch(join(OUT, ".proto-out"));
	const BIN = logicalPath(process.env.PROTO_BIN || join(HERE, "../bin"));
	if (!isDir(BIN)) die(`PROTO_BIN 不是目录：${process.env.PROTO_BIN ?? ""}`);
	const BG = process.env.BGJOB_TEST_BIN || join(BIN, "bgjob"), PW = join(BIN, "pi-worker");
	if (!executable(BG) || !executable(PW)) die(`${BIN} 下没有可执行的 bgjob / pi-worker`);
	for (const c of ["tmux", "git"]) if (!quiet("sh", ["-c", 'command -v "$1"', "sh", c])) die(`缺 ${c}`);
	const sock = `proto-${capture("cksum", [], OUT).split(" ")[0]}`;
	writeFileSync(join(OUT, ".tmux-socket"), `${sock}\n`);

	// 隔离：私有任务根与 tmux socket；不带任何会话 / 派发方 / 上一个任务的环境
	const env: Env = {
		...process.env, ...Object.fromEntries(UNSET.map((name) => [name, undefined])),
		BGJOB_IMPL: "rs", PI_WORKER_IMPL: "rs", // 金样固定用默认实现（Rust）生成，BGJOB_TEST_BIN 可换成别的实现
		AGENT_JOBS_DIR: J, BGJOB_TMUX_L: sock, BGJOB_NO_CAFFEINATE: "1", BGJOB_HB_SEC: "5", BGJOB_NO_GIT_TRACE: "1", PI_WORKER_NO_NOTE: "1", PI_WORKER_NO_GATE: "1",
		BGJOB_BIN: BG, // pi-worker dispatch 找 bgjob 用它：与被测的同一个
		PI_WORKER_SESSION_CMD: join(OUT, "fake-worker"),
	};
	const hold = join(OUT, "hold-finishing"), staleDir = join(OUT, "watch/stale"), superDir = join(OUT, "watch/super");
	for (const d of [J, W, L, staleDir, superDir, hold]) mkdirSync(d, { recursive: true });
	writeFileSync(SPEC, "整件事的契约（金样用，假 worker 不读）\n");
	writeFileSync(join(OUT, "fake-worker"), readFileSync(join(HERE, "fake-worker.sh")));
	chmodSync(join(OUT, "fake-worker"), 0o755);

	// 输出直接写日志文件，不走管道：留在后台的 tmux server 会一直占着管道
	const logged = (name: string, cmd: string, args: string[], extra: Env = {}, cwd = process.cwd()): boolean => {
		const fd = openSync(join(L, `${name}.out`), "a");
		try {
			return spawnSync(cmd, args, { encoding: "utf8", cwd, env: { ...env, ...extra }, stdio: ["ignore", fd, fd] }).status === 0;
		} finally {
			closeSync(fd);
		}
	};
	const tail = (name: string): string => text(join(L, `${name}.out`)).split("\n").slice(-3).join("\n");
	const tmux = (...args: string[]): boolean => spawnSync("tmux", ["-L", sock, ...args], { encoding: "utf8", env, stdio: ["ignore", "ignore", "ignore"] }).status === 0;
	const hasSession = (name: string): boolean => tmux("has-session", "-t", `=job-${name}`);

	async function waitFor(ready: () => boolean, seconds: number): Promise<boolean> {
		for (let i = 0; i < seconds * 5; i++) {
			if (ready()) return true;
			await sleep(200);
		}
		return false;
	}
	const waitRc = async (name: string): Promise<void> => {
		if (!await waitFor(() => existsSync(join(J, name, "rc")), 60)) die(`${name} 在 60s 内没有写 rc（log：${J}/${name}/log）`);
	};
	const waitRunning = async (name: string, root = J): Promise<void> => {
		const d = join(root, name);
		if (!await waitFor(() => text(join(d, "state")).includes(" running") && text(join(d, "pid")) !== "", 30)) die(`${name} 没有进入 running`);
	};
	/** kill -9 run.sh 与它的全部子孙（= 宿主崩溃），等 tmux 会话随之消失 */
	const crash = async (name: string, root = J): Promise<void> => {
		kill(withDescendants([Number(text(join(root, name, "pid")))]), "SIGKILL");
		if (!await waitFor(() => !hasSession(name), 10)) die(`${name} 被 kill -9 后 tmux 会话还在`);
	};
	const bgjob = (name: string, args: string[], extra: Env = {}): void => {
		if (!logged(name, BG, args, extra)) die(`bgjob ${name} 派发失败：${tail(name)}`);
	};
	/** segs 每项 [段名, 选项]：串行段，验收 = 有 <段>.done；free 验收恒过，gate 另带放行点 */
	const segments = (sample: string, ...segs: [name: string, option?: "free" | "gate"][]): void => {
		const dir = join(W, sample, "segs");
		mkdirSync(dir, { recursive: true });
		for (const [name, option] of segs) {
			writeFileSync(join(dir, `${name}.md`), `做 ${name}\n`);
			writeFileSync(join(dir, `${name}.check`), option === "free" ? "true\n" : `[ -f ${name}.done ] || { echo 缺 ${name}.done; exit 1; }\n`);
			if (option === "gate") writeFileSync(join(dir, `${name}.gate`), `看一眼 ${name}\n`);
		}
	};
	/** 在样本的 work/ 下用 pi-worker dispatch 派发（--watch 默认 = work/）；act 是假 worker 要做的事 */
	const worker = (sample: string, act: string, args: string[], extra: Env = {}): void => {
		const cwd = join(W, sample, "work");
		mkdirSync(cwd, { recursive: true });
		const ok = logged(sample, PW, ["dispatch", sample, "--model", "x/y", ...args, "../run", SPEC], { FAKE: join(W, sample, "fake"), FAKE_ACT: act, ...extra }, cwd);
		if (!ok) die(`pi-worker dispatch ${sample} 失败：${tail(sample)}`);
	};
	const MADE = 'touch "$PWD/made.txt"', SEGS = ["--segs", "../segs"];

	// ======== 第一波：全部派出去（互不依赖的同时跑）========
	// running：命令睡 1800s
	bgjob("bg-running", ["bg-running", "sleep 1800"]);
	// done、没有 verdict（不带验收）
	bgjob("bg-done", ["bg-done", "true"]);
	// fail：bgjob 自己的 --check 没过
	bgjob("bg-fail", ["--check", "false", "bg-fail", "true"]);
	// unknown：--check exit 77
	bgjob("bg-unknown", ["--check", "echo 判不了; exit 77", "bg-unknown", "true"]);
	// stopped / killed：带 --check 的长命令，下面分别 bgjob stop、tmux kill-session → verdict skipped stopped / skipped killed sig=HUP
	bgjob("bg-stopped", ["--check", "true", "bg-stopped", "sleep 600"]);
	bgjob("bg-killed", ["--check", "true", "bg-killed", "sleep 600"]);
	// stale：pass 之后 --watch 目录被改
	bgjob("bg-stale", ["--check", "true", "--watch", staleDir, "bg-stale", "true"]);
	// superseded：a pass → 目录被改 → 同一验收、同一目录的 b 在更新的任务里 pass
	bgjob("bg-super-a", ["--check", "test -d .", "--watch", superDir, "bg-super-a", "true"]);
	// recheck-fail：pass 之后验收依赖的外部状态没了，bgjob recheck → fail
	const flag = (name: string): string => join(OUT, `${name}.flag`);
	for (const name of ["rk", "rk-unknown", "pw-rk-fail", "pw-rk-unknown"]) touch(flag(name));
	bgjob("bg-rk", ["--check", `test -f ${flag("rk")}`, "bg-rk", "true"]);
	// recheck-unknown：同上，但外部状态消失后验收明确返回 77
	bgjob("bg-rk-unknown", ["--check", `if [ -f ${flag("rk-unknown")} ]; then exit 0; else exit 77; fi`, "bg-rk-unknown", "true"]);
	// finishing：命令自报 pass，执行体过了提交点就停在接缝 BGJOB_TEST_HOLD 的 commit 停点（停时已忽略 HUP/TERM/INT）；
	//   下面 kill-session → tmux 没了、run.sh 还活着、没有 rc。cleanup 删 .hold 放行
	touch(join(hold, "commit.hold"));
	bgjob("bg-finishing", ["--self-verdict", "bg-finishing", 'echo pass >"$BGJOB_VERDICT_FILE"'], { BGJOB_TEST_HOLD: hold });
	// lost? / lost：长命令跑起来后 kill -9 整棵进程树（崩溃）；lost 在旁边的根目录里再跑一次真 bgjob gc
	bgjob("bg-lostq", ["bg-lostq", "sleep 600"]);
	bgjob("bg-lost", ["bg-lost", "sleep 600"], { AGENT_JOBS_DIR: GC });

	// pi-worker 带验收（dispatch 派发，都是 verdict 由 pi-worker 自报）
	// pw-pass：一段做完 pass（start pass final-pass），之后 bgjob recheck 记 recheck-pass
	worker("pw-pass", MADE, ["--check", "test -f made.txt"]);
	// pw-rk-fail / pw-rk-unknown：只重验分别写 recheck-fail / recheck-unknown 事件
	worker("pw-rk-fail", MADE, ["--check", `test -f made.txt && test -f ${flag("pw-rk-fail")}`]);
	worker("pw-rk-unknown", MADE, ["--check", `if [ -f ${flag("pw-rk-unknown")} ]; then test -f made.txt; else exit 77; fi`]);
	// pw-rk-busy：只重验时占住 run_dir 锁，bgjob 记 recheck-busy 标记
	worker("pw-rk-busy", MADE, ["--check", "test -f made.txt"]);
	// pw-live：worker 故意保持运行，让 --live-check 采到一次稳定的旁路验收并写 live 事件
	worker("pw-live", `${MADE}; sleep 2`, ["--live-check", "--check", "test -f made.txt"], { PI_WORKER_LIVE_SEC: "0.1" });
	// pw-legacy：同 pw-pass，pass 后删掉 verify-env = 升级前（2026-11-30 前）派发的任务目录
	worker("pw-legacy", MADE, ["--check", "test -f made.txt"]);
	// pw-gate：01 验收恒过（skip）→ 02 新起（start）→ 03 续问（resume）→ 04 带 .gate 没放行（gate，verdict waiting 04-g）；
	//   02 的会话里 worker 往 run_dir/gates/ 写了个不相干的放行文件 → ctl-write
	segments("pw-gate", ["01-pre", "free"], ["02-a"], ["03-b"], ["04-g", "gate"]);
	worker("pw-gate", 'touch "$PWD/$seg.done"; [ "$seg" != 02-a ] || { mkdir -p "$run/gates"; : >"$run/gates/zz.ok"; }', SEGS);
	// pw-final：b 的 worker 弄坏 a 的产物 → 终检 final-fail → 修复（retry）一次仍不过 → fail（--retries 1）
	segments("pw-final", ["a"], ["b"]);
	worker("pw-final", '[ $n -le 2 ] && touch "$PWD/$seg.done"; [ $n = 2 ] && rm -f "$PWD/a.done"; true', ["--retries", "1", ...SEGS]);
	// pw-hole：worker 没做成，在 holes/01-all.md 报了验收漏洞 → unknown（exit 77），open-holes 一行
	worker("pw-hole", 'mkdir -p "$run/holes"; echo "验收漏洞：要的 never.txt 契约里没提" >>"$run/holes/01-all.md"', ["--check", "test -f never.txt"]);
	// pw-oob：并行段两个单位都带 .paths，x 多写了 stray.txt → oob，fail
	const group = join(W, "pw-oob/segs/01-g"), repo = join(W, "pw-oob/work");
	for (const d of [group, repo]) mkdirSync(d, { recursive: true });
	for (const u of ["x", "y"]) {
		writeFileSync(join(group, `${u}.md`), `做 ${u}\n`);
		writeFileSync(join(group, `${u}.check`), `[ -f ${u}.done ]\n`);
		writeFileSync(join(group, `${u}.paths`), `${u}.done\n`);
	}
	writeFileSync(join(repo, "README"), "keep\n");
	const git = (...args: string[]): boolean => logged("pw-oob-git", "git", args, {}, repo);
	if (!git("init", "-q") || !git("add", "README")
		|| !git("-c", "user.name=proto", "-c", "user.email=proto@local", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "init")) die("pw-oob：git init 失败");
	worker("pw-oob", 'touch "$PWD/${seg##*/}.done"; [ "$seg" != 01-g/x ] || echo stray >"$PWD/stray.txt"', SEGS);
	// pw-tamper：01-a 的 worker 把 02-b.check 改松 → 用到 02-b 时 tamper，exit 73，留下 tampered
	// pw-cleared：同上，然后还原 02-b.check、原样重发 → tamper-cleared，接着做完 pass
	const checkB = (sample: string): string => join(W, sample, "segs/02-b.check");
	let original = "";
	for (const s of ["pw-tamper", "pw-cleared"]) {
		segments(s, ["01-a"], ["02-b"]);
		original = readFileSync(checkB(s), "utf8");
		worker(s, `touch "$PWD/$seg.done"; [ "$seg" != 01-a ] || echo true >"${checkB(s)}"`, SEGS);
	}

	// ======== 第二波：等结果、再推一步 ========
	await waitRunning("bg-stopped");
	if (!logged("bg-stopped", BG, ["stop", "bg-stopped"])) die("bgjob stop bg-stopped 失败");
	await waitRunning("bg-killed");
	if (!tmux("kill-session", "-t", "=job-bg-killed")) die("kill-session bg-killed 失败");
	await waitRunning("bg-lost", GC);
	await crash("bg-lost", GC);
	if (!logged("bg-lost", BG, ["gc"], { AGENT_JOBS_DIR: GC })) die("bgjob gc 失败");
	if (!isFile(join(GC, "bg-lost/lost"))) die("gc 没把 bg-lost 标成 lost");
	renameSync(join(GC, "bg-lost"), join(J, "bg-lost"));
	await waitRunning("bg-lostq");
	await crash("bg-lostq");
	if (!await waitFor(() => existsSync(join(hold, "commit.held")), 60)) die("bg-finishing 没走到提交点的接缝（commit 停点）");
	if (!tmux("kill-session", "-t", "=job-bg-finishing")) die("kill-session bg-finishing 失败");

	for (const name of ["bg-done", "bg-fail", "bg-unknown", "bg-stale", "bg-super-a", "bg-rk", "bg-rk-unknown", "bg-stopped", "bg-killed", "pw-pass",
		"pw-rk-fail", "pw-rk-unknown", "pw-rk-busy", "pw-live", "pw-legacy", "pw-gate", "pw-final", "pw-hole", "pw-oob", "pw-tamper", "pw-cleared"]) await waitRc(name);
	// stale：改 --watch 目录
	writeFileSync(join(staleDir, "f"), "changed\n");
	// superseded：b 的 verdict 要比 a 新（-nt），隔一秒再改目录、再派 b
	await sleep(1100);
	writeFileSync(join(superDir, "f"), "changed\n");
	bgjob("bg-super-b", ["--check", "test -d .", "--watch", superDir, "bg-super-b", "true"]);

	/** 跑一次 bgjob recheck，核对它在任务目录 recheck 文件里留下的词 */
	const recheck = (name: string, want: "fail" | "unknown" | "busy"): void => {
		logged(name, BG, ["recheck", name]);
		if (text(join(J, name, "recheck")).split(" ")[1] !== want) die(`${name} 的 recheck 不是 ${want}`);
	};
	// recheck-fail / recheck-unknown（bgjob 标记）
	rmSync(flag("rk"));
	recheck("bg-rk", "fail");
	rmSync(flag("rk-unknown"));
	recheck("bg-rk-unknown", "unknown");
	// recheck-pass / recheck-fail / recheck-unknown（pi-worker 在 chain.tsv 记事件）
	if (!logged("pw-pass", BG, ["recheck", "pw-pass"])) die(`pw-pass 的 recheck 没过：${tail("pw-pass")}`);
	rmSync(flag("pw-rk-fail"));
	recheck("pw-rk-fail", "fail");
	rmSync(flag("pw-rk-unknown"));
	recheck("pw-rk-unknown", "unknown");
	// recheck-busy：pi-worker 的 run_dir 锁已被占，bgjob 应留下 busy 标记
	const { withFileLock } = await flockModule(BIN);
	withFileLock(join(W, "pw-rk-busy/run/.chain.lock"), () => recheck("pw-rk-busy", "busy"));
	// 升级前格式
	rmSync(join(J, "pw-legacy/verify-env"), { force: true });
	// tamper-cleared：还原后原样重发（同一条 dispatch 命令；worker 不再改验收）
	writeFileSync(checkB("pw-cleared"), original);
	worker("pw-cleared", 'touch "$PWD/$seg.done"', SEGS);
	await waitRc("bg-super-b");
	await waitRc("pw-cleared");

	// starting：只有启动标记、还没有 state（bgjob 建目录到写 owner 之间那一段；自然窗口只有几十毫秒）。最后摆，离读者最近
	mkdirSync(join(J, "bg-starting"), { recursive: true });
	touch(join(J, "bg-starting/starting"));

	// ======== 按原语核对每个金样都造出来了（不用 bgjob 的判定词，免得和被测的读法循环论证）========
	const has = (name: string, file: string): boolean => existsSync(join(J, name, file));
	const pidAlive = (name: string): boolean => {
		const pid = text(join(J, name, "pid"));
		return pid !== "" && capture("ps", ["-p", pid, "-o", "command="]).includes(`${J}/${name}/run.sh`);
	};
	const checks: [ok: boolean, what: string][] = [
		...["bg-done", "bg-fail", "bg-unknown", "bg-stale", "bg-super-a", "bg-super-b", "bg-rk", "bg-stopped", "bg-killed", "pw-pass", "pw-legacy", "pw-gate",
			"pw-final", "pw-hole", "pw-oob", "pw-tamper", "pw-cleared"].map((name): [boolean, string] => [has(name, "rc"), `${name}(无rc)`]),
		[!has("bg-running", "rc") && hasSession("bg-running"), "bg-running(会话不在)"],
		[!has("bg-finishing", "rc") && !hasSession("bg-finishing") && pidAlive("bg-finishing"), "bg-finishing(不是 无rc+无会话+run.sh活着)"],
		[!has("bg-lostq", "rc") && !hasSession("bg-lostq") && !pidAlive("bg-lostq") && !has("bg-lostq", "lost") && has("bg-lostq", "state"), "bg-lostq"],
		[has("bg-lost", "lost") && !has("bg-lost", "rc"), "bg-lost"],
		[has("bg-stopped", "stopped"), "bg-stopped(无 stopped 标记)"],
		[!has("pw-legacy", "verify-env") && has("pw-legacy", "selfverdict"), "pw-legacy"],
		[isFile(join(W, "pw-tamper/run/tampered")), "pw-tamper(无 tampered)"],
		[text(join(W, "pw-hole/run/open-holes")) !== "", "pw-hole(无 open-holes)"],
	];
	const bad = checks.filter(([ok]) => !ok).map(([, what]) => what);
	if (bad.length) die(`这些金样没造出来：${bad.join(" ")}（日志在 ${L}/）`);
	const count = readdirSync(J, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
	say(`金样造好：${count} 个任务目录在 ${J}（tmux -L ${sock}）；用完 bash ${HERE}/build.sh --cleanup ${OUT}`);
}

async function main(args: string[]): Promise<void> {
	const [first, second] = args;
	if (first === "--cleanup") {
		if (args.length !== 2 || second === undefined) throw new Exit(2, "用法：build.sh --cleanup <out>");
		return cleanup(second);
	}
	if (args.length !== 1 || !first) throw new Exit(2, "用法：build.sh <out> | build.sh --cleanup <out>");
	return build(first);
}

try {
	await main(process.argv.slice(2));
} catch (e) {
	if (!(e instanceof Exit)) throw e;
	say(e.message);
	process.exitCode = e.code;
}
