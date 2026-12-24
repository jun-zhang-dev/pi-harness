/**
 * edit-arg-guard 的纯函数部分：不碰 pi、不碰文件系统，方便离线回放。
 *
 * 判定对象：一次 edit 的 edits[]（或一次 write 的 content）+ 目标文件当前内容（按需读取）。
 * 结果：pass（原样放行）/ repair（原地改参数后放行）/ block（拒收，reason 不回显参数内容）。
 */

/** 拦截的控制字符：C0 与 DEL，放行 \t \n \r 与 ESC(\x1b，终端颜色码常见)。 */
export const BAD_CHAR = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/;
const BAD_CHAR_G = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g;
/** 丢了 u 的 \uXXXX：首位 hex 恰好是 b/f 时 JSON 仍合法，解析成 U+0008/U+000C + 3 位 hex。 */
const DROPPED_U = /([\x08\x0c])([0-9a-fA-F]{3})/g;

export type EditItem = { oldText: string; newText: string };

export type Decision =
	| { action: "pass" }
	| { action: "repair"; edits: EditItem[]; repaired: number[] }
	| { action: "block"; reason: string; category: string; codepoints: string[] };

export function codepoint(ch: string): string {
	return `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function firstBad(s: string): { index: number; ch: string } | undefined {
	const m = BAD_CHAR.exec(s);
	return m ? { index: m.index, ch: m[0] } : undefined;
}

function badSet(s: string): Set<string> {
	return new Set(s.match(BAD_CHAR_G) ?? []);
}

function countChar(s: string, c: string): number {
	return s.split(c).length - 1;
}

const FF = "\x0c";

function droppedUChar(m: RegExpMatchArray): string {
	return String.fromCodePoint(parseInt((m[1] === FF ? "f" : "b") + m[2], 16));
}

/** 已分配、非代理、非私用区的字符才算合理还原结果。 */
function plausible(cp: number): boolean {
	const ch = String.fromCodePoint(cp);
	if (/\p{Cn}|\p{Cs}|\p{Co}/u.test(ch)) return false;
	return true;
}

/** 把 \x0c+hhh → U+Fhhh、\x08+hhh → U+Bhhh；任一还原结果不合理则整体返回 undefined。 */
export function repairDroppedU(s: string): string | undefined {
	let ok = true;
	const out = s.replace(DROPPED_U, (_m, c: string, hex: string) => {
		const cp = parseInt((c === "\x0c" ? "f" : "b") + hex, 16);
		if (!plausible(cp)) ok = false;
		return String.fromCodePoint(cp);
	});
	return ok && out !== s ? out : undefined;
}

export function countOccurrences(hay: string, needle: string): number {
	if (!needle) return 0;
	let n = 0;
	let i = hay.indexOf(needle);
	while (i !== -1) {
		n++;
		i = hay.indexOf(needle, i + needle.length);
	}
	return n;
}

/** 与 pi edit-diff.js normalizeForFuzzyMatch 同构（0.99.1），用于预判 pi 的模糊匹配落点。 */
export function normalizeForFuzzyMatch(text: string): string {
	return text
		.normalize("NFKC")
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/[\u2018\u2019\u201A\u201B]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F]/g, '"')
		.replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
		.replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

/**
 * pi 精确匹配失败后会按每行 trimEnd 做模糊匹配。oldText 末尾被截成"前缀 + 空白/控制字符"时，
 * 削掉末尾后会命中某一行的**中间**，pi 把它当成功替换——这是会写坏文件的那种"成功"。
 * 合法的行尾空白容错，匹配终点都在行尾（下一个字符是 \n 或文件结束）。
 */
export function wouldMatchMidLine(content: string, oldText: string): boolean {
	const lastLine = oldText.slice(oldText.lastIndexOf("\n") + 1);
	if (lastLine === lastLine.trimEnd()) return false; // 末行没有尾随空白，不走这条路径
	if (content.includes(oldText)) return false; // 精确命中，pi 不会走模糊
	const fc = normalizeForFuzzyMatch(content);
	const fo = normalizeForFuzzyMatch(oldText);
	if (!fo) return false;
	const idx = fc.indexOf(fo);
	if (idx === -1 || countOccurrences(fc, fo) !== 1) return false; // pi 自己会报找不到/不唯一
	const next = fc[idx + fo.length];
	return next !== undefined && next !== "\n";
}

/** 独占一行的 ^L 才算合法换页符（源码分页的惯用写法）；其余 ^L（如丢 u 残留 \x0cfff）都算可疑。 */
const STANDALONE_FF = /(?<=^|\n)\x0c(?=\n|$)/g;
function countLooseFF(s: string): number {
	return countChar(s.replace(STANDALONE_FF, ""), FF);
}

/**
 * text 相对 baseline（edit 的 oldText / write 的旧文件）新增的控制字符：按每种字符的个数比较，
 * 不增加就放行（已写坏的区域可以原样保留或减少，但不能继续变坏）。
 * 例外：文件里本来就有 ^L、且新增的 ^L 都独占一行时，视为合法换页符。
 */
export function addedCtrl(text: string, baseline: string, fileHasFF: boolean): string[] {
	return [...badSet(text)].filter((c) => {
		if (countChar(text, c) <= countChar(baseline, c)) return false;
		if (c === FF && fileHasFF && countLooseFF(text) <= countLooseFF(baseline)) return false;
		return true;
	});
}

const RETRY_HINT = "非 ASCII 字符请直接写原字符，不要写成 \\uXXXX 转义。";

/**
 * 判定一次 edit。content 为 LF 规范化后的文件内容；undefined 表示文件不存在/不可读（交给 pi 自己报错）。
 * 只有参数里出现控制字符、或 oldText 末行带尾随空白时才需要 content——调用方可据此懒读取。
 */
export function decideEdit(edits: EditItem[], content: string | undefined): Decision {
	if (content === undefined) return { action: "pass" };
	const out: EditItem[] = edits.map((e) => ({ ...e }));
	const repaired: number[] = [];
	for (let i = 0; i < out.length; i++) {
		const e = out[i];
		const oldBad = firstBad(e.oldText);
		if (oldBad) {
			if (content.includes(e.oldText)) {
				// 文件里本来就有这些控制字符（如 ^L 换页），合法
			} else {
				const fixed = repairDroppedU(e.oldText);
				if (fixed && !BAD_CHAR.test(fixed) && countOccurrences(content, fixed) === 1) {
					e.oldText = fixed;
					repaired.push(i);
				} else {
					return {
						action: "block",
						category: "old-ctrl",
						codepoints: [codepoint(oldBad.ch)],
						reason: `edit-arg-guard: edits[${i}].oldText 第 ${oldBad.index + 1} 个字符是 ${codepoint(oldBad.ch)}（控制字符），在文件中找不到，疑似 \\uXXXX 转义丢了 u 或参数被截断；本次未执行。请重新发出完整的 edit。${RETRY_HINT}`,
					};
				}
			}
		} else if (wouldMatchMidLine(content, e.oldText)) {
			return {
				action: "block",
				category: "truncated-midline",
				codepoints: [...badSet(e.oldText)].map(codepoint),
				reason: `edit-arg-guard: edits[${i}].oldText 末尾是空白/控制字符，原样在文件中找不到；去掉末尾后只会匹配到某一行的中间，疑似 oldText 被截断，本次未执行（否则 pi 的模糊匹配会替换掉该行开头一段，并把整行全角标点改成半角）。请发出完整的 oldText。${RETRY_HINT}`,
			};
		}
		// newText：先尝试丢 u 还原（含修复已写坏区域），再要求控制字符不比 oldText 多
		if (BAD_CHAR.test(e.newText)) {
			const fixed = repairDroppedU(e.newText);
			// 旁证：还原出的字符在文件或 oldText 里出现过；或文件/oldText 里已有同一段丢 u 痕迹（此前被写坏），
			// 且还原结果落在丢 u 高发区（全角标点 U+FF00–FFEF，或 \b 形态的韩文）
			const grounded =
				fixed !== undefined &&
				[...e.newText.matchAll(DROPPED_U)].every((m) => {
					const ch = droppedUChar(m);
					if (content.includes(ch) || e.oldText.includes(ch)) return true;
					const cp = ch.codePointAt(0)!;
					const seen = content.includes(m[0]) || e.oldText.includes(m[0]);
					return seen && (m[1] === "\x08" || (cp >= 0xff00 && cp <= 0xffef));
				});
			const candidate = fixed !== undefined && grounded ? fixed : e.newText;
			const added = addedCtrl(candidate, e.oldText, content.includes(FF));
			if (added.length) {
				const at = Math.min(...added.map((c) => e.newText.indexOf(c)).filter((x) => x >= 0));
				return {
					action: "block",
					category: "new-ctrl",
					codepoints: added.map(codepoint),
					reason: `edit-arg-guard: edits[${i}].newText 第 ${at + 1} 个字符是 ${codepoint(e.newText[at])}（控制字符），写入会损坏文件，疑似 \\uXXXX 转义丢了 u；本次未执行。请重新发出该 edit。${RETRY_HINT}`,
				};
			}
			if (candidate !== e.newText) {
				e.newText = candidate;
				if (!repaired.includes(i)) repaired.push(i);
			}
		}
	}
	return repaired.length ? { action: "repair", edits: out, repaired } : { action: "pass" };
}

/** 判定一次 write：只拒收不还原；控制字符个数不超过旧文件的放行（规则同 edit 的 newText，含 ^L 例外）。 */
export function decideWrite(contentToWrite: string, existing: string | undefined): Decision {
	const base = existing ?? "";
	const bad = addedCtrl(contentToWrite, base, base.includes(FF));
	if (!bad.length) return { action: "pass" };
	const at = Math.min(...bad.map((c) => contentToWrite.indexOf(c)));
	return {
		action: "block",
		category: "write-ctrl",
		codepoints: bad.map(codepoint),
		reason: `edit-arg-guard: content 第 ${at + 1} 个字符是 ${codepoint(contentToWrite[at])}（控制字符），写入会损坏文件，疑似 \\uXXXX 转义丢了 u；本次未执行。${RETRY_HINT}确需写入控制字符时设 PI_EDIT_ARG_GUARD=0。`,
	};
}

/** 快速判断是否需要读文件（绝大多数调用不需要，也就碰不到同批并行 edit 的竞态）。 */
// ---------------- shadow detector (log only, never blocks) ----------------
// Shapes seen 2026-09-30 in nested edit args that carry NO control chars and are valid JSON:
//   literal-u  : non-ASCII chars written as literal escape text (backslash-u + 4 hex) that the file does not use
//   stray-line : a lone JSON-key-like word on its own line (task / content ...) absent from oldText and file

export type ShadowSignal = { kind: "literal-u" | "stray-line" | "rare-hanzi"; where: string; detail: string };

const LITERAL_U = /\\u([0-9a-fA-F]{4})/g;
const STRAY_WORDS = "task|content|text|newText|oldText|path|edits|arguments|input";
const STRAY_LINE = new RegExp(`(?:^|\\n)[ \\t]*(${STRAY_WORDS})[ \\t]*(?=\\n|$)`, "g");

// rare-hanzi: a mis-spelled hex digit in a hand-written escape usually lands on ANOTHER valid CJK char
// (anthropics/claude-code#83033, #54051); common chars cannot be told apart, but landings outside
// GB2312 (6763 common hanzi) that the file never uses are a usable marker. Built lazily from the
// runtime's GBK decoder (GB2312 = GBK rows 0xB0-0xF7), so no data file is shipped.
const HAN = /\p{Script=Han}/u;
let gb2312: Set<string> | undefined;
function gb2312Set(): Set<string> {
	if (gb2312) return gb2312;
	const s = new Set<string>();
	try {
		const dec = new TextDecoder("gbk");
		for (let hi = 0xb0; hi <= 0xf7; hi++)
			for (let lo = 0xa1; lo <= 0xfe; lo++) {
				const ch = dec.decode(new Uint8Array([hi, lo]));
				if (ch.length === 1 && HAN.test(ch)) s.add(ch);
			}
	} catch {
		/* no GBK decoder: set stays empty and rareHanzi() reports nothing */
	}
	gb2312 = s;
	return s;
}
function rareHanzi(text: string): string[] {
	const common = gb2312Set();
	if (!common.size) return [];
	const out = new Set<string>();
	for (const ch of text) if (HAN.test(ch) && !common.has(ch)) out.add(ch);
	return [...out];
}

/** Cheap pre-filter on raw args: only calls passing this need a file read. */
export function shadowCandidate(s: string): boolean {
	// search() leaves lastIndex alone; .test() on these /g regexes would shift later matchAll() calls
	return s.search(LITERAL_U) >= 0 || s.search(STRAY_LINE) >= 0 || rareHanzi(s).length > 0;
}

/** Signals in `text` that are not explained by `ref` (the file, plus oldText for a newText). */
export function shadowScan(where: string, text: string, ref: string): ShadowSignal[] {
	const out: ShadowSignal[] = [];
	const refLower = ref.toLowerCase();
	for (const m of text.matchAll(LITERAL_U)) {
		const cp = parseInt(m[1], 16);
		// ASCII, and invisible/space chars (BOM, ZWSP, NBSP ... categories Cf/Z) are routinely escaped in code on purpose
		if (cp < 0x80 || /[\p{Cf}\p{Z}]/u.test(String.fromCodePoint(cp)) || refLower.includes(m[0].toLowerCase())) continue;
		out.push({ kind: "literal-u", where, detail: `U+${m[1].toUpperCase()}` });
	}
	for (const ch of rareHanzi(text)) {
		if (ref.includes(ch)) continue;
		out.push({ kind: "rare-hanzi", where, detail: `U+${ch.codePointAt(0)!.toString(16).toUpperCase()}` });
	}
	const refLines = new Set(ref.split("\n").map((l) => l.trim()));
	for (const m of text.matchAll(STRAY_LINE)) {
		if (refLines.has(m[1])) continue;
		out.push({ kind: "stray-line", where, detail: m[1] });
	}
	return out;
}

export function editNeedsContent(edits: EditItem[]): boolean {
	return edits.some((e) => {
		if (BAD_CHAR.test(e.oldText) || BAD_CHAR.test(e.newText)) return true;
		const last = e.oldText.slice(e.oldText.lastIndexOf("\n") + 1);
		return last !== last.trimEnd();
	});
}
