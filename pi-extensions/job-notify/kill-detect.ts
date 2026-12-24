/**
 * 命令是不是在用 tmux kill-session 停给定的 bgjob 任务（纯函数，基于 ../shell-lex/lex.ts 的顶层命令切分）。
 * 只认真的会在本机执行的 tmux 命令：引号、heredoc、注释里提到的，echo / grep / git commit 的参数，ssh 到别的机器的，都不算。
 */
import { base, tokenize, topLevelCommands, unquote } from "../shell-lex/lex.ts";

const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
/** 后面接的词就是要执行的命令 */
const RUNNERS = new Set(["exec", "command", "sudo", "nohup"]);

/** names 里被这条命令停的那些（按 names 的顺序）。 */
export function tmuxKilledJobs(cmd: string, names: readonly string[]): string[] {
	const hit = new Set<string>();
	collect(cmd, names, hit, 0);
	return names.filter((n) => hit.has(n));
}

function collect(cmd: string, names: readonly string[], hit: Set<string>, depth: number): void {
	for (const c of topLevelCommands(cmd)) {
		const words = [c.name, ...c.args];
		while (RUNNERS.has(base(words[0] ?? ""))) {
			words.shift();
			while (words[0]?.startsWith("-")) words.shift();
		}
		const name = base(words[0] ?? "");
		if (SHELLS.has(name)) {
			// bash -c '…' / bash -lc '…'：里面那段同样会执行
			const i = words.findIndex((w) => /^-[a-z]*c$/.test(w));
			const inner = i < 0 ? undefined : words[i + 1];
			if (inner !== undefined && depth < 3) collect(inner, names, hit, depth + 1);
			continue;
		}
		const at = name === "tmux" ? words.indexOf("kill-session") : -1;
		if (at < 0) continue;
		// 从 kill-session 往后全看：一条 tmux 可以用 \; 串几个 kill-session
		for (const target of words.slice(at + 1)) for (const n of targeted(target, names, cmd)) hit.add(n);
	}
}

/** -t 的取值：`job-x`、`=job-x`、`=job-x:`、`-tjob-x`；带变量的（`$s`、`job-$n`）到整条命令的词里找它会取到谁。 */
function targeted(target: string, names: readonly string[], cmd: string): string[] {
	const t = target.replace(/^-t/, "").replace(/^=/, "");
	if (!t.includes("$")) return names.filter((n) => t === `job-${n}` || t.startsWith(`job-${n}:`));
	const prefixed = t.startsWith("job-$");
	if (!prefixed && !t.startsWith("$")) return [];
	const words = new Set<string>();
	for (const k of tokenize(cmd)) {
		if (k.t !== "w") continue;
		// 变量从 for 的列表或赋值（s=job-x、a=(job-x job-y)）来
		const value = k.s.replace(/^[A-Za-z_]\w*\+?=/, "").replace(/^\((.*)\)$/s, "$1");
		for (const w of value.split(/\s+/)) words.add(unquote(w).replace(/^=/, ""));
	}
	return names.filter((n) => words.has(prefixed ? n : `job-${n}`));
}
