/**
 * bsd-guard —— macOS 上把 GNU 写法的 `cat -A` 改写成等价的 BSD `cat -vet`。
 *
 * 起因（2026-11-19 扫描真实会话的 bash 报错）：`cat: illegal option -- A`
 *   反复出现，全部是顶层 `cat -A`，每次白耗一轮工具调用。
 *   其他 GNU 参数（grep -P、stat --、xargs -d、date -d、head -n -N、find -printf、du -b…）极少真实发生，不成类，不做。
 * 做法（能改写就不拦）：
 *   tool_call：只处理 "bash" 工具的 command；顶层 `cat`（含 /bin/cat）选项里的 `-A` 原地改为 `-vet`（`-An` → `-vetn`）。
 *              引号、heredoc 正文、$(…)、反引号、注释、`bash -c`/`ssh` 里的不改（判定用 shell-lex）；命令含 `bsd-ok` 不改。
 *   tool_result：同一个 toolCallId 的输出末尾追加一行说明，让模型知道命令被改过。
 *   对应关系：tool_call 改写成功时把 event.toolCallId 记进 pending（Map: id → 次数）；tool_result 按 event.toolCallId 取出并删除，
 *            只有命中的那次调用会被追加说明。
 * 关闭：PI_BSD_GUARD=0。日志：${PI_GUARD_LOG_DIR:-~/.pi/agent}/bsd-guard.jsonl（ts、action、count；每行另带 session/cwd/model/worker/run_dir 归属字段，经 ../guard-log/log.ts 写）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardLog } from "../guard-log/log.ts";
import { NOTE, rewriteCatA } from "./core.ts";

const log = (ctx: unknown, o: Record<string, unknown>) => guardLog("bsd-guard", ctx, o);

export default function (pi: ExtensionAPI) {
	if (process.env.PI_BSD_GUARD === "0") return;
	const pending = new Map<string, number>();

	pi.on("tool_call", async (event, ctx) => {
		try {
			if (event.toolName !== "bash") return undefined;
			const input = event.input as Record<string, unknown>;
			if (typeof input.command !== "string") return undefined;
			const r = rewriteCatA(input.command);
			if (!r.count) return undefined;
			input.command = r.text;
			pending.set(event.toolCallId, r.count);
			log(ctx, { action: "rewrite", count: r.count });
		} catch {}
		return undefined;
	});

	pi.on("tool_result", async (event) => {
		try {
			if (event.toolName !== "bash") return;
			const n = pending.get(event.toolCallId);
			if (n === undefined) return;
			pending.delete(event.toolCallId);
			const content = event.content.slice();
			const idx = content.findIndex((c) => c.type === "text");
			if (idx < 0) content.push({ type: "text", text: NOTE(n).trimStart() });
			else content[idx] = { type: "text", text: (content[idx] as { text: string }).text + NOTE(n) };
			return { content };
		} catch { return; }
	});
}
