/**
 * browser-guard —— 不让 agent 直接占用用户手工打开的 Chrome 窗口/标签页。
 *
 * 起因（2026-12-02）：playwright-cli 裸 `attach --extension` 把 agent 标签开进用户当前窗口并激活；
 *   opencli `browser bind` 直接接管用户当前标签页。用户要求：agent 只在新开的窗口里用浏览器，用完关闭。
 * 做法：tool_call 上对 bash，顶层命令命中（判定见 core.ts）→ { block: true, reason }，理由里给出替代命令。无行内放行。
 *   关闭由 bin/pw-attach 保证（--close；忘了关时 idle 超时 + 后台看守自动解组关窗）。
 * 2026-12-05 加：opencli twitter / opencli browser 打开 x.com、twitter.com 一律拦（X 账号因登录态自动读取被锁），理由里给 fxtwitter 替代。
 * 关闭：PI_BROWSER_GUARD=0（全部）；只关 X 这条：PI_BROWSER_GUARD_X=0。
 * 日志：${PI_GUARD_LOG_DIR:-~/.pi/agent}/browser-guard.jsonl（时间、命令前 120 字符；每行另带 session/cwd/model/worker/run_dir 归属字段，经 ../guard-log/log.ts 写）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardLog } from "../guard-log/log.ts";
import { browserBlockReason } from "./core.ts";

const log = (ctx: unknown, o: Record<string, unknown>) => guardLog("browser-guard", ctx, o);

export default function (pi: ExtensionAPI) {
	if (process.env.PI_BROWSER_GUARD === "0") return;
	pi.on("tool_call", async (event, ctx) => {
		try {
			if (event.toolName !== "bash") return undefined;
			const command = (event.input as Record<string, unknown>).command;
			if (typeof command !== "string") return undefined;
			const reason = browserBlockReason(command);
			if (!reason) return undefined;
			log(ctx, { head: command.slice(0, 120) });
			return { block: true, reason };
		} catch {
			return undefined;
		}
	});
}
