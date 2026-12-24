// 真 bgjob 的任务：派发、停在停点、看任务目录与账本、造宿主崩溃。
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { BGJOB, type Done, type Env, type Options, type Running, type Sandbox, until } from "./sandbox.ts";
import { killAll } from "./sweep.ts";

export type Row = Record<string, unknown>;
/** `bgjob ls` 的一行；verdict 列没有结论时是 "-"。 */
export interface Listed { status: string; rc: string; verdict: string }
/** bgjob 的停点（BGJOB_TEST_HOLD）：env 给派发的那条命令，走到那里就停住，直到 release。 */
export interface Hold { env: Env; reached: () => Promise<unknown>; release: () => void }

export class Jobs {
	readonly root: string;
	/** root 是任务根，缺省用沙箱的；用例要跑 gc、ls 这类看整个根的命令时，各用各的。bin 换成别的 bgjob。 */
	constructor(readonly box: Sandbox, private readonly options: Options & { root?: string; bin?: string } = {}) {
		this.root = options.root ?? box.path("jobs");
	}
	/** 同一个任务根，换个调用方：别的会话、别的目录、别的 bgjob。 */
	with(options: Options & { bin?: string }): Jobs {
		return new Jobs(this.box, { ...this.options, ...options, env: { ...this.options.env, ...options.env } });
	}

	start(...args: string[]): Running {
		const { bin = BGJOB, env, cwd } = this.options;
		return this.box.start([bin, ...args], { env: { ...env, AGENT_JOBS_DIR: this.root }, ...(cwd ? { cwd } : {}) });
	}
	run(...args: string[]): Promise<Done> { return this.start(...args).done; }
	/** 派一个任务，返回 bgjob 打印的话；没派成就抛。 */
	async dispatch(...args: string[]): Promise<string> {
		const r = await this.run(...args);
		if (r.rc !== 0) throw new Error(`没派成（${r.rc}）：bgjob ${args.join(" ")}\n${r.out}`);
		return r.out;
	}
	/** 派一个任务（最后两个参数是名字和命令）并等它结束。 */
	async finish(...args: string[]): Promise<string> {
		const out = await this.dispatch(...args);
		await this.done(args.at(-2) ?? "");
		return out;
	}

	path(job: string, file = ""): string { return join(this.root, job, file); }
	has(job: string, file: string): boolean { return existsSync(this.path(job, file)); }
	/** 任务目录里的文件，去掉末尾换行；没有这个文件是 undefined。 */
	read(job: string, file: string): string | undefined { return this.has(job, file) ? readFileSync(this.path(job, file), "utf8").replace(/\n+$/, "") : undefined; }
	/** state 文件里时间后面的话，如 "done rc=0"。 */
	state(job: string): string | undefined { return this.read(job, "state")?.replace(/^\S+ /, ""); }
	/** 最近一次 recheck 的词。 */
	rechecked(job: string): string | undefined { return this.read(job, "recheck")?.split(" ")[1]; }
	/** 等任务结束：rc 是执行体最后写的，它在，结论、日志、账本就都齐了。 */
	done(job: string): Promise<unknown> { return until(`任务 ${job} 写下 rc（state 是 ${this.state(job)}）`, () => this.has(job, "rc")); }
	/** 等执行体声明在跑：从这时起它认停止信号。 */
	running(job: string): Promise<unknown> { return until(`任务 ${job} 声明 running`, () => this.state(job) === "running"); }

	/** `bgjob status` 的回答。 */
	async status(job: string): Promise<string> { return (await this.run("status", job)).stdout.trim(); }
	/** 等状态变成 status。已经是终局的不会再变，直接报错。 */
	becomes(job: string, status: string): Promise<unknown> {
		return until(`bgjob status ${job} 变成 ${status}`, async () => {
			const now = await this.status(job);
			if (now !== status && !["running", "starting", "finishing"].includes(now)) throw new Error(`${job} 该变成 ${status}，却已经是 ${now}`);
			return now === status;
		});
	}
	async ls(): Promise<Record<string, Listed>> {
		const [head = "", ...lines] = (await this.run("ls")).stdout.trimEnd().split("\n");
		if (!/^NAME +STATUS +RC +VERDICT/.test(head)) throw new Error(`bgjob ls 的表头不对：${head}`);
		return Object.fromEntries(lines.map((line) => {
			const [, name = "", status = "", rc = "", verdict = ""] = /^(\S+) +(\S+) +(\S+) +(.*?) +\d+  /.exec(line) ?? [];
			if (!name) throw new Error(`bgjob ls 这一行看不懂：${line}`);
			return [name, { status, rc, verdict }];
		}));
	}
	/** tmux 会话在不在，直接问 tmux。 */
	session(job: string): boolean {
		return spawnSync("tmux", ["-L", this.box.env.BGJOB_TMUX_L ?? "", "has-session", "-t", `=job-${job}`], { env: this.box.env }).status === 0;
	}

	/** 账本的全部行；有一行不是带 name 的 JSON 对象，或者最后一行没写完，就抛。 */
	ledger(): Row[] {
		const lines = readFileSync(join(this.root, "ledger.jsonl"), "utf8").split("\n");
		if (lines.pop() !== "") throw new Error("账本最后一行不完整");
		return lines.map((line, i) => {
			let row: unknown;
			try { row = JSON.parse(line); } catch { /* 下面一起报 */ }
			if (typeof row !== "object" || row === null || !("name" in row)) throw new Error(`账本第 ${i + 1} 行坏了（${line.length} 字）：${line.slice(0, 300)}`);
			return row as Row;
		});
	}
	rows(job: string): Row[] { return existsSync(join(this.root, "ledger.jsonl")) ? this.ledger().filter((row) => row.name === job) : []; }
	/** 任务在账本里唯一的一行；没有或多于一行就抛。 */
	row(job: string): Row {
		const [row, ...more] = this.rows(job);
		if (!row || more.length > 0) throw new Error(`账本里 ${job} 应该恰有一行，实际 ${row ? more.length + 1 : 0} 行`);
		return row;
	}
	meta(job: string): Row { return JSON.parse(readFileSync(this.path(job, "meta.json"), "utf8")) as Row; }

	/** 安排一个停点。id 区分同一个用例里的几个。 */
	hold(id: string, point: "dispatch" | "commit" | "finish"): Hold {
		const dir = `${this.root}.hold-${id}`, file = this.box.write(`${dir}/${point}.hold`, "");
		return { env: { BGJOB_TEST_HOLD: dir }, reached: () => until(`${id} 停在 ${point}`, () => existsSync(`${dir}/${point}.held`)), release: () => rmSync(file) };
	}
	/** 宿主崩溃：执行体和它的子孙一起 kill -9，谁都来不及写 rc；等 tmux 会话随之消失。 */
	async crash(job: string): Promise<void> {
		await this.running(job);
		killAll(Number(this.read(job, "pid")));
		await until(`${job} 的 tmux 会话消失`, () => !this.session(job));
	}
}

/** 目录里的全部文件与内容、修改时间，用来比“一点没动”。 */
export function tree(dir: string): Record<string, string> {
	return Object.fromEntries(readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map((name) => {
		const path = join(dir, name), s = statSync(path);
		return [name, s.isDirectory() ? "目录" : `${s.mtimeMs} ${readFileSync(path, "utf8")}`];
	}));
}
