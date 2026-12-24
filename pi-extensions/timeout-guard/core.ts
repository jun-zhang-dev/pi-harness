/**
 * timeout-guard 的纯函数部分（不碰 pi / 文件系统，便于测试）。
 *
 * 判定：顶层命令（引号、heredoc 正文、$(…)、注释里的不算，见 ../shell-lex/lex.ts）中有"容易挂住"且自身没限时的 → 返回默认秒数。
 *   容易挂住：命令文件名属于 HANGY，或 `pi` 带 -p/--print。名字是变量（$PW）的不认。
 *   自身限时：timeout 前缀；curl 的 -m/--max-time（--connect-timeout 只限连接阶段，不算）。
 *   后台（… &）的也算：后台进程占着 stdout 时 bash 工具同样一直等。
 */
import { base, topLevelCommands, type SimpleCommand } from "../shell-lex/lex.ts";

export const DEFAULT_SECONDS = 600;
// pi bash 工具接受的上限（MAX_TIMEOUT_MS = 2^31-1 ms），超过会直接报错
const MAX_SECONDS = 2_147_483;

const HANGY = new Set(["ssh", "scp", "sftp", "rsync", "curl", "wget", "nc", "telnet", "opencli", "playwright-cli"]);

function curlHasMaxTime(args: string[]): boolean {
	return args.some((a) => a === "-m" || a === "--max-time" || a.startsWith("--max-time=") || /^-[A-Za-z]*m\d*$/.test(a)); // -m10、-sm 10 这类短选项簇
}

function hangs(c: SimpleCommand): boolean {
	if (c.timeoutPrefix) return false;
	const n = base(c.name);
	if (n.startsWith("$")) return false;
	if (n === "pi") return c.args.some((a) => a === "-p" || a === "--print");
	if (!HANGY.has(n)) return false;
	if (n === "curl" && curlHasMaxTime(c.args)) return false;
	return true;
}

export function defaultSeconds(): number {
	const v = Number(process.env.PI_TIMEOUT_GUARD_SECONDS);
	return Number.isFinite(v) && v > 0 ? Math.min(v, MAX_SECONDS) : DEFAULT_SECONDS;
}

export function decideTimeout(cmd: string, hasTimeoutParam: boolean): number | undefined {
	if (hasTimeoutParam || !cmd) return undefined;
	return topLevelCommands(cmd).some(hangs) ? defaultSeconds() : undefined;
}
