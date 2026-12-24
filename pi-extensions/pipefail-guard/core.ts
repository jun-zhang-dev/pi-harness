/**
 * pipefail-guard 的纯函数部分（不碰 pi / 文件系统，便于测试）。
 *
 * `npm test 2>&1 | tail -5 && git commit` 的退出码是 tail 的（恒 0），构建失败后 && 照跑。
 * 判定：顶层有一条"构建/测试/安装动词 … | … tail"的管道，且其退出码会被用到（后接 &&/||、是最后一条、或下一条命令读 $?），
 * 且整条命令里没有 pipefail / PIPESTATUS 字样（`set +o pipefail` 即行内放行）。
 *
 * 词法扫描（引号、here-document 正文、$(…)、注释、分组）全部用共享的 ../shell-lex/lex.ts 的 token 流；这里只做结构分析。
 */

import { base, commandStart, tokenize, type Tok } from "../shell-lex/lex.ts";

// ---- 动词识别 ----

const SUBS: Record<string, string[] | null> = {
	npm: ["install", "i", "ci", "test", "t", "run", "build", "exec", "add"],
	pnpm: ["install", "i", "ci", "test", "t", "run", "build", "exec", "add"],
	yarn: ["install", "i", "ci", "test", "t", "run", "build", "exec", "add"],
	bun: ["install", "i", "run", "test", "build", "add", "x"],
	go: ["test", "build", "vet", "install", "generate"],
	uv: ["sync", "pip", "run"],
	pip: ["install"],
	pip3: ["install"],
	brew: ["install", "upgrade", "reinstall"],
	swift: ["build", "test"],
	dotnet: ["build", "test"],
	bunx: null, npx: null, cargo: null, make: null, pytest: null, tsc: null, vitest: null, jest: null,
	xcodebuild: null, gradle: null, gradlew: null, mvn: null, cmake: null, ninja: null,
};

function isBuild(words: string[]): boolean {
	const k = commandStart(words);
	if (k >= words.length) return false;
	const cmd = base(words[k]);
	const rest = words.slice(k + 1);
	if (cmd === "python" || cmd === "python3") return rest[0] === "-m" && rest[1] === "pytest";
	if (!Object.prototype.hasOwnProperty.call(SUBS, cmd)) return false;
	const subs = SUBS[cmd];
	if (subs === null) return true;
	const sub = rest.find((w) => !w.startsWith("-"));
	return sub !== undefined && subs.includes(sub);
}

function isTail(words: string[]): boolean {
	const k = commandStart(words);
	return k < words.length && base(words[k]) === "tail";
}

// ---- 结构分析 ----

/** 一条简单命令的 word（去掉重定向及其目标）。 */
type Cmd = string[];

export function needsPipefail(command: string): boolean {
	if (!command || command.includes("pipefail") || command.includes("PIPESTATUS")) return false;
	try {
		return analyze(tokenize(command));
	} catch {
		return false; // 极端嵌套导致栈溢出等：放弃改写
	}
}

function analyze(toks: Tok[]): boolean {
	let pipeline: Cmd[] = [];
	let cmd: Cmd = [];
	let wantTarget = false;
	const endCmd = () => { if (cmd.length) pipeline.push(cmd); cmd = []; wantTarget = false; };

	for (let i = 0; i <= toks.length; i++) {
		const tk = toks[i];
		if (tk && tk.t === "w") {
			if (wantTarget) wantTarget = false;
			else cmd.push(tk.s);
			continue;
		}
		if (tk && tk.t === "redir") { wantTarget = tk.target; continue; }
		if (tk && (tk.s === "|" || tk.s === "|&")) { endCmd(); continue; }
		// 管道结束：tk 为分隔符或输入末尾
		endCmd();
		const p = pipeline;
		pipeline = [];
		if (p.length >= 2 && isBuild(p[0]) && p.slice(1).some(isTail) && statusUsed(toks, i)) return true;
	}
	return false;
}

/** 下标 i 处（管道之后）的分隔符是否意味着这条管道的退出码会被用到。 */
function statusUsed(toks: Tok[], i: number): boolean {
	const tk = toks[i];
	if (!tk) return true; // 最后一条
	if (tk.t !== "op") return false;
	if (tk.s === "&&" || tk.s === "||" || tk.s === ")") return true;
	if (tk.s !== ";" && tk.s !== "\n") return false; // & 后台、( 等
	let j = i + 1;
	while (j < toks.length && toks[j].t === "op" && ((toks[j] as { s: string }).s === "\n" || (toks[j] as { s: string }).s === ";")) j++;
	if (j >= toks.length) return true; // 后面只剩空白/注释
	const nx = toks[j];
	if (nx.t === "op" && nx.s === ")") return true;
	// 下一条简单命令里读 $?
	for (; j < toks.length; j++) {
		const t = toks[j];
		if (t.t === "op") break;
		if (t.t === "w" && t.s.includes("$?")) return true;
	}
	return false;
}

export function rewrite(command: string): { text: string; changed: boolean } {
	return needsPipefail(command) ? { text: "set -o pipefail; " + command, changed: true } : { text: command, changed: false };
}
