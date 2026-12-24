/**
 * cred-guard —— 不让明文密钥进工具调用参数，也不让它随工具输出进会话。
 *
 * 起因（2026-11-15 回放真实会话）：全局 AGENTS.md 写了"凭证经环境变量或文件引用，不在命令行写明文"，
 *   仍有违反：`export K='sk-…'`、printf 把 key 追加进 secrets 文件、heredoc 写 key 文件。
 *   命令和参数原样进 session 日志、进程表、远端 history——写出去就收不回。文字规则靠不住，做成机制。
 * 做法：
 *   tool_call：检查 bash.command、write.content、edit.edits[].newText、edit 顶层 newText；
 *              命中 sk-/ghp_/github_pat_/xox?-/AKIA/AIza/Bearer 字面量/PEM 私钥头（占位符放行，见 core.ts）即 block，
 *              理由里只说类别和出路（pbpaste / 让用户自己写文件 / $VAR 引用），不回显密钥。
 *              往外发文字的工具（core.ts 的 SEND_TOOLS：feishu_send / session_send）同样查：发给别人就收不回（2026-12-23 起）。
 *   tool_result：所有工具的文本内容、details、structuredContent 里命中同一份规则的，换成 [REDACTED-<类别>] 并在末尾说明（见 redact.ts）。
 *              起因：命令没写明文，输出里照样会带出来——查进程会列出环境变量，页面快照会打印刚填进输入框的 key。
 *              compact-tool-output 截断落盘前也调用同一个函数，不依赖两个扩展的先后。
 *   两边都再按值比对本机已知密钥（来源见 known.ts）：没有特征前缀的 token 按格式认不出，类别写作 known:<变量名>。
 *   不设行内放行标记：防止模型被拦后顺手加标记绕过。误判时把字面量改成拼接或占位符。
 * 关闭：PI_CRED_GUARD=0（不注册任何处理器）。
 * 日志：${PI_GUARD_LOG_DIR:-~/.pi/agent}/cred-guard.jsonl（时间、工具、命中类别；打码另记 action=redact 与处数，出错记 action=redact-error；不含密钥；每行另带 session/cwd/model/worker/run_dir 归属字段，经 ../guard-log/log.ts 写）。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { guardLog } from "../guard-log/log.ts";
import { type Finding, SEND_TOOLS, blockReason, findSecrets } from "./core.ts";
import { knownSecrets } from "./known.ts";
import { credGuardOff, redactToolResult } from "./redact.ts";

const log = (ctx: unknown, o: Record<string, unknown>) => guardLog("cred-guard", ctx, o);

/** 取出要检查的文本；其他工具返回空数组。 */
function texts(toolName: string, input: Record<string, unknown>): string[] {
	const out: string[] = [];
	if (toolName === "bash") {
		if (typeof input.command === "string") out.push(input.command);
	} else if (toolName === "write") {
		if (typeof input.content === "string") out.push(input.content);
	} else if (toolName === "edit") {
		if (typeof input.newText === "string") out.push(input.newText);
		if (Array.isArray(input.edits)) {
			for (const e of input.edits as { newText?: unknown }[]) if (e && typeof e.newText === "string") out.push(e.newText);
		}
	}
	for (const key of SEND_TOOLS[toolName] ?? []) {
		const v = input[key];
		if (typeof v === "string") out.push(v);
	}
	return out;
}

export default function (pi: ExtensionAPI) {
	if (credGuardOff()) return;

	pi.on("tool_call", async (event, ctx) => {
		let findings: Finding[] = [];
		try {
			const known = knownSecrets();
			const input = (event.input ?? {}) as Record<string, unknown>;
			for (const t of texts(event.toolName, input)) findings = findings.concat(findSecrets(t, known));
		} catch {
			return undefined;
		}
		if (!findings.length) return undefined;
		log(ctx, { tool: event.toolName, kinds: [...new Set(findings.map((f) => f.kind))] });
		return { block: true, reason: blockReason(findings, event.toolName) };
	});

	pi.on("tool_result", async (event, ctx) => redactToolResult(event, ctx));
}
