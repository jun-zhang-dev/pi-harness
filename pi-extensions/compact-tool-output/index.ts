/**
 * compact-tool-output — 在 tool_result 阶段压缩 bash / grep 输出，落盘回传路径。
 *
 * 依据（2026-09-12，用真实会话的工具结果离线模拟；
 *   脚本与原始数据未入库）：
 *   - 工具结果占上下文字符 94%；最大的一批是 "2 行 51k"（minified JS / 整页 HTML）
 *   - 规则 1 行截 400：省 ~8-10%，几乎无信息损失
 *   - 规则 2 bash 总量截 12k + 落盘：叠加后 ~16%
 *   - 不碰 read：模型已在用 offset/limit 分页，硬截只会多轮
 *
 * 顺序：先行截再算总量。超限时头尾按 3:1 留整行，中间注明省略和路径；默认 9k 留给开头的上下文和
 *   grep 首批命中，3k 足够容纳多行诊断、宿主退出码/超时状态及前置守卫说明，供模型和 timeout-guard 读取。
 * 落盘：任一规则触发即落盘并回传路径——被截内容必须可读回（非幂等命令无法重跑）。
 * 密钥：截断和落盘之前先用 cred-guard 的 redactToolResult 打码（PI_CRED_GUARD=0 时跳过）。两个扩展的先后不固定，
 *   等 cred-guard 来做就晚了：落盘文件已是明文，截在密钥中间的半截也认不出来。
 * 日志：${PI_GUARD_LOG_DIR:-~/.pi/agent}/compact-tool-output.jsonl，一条一次压缩，用于一周后复核反弹；
 *   ts 为数字毫秒，每行另带 session/cwd/model/worker/run_dir 归属字段（经 ../guard-log/log.ts 写）。
 * 关闭：PI_COMPACT_TOOL_OUTPUT=0
 * 嵌套调用（codemode 脚本 / ctx.executeTool，带 parentToolCallId）不压缩：只改 content 会丢 structuredContent，
 *   脚本拿到截断字符串而非 {output,exit_code,...}（实测 pi 0.99.1：seq 1 20000 → string 12230 vs object 108894）；
 *   脚本结果进模型前由 codemode 自身 max_output_tokens 兜底。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactText } from "../cred-guard/core.ts";
import { knownSecrets } from "../cred-guard/known.ts";
import { credGuardOff, redactToolResult } from "../cred-guard/redact.ts";
import { guardLog } from "../guard-log/log.ts";

const MAX_LINE_CHARS = Number(process.env.PI_COMPACT_MAX_LINE ?? 400);
const MAX_TOTAL_CHARS = Number(process.env.PI_COMPACT_MAX_TOTAL ?? 12_000);
const TOOLS = new Set(["bash", "grep"]);
const SPILL_DIR = join(tmpdir(), "pi-compact");

const fits = (text: string) => text.length <= MAX_TOTAL_CHARS && !text.split("\n").some((l) => l.length > MAX_LINE_CHARS);

function capLines(text: string): { text: string; cut: number } {
	let cut = 0;
	const out = text.split("\n").map((line) => {
		if (line.length <= MAX_LINE_CHARS) return line;
		cut++;
		return `${line.slice(0, MAX_LINE_CHARS)}…[+${line.length - MAX_LINE_CHARS} chars]`;
	});
	return { text: out.join("\n"), cut };
}

function capTotal(text: string, spillPath: string): string {
	const notice = `\n\n[compact-tool-output: middle omitted (${MAX_TOTAL_CHARS} char limit). Full output: ${spillPath} — rg to locate, read tool (offset/limit) for full lines; don't re-run.]\n\n`;
	// 超长路径挤占正文预算，保证总长不超过上限 + 1000；不截断可读回的路径。
	const budget = Math.max(0, MAX_TOTAL_CHARS - Math.max(0, notice.length - 1_000));
	const tailChars = Math.ceil(budget / 4);
	const headChars = budget - tailChars;
	// 向内对齐行界，避免半条匹配；自定义上限小到装不下一行时才按字符切。
	const headBreak = text.lastIndexOf("\n", headChars);
	const tailBreak = text.indexOf("\n", text.length - tailChars - 1);
	const head = text.slice(0, headBreak > 0 ? headBreak : headChars);
	const tail = text.slice(tailBreak >= 0 && tailBreak < text.length - 1 ? tailBreak + 1 : text.length - tailChars);
	return head + notice + tail;
}

function spill(toolCallId: string, text: string): string {
	mkdirSync(SPILL_DIR, { recursive: true });
	const path = join(SPILL_DIR, `${toolCallId}.txt`);
	writeFileSync(path, text, "utf8");
	return path;
}

// ts 沿用数字毫秒（Date.now()），与历史记录同格式；guardLog 自带兜底，不抛
function log(ctx: unknown, entry: Record<string, unknown>) {
	guardLog("compact-tool-output", ctx, { ts: Date.now(), ...entry });
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_COMPACT_TOOL_OUTPUT === "0") return;

	pi.on("tool_result", async (event, ctx) => {
		if (!TOOLS.has(event.toolName)) return;
		if (event.parentToolCallId) return;
		const idx = event.content.findIndex((c) => c.type === "text");
		if (idx < 0) return;
		const raw = (event.content[idx] as { text: string }).text;
		if (fits(raw)) return; // 不截不落盘，打码留给 cred-guard

		const guarded = !credGuardOff();
		const redacted = guarded ? redactToolResult(event, ctx) : undefined;
		const source = redacted?.content ?? event.content;
		const original = (source[idx] as { text: string }).text;
		if (fits(original)) return redacted; // 打码后已经不超限（含打码出错、整体换成说明）

		// 规则 1：行截
		const { text: lineCapped, cut: linesCut } = capLines(original);

		// 规则 2：总量截；任一截断都落盘（pi 自身 50KB 截断已落盘的复用其路径）
		const details = event.details as { fullOutputPath?: string } | undefined;
		const spillPath = details?.fullOutputPath ?? spill(event.toolCallId, original);
		let text: string;
		if (lineCapped.length > MAX_TOTAL_CHARS) {
			text = capTotal(lineCapped, spillPath);
		} else {
			text = `${lineCapped}\n\n[compact-tool-output: ${linesCut} line(s) over ${MAX_LINE_CHARS} chars were cut. Full output: ${spillPath} — read tool (offset/limit) for full lines; don't re-run.]`;
		}

		const input = event.input as { command?: string; pattern?: string };
		const cmd = String(input.command ?? input.pattern ?? "");
		log(ctx, {
			tool: event.toolName,
			toolCallId: event.toolCallId,
			cmd: (guarded ? redactText(cmd, knownSecrets()).text : cmd).slice(0, 120),
			before: raw.length,
			after: text.length,
			linesCut,
			spilled: true,
			spillPath, // 事后统计要路径；原来只在改写后的工具结果里，会话没了就查不到
		});

		const content = source.slice();
		content[idx] = { type: "text", text };
		return redacted?.details === undefined ? { content } : { content, details: redacted.details };
	});
}
