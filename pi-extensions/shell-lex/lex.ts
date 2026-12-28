/**
 * shell-lex —— 守卫扩展共用的 shell 词法（不是扩展：没有 index.ts、不建 symlink，被 ../<ext>/core.ts 相对 import）。
 *
 * 起因（2026-11-15）：pipefail-guard 有一套可用的词法扫描；job-notify 的等待闸门用正则找 `sleep N`，
 *   不识别引号和 heredoc，`git commit -qm "…sleep 268…"` 被误拦；timeout-guard / worker-guard 也要判"顶层命令名"。
 *   抽到这里共用，避免各写一套正则。
 *
 * 两层接口：
 *   tokenize(s)          底层：word / 分隔符 / 重定向 token 流（pipefail-guard 要看原文 word 与 `)`，直接用这层）
 *   topLevelCommands(s)  顶层简单命令：名字、参数（引号去掉）、前面的分隔符、是否后台、是否带 timeout 前缀
 *
 * 词法扫描是单遍线性的（不用会回溯爆炸的正则）：
 *   - 单/双引号、$'…'、${…}、$(…)、反引号、<(…)/>(…) 整段并进当前 word，不进入结构分析；
 *   - heredoc（<<、<<-，定界符加不加引号都一样）的正文在下一个顶层换行后整体跳过；`<<<` 不是 heredoc；
 *   - `#` 只在 word 开头时算注释；`(`/`)` 在 word 开头时是分组符号，分组内部仍算顶层；续行 `\⏎` 当空白；
 *   - 未闭合的引号/heredoc/$( 一直吞到输入末尾，不抛异常。
 */

export type Tok =
	| { t: "w"; s: string } // word（原文，含引号）
	| { t: "op"; s: string } // | |& && || ; & ( ) \n
	| { t: "redir"; target: boolean }; // 重定向；target=true 表示下一个 word 是它的目标

export type SimpleCommand = { name: string; args: string[]; sep: string; bg: boolean; timeoutPrefix: boolean };

const isBlank = (c: string) => c === " " || c === "\t" || c === "\r";

// ---- 跳过嵌套结构；i 为开符号之后的位置，返回闭合后的位置，未闭合返回 s.length ----
function skipSingle(s: string, i: number): number {
	const j = s.indexOf("'", i);
	return j < 0 ? s.length : j + 1;
}
function skipEscaped(s: string, i: number, close: string): number {
	while (i < s.length) {
		const c = s[i];
		if (c === "\\") i += 2;
		else if (c === close) return i + 1;
		else i++;
	}
	return s.length;
}
const skipAnsi = (s: string, i: number) => skipEscaped(s, i, "'");
const skipBacktick = (s: string, i: number) => skipEscaped(s, i, "`");
function skipDouble(s: string, i: number): number {
	while (i < s.length) {
		const c = s[i];
		if (c === "\\") i += 2;
		else if (c === '"') return i + 1;
		else if (c === "`") i = skipBacktick(s, i + 1);
		else if (c === "$" && s[i + 1] === "(") i = skipParen(s, i + 2);
		else if (c === "$" && s[i + 1] === "{") i = skipBrace(s, i + 2);
		else i++;
	}
	return s.length;
}
/** 从 `(` 之后开始，跳到配对的 `)` 之后。 */
function skipParen(s: string, i: number): number {
	let depth = 1;
	while (i < s.length) {
		const c = s[i];
		if (c === "\\") i += 2;
		else if (c === "'") i = skipSingle(s, i + 1);
		else if (c === '"') i = skipDouble(s, i + 1);
		else if (c === "`") i = skipBacktick(s, i + 1);
		else if (c === "(") { depth++; i++; }
		else if (c === ")") { if (--depth === 0) return i + 1; i++; }
		else i++;
	}
	return s.length;
}
function skipBrace(s: string, i: number): number {
	let depth = 1;
	while (i < s.length) {
		const c = s[i];
		if (c === "\\") i += 2;
		else if (c === "'") i = skipSingle(s, i + 1);
		else if (c === '"') i = skipDouble(s, i + 1);
		else if (c === "`") i = skipBacktick(s, i + 1);
		else if (c === "$" && s[i + 1] === "(") i = skipParen(s, i + 2);
		else if (c === "{") { depth++; i++; }
		else if (c === "}") { if (--depth === 0) return i + 1; i++; }
		else i++;
	}
	return s.length;
}

class Lexer {
	toks: Tok[] = [];
	private i = 0;
	private ws = -1; // 当前 word 起点
	private pending: { delim: string; strip: boolean }[] = [];
	constructor(private s: string) {}

	private flush(end: number) {
		if (this.ws >= 0) {
			this.toks.push({ t: "w", s: this.s.slice(this.ws, end) });
			this.ws = -1;
		}
	}
	private startWord() {
		if (this.ws < 0) this.ws = this.i;
	}

	/** 读 heredoc 定界符（去掉引号与反斜杠）。 */
	private readDelim(): string {
		const s = this.s;
		while (this.i < s.length && isBlank(s[this.i]!)) this.i++;
		let d = "";
		while (this.i < s.length) {
			const c = s[this.i]!;
			if (isBlank(c) || c === "\n" || ";&|<>()".includes(c)) break;
			if (c === "'") {
				const j = skipSingle(s, this.i + 1);
				d += s.slice(this.i + 1, Math.max(this.i + 1, j - 1));
				this.i = j;
			} else if (c === '"') {
				const j = skipDouble(s, this.i + 1);
				d += s.slice(this.i + 1, Math.max(this.i + 1, j - 1)).replace(/\\(.)/g, "$1");
				this.i = j;
			} else if (c === "\\") {
				d += s[this.i + 1] ?? "";
				this.i += 2;
			} else {
				d += c;
				this.i++;
			}
		}
		return d;
	}

	/** 在顶层换行之后跳过所有待处理的 heredoc 正文。 */
	private consumeHeredocs() {
		const s = this.s;
		for (const h of this.pending) {
			for (;;) {
				if (this.i >= s.length) break;
				const j = s.indexOf("\n", this.i);
				const end = j < 0 ? s.length : j;
				let line = s.slice(this.i, end);
				if (h.strip) line = line.replace(/^\t+/, "");
				this.i = j < 0 ? s.length : j + 1;
				if (line === h.delim) break;
			}
		}
		this.pending = [];
	}

	run(): Tok[] {
		const s = this.s;
		while (this.i < s.length) {
			const c = s[this.i]!;
			const n = s[this.i + 1];
			if (isBlank(c)) { this.flush(this.i); this.i++; continue; }
			if (c === "\n") {
				this.flush(this.i);
				this.toks.push({ t: "op", s: "\n" });
				this.i++;
				if (this.pending.length) this.consumeHeredocs();
				continue;
			}
			if (c === "\\") {
				if (n === "\n") { this.flush(this.i); this.i += 2; continue; } // 续行
				this.startWord(); this.i += 2; continue;
			}
			if (c === "#" && this.ws < 0) { // 注释到行尾（换行留给主循环）
				const j = s.indexOf("\n", this.i);
				this.i = j < 0 ? s.length : j;
				continue;
			}
			if (c === "'") { this.startWord(); this.i = skipSingle(s, this.i + 1); continue; }
			if (c === '"') { this.startWord(); this.i = skipDouble(s, this.i + 1); continue; }
			if (c === "`") { this.startWord(); this.i = skipBacktick(s, this.i + 1); continue; }
			if (c === "$") {
				this.startWord();
				if (n === "(") this.i = skipParen(s, this.i + 2);
				else if (n === "{") this.i = skipBrace(s, this.i + 2);
				else if (n === "'") this.i = skipAnsi(s, this.i + 2);
				else this.i++;
				continue;
			}
			if ((c === "<" || c === ">") && n === "(") { // 进程替换
				this.startWord(); this.i = skipParen(s, this.i + 2); continue;
			}
			if (c === "<" || c === ">") {
				// `2>`、`{fd}>` 里的 fd 前缀属于重定向本身
				if (this.ws >= 0 && /^(\d+|\{[A-Za-z_][A-Za-z0-9_]*\})$/.test(s.slice(this.ws, this.i))) this.ws = -1;
				else this.flush(this.i);
				if (c === "<" && n === "<" && s[this.i + 2] === "<") { this.i += 3; this.toks.push({ t: "redir", target: true }); continue; }
				if (c === "<" && n === "<") {
					this.i += 2;
					let strip = false;
					if (s[this.i] === "-") { strip = true; this.i++; }
					const delim = this.readDelim();
					this.pending.push({ delim, strip });
					this.toks.push({ t: "redir", target: false });
					continue;
				}
				this.i++;
				if (s[this.i] === ">" || s[this.i] === "&" || s[this.i] === "|") this.i++;
				this.toks.push({ t: "redir", target: true });
				continue;
			}
			if (c === "&") {
				this.flush(this.i);
				if (n === "&") { this.toks.push({ t: "op", s: "&&" }); this.i += 2; continue; }
				if (n === ">") { this.i += s[this.i + 2] === ">" ? 3 : 2; this.toks.push({ t: "redir", target: true }); continue; }
				this.toks.push({ t: "op", s: "&" }); this.i++; continue;
			}
			if (c === "|") {
				this.flush(this.i);
				if (n === "|") { this.toks.push({ t: "op", s: "||" }); this.i += 2; continue; }
				if (n === "&") { this.toks.push({ t: "op", s: "|&" }); this.i += 2; continue; }
				this.toks.push({ t: "op", s: "|" }); this.i++; continue;
			}
			if (c === ";") {
				this.flush(this.i);
				this.toks.push({ t: "op", s: ";" });
				this.i += n === ";" || n === "&" ? 2 : 1;
				continue;
			}
			if (c === "(") {
				if (this.ws < 0) { this.toks.push({ t: "op", s: "(" }); this.i++; continue; }
				this.i = skipParen(s, this.i + 1); continue; // 如 arr=(…)，并进 word
			}
			if (c === ")") { this.flush(this.i); this.toks.push({ t: "op", s: ")" }); this.i++; continue; }
			this.startWord(); this.i++;
		}
		this.flush(s.length);
		return this.toks;
	}
}

/** 底层 token 流。坏输入不抛异常（未闭合结构吞到末尾）。 */
export function tokenize(command: string): Tok[] {
	return new Lexer(command).run();
}

// ---- 简单命令 ----

export const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
/** 路径取文件名：`/usr/bin/ssh` → `ssh`。 */
export const base = (w: string) => w.slice(w.lastIndexOf("/") + 1);
/** 命令位置上的保留字：其后的下一个词才是命令。 */
const KEYWORDS = new Set(["do", "then", "else", "elif", "!", "{", "if", "while", "until"]);
/** 只起收尾作用的保留字：单独成命令时省略。 */
const CLOSERS = new Set(["done", "fi", "esac", "}"]);

/**
 * 跳过 VAR=val / env / time / nice / timeout 前缀与命令位置的保留字，返回真正的命令词下标（words 为原文）。
 * timeout 记到 out.timeout。
 */
export function commandStart(words: string[], out?: { timeout: boolean }): number {
	let k = 0;
	while (k < words.length) {
		const w = words[k]!;
		if (ASSIGN.test(w) || KEYWORDS.has(w)) { k++; continue; }
		const b = base(w);
		if (b === "env") {
			k++;
			while (k < words.length && words[k]!.startsWith("-")) k += words[k] === "-u" || words[k] === "-C" || words[k] === "-S" ? 2 : 1;
			continue;
		}
		if (b === "time") { k++; while (k < words.length && words[k]!.startsWith("-")) k++; continue; }
		if (b === "nice") {
			k++;
			while (k < words.length && words[k]!.startsWith("-")) k += words[k] === "-n" ? 2 : 1;
			continue;
		}
		if (b === "timeout") {
			k++;
			while (k < words.length && words[k]!.startsWith("-")) k += words[k] === "-k" || words[k] === "-s" ? 2 : 1;
			k++; // DUR
			if (out) out.timeout = true;
			continue;
		}
		break;
	}
	return k;
}

const ANSI_ESC: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", v: "\v" };

/** 去掉一个 word 的引号与反斜杠转义；$VAR、$(…)、`…`、${…} 保持字面。线性。 */
export function unquote(w: string): string {
	let o = "";
	let i = 0;
	while (i < w.length) {
		const c = w[i];
		if (c === "\\") { o += w[i + 1] ?? ""; i += 2; continue; }
		if (c === "'") { const j = skipSingle(w, i + 1); o += w.slice(i + 1, Math.max(i + 1, j - 1)); i = j; continue; }
		if (c === "$" && w[i + 1] === "'") {
			let j = i + 2;
			while (j < w.length && w[j] !== "'") {
				if (w[j] === "\\" && j + 1 < w.length) { o += ANSI_ESC[w[j + 1]!] ?? "\\" + w[j + 1]; j += 2; }
				else o += w[j++];
			}
			i = j + 1;
			continue;
		}
		if (c === '"') {
			let j = i + 1;
			while (j < w.length && w[j] !== '"') {
				const d = w[j];
				if (d === "\\") {
					const e = w[j + 1];
					o += e !== undefined && '$`"\\'.includes(e) ? e : e === "\n" ? "" : "\\" + (e ?? "");
					j += 2;
				} else if (d === "`") { const k = skipBacktick(w, j + 1); o += w.slice(j, k); j = k; }
				else if (d === "$" && w[j + 1] === "(") { const k = skipParen(w, j + 2); o += w.slice(j, k); j = k; }
				else if (d === "$" && w[j + 1] === "{") { const k = skipBrace(w, j + 2); o += w.slice(j, k); j = k; }
				else o += w[j++];
			}
			i = j + 1;
			continue;
		}
		if (c === "`") { const k = skipBacktick(w, i + 1); o += w.slice(i, k); i = k; continue; }
		if (c === "$" && w[i + 1] === "(") { const k = skipParen(w, i + 2); o += w.slice(i, k); i = k; continue; }
		if (c === "$" && w[i + 1] === "{") { const k = skipBrace(w, i + 2); o += w.slice(i, k); i = k; continue; }
		if ((c === "<" || c === ">") && w[i + 1] === "(") { const k = skipParen(w, i + 2); o += w.slice(i, k); i = k; continue; }
		o += c;
		i++;
	}
	return o;
}

/**
 * 顶层简单命令（引号、heredoc 正文、$(…)、反引号、<(…)、注释里的都不算；`( … )` 分组内部算顶层）。
 * 只有赋值/保留字、没有命令词的省略；单独的 done/fi/esac/} 也省略。坏输入不抛异常。
 */
export function topLevelCommands(command: string): SimpleCommand[] {
	const out: SimpleCommand[] = [];
	if (!command) return out;
	let toks: Tok[];
	try {
		toks = tokenize(command);
	} catch {
		return out;
	}
	let words: string[] = [];
	let wantTarget = false;
	let sep = "^";
	let pipeline: SimpleCommand[] = [];
	// ( … ) 分组：整体是外层管道的一员，`(a; b) &` 里 a、b 都是后台
	const groups: { start: number; outer: SimpleCommand[] }[] = [];

	const endCmd = () => {
		const ws = words;
		words = [];
		wantTarget = false;
		if (!ws.length) return;
		const flag = { timeout: false };
		const k = commandStart(ws, flag);
		if (k >= ws.length || (k === 0 && CLOSERS.has(ws[0]!))) return;
		const cmd: SimpleCommand = { name: unquote(ws[k]!), args: ws.slice(k + 1).map(unquote), sep, bg: false, timeoutPrefix: flag.timeout };
		out.push(cmd);
		pipeline.push(cmd);
		sep = "";
	};

	for (const tk of toks) {
		if (tk.t === "w") {
			if (wantTarget) wantTarget = false;
			else words.push(tk.s);
			continue;
		}
		if (tk.t === "redir") { wantTarget = tk.target; continue; }
		endCmd();
		if (tk.s === "|" || tk.s === "|&") { sep = tk.s; continue; }
		if (tk.s === "(") { groups.push({ start: out.length, outer: pipeline }); pipeline = []; sep = tk.s; continue; }
		if (tk.s === ")") {
			const g = groups.pop();
			pipeline = g ? g.outer.concat(out.slice(g.start)) : [];
			continue;
		}
		// 管道结束
		if (tk.s === "&") for (const c of pipeline) c.bg = true;
		pipeline = [];
		sep = tk.s;
	}
	endCmd();
	return out;
}
