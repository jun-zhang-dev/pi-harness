/**
 * 问 bgjob 任务现在是什么状态（`bgjob status --json`，词见 proto/vocab/job-status.txt）。
 * “在不在跑”只由 bgjob 判（rust/bgjob/src/status.rs）；job-notify 从这里问，不看心跳、tmux、lost 标记自己推。
 * 问不到（bgjob 起不来、超时、输出看不懂）时返回原因，由读者说明，不猜。只读。
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { bgjob } from "./job-result.ts";

// 词表权威在 proto/vocab/job-status.txt；tests/job-status.test.ts 核对两边一致
export const STATUSES = ["running", "finishing", "starting", "done", "stopped", "killed", "lost", "lost?"] as const;
export type JobStatus = (typeof STATUSES)[number];

/** jobs 的顺序同 bgjob 的输出；指定了名字而 jobs 里没有的 = 没有这个任务。 */
export type StatusReply = { ok: true; jobs: Map<string, JobStatus> } | { ok: false; why: string };

/** 一次问一批：不给 names 就是任务根下全部。 */
export function readJobStatuses(root: string, names?: readonly string[], opts: { bin?: string; timeoutMs?: number } = {}): StatusReply {
	const timeout = opts.timeoutMs ?? 30_000;
	const p = spawnSync(opts.bin ?? bgjob(), ["status", "--json", ...(names ?? ["--all"])], {
		encoding: "utf8",
		timeout,
		killSignal: "SIGKILL",
		maxBuffer: 64 << 20,
		env: { ...process.env, AGENT_JOBS_DIR: resolve(root) },
	});
	const no = (why: string): StatusReply => ({ ok: false, why });
	if (p.error || p.status === null) {
		const code = (p.error as { code?: string } | undefined)?.code;
		return no(code === "ETIMEDOUT" || !p.error ? `bgjob status 超过 ${timeout / 1000} 秒没答完` : `bgjob 起不来：${p.error.message}`);
	}
	// 指定的名字有不存在的 → exit 1，输出照样完整
	if (p.status !== 0 && !(names && p.status === 1)) return no(`bgjob status 退出码 ${p.status}：${p.stderr.trim().split("\n")[0]?.slice(0, 200) ?? ""}`);
	const jobs = new Map<string, JobStatus>();
	const missing = new Set<string>();
	for (const line of p.stdout.split("\n")) {
		if (!line) continue;
		let o: { name?: unknown; status?: unknown } | null;
		try {
			o = JSON.parse(line) as typeof o;
		} catch {
			o = null;
		}
		const status = STATUSES.find((s) => s === o?.status);
		if (typeof o?.name === "string" && status) jobs.set(o.name, status);
		else if (typeof o?.name === "string" && o.status === "none") missing.add(o.name);
		else return no(`看不懂 bgjob status 的输出：${line.slice(0, 200)}`);
	}
	const lost = names?.find((n) => !jobs.has(n) && !missing.has(n));
	return lost === undefined ? { ok: true, jobs } : no(`bgjob status 没有回答 ${lost}`);
}
