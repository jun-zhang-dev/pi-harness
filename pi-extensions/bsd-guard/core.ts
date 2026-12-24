/**
 * bsd-guard 的纯函数部分（不碰 pi / 文件系统，便于测试）。
 * macOS 的 /bin/cat 是 BSD cat，没有 GNU 的 `-A`（= `-vET`）；BSD 的 `-vet` 输出等价（-e 行尾 `$`，-t 制表符 `^I`，均隐含 -v）。
 * 判定"顶层"用 shell-lex，不另写引号/heredoc 解析。
 */
import { base, topLevelCommands } from "../shell-lex/lex.ts";

export const OPT_OUT = "bsd-ok";
/** BSD cat 支持的选项字母（macOS cat(1)：-belnstuv）。 */
const BSD_LETTERS = /^[belnstuv]*$/;
/** 可改写的选项词：`-` 加字母，含 `A`，其余字母都是 BSD 支持的。 */
export const isRewritableOpt = (w: string) => /^-[A-Za-z]+$/.test(w) && w.includes("A") && BSD_LETTERS.test(w.slice(1).replaceAll("A", ""));
const toBsd = (w: string) => w.replaceAll("A", "vet");

/** 一个不含 shell 特殊字符、不会出现在正常命令里的占位词。 */
const MARK = "__bsdguard_mark_7q__";

/**
 * 这个 cat 命令里，占位词是否处在选项位置：BSD getopt 不重排参数，第一个操作数（不以 `-` 开头的词、单独的 `-`）
 * 或 `--` 之后的都是文件名。
 */
function markIsOption(args: string[]): boolean {
	for (const a of args) {
		if (a === MARK) return true;
		if (a === "--" || a === "-" || !a.startsWith("-")) return false;
	}
	return false;
}

/** 把顶层 `cat` 命令选项里的 `-A` 改成 `-vet`（`-An` → `-vetn`）；只动命中词那一处，其余逐字保留。坏输入不抛异常。 */
export function rewriteCatA(command: string): { text: string; count: number } {
	const none = { text: command, count: 0 };
	try {
		if (typeof command !== "string" || !command || command.includes(OPT_OUT)) return none;
		// 快速排除：顶层根本没有带可改写选项的 cat
		const hasCat = topLevelCommands(command).some((c) => base(c.name) === "cat" && c.args.some(isRewritableOpt));
		if (!hasCat) return none;
		// 逐个候选位置用占位词替换，再看占位词是否成了某个顶层 cat 的选项词——这样引号、heredoc、注释、$(…) 里的
		// 同形文字都由 shell-lex 判定，且能精确拿到原文位置。
		const hits: { at: number; w: string }[] = [];
		const re = /-[A-Za-z]+/g;
		for (let m = re.exec(command); m; m = re.exec(command)) {
			const w = m[0];
			if (!isRewritableOpt(w)) continue;
			const probe = command.slice(0, m.index) + MARK + command.slice(m.index + w.length);
			const ok = topLevelCommands(probe).some((c) => base(c.name) === "cat" && markIsOption(c.args));
			if (ok) hits.push({ at: m.index, w });
		}
		if (!hits.length) return none;
		let out = "";
		let pos = 0;
		for (const h of hits) {
			out += command.slice(pos, h.at) + toBsd(h.w);
			pos = h.at + h.w.length;
		}
		return { text: out + command.slice(pos), count: hits.length };
	} catch {
		return none;
	}
}

export const NOTE = (n: number) =>
	`\n\n[bsd-guard: cat -A → cat -vet（macOS 的 BSD cat 没有 -A，输出等价）${n > 1 ? `，共 ${n} 处` : ""}；确需原样执行时在命令里写 bsd-ok]`;
