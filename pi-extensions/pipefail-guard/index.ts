/**
 * pipefail-guard —— 构建/测试/安装接 `| tail` 时自动补 `set -o pipefail`。
 *
 * 起因（2026-11-15 回放真实会话）：全局 AGENTS.md 写了"构建/测试/安装的输出接 | tail 时加 set -o pipefail"，
 *   仍常有违反：`npm test 2>&1 | tail -5 && git commit` 的退出码是 tail 的（恒 0），测试挂了 && 照跑、结论报成功。
 *   文字规则靠不住，做成机制。
 * 做法：
 *   tool_call：bash.command 若有顶层的"构建动词 … | … tail"管道、且退出码会被用到（后接 &&/||、是最后一条、下一条读 $?），
 *              原地改写为 `set -o pipefail; <原命令>`（判定细节见 core.ts）。`| head` 不改（SIGPIPE 会造成 141 假失败）。
 *   tool_result：对改写过的调用，在第一段文本末尾追加一行说明，让模型知道退出码反映的是构建本身。
 *   行内放行：命令里出现 pipefail / PIPESTATUS 字样即不改（如 `set +o pipefail; …`）。
 * 关闭：PI_PIPEFAIL_GUARD=0（不注册任何处理器）。
 * 日志：${PI_GUARD_LOG_DIR:-~/.pi/agent}/pipefail-guard.jsonl（时间、动作、命令前 120 字符；每行另带 session/cwd/model/worker/run_dir 归属字段，经 ../guard-log/log.ts 写）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardLog } from "../guard-log/log.ts";
import { rewrite } from "./core.ts";

const log = (ctx: unknown, o: Record<string, unknown>) => guardLog("pipefail-guard", ctx, o);

export const NOTE =
	"\n\n[pipefail-guard: 这条命令被自动加了 `set -o pipefail`，所以退出码反映的是构建/测试本身，而不是管道末尾的 tail。" +
	"不想要时在命令里写 `set +o pipefail`。]";

export default function (pi: ExtensionAPI) {
	if (process.env.PI_PIPEFAIL_GUARD === "0") return;
	const rewritten = new Set<string>();

	pi.on("tool_call", async (event, ctx) => {
		try {
			if (event.toolName !== "bash") return undefined;
			const input = event.input as Record<string, unknown>;
			if (typeof input.command !== "string") return undefined;
			const r = rewrite(input.command);
			if (!r.changed) return undefined;
			input.command = r.text;
			rewritten.add(event.toolCallId);
			log(ctx, { action: "rewrite", head: r.text.slice("set -o pipefail; ".length, "set -o pipefail; ".length + 120) });
		} catch {}
		return undefined;
	});

	pi.on("tool_result", async (event) => {
		try {
			if (!rewritten.delete(event.toolCallId) || event.parentToolCallId) return;
			const content = event.content.slice();
			const idx = content.findIndex((c) => c.type === "text");
			if (idx < 0) content.push({ type: "text", text: NOTE.trimStart() });
			else content[idx] = { type: "text", text: (content[idx] as { text: string }).text + NOTE };
			return { content };
		} catch { return; }
	});
}
