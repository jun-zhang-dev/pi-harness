/**
 * worker-guard 的纯函数部分（不碰 pi / 文件系统，便于测试）。
 *
 * 判定：顶层命令（引号、heredoc 正文、$(…)、注释里的不算，见 ../shell-lex/lex.ts；名字取文件名）中有往下派活的调用：
 *   bgjob     第一个参数不是 ls / status / stale / --help / -h（没有参数 = 打印用法，放行；status 带什么参数都只读，含 --json）；
 *             `result <名>` 只读，也放行；`result --backfill` 会写别的任务的目录，不放行
 *   pi-worker 第一个参数不是 --help / -h
 *   pmap      第一个参数不是 --help / -h / verify
 * nohup / setsid 只是包一层：看它后面的命令（`nohup bgjob …` 是最容易的绕法，2026-11-15 收回时补）。
 */
import { base, topLevelCommands } from "../shell-lex/lex.ts";

const ALLOW: Record<string, Set<string>> = {
	bgjob: new Set(["ls", "status", "stale", "--help", "-h"]),
	"pi-worker": new Set(["--help", "-h"]),
	pmap: new Set(["--help", "-h", "verify"]),
};

export const REASON =
	"已拦截：这是 worker 会话（PI_WORKER=1），不往下派活。bgjob / pi-worker / pmap 起的后台任务会随 worker 会话结束被终止，" +
	"主会话也收不到它们的通知，结果会丢。要做的事在当前会话前台做完：长命令直接前台跑（必要时给 bash 工具传 timeout 参数），" +
	"批量判断逐条或写脚本在前台跑。这条没有行内放行；确实需要后台任务的，写进最后的回复交给主会话。";

export function workerBlockReason(cmd: string): string | undefined {
	if (!cmd) return undefined;
	for (const c0 of topLevelCommands(cmd)) {
		let name = base(c0.name);
		let args = c0.args;
		while ((name === "nohup" || name === "setsid") && args.length) {
			name = base(args[0]);
			args = args.slice(1);
		}
		const allow = ALLOW[name];
		if (!allow) continue;
		const first = args[0];
		if (first === undefined && name === "bgjob") continue;
		if (first !== undefined && allow.has(first)) continue;
		if (name === "bgjob" && first === "result" && args.length === 2 && !args[1].startsWith("-")) continue;
		return REASON;
	}
	return undefined;
}
