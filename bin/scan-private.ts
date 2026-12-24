// 查一个目录里有没有不该公开的东西：密钥、内网地址、带用户名的家目录、飞书的真实 id，外加你自己列的词。
//   scan-private [--words <文件>] [目录]    缺省目录是当前目录；命中逐条打印并 exit 1，干净 exit 0，用法错或读不了 exit 2
// 自己的词（公司名、客户名、同事名、内部域名）每行一个，`#` 开头是注释，不分大小写；缺省读 <目录>/.private-words（已在 .gitignore 里，不会被提交）。
// 文件名和内容都查。跳过 .git、node_modules 等工具目录和 .private-words 自己；二进制文件只查文件名。
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { findSecrets } from "../pi-extensions/cred-guard/core.ts";

export type Hit = { path: string; line: number; what: string };

/** 一眼能认出来的形状。`allow` 是示例里常用的写法。 */
const SHAPES: { what: string; re: RegExp; allow?: RegExp }[] = [
	{ what: "内网地址", re: /(?<![\d.])(?:10\.\d+|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d+\.\d+(?![\d.])/g },
	{ what: "带用户名的家目录", re: /\/(?:Users|home)\/([A-Za-z][\w.-]*)/g, allow: /^\/(?:Users|home)\/(?:me|m|x|you|user|someone|Shared|linuxbrew)$/ },
	{ what: "飞书的真实 id", re: /(?<![A-Za-z0-9])(?:o[cun]_[0-9a-f]{20,}|cli_[0-9a-f]{12,}|om_[0-9a-zA-Z]{24,})/g },
];
const SKIP = new Set([".git", "node_modules", "__pycache__", "target", ".private-words", ".DS_Store"]);

/** 词表：每行一个词，空行与 # 开头的行不算。 */
export function parseWords(text: string): string[] {
	return text.split("\n").map((l) => l.trim().toLowerCase()).filter((l) => l !== "" && !l.startsWith("#"));
}

/** 一段文字里的命中；`path` 只用来写进结果。 */
export function scanText(path: string, text: string, words: readonly string[]): Hit[] {
	const hits: Hit[] = [];
	const lineAt = (index: number): number => text.slice(0, index).split("\n").length;
	const lower = text.toLowerCase();
	for (const w of words) for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + w.length)) hits.push({ path, line: lineAt(i), what: `词表里的词「${w}」` });
	for (const { what, re, allow } of SHAPES) for (const m of text.matchAll(re)) if (!allow?.test(m[0])) hits.push({ path, line: lineAt(m.index), what: `${what} ${m[0]}` });
	for (const f of findSecrets(text)) hits.push({ path, line: lineAt(f.index), what: `像密钥：${f.kind}` });
	return hits;
}

/** 目录下全部文件（相对路径，按字节序），不进 SKIP 里的目录，不跟软链接。 */
export function filesUnder(root: string, dir = ""): string[] {
	const out: string[] = [];
	for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
		if (SKIP.has(e.name)) continue;
		const path = dir === "" ? e.name : `${dir}/${e.name}`;
		if (e.isDirectory()) out.push(...filesUnder(root, path));
		else out.push(path);
	}
	return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function scanTree(root: string, words: readonly string[]): Hit[] {
	const hits: Hit[] = [];
	for (const path of filesUnder(root)) {
		for (const h of scanText(path, path, words)) hits.push({ ...h, line: 0, what: `文件名：${h.what}` });
		let link: string | undefined;
		try { link = readlinkSync(join(root, path)); } catch { /* 不是软链接 */ }
		const bytes = link === undefined ? readFileSync(join(root, path)) : undefined;
		if (bytes?.includes(0)) continue; // 二进制
		hits.push(...scanText(path, link ?? new TextDecoder().decode(bytes), words));
	}
	return hits;
}

function main(args: string[]): number {
	let wordsFile: string | undefined, dir: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const a = args[i] ?? "";
		if (a === "--words" && args[i + 1] !== undefined) wordsFile = args[++i];
		else if (a.startsWith("-") || dir !== undefined) { console.error("用法：scan-private [--words <文件>] [目录]"); return 2; }
		else dir = a;
	}
	const root = resolve(dir ?? "."), own = wordsFile ?? join(root, ".private-words");
	if (!existsSync(root)) { console.error(`scan-private：没有这个目录 ${root}`); return 2; }
	if (wordsFile !== undefined && !existsSync(wordsFile)) { console.error(`scan-private：没有这个词表 ${wordsFile}`); return 2; }
	const words = existsSync(own) ? parseWords(readFileSync(own, "utf8")) : [];
	const hits = scanTree(root, words);
	for (const h of hits) console.error(`${relative(process.cwd(), join(root, h.path)) || basename(root)}${h.line ? `:${h.line}` : ""}  ${h.what}`);
	if (hits.length) { console.error(`scan-private：${hits.length} 处不该公开`); return 1; }
	console.log(`scan-private：没发现问题（自己的词 ${words.length} 个）`);
	return 0;
}
if (import.meta.main) process.exit(main(process.argv.slice(2)));
