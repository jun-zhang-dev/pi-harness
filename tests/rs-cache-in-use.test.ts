// Rust 编译缓存壳（bin/pi-worker-rs、bin/bgjob-rs，共用 bin/bgjob-launch-rs.sh）：编出的是当前源码；编完清旧时，
// 正被进程使用的缓存二进制不删，闲置的删。12-14 真实发生过：链从缓存里的二进制运行，worker 改源码编出新的，
// 清理把链自己的那份删了，链进下一段调自己 → No such file or directory（rc=127），整链 exit 2。
// 在仓库副本与自己的缓存目录里做，不碰用户的缓存。每个程序真编译两次：正在用的一份，和触发清理的新的一份。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync, realpathSync, renameSync, utimesSync } from "node:fs";
import { Chain, PASSED } from "./lib/chain.ts";
import { installFakePi } from "./lib/fake-pi.ts";
import { Jobs } from "./lib/jobs.ts";
import { copyRepo } from "./lib/layout.ts";
import { BUILD_MS, sandbox, until } from "./lib/sandbox.ts";

setDefaultTimeout(BUILD_MS);
const box = sandbox("rs-cache-in-use"), REPO_COPY = box.path("repo"), CACHE = box.path("cache");
Object.assign(box.env, { XDG_CACHE_HOME: CACHE, PI_WORKER_NO_NOTE: "1", PI_WORKER_NO_GATE: "1" });
beforeAll(() => copyRepo(REPO_COPY, [...["pi-worker-rs", "bgjob-rs", "bgjob-launch-rs.sh", "pi-worker-note.md"].map((f) => `bin/${f}`), "config/agent-dispatchers.tsv"], ["piworker", "bgjob", "agentrt"]));

/** 一个 Rust 程序：源码在副本里，缓存在 <缓存>/<app>/rs/<键>/<exe>。 */
class Program {
	readonly shell: string;
	private readonly main: string;
	constructor(private readonly app: string, crate: string, private readonly exe: string) {
		this.shell = `${REPO_COPY}/bin/${app}-rs`;
		this.main = `${REPO_COPY}/rust/${crate}/src/main.rs`;
	}
	dir(key: string): string { return `${CACHE}/${this.app}/rs/${key}`; }
	bin(key: string): string { return `${this.dir(key)}/${this.exe}`; }
	keys(): string[] { return readdirSync(`${CACHE}/${this.app}/rs`).sort(); }
	/** 换一版源码：问它 __version 就答 version。修改时间写成很早以前，像 cp -p 换进来的：不许靠时间判断要不要重编。 */
	source(version: string): void {
		const text = readFileSync(this.main, "utf8").replace(/^\tif std::env::args.*__version.*\n/m, ""), head = "\nfn main() {\n";
		if (text.split(head).length !== 2) throw new Error(`${this.main} 里找不到唯一的 fn main`);
		const next = box.write(`${this.main}.next`, text.replace(head, `${head}\tif std::env::args().nth(1).as_deref() == Some("__version") { println!("${version}"); return; }\n`));
		utimesSync(next, 1e9, 1e9);
		renameSync(next, this.main);
	}
	/** 经壳问它是哪一版：没编过就编。返回答的话与当前的键。 */
	async ask(): Promise<{ version: string; key: string }> {
		const r = await box.run([this.shell, "__version"], {}, BUILD_MS);
		if (r.rc !== 0) throw new Error(`${this.shell} 退出 ${r.rc}：${r.out}`);
		const [pointer, ...more] = readdirSync(`${CACHE}/${this.app}/fast`);
		if (!pointer || more.length > 0) throw new Error(`${this.app} 的指针应该恰有一个：${[pointer, ...more].join(" ")}`);
		return { version: r.stdout.trim(), key: readFileSync(`${CACHE}/${this.app}/fast/${pointer}`, "utf8").split("\n")[0] ?? "" };
	}
	/** 改一份缓存上次用到的时间（epoch 秒）。 */
	used(key: string, at: number): void {
		box.write(`${this.dir(key)}/used`, "");
		utimesSync(`${this.dir(key)}/used`, at, at);
	}
	/** 照着一份已编好的再摆几份别的键：清理只留最近用过的 3 份，摆够了一次编译就触发，不必真编那么多次。 */
	spare(from: string, ...keys: string[]): void { for (const key of keys) cpSync(this.dir(from), this.dir(key), { recursive: true }); }
}
/** 进程正在运行的可执行文件，问系统，不看命令行。 */
function executable(pid: number): string {
	if (process.platform === "linux") return realpathSync(`/proc/${pid}/exe`);
	const out = spawnSync("lsof", ["-w", "-a", "-p", String(pid), "-d", "txt", "-Fn"], { encoding: "utf8", env: { ...process.env, PATH: `${process.env.PATH}:/usr/sbin` } }).stdout;
	return /^n(.*)$/m.exec(out)?.[1] ?? "";
}

/** 进程 pid 正从 inUse 那份运行时，换源码再编一次。它和闲置的那份都很久没用过，另有三份排在前面，所以只按“留最近 3 份”，两份旧的和刚用过的第 4 份都会删。 */
async function rebuildWhile(program: Program, name: string, inUse: string, pid: number): Promise<void> {
	expect(executable(pid), `${name} 前提：进程从那一份运行`).toBe(program.bin(inUse));
	const recent = ["recent1", "recent2", "recent3"], now = Date.now() / 1000;
	program.spare(inUse, "idle", "fourth", ...recent);
	for (const key of [inUse, "idle"]) program.used(key, 1e9);
	program.used("fourth", now + 600); // 时间写到将来：编译再慢，清理时也还算“一分钟内用过”
	for (const key of recent) program.used(key, now + 1200);
	program.source("第二版");
	const { version, key } = await program.ask();
	expect(version, `${name} 编出的是当前源码（修改时间比上一版还早）`).toBe("第二版");
	expect(key, `${name} 两次编出不同哈希`).not.toBe(inUse);
	expect(program.keys(), `${name} 正在用的目录没被清掉，刚用过的也不删；闲置的被清掉（清理照常生效）`).toEqual([key, inUse, "fourth", ...recent].sort());
	const old = await box.run([program.bin(inUse), "__version"]);
	expect(old, `${name} 留下的是原来那一份，还能运行`).toMatchObject({ rc: 0, stdout: "第一版\n" });
	expect(await program.ask(), `${name} 再调一次直接用编好的`).toEqual({ version: "第二版", key });
}

test("C1 pi-worker 的链在跑时重编：它的二进制还在，下一段照常调自己", async () => {
	const program = new Program("pi-worker", "piworker", "pi-worker"), c = new Chain(box, "c1", "s1", "s2");
	// 假 pi：记下起它的进程（链调自己起的会话）和再上一层（链），停住等放行，再交活
	installFakePi(box, `seg=s1; [ ! -e s1.done ] || seg=s2
echo "$PPID $(ps -o ppid= -p $PPID)" >${c.dir}/$seg.tmp; mv ${c.dir}/$seg.tmp ${c.dir}/$seg.up
while [ ! -e ${c.dir}/$seg.go ]; do sleep 0.05; done; touch $seg.done`);
	program.source("第一版");
	const a = await program.ask();
	expect(a.version, "C1 编出的是当前源码").toBe("第一版");
	const run = c.start({ command: [program.shell, "--model", "x/y", "--retries", "0", "--segs", c.segs, c.run, c.spec], env: { PI_WORKER_SESSION_CMD: "" } });
	/** 等链走到这一段、假 pi 停住；链先结束了就报错。返回会话与链的进程号。 */
	const reached = async (seg: string): Promise<number[]> => {
		const ended = run.done.then((r) => { throw new Error(`链没走到 ${seg} 就结束了（${r.rc}）：${r.out}`); });
		return (await Promise.race([ended, until(`${seg} 的假 pi 在跑`, () => c.exists(`${seg}.up`) && c.read(`${seg}.up`))])).trim().split(/\s+/).map(Number);
	};
	const [, chain = 0] = await reached("s1"); // C1 链已在第 1 段（假 pi 在跑）
	await rebuildWhile(program, "C1", a.key, chain);
	c.write("s1.go", "");
	const [session = 0] = await reached("s2");
	expect(executable(session), "C1 第 2 段的会话仍从原来那份起").toBe(program.bin(a.key));
	c.write("s2.go", "");
	expect(await run.done, "C1 放行后链进入第 2 段（再调自己）并 exit 0").toMatchObject({ ...PASSED, events: ["s1:start", "s1:pass", "s2:resume", "s2:pass", "s2:final-pass"] });
});

test("C2 bgjob 的任务在跑时重编：执行体的二进制还在，任务正常收尾", async () => {
	const program = new Program("bgjob", "bgjob", "bgjob-rs"), jobs = new Jobs(box, { bin: program.shell, env: { PI_SESSION_ID: "ciu" } });
	program.source("第一版");
	const b = await program.ask();
	expect(b.version, "C2 编出的是当前源码").toBe("第一版");
	const go = box.path("c2.go");
	await jobs.dispatch("--check", "true", "held", `while [ ! -e ${go} ]; do sleep 0.05; done`);
	await jobs.running("held");
	await rebuildWhile(program, "C2", b.key, Number(jobs.read("held", "pid"))); // 前提即“C2 执行体从 B1 运行”
	box.write(go, "");
	await jobs.done("held");
	expect([jobs.read("held", "rc"), jobs.read("held", "verdict")], "C2 放行后任务正常结束（rc=0、verdict pass）").toEqual(["0", "pass"]);
});
