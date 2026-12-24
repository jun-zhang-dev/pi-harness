/**
 * worker-guard —— worker 会话（PI_WORKER=1）里拦下往下派活的 bgjob / pi-worker / pmap 调用。
 *
 * 起因（2026-11-11/12 回放）：worker 会话多次自己起 bgjob 任务；这些任务随 worker 会话退出被杀，
 *   主会话也收不到通知。全局 AGENTS.md 与 worker 须知里"不再往下派"只是文字规则，做成机制。
 * 做法：tool_call 上对 bash，顶层命令里有派活调用（判定见 core.ts；bgjob ls/status/stale/result <名>、--help、pmap verify 等只读用法放行）
 *   → { block: true, reason }。不提供行内放行。
 * 生效条件：加载时 PI_WORKER=1 且 PI_WORKER_GUARD 不为 0；主会话不注册任何处理器。
 * 日志：${PI_GUARD_LOG_DIR:-~/.pi/agent}/worker-guard.jsonl（时间、命令前 120 字符；每行另带 session/cwd/model/worker/run_dir 归属字段，经 ../guard-log/log.ts 写）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardLog } from "../guard-log/log.ts";
import { workerBlockReason } from "./core.ts";

const log = (ctx: unknown, o: Record<string, unknown>) => guardLog("worker-guard", ctx, o);

export default function (pi: ExtensionAPI) {
	if (process.env.PI_WORKER !== "1" || process.env.PI_WORKER_GUARD === "0") return;

	pi.on("tool_call", async (event, ctx) => {
		try {
			if (event.toolName !== "bash") return undefined;
			const command = (event.input as Record<string, unknown>).command;
			if (typeof command !== "string") return undefined;
			const reason = workerBlockReason(command);
			if (!reason) return undefined;
			log(ctx, { head: command.slice(0, 120) });
			return { block: true, reason };
		} catch {
			return undefined;
		}
	});
}
