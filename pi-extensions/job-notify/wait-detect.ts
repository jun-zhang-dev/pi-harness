/**
 * job-notify 等待闸门的命令判定（纯函数，基于 ../shell-lex/lex.ts 的顶层命令切分）。
 *
 * 起因（2026-11-15）：原来用正则在整条命令里找 `sleep N`，不识别引号和 heredoc，
 *   `git commit -qm "…前台 sleep 268→247…"` 被当成前台等待拦下。改为只看顶层、非后台的 sleep 命令。
 */
import { base, topLevelCommands } from "../shell-lex/lex.ts";

const UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };
const DUR = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/;

/** 顶层、前台的 sleep 中字面时长的最大秒数（一条 sleep 多个参数时按 GNU 语义相加）；没有则 0。`timeout 5 sleep 40` 算 40。 */
export function foregroundSleepSeconds(cmd: string): number {
	let max = 0;
	for (const c of topLevelCommands(cmd)) {
		if (c.bg || base(c.name) !== "sleep") continue;
		let sum = 0;
		for (const a of c.args) {
			const m = DUR.exec(a);
			if (m) sum += Number(m[1]) * UNIT[m[2]];
		}
		if (sum > max) max = sum;
	}
	return max;
}

// bgjob 的即时查询子命令：不派发，立即返回（`sleep 120; bgjob status t` 是前台等待后查询，不能当派发放行）
const BGJOB_QUERY = new Set(["ls", "status", "stale", "recheck", "result", "stop", "gc", "run", "help", "-h", "--help"]);

/** 命令本身在派发后台：顶层有 bgjob（查询子命令除外）/ nohup，或 tmux 带 new / new-session。 */
export function dispatchesToBackground(cmd: string): boolean {
	return topLevelCommands(cmd).some((c) => {
		const n = base(c.name);
		if (n === "bgjob") return !BGJOB_QUERY.has(c.args[0] ?? "");
		return n === "nohup" || (n === "tmux" && c.args.some((a) => a === "new" || a === "new-session"));
	});
}
