/**
 * edit-arg-guard — 拦住 Claude 系在 edit/write 参数里写坏的非 ASCII 字符，防止静默写坏文件。
 *
 * 问题（2026-09-30 本机实测，pi 0.99.1；上游 earendil-works/pi#10074）：
 *   Opus 5.5 写 edits[] 嵌套 JSON 时会把 \uXXXX 写丢 u；首位 hex 是 b/f 时仍是合法 JSON，
 *   解析成 U+0008/U+000C + 3 位 hex（例：\uff08 →「\x0c」+「f08」）。实测 Opus 5.5
 *   有多次这类 edit 被 pi 判成功、把控制字符写进了文件。另一种是 oldText 在中文边界被截成
 *   「前缀 + \t」，pi 的模糊匹配（每行 trimEnd + NFKC）会把它当成功，误删该行并把全角标点改成半角。
 *   同形态在顶层字符串参数（write.content、bash.command）里本机 0 次，只出现在 edit 嵌套参数里。
 *
 * 做法（tool_call 阶段，原地改 event.input 或 block）：
 *   edit：参数里有控制字符、或 oldText 末行带尾随空白时才读文件（其余调用零开销，也碰不到同批并行
 *         edit 的读写竞态）。oldText 原样命中 → 放行；否则按丢 u 规则还原，还原后唯一精确命中才采用；
 *         newText 也尝试还原（还原字符须在文件/oldText 出现过，或文件里已有同一段丢 u 痕迹且落在全角/韩文区
 *         ——顺手修好此前写坏的区域）；之后每种控制字符个数不得多于 oldText（写坏区域可保留不可加重），
 *         文件本有 ^L 且新增的 ^L 都独占一行时放行；末尾截断会命中行中间 → 拒收。
 *   write：同一计数规则（基线为旧文件），只拒收不还原。
 *   已知不管：同一轮并行 edit 的钩子都在执行前跑，后一个读到的是前一个执行前的文件（只会少还原、报错重发，不写坏）。
 *   放行 \t \n \r \x1b。拒收理由只报码位和位置，不回显参数内容（避免污染上下文诱发复发）。
 *   同一文件连续被拒 2 次，理由里追加改用 write / bash+python 的提示。
 *
 * 关闭：PI_EDIT_ARG_GUARD=0
 * 日志：${PI_GUARD_LOG_DIR:-~/.pi/agent}/edit-arg-guard.jsonl（时间、模型、工具、类别、码位、文件名尾部；不记内容；
 *   每行另带 session/cwd/model/worker/run_dir 归属字段，经 ../guard-log/log.ts 写）
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { guardLog } from "../guard-log/log.ts";
import { type EditItem, decideEdit, decideWrite, editNeedsContent, shadowCandidate, shadowScan } from "./core.ts";

const blockStreak = new Map<string, number>();

/**
 * 影子检测（只记录、不拦截，2026-09-30 起）：没有控制字符、JSON 也合法，但疑似生成嵌套参数时出错的形态——
 * 非 ASCII 字符写成字面转义（文件里没有这种写法），或混进孤立的 task/content 等整行（oldText 与文件里都没有）。
 * 命中写 {event:"shadow", signals:[{kind, where, detail}]}（detail 只是码位或关键词），随后补一行
 * {event:"shadow-outcome", outcome: ok|error|guard-block|not-executed}；ok 即「pi 判成功但可能已写坏」。
 * 参数里没有候选形态时不读文件；全程兜底不抛（tool_call 处理器抛错会阻断工具）。
 */
const pendingShadow = new Set<string>();

function runShadow(ctx: unknown, id: string, tool: string, input: Record<string, unknown>, abs: string, model: string | undefined, tail: string) {
	const fields: { where: string; text: string; extraRef: string }[] = [];
	if (tool === "edit") {
		(editsOf(input) ?? []).forEach((e, i) => {
			fields.push({ where: `edits[${i}].oldText`, text: e.oldText, extraRef: "" });
			fields.push({ where: `edits[${i}].newText`, text: e.newText, extraRef: e.oldText });
		});
	} else if (typeof input.content === "string") {
		fields.push({ where: "content", text: input.content, extraRef: "" });
	}
	if (!fields.some((f) => shadowCandidate(f.text))) return;
	const file = readLF(abs) ?? "";
	const signals = fields.flatMap((f) => shadowScan(f.where, f.text, `${f.extraRef}\n${file}`));
	if (!signals.length) return;
	pendingShadow.add(id);
	log(ctx, { event: "shadow", tool, model, file: tail, toolCallId: id, signals });
}

function settleShadow(ctx: unknown, id: string, outcome: string) {
	if (pendingShadow.delete(id)) log(ctx, { event: "shadow-outcome", toolCallId: id, outcome });
}

function log(ctx: unknown, entry: Record<string, unknown>) {
	guardLog("edit-arg-guard", ctx, entry); // 自带兜底，不抛
}

/** 与 pi 1.11 的文件工具一致：开头的 `@` 是路径的一部分，不去掉（1.10 及以前会去掉）。 */
function resolvePath(p: string, cwd: string): string {
	let s = p;
	if (s === "~" || s.startsWith("~/")) s = join(homedir(), s.slice(1));
	return isAbsolute(s) ? s : resolve(cwd, s);
}

function readLF(abs: string): string | undefined {
	try {
		if (!existsSync(abs)) return undefined;
		return readFileSync(abs, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	} catch {
		return undefined;
	}
}

/** 与 pi prepareEditArguments 对齐：兼容顶层 oldText/newText 的单条形态。 */
function editsOf(input: Record<string, unknown>): EditItem[] | undefined {
	const raw = input.edits;
	if (Array.isArray(raw)) {
		const ok = raw.every((e) => e && typeof e.oldText === "string" && typeof e.newText === "string");
		return ok ? (raw as EditItem[]) : undefined;
	}
	if (typeof input.oldText === "string" && typeof input.newText === "string") {
		return [{ oldText: input.oldText, newText: input.newText }];
	}
	return undefined;
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_EDIT_ARG_GUARD === "0") return;

	pi.on("tool_call", (event, ctx) => {
		if (event.toolName !== "edit" && event.toolName !== "write") return undefined;
		const input = event.input as Record<string, unknown>;
		const path = typeof input.path === "string" ? input.path : undefined;
		if (!path) return undefined;
		const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
		const tail = basename(path);
		try {
			runShadow(ctx, event.toolCallId, event.toolName, input, resolvePath(path, ctx.cwd), model, tail);
		} catch {
			/* shadow never affects the call */
		}

		let decision;
		if (event.toolName === "edit") {
			const edits = editsOf(input);
			if (!edits || !editNeedsContent(edits)) return undefined;
			decision = decideEdit(edits, readLF(resolvePath(path, ctx.cwd)));
			if (decision.action === "repair") {
				if (Array.isArray(input.edits)) {
					decision.edits.forEach((e, i) => {
						(input.edits as EditItem[])[i].oldText = e.oldText;
						(input.edits as EditItem[])[i].newText = e.newText;
					});
				} else {
					input.oldText = decision.edits[0].oldText;
					input.newText = decision.edits[0].newText;
				}
			}
		} else {
			const content = typeof input.content === "string" ? input.content : "";
			decision = decideWrite(content, undefined);
			if (decision.action === "block") decision = decideWrite(content, readLF(resolvePath(path, ctx.cwd)));
		}

		const key = resolvePath(path, ctx.cwd);
		if (decision.action === "pass") {
			return undefined;
		}
		if (decision.action === "repair") {
			blockStreak.delete(key);
			log(ctx, { event: "repair", tool: event.toolName, model, file: tail, edits: decision.repaired });
			return undefined;
		}
		const streak = (blockStreak.get(key) ?? 0) + 1;
		blockStreak.set(key, streak);
		log(ctx, { event: "block", tool: event.toolName, model, file: tail, category: decision.category, codepoints: decision.codepoints, streak });
		const hint =
			streak >= 2
				? " 该文件已连续被拒，建议改用 write 整文件重写，或用 bash + python（顶层字符串参数没有这个问题；每处替换须 assert s.count(old)==1）完成这处修改。"
				: "";
		settleShadow(ctx, event.toolCallId, "guard-block");
		return { block: true, reason: decision.reason + hint };
	});

	pi.on("tool_result", (event, ctx) => {
		settleShadow(ctx, event.toolCallId, event.isError ? "error" : "ok");
		// edit/write 成功后清零该文件的连续拒收计数
		if ((event.toolName === "edit" || event.toolName === "write") && !event.isError) {
			const p = (event.input as { path?: unknown })?.path;
			if (typeof p === "string") blockStreak.delete(resolvePath(p, ctx.cwd));
		}
		return undefined;
	});

	// blocked by another extension / aborted before execution: pi emits only tool_execution_end
	pi.on("tool_execution_end", (event, ctx) => {
		settleShadow(ctx, event.toolCallId, "not-executed");
	});
}
