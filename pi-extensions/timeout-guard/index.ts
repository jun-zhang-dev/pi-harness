/**
 * timeout-guard —— 容易挂住、又没限时的 bash 调用自动补工具级 timeout 参数。
 *
 * 起因（2026-11-15 回放真实会话）：大量 ssh、curl、`pi -p` 没有任何限时；
 *   全局 AGENTS.md 的"可能挂住的命令用 timeout 包住"是文字规则。实测（pi 1.5.2）：bash 工具传了 timeout 参数时，
 *   超时会 SIGKILL 整个进程组并按时返回（即使有 setsid 逃逸的子进程占着 stdout）；不传则没有默认超时。
 *   所以只需给这些调用补 timeout 参数，不改命令本身。
 * 做法：
 *   tool_call：bash 未传 timeout，且顶层有 ssh/scp/sftp/rsync/curl/wget/nc/telnet/opencli/playwright-cli 或 `pi -p`
 *              而它自身没限时（timeout 前缀、curl -m/--max-time）→ 原地设 event.input.timeout（判定见 core.ts），不拦。
 *   tool_result：被注入的调用若超时，在第一段文本末尾说明这是自动加的默认超时，需要更久就显式传 timeout 或用 bgjob。
 *   默认秒数：PI_TIMEOUT_GUARD_SECONDS（调用时读取，须为正数，否则 600）。
 * 关闭：PI_TIMEOUT_GUARD=0（不注册任何处理器）；单条不想要限时就显式传一个够大的 timeout。
 * 日志：${PI_GUARD_LOG_DIR:-~/.pi/agent}/timeout-guard.jsonl（时间、动作、秒数、命令前 120 字符；每行另带 session/cwd/model/worker/run_dir 归属字段，经 ../guard-log/log.ts 写）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardLog } from "../guard-log/log.ts";
import { decideTimeout } from "./core.ts";

const log = (ctx: unknown, o: Record<string, unknown>) => guardLog("timeout-guard", ctx, o);

export const note = (seconds: number) =>
	`\n\n[timeout-guard: 这条命令没传 timeout，被自动加了默认超时 ${seconds} 秒（防止 ssh/curl/pi -p 等挂住）。` +
	"确实需要更久就给 bash 工具显式传 timeout 参数，或者用 bgjob 放后台跑。]";

export default function (pi: ExtensionAPI) {
	if (process.env.PI_TIMEOUT_GUARD === "0") return;
	const injected = new Map<string, number>();

	pi.on("tool_call", async (event, ctx) => {
		try {
			if (event.toolName !== "bash") return undefined;
			const input = event.input as Record<string, unknown>;
			if (typeof input.command !== "string") return undefined;
			const seconds = decideTimeout(input.command, input.timeout !== undefined && input.timeout !== null);
			if (seconds === undefined) return undefined;
			input.timeout = seconds;
			injected.set(event.toolCallId, seconds);
			log(ctx, { action: "inject", seconds, head: input.command.slice(0, 120) });
		} catch {}
		return undefined;
	});

	pi.on("tool_result", async (event) => {
		try {
			const seconds = injected.get(event.toolCallId);
			if (seconds === undefined) return;
			injected.delete(event.toolCallId);
			const content = event.content.slice();
			const idx = content.findIndex((c) => c.type === "text");
			const timedOut = content.some((c) => c.type === "text" && (c as { text: string }).text.includes("timed out"));
			if (idx < 0 || !timedOut) return;
			content[idx] = { type: "text", text: (content[idx] as { text: string }).text + note(seconds) };
			return { content };
		} catch { return; }
	});
}
