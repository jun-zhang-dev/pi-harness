// 起真命令的测试共用的沙箱：临时目录、干净的环境、私有 jobs 目录与 tmux socket、起命令、等条件、收尾。
import { afterAll } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { socketOf, startedFile } from "./sweep.ts";

export const REPO = resolve(import.meta.dir, "../..");
/** 被测的两个程序；PI_WORKER_BIN、BGJOB_TEST_BIN 可换成别的实现跑同一套用例。 */
export const PI_WORKER = process.env.PI_WORKER_BIN || join(REPO, "bin/pi-worker");
export const BGJOB = process.env.BGJOB_TEST_BIN || join(REPO, "bin/bgjob");
/** 仓库可能放在带空格的目录里。手写的命令里用 word：特殊字符前加反斜杠；bgjob 从命令文本认 pi-worker，名字后面跟着引号就认不出。 */
export const word = (path: string): string => path.replace(/[^\w./:=,@%+-]/g, "\\$&");
/** 与程序自己拼出来的命令比对时用 quoted：有特殊字符才整个包单引号，规则同 pi-worker dispatch。 */
export const quoted = (path: string): string => (word(path) === path ? path : `'${path.replaceAll("'", "'\\''")}'`);

/** 等一个条件、等一条命令的上限。比用例的限时短，超了能说出在等什么；满载时赶上系统扫描，一次 stop 也要过一分钟。 */
const LIMIT_MS = 100_000;
/** 外层 pi 会话、bgjob 任务、git 钩子的环境不漏进被测命令。PI_BUN 只说 bun 在哪。 */
const OUTER = /^(BGJOB_|PI_(?!BUN$)|AGENT_|GIT_|TMUX|FAKE_|CC_GITHOOKS_ACTIVE$|SKIP_TESTS$|HARNESS_MAIN_OK$)/;

export type Env = Record<string, string>;
export interface Options { env?: Env; cwd?: string }
/** out 是标准输出接上标准错误。 */
export interface Done { rc: number | string; out: string; stdout: string }
/** 已经起来、还没等完的命令。 */
export interface Running { done: Promise<Done> }

type Maybe<T> = T | false | "" | undefined;
/** 反复看 probe，直到它给出真值，并返回这个值。超时就抛，说明在等什么。 */
export async function until<T>(what: string, probe: () => Maybe<T> | Promise<Maybe<T>>, limit = LIMIT_MS): Promise<T> {
	const deadline = Date.now() + limit;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`等了 ${limit / 1000} 秒没等到：${what}`);
		await Bun.sleep(25);
	}
}

export class Sandbox {
	/** 本沙箱所有命令共用的环境，测试可以往里加。 */
	readonly env: Env;
	private commands = 0;

	constructor(readonly dir: string) {
		const outer = Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !OUTER.test(e[0]));
		this.env = {
			...Object.fromEntries(outer),
			PATH: [this.path("fake"), join(REPO, "bin"), process.env.PATH].join(delimiter),
			PI_WORKER_IMPL: "rs", BGJOB_IMPL: "rs", // 不随调用者会话目录的 .pi 配置切换
			PI_CODING_AGENT_DIR: this.path("agent"),
			AGENT_JOBS_DIR: this.path("jobs"), BGJOB_TMUX_L: socketOf(dir), BGJOB_NO_CAFFEINATE: "1",
		};
		for (const d of ["fake", "agent", "jobs"]) mkdirSync(this.path(d));
	}

	path(...parts: string[]): string { return join(this.dir, ...parts); }
	exists(file: string): boolean { return existsSync(resolve(this.dir, file)); }
	read(file: string): string { return readFileSync(resolve(this.dir, file), "utf8"); }
	/** 写文件（目录自动建），返回绝对路径。 */
	write(file: string, text: string, mode = 0o644): string {
		const path = resolve(this.dir, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
		chmodSync(path, mode);
		return path;
	}
	/** 在 PATH 最前面放一个假命令，返回它的路径。 */
	fake(name: string, script: string): string { return this.write(`fake/${name}`, script, 0o755); }

	/** 起一条命令，不等它。输出落文件，所以留下的后台进程占着输出也不会拖住 done。 */
	start(cmd: string[], { env = {}, cwd = this.dir }: Options = {}, limit = LIMIT_MS): Running {
		const base = this.path(`cmd-${++this.commands}`);
		const fds = [openSync(`${base}.out`, "w"), openSync(`${base}.err`, "w")] as const;
		const p = Bun.spawn(cmd, { cwd, env: { ...this.env, ...env }, stdin: "ignore", stdout: fds[0], stderr: fds[1] });
		for (const fd of fds) closeSync(fd);
		appendFileSync(startedFile(this.dir), `${JSON.stringify({ pid: p.pid, word: cmd.at(-1)?.split("\n")[0] })}\n`);
		const output = (): string => readFileSync(`${base}.out`, "utf8") + readFileSync(`${base}.err`, "utf8");
		const finish = async (): Promise<Done> => {
			let late = false;
			const timer = setTimeout(() => { late = true; p.kill("SIGKILL"); }, limit);
			await p.exited;
			clearTimeout(timer);
			if (late) throw new Error(`${limit / 1000} 秒没跑完：${cmd.join(" ")}\n${output()}`);
			return { rc: p.signalCode ?? p.exitCode ?? "没有退出码", out: output(), stdout: readFileSync(`${base}.out`, "utf8") };
		};
		return { done: finish() };
	}
	run(cmd: string[], options?: Options, limit?: number): Promise<Done> { return this.start(cmd, options, limit).done; }

	/** 先把 Rust 二进制编好，免得第一条用例替编译背时间。放进 beforeAll，限时用 BUILD_MS。 */
	async build(...programs: string[]): Promise<void> {
		for (const program of programs) {
			const r = await this.run([program, "-h"], {}, BUILD_MS);
			if (r.rc !== 0) throw new Error(`${program} -h 退出 ${r.rc}：${r.out}`);
		}
	}

	/** 等 bgjob 任务结束：rc 是执行体最后写的，它在，结论与日志就都齐了。 */
	async jobDone(job: string): Promise<void> { await until(`任务 ${job} 写下 rc`, () => this.exists(`jobs/${job}/rc`)); }
	/** 任务结论的第一行。 */
	verdict(job: string): string { return this.read(`jobs/${job}/verdict`).split("\n")[0] ?? ""; }
}
export const BUILD_MS = 600_000;

/** 建一个沙箱，收尾已经安排好。在测试文件顶层调用一次；name 用测试文件名。 */
export function sandbox(name: string): Sandbox {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), `${name}-`)));
	const box = new Sandbox(dir);
	// 收尾进程守着这根命名管道，本进程一关或一死它就读到 EOF。经 sh 转一手放到后台、另起一个会话：
	// 用例超时时 bun 会杀掉自己直接起的进程，timeout 会杀整个进程组，都不该杀到它。
	const fifo = box.path("alive");
	execFileSync("mkfifo", [fifo]);
	const alive = openSync(fifo, "r+"), reader = openSync(fifo, "r");
	writeSync(alive, `${dir}\n`);
	spawn("/bin/sh", ["-c", '"$0" "$1" <&0 &', process.execPath, join(import.meta.dir, "sweep.ts")], { detached: true, stdio: [reader, "ignore", "inherit"] });
	closeSync(reader);
	afterAll(async () => {
		closeSync(alive);
		await until(`收尾进程清掉沙箱 ${dir}（原因见上面 sweep.ts 的报错）`, () => !existsSync(dir), LIMIT_MS); // 目录最后才删，没了就是都清干净了。平时不到半秒，机器满载时起个 ps 都要几秒
	}, LIMIT_MS + 20_000);
	return box;
}
