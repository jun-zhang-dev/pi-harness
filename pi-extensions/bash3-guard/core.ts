/**
 * bash3-guard 的纯函数部分（不碰 pi / 文件系统，便于测试）。
 * macOS 的 /bin/bash 是 3.2（SIP 锁定，改不了）：没有 mapfile/readarray、declare -A、${x,,}、wait -n 等。
 * 写死 `#!/bin/bash` 的脚本即使在 pi（shellPath=brew bash 5.3）里用 ./x.sh 执行，也会落到 3.2。
 */
export const SHEBANG_RE = /^#!\/bin\/bash(?=[ \t]|$)/m;
const SHEBANG_LINE_RE = /^#!\/bin\/bash([ \t][^\n]*)?$/gm;
export const OPT_OUT = "bash3-ok";

/** 把行首 `#!/bin/bash[ 参数]` 改成 `#!/usr/bin/env bash`（带参数时保留为 `set` 难以等价，故只改无参数的）。 */
export function rewriteShebangs(text: string): { text: string; count: number } {
	if (text.includes(OPT_OUT)) return { text, count: 0 };
	let count = 0;
	const out = text.replace(SHEBANG_LINE_RE, (m, args?: string) => {
		if (args && args.trim()) return m; // 如 `#!/bin/bash -e`：env 不能可靠传参，不改，交给结果提示
		count++;
		return "#!/usr/bin/env bash";
	});
	return { text: out, count };
}

/**
 * bash 3.2 特有的报错形态（出现即说明脚本落到了 /bin/bash 3.2）。
 * 必须是整行的 bash 报错：`<脚本或 bash>: [line N: ]<报错>`，行首无缩进、前缀不含引号/括号/空白，报错到行尾。
 * 起因（2026-11-19）：多数提示是误报——读本扩展源码/测试（缩进的正则、expect("…")）、rg 计数输出（"   5 mapfile: …"）。
 */
const PREFIX = String.raw`^[^\s:"'(\[]+: (?:line \d+: )?`;
const sig = (body: string) => new RegExp(PREFIX + body + String.raw`\s*$`, "m");
const SIGNATURES: [RegExp, string][] = [
	[sig(String.raw`(?:mapfile|readarray): command not found`), "mapfile/readarray"],
	[sig(String.raw`declare: -[AnlL]: invalid option`), "declare -A/-n/-l"],
	[sig(String.raw`\$\{[^}]*(?:,,|\^\^)[^}]*\}: bad substitution`), "${x,,}/${x^^}"],
	[sig(String.raw`wait: -n: invalid option`), "wait -n"],
	[sig(String.raw`local: -n: invalid option`), "nameref"],
];

export function detectBash3(output: string): string | undefined {
	for (const [re, what] of SIGNATURES) if (re.test(output)) return what;
	return undefined;
}

export const HINT = (what: string) =>
	`\n\n[bash3-guard: 这个报错（${what}）是 macOS 自带的 /bin/bash 3.2 造成的——脚本 shebang 写了 #!/bin/bash，或被 /bin/bash 直接调用。` +
	`改成 #!/usr/bin/env bash（或用 bash 脚本名 运行，pi 里的 bash 是 brew 5.3）；launchd/cron 等精简 PATH 下要写死 /opt/homebrew/bin/bash。]`;
