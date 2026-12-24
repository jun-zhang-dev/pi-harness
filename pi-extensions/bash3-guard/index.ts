/**
 * bash3-guard —— 不让脚本悄悄落到 macOS 自带的 bash 3.2。
 *
 * 起因（2026-11-02）：`cat > conc.sh <<EOF #!/bin/bash ... mapfile ...`，./conc.sh 用 3.2 执行，mapfile 不存在，
 *   一整档压测空跑（bgjob 照样 rc=0）。pi 的 shellPath 是 brew bash 5.3，但 shebang 会绕过它。
 * 做法：
 *   tool_call：write.content / edit.newText / bash.command 里行首的 `#!/bin/bash`（无参数）原地改写为 `#!/usr/bin/env bash`
 *              （Linux 上同样可用，远端脚本不受影响）；文本里含 `bash3-ok` 则不改（确需 3.2 时用）。
 *   tool_result：bash 输出里出现 3.2 特有的报错（mapfile 不存在、declare -A 无效、${x,,} bad substitution、wait -n）时追加一行解释。
 * 关闭：PI_BASH3_GUARD=0。日志：${PI_GUARD_LOG_DIR:-~/.pi/agent}/bash3-guard.jsonl（时间、工具、动作、次数；每行另带 session/cwd/model/worker/run_dir 归属字段，经 ../guard-log/log.ts 写）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardLog } from "../guard-log/log.ts";
import { HINT, detectBash3, rewriteShebangs } from "./core.ts";

const log = (ctx: unknown, o: Record<string, unknown>) => guardLog("bash3-guard", ctx, o);

export default function (pi: ExtensionAPI) {
	if (process.env.PI_BASH3_GUARD === "0") return;

	pi.on("tool_call", async (event, ctx) => {
		try {
			const input = event.input as Record<string, unknown>;
			let n = 0;
			if (event.toolName === "write" && typeof input.content === "string") {
				const r = rewriteShebangs(input.content); if (r.count) { input.content = r.text; n = r.count; }
			} else if (event.toolName === "edit" && Array.isArray(input.edits)) {
				for (const e of input.edits as { newText?: unknown }[]) {
					if (typeof e.newText === "string") { const r = rewriteShebangs(e.newText); if (r.count) { e.newText = r.text; n += r.count; } }
				}
			} else if (event.toolName === "bash" && typeof input.command === "string") {
				const r = rewriteShebangs(input.command); if (r.count) { input.command = r.text; n = r.count; }
			}
			if (n) log(ctx, { tool: event.toolName, action: "rewrite", count: n });
		} catch {}
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {
		try {
			if (event.toolName !== "bash" || event.parentToolCallId) return;
			const idx = event.content.findIndex((c) => c.type === "text");
			if (idx < 0) return;
			const text = (event.content[idx] as { text: string }).text;
			const what = detectBash3(text);
			if (!what) return;
			log(ctx, { tool: "bash", action: "hint", what });
			const content = event.content.slice();
			content[idx] = { type: "text", text: text + HINT(what) };
			return { content };
		} catch { return; }
	});
}
