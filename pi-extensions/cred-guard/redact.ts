/**
 * 工具结果打码（tool_result 用）。cred-guard 自己调用；compact-tool-output 截断、落盘之前也调用同一个函数，
 * 所以两个扩展谁先执行都一样：先到的打码、加说明、记日志，后到的看到的已经是打码后的文本，不再重复。
 * 识别规则在 core.ts，已知密钥的来源在 known.ts，这里不写任何规则。
 */
import { guardLog } from "../guard-log/log.ts";
import { redactText } from "./core.ts";
import { knownSecrets } from "./known.ts";

type Block = { type: string; text?: string };
/** 只列用到的字段；宿主事件类型是它的超集。 */
export type ToolResultLike = { toolName: string; content: readonly Block[]; details?: unknown; structuredContent?: unknown };
/** 只含需要替换的字段。 */
export type ToolResultPatch<E extends ToolResultLike> = { content?: E["content"]; details?: unknown; structuredContent?: E["structuredContent"] };

export { credGuardOff } from "./known.ts";

export const FAILED_NOTE =
	"[cred-guard] 打码处理器出错，为避免泄露密钥，这次的工具输出已整体隐去（工具本身已执行，别为了看输出重跑有副作用的命令）。" +
	"可以把输出重定向到文件后只取需要的部分，并告诉用户 cred-guard 出错。";

/** 保持在一行、400 字符以内：compact-tool-output 会截更长的行。 */
export function redactNote(kinds: string[]): string {
	const all = [...new Set(kinds)];
	let n = 1, len = all[0].length;
	while (n < all.length && (len += all[n].length + 1) <= 240) n++;
	const list = all.slice(0, n).join("、") + (n < all.length ? ` 等 ${all.length} 类` : "");
	return `[cred-guard] 已打码 ${kinds.length} 处疑似密钥（类别：${list}）。需要用值时让脚本从文件或环境变量取，不要打印出来；也不要把占位符写回原文件。`;
}

/** 逐层替换字符串；没有改动的部分原样返回同一引用，不改传入的对象。图片块和二进制不动。 */
function redactDeep(value: unknown, redact: (s: string) => string): unknown {
	if (typeof value === "string") return redact(value);
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		const next = value.map((v) => redactDeep(v, redact));
		return next.some((v, i) => v !== value[i]) ? next : value;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return value;
	const o = value as Record<string, unknown>;
	if (o.type === "image") return value;
	let next: Record<string, unknown> | undefined;
	for (const [k, v] of Object.entries(o)) {
		const r = redactDeep(v, redact);
		if (r !== v) (next ??= { ...o })[k] = r;
	}
	return next ?? value;
}

/**
 * 返回要替换的字段；没有命中返回 undefined（原样放行）。
 * 自身出错时返回"全部文本换成说明、details 清空"，绝不把原文放出去。
 */
export function redactToolResult<E extends ToolResultLike>(event: E, ctx: unknown): ToolResultPatch<E> | undefined {
	try {
		// details / structuredContent 常与正文是同一段长文本，扫过的不再扫
		const known = knownSecrets();
		const memo = new Map<string, ReturnType<typeof redactText>>();
		const redactInto = (kinds: string[]) => (s: string) => {
			let r = memo.get(s);
			if (!r) memo.set(s, (r = redactText(s, known)));
			for (const k of r.kinds) kinds.push(k);
			return r.text;
		};

		const shown: string[] = [], hidden: string[] = [];
		const inContent = redactInto(shown);
		const content = event.content.map((c) => {
			if (c.type !== "text" || typeof c.text !== "string") return c;
			const text = inContent(c.text);
			return text === c.text ? c : { ...c, text };
		});
		const inFields = redactInto(hidden);
		const details = redactDeep(event.details, inFields);
		const structuredContent = redactDeep(event.structuredContent, inFields) as E["structuredContent"];
		if (!shown.length && !hidden.length) return undefined;

		const patch: ToolResultPatch<E> = {};
		if (shown.length) {
			const last = content.findLastIndex((c) => c.type === "text");
			content[last] = { ...content[last], text: `${content[last].text}\n\n${redactNote(shown)}` };
			patch.content = content;
			// 宿主约定：只换 content 会丢掉 structuredContent，脚本就拿不到结构化结果了
			if (event.structuredContent !== undefined) patch.structuredContent = structuredContent;
		}
		if (details !== event.details) patch.details = details;
		if (structuredContent !== event.structuredContent) patch.structuredContent = structuredContent;
		// 同一段文本常在正文和 details 里各出现一次，数量以正文为准；只在字段里命中时才数字段
		const counted = shown.length ? shown : hidden;
		guardLog("cred-guard", ctx, { tool: event.toolName, action: "redact", kinds: [...new Set([...shown, ...hidden])], count: counted.length });
		return patch;
	} catch (err) {
		// 只记错误类型：message 可能带着原文片段
		guardLog("cred-guard", ctx, { tool: event.toolName, action: "redact-error", error: err instanceof Error ? err.name : typeof err });
		return { content: hideText(event), details: {} };
	}
}

/** 非文本块留下；第一个文本块换成说明，其余文本块去掉。 */
function hideText(event: ToolResultLike): Block[] {
	const note: Block = { type: "text", text: FAILED_NOTE };
	try {
		const first = event.content.findIndex((c) => c.type === "text");
		if (first < 0) return [...event.content, note];
		return event.content.flatMap((c, i) => (i === first ? [note] : c.type === "text" ? [] : [c]));
	} catch {
		return [note];
	}
}
