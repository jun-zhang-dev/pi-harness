// 带验收模式（--segs / --check）的测试共用：假 worker（pi-worker“起一次会话”时调的命令）和一个用例的目录。不调模型。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type Done, PI_WORKER, type Sandbox, until } from "./sandbox.ts";

/**
 * 假 worker：记下参数，新起时建会话文件，然后执行 FAKE_ACT（一段 bash，缺省 finish），以它的退出码退出。
 * FAKE_ACT 里能用的变量：$n 这次运行里第几次被调（并行时先到先得）、$mode（start / resume）、$seg、$run、$holes（消息里给的漏洞文件）；
 * 函数：finish [段] 做完；hole [行] 往漏洞文件追加一行；hold 报到后停住等 Round.release()；wait_for <命令> 等到命令成功。
 */
const WORKER = `#!/usr/bin/env bash
[ -d "$FAKE" ] || { echo "假 worker：没有 FAKE 目录" >&2; exit 64; }
args=("$@") mode=start
if [ "$1" = resume ]; then mode=resume; shift; fi
while [[ $1 = --* ]]; do shift 2; done
run=$1 message=\${args[\${#args[@]}-1]} holes=
seg=\${message#*【段 } seg=\${seg%%】*}
if [[ $message = */holes/* ]]; then holes=\${message%%/holes/*} after=\${message#*/holes/}; holes=\${holes##*\\\`}/holes/\${after%%\\\`*}; fi
n=1; until mkdir "$FAKE/$n" 2>/dev/null; do n=$((n+1)); done
printf '%s\\0' "\${args[@]}" >"$FAKE/$n/args"
if [ $mode = start ]; then mkdir -p "$run/session"; : >"$run/session/s.jsonl"; fi
finish() { touch "$PWD/\${1:-$seg}.done"; }
hole() { [ -n "$holes" ] || { echo "假 worker：消息里没有漏洞文件的路径" >&2; exit 64; }; printf '%s\\n' "\${1:-验收漏洞：x.check — 写错了}" >>"$holes"; }
wait_for() { until "$@"; do sleep 0.05; done 2>/dev/null; }
hold() { echo $PPID >"$FAKE/$n/held"; wait_for test -e "$FAKE/go"; }
eval "\${FAKE_ACT:-finish}"
`;

type Env = Record<string, string>;
/** 假 worker 被调的一次。 */
export interface Call { mode: string; seg: string; run: string; args: string[]; message: string }
/** chain.tsv 的一行（时间一栏只核对格式）。 */
export interface Row { key: string; event: string; note: string }
/** calls 是“start a”这样的调用顺序，events 是这次运行往 chain.tsv 添的“a:start”，verdict 是结论文件的内容（没有就是 undefined），state 是 PROGRESS.md 的状态。 */
export interface Outcome extends Done { calls: string[]; events: string[]; verdict: string | undefined; state: string | undefined }
/** 整条链跑完、终检通过的样子。 */
export const PASSED = { rc: 0, verdict: "pass", state: "已完成：终检全部通过" };
/** 测试里提交用的 git 环境：不读本机配置，也就不触发本机钩子。 */
export const GIT: Env = {
	GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
};
export const sha1 = (text: string): string => new Bun.CryptoHasher("sha1").update(text).digest("hex");
interface Options { act?: string; flags?: string[]; check?: string; env?: Env; cwd?: string; command?: string[] }

const textOf = (file: string): string | undefined => (existsSync(file) ? readFileSync(file, "utf8") : undefined);

/** 一次运行：它自己的调用记录与结论文件。env 交给要跑的命令，不含结论文件；放进 bgjob 跑时直接用它。 */
export class Round {
	readonly env: Env;
	readonly verdictFile: string;
	constructor(private readonly dir: string, worker: string, act = "", env: Env = {}) {
		mkdirSync(dir, { recursive: true });
		this.env = { PI_WORKER_SESSION_CMD: worker, FAKE: dir, FAKE_ACT: act, ...env };
		this.verdictFile = env.BGJOB_VERDICT_FILE ?? join(dir, "verdict");
	}
	calls(): Call[] {
		const calls: Call[] = [];
		for (let text; (text = textOf(join(this.dir, `${calls.length + 1}`, "args"))) !== undefined; ) {
			const args = text.split("\0").slice(0, -1), message = args.at(-1) ?? "", mode = args[0] === "resume" ? "resume" : "start";
			let at = mode === "resume" ? 1 : 0;
			while (args[at]?.startsWith("--")) at += 2;
			calls.push({ mode, seg: /【段 (.*?)】/.exec(message)?.[1] ?? "", run: args[at] ?? "", args, message });
		}
		return calls;
	}
	/** 结论文件的内容，去掉行尾换行。 */
	verdict(): string | undefined { return textOf(this.verdictFile)?.replace(/\n$/, ""); }
	/** 等这些段的 worker 都停在 hold 上（同时在跑），返回链的进程号。 */
	async held(...segs: string[]): Promise<number> {
		const pid = (seg: string) => { const n = this.calls().findIndex((c) => c.seg === seg) + 1; return n > 0 && textOf(join(this.dir, `${n}`, "held"))?.trim(); };
		return Number(await until(`${segs.join("、")} 的 worker 都停住`, () => segs.every(pid) && pid(segs[0] ?? "")));
	}
	release(): void { writeFileSync(join(this.dir, "go"), ""); }
}

/** 一个用例的目录：spec.md 契约、segs/ 段目录、work/ 工作目录、run/ 即 run_dir。 */
export class Chain {
	readonly dir: string; readonly spec: string; readonly segs: string; readonly work: string; readonly run: string;
	private readonly worker: string;
	private rounds = 0;

	/** 每段的验收是“工作目录下有 <段>.done”。输出 CHECKOUT-<段>，脚本原文里没有这个连写，消息里见到它就是验收输出。 */
	constructor(private readonly box: Sandbox, name: string, ...segs: string[]) {
		this.dir = box.path(name);
		[this.segs, this.work, this.run] = [this.path("segs"), this.path("work"), this.path("run")];
		for (const d of [this.segs, this.work]) mkdirSync(d, { recursive: true });
		this.spec = this.write("spec.md", "整件事的契约 CONTRACT-BODY\n");
		this.worker = box.fake("worker", WORKER);
		for (const s of segs) this.seg(s);
	}
	path(...parts: string[]): string { return join(this.dir, ...parts); }
	exists(file: string): boolean { return existsSync(this.path(file)); }
	read(file: string): string { return readFileSync(this.path(file), "utf8"); }
	write(file: string, text: string): string { return this.box.write(this.path(file), text); }

	/** 加一段，或并行段的一个单位（“段/单位”）。 */
	seg(key: string, check = `[ -f ${key}.done ] || { echo "缺 ${key}.done CHECK"OUT-${key}; exit 1; }`): void {
		mkdirSync(join(this.work, key, ".."), { recursive: true });
		this.write(`segs/${key}.md`, `做 ${key} SEGTEXT-${key}\n`);
		this.check(key, check);
	}
	/** 给并行段加几个单位。 */
	units(group: string, ...names: string[]): this { for (const n of names) this.seg(`${group}/${n}`); return this; }
	/** 换掉一段的验收。 */
	check(key: string, script: string): void { this.write(`segs/${key}.check`, `${script}\n`); }

	/** 把工作目录变成 git 仓库，提交这些文件。 */
	repo(files: Record<string, string>): void {
		for (const [file, text] of Object.entries(files)) this.write(`work/${file}`, text);
		for (const args of [["init", "-q"], ["add", ...Object.keys(files)], ["commit", "-qm", "base"]]) execFileSync("git", args, { cwd: this.work, env: { ...this.box.env, ...GIT } });
	}

	round(act?: string, env?: Env): Round { return new Round(this.path(`round-${++this.rounds}`), this.worker, act, env); }
	/** 起一次。缺省跑整个段目录；check 换成 --check 单个活；command 换掉整条命令。 */
	start({ act, flags = [], check, env, cwd = this.work, command }: Options = {}): Round & { done: Promise<Outcome> } {
		const round = this.round(act, env), before = this.rows().length;
		const what = check === undefined ? ["--segs", this.segs] : ["--check", check];
		const running = this.box.start(command ?? [PI_WORKER, ...flags, ...what, this.run, this.spec], { cwd, env: { ...round.env, BGJOB_VERDICT_FILE: round.verdictFile } });
		const done = running.done.then((r): Outcome => ({
			...r, calls: round.calls().map((c) => `${c.mode} ${c.seg}`), events: this.rows().slice(before).map((e) => `${e.key}:${e.event}`),
			verdict: round.verdict(), state: this.exists("run/PROGRESS.md") ? this.progress().state : undefined,
		}));
		return Object.assign(round, { done });
	}
	go(options?: Options): Promise<Outcome> { return this.start(options).done; }
	/** 只重验：不调模型、不写结论。 */
	verify(options: Options = {}): Promise<Outcome> { return this.go({ ...options, env: { PI_WORKER_VERIFY_ONLY: "1", ...options.env } }); }

	/** chain.tsv 的全部行；有一行不是“时间、段、事件、附注”四列就抛。 */
	rows(): Row[] {
		const lines = (textOf(this.path("run/chain.tsv")) ?? "").split("\n");
		if (lines.pop() !== "") throw new Error("chain.tsv 最后一行不完整");
		return lines.map((line) => {
			const m = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\t([^\t]+)\t([^\t]+)\t([^\t]*)$/.exec(line);
			if (!m) throw new Error(`chain.tsv 这一行格式不对：${JSON.stringify(line)}`);
			return { key: m[1] ?? "", event: m[2] ?? "", note: m[3] ?? "" };
		});
	}
	/** 某个段最后一次某事件的附注。 */
	note(key: string, event: string): string | undefined { return this.rows().filter((r) => r.key === key && r.event === event).at(-1)?.note; }
	/** run/tampered 记下的被改文件（相对段目录）与启动时、被改成的哈希；没有这个文件是 undefined，有一行不是五列就抛。 */
	tampered(): { key: string; file: string; was: string; now: string }[] | undefined {
		return textOf(this.path("run/tampered"))?.trimEnd().split("\n").map((line) => {
			const [, key = "", file = "", was = "", now = "", ...more] = line.split("\t");
			if (!now || more.length > 0) throw new Error(`tampered 这一行不是五列：${JSON.stringify(line)}`);
			return { key, file: relative(this.segs, file), was, now };
		});
	}
	/** PROGRESS.md：状态、每段一行的状态、“停下”一节、全文。 */
	progress(): { state: string; segs: Record<string, string>; stop: string; text: string } {
		const text = this.read("run/PROGRESS.md");
		return {
			state: /^- 状态：(.*)$/m.exec(text)?.[1] ?? "", text, stop: /^## 停下\n\n([^]*?)\n\n事件流水/m.exec(text)?.[1] ?? "",
			segs: Object.fromEntries([...text.matchAll(/^\| \d+ \| (.*?) \| (.*?) \| .*? \|$/gm)].map((m) => [m[1] ?? "", m[2] ?? ""])),
		};
	}
}
