/**
 * 读一个已结束 bgjob 任务的结论（<任务目录>/result.json，字段与词义见 proto/result/README.md）。
 * 结论只由 bgjob 写；job-notify 从这里读，只看结构里的词，不从判词文字、chain.tsv、退出码推“过没过”。
 *
 * 没有合格记录的（升级前结束的任务、影子期的草案）问 `bgjob result <名>`，由写入方推导，本模块不自己推、不写盘。
 * 只用与本文件同一份仓库里的 bin/bgjob：不认识 result 子命令的旧版会把它当成派发一个名叫 result 的任务。
 */
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 词表权威在 proto/vocab/；tests/result-readers.test.ts 核对两边一致
export const RUNS = ["running", "completed", "failed", "timed_out", "interrupted", "unknown"] as const;
export const ACCEPTANCES = ["pass", "fail", "unknown", "waiting", "skipped"] as const;
export const CODES = [
	"passed", "self-pass", "no-check", "task-exit", "check-failed", "check-unknown", "check-changed", "self-pass-mismatch",
	"stopped", "killed", "timed-out", "retries-exhausted", "discover-mismatch", "out-of-bounds", "gate", "pending", "hole",
	"tampered", "evidence-write", "usage", "start-failed", "busy", "reported",
] as const;
export type Run = (typeof RUNS)[number];
export type Acceptance = (typeof ACCEPTANCES)[number];
export type Code = (typeof CODES)[number];

export interface JobResult {
	attemptId: string;
	run: Run;
	acceptance: Acceptance;
	reason: { code: Code; key?: string };
	attention: string[];
	/** verdict 文件的首词与全文；没有该文件都是 null。首词是词表里的词，全文只用来给人看。 */
	verdict: { word: Acceptance | null; text: string | null };
}

const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const oneOf = <T extends string>(words: readonly T[], v: unknown): T | undefined => words.find((w) => w === v);

/** 形状不对（含影子草案：attemptId 是数字、没有 reason）返回 null。 */
export function parseJobResult(raw: string): JobResult | null {
	let o: Record<string, unknown>;
	try {
		o = obj(JSON.parse(raw));
	} catch {
		return null;
	}
	const reason = obj(o["reason"]);
	const verdict = obj(o["verdict"]);
	const run = oneOf(RUNS, o["run"]);
	const acceptance = oneOf(ACCEPTANCES, o["acceptance"]);
	const { text } = verdict;
	if (typeof o["attemptId"] !== "string" || !run || !acceptance || typeof reason["code"] !== "string") return null;
	if (!Array.isArray(o["attention"]) || !(typeof text === "string" || text === null)) return null;
	return {
		attemptId: o["attemptId"],
		run,
		acceptance,
		// 常驻的读者（pi 进程）可能比 bgjob 旧：不认识的新代码按“没给代码”处理
		reason: { code: oneOf(CODES, reason["code"]) ?? "reported", ...(typeof reason["key"] === "string" ? { key: reason["key"] } : {}) },
		attention: o["attention"].filter((x) => typeof x === "string"),
		verdict: { word: oneOf(ACCEPTANCES, verdict["word"]) ?? null, text },
	};
}

/** 与本文件同一份仓库里的 bin/bgjob。 */
export const bgjob = (): string => join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "bin", "bgjob");

/** 任务的结论；没结束、没有这个任务、或怎么都读不出时为 null。只读。 */
export function readJobResult(jobDir: string): JobResult | null {
	const d = resolve(jobDir);
	try {
		readFileSync(join(d, "rc"), "utf8"); // 有 rc 才算结束
	} catch {
		return null;
	}
	try {
		const r = parseJobResult(readFileSync(join(d, "result.json"), "utf8"));
		if (r) return r;
	} catch {
		// 没有记录：下面问 bgjob
	}
	const p = spawnSync(bgjob(), ["result", basename(d)], { encoding: "utf8", timeout: 30_000, env: { ...process.env, AGENT_JOBS_DIR: dirname(d), BGJOB_IMPL: "rs" } });
	return p.status === 0 ? parseJobResult(p.stdout) : null;
}

/** 判词第一行，给人看用。 */
export function verdictLine(r: JobResult | null): string | null {
	const { text } = r?.verdict ?? { text: null };
	return text?.split("\n")[0]?.trim() || null;
}
