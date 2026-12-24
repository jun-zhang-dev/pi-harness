/**
 * browser-guard 的纯函数部分。
 *
 * 规则：agent 不在用户手工打开的浏览器窗口/标签页里操作；要用用户 Chrome（登录态）就经
 *   `pw-attach <会话>` 新开窗口，用完 `pw-attach --close <会话>` 关掉。
 * 判定：顶层命令（见 ../shell-lex/lex.ts；名字取文件名）里
 *   playwright-cli … attach 且带 --extension / --cdp / --endpoint → 拦（裸 attach 会把标签开进用户当前窗口并激活；
 *     pw-attach 脚本内部那次调用不在顶层，不受影响）
 *   opencli … browser … bind → 拦（bind 接管用户当前标签页）
 *   opencli twitter … / opencli browser … <x.com|twitter.com 网址> → 拦（登录态自动读取会导致 X 账号被锁；
 *     改走无登录的 api.fxtwitter.com）。help.x.com 等子域不算；playwright-cli 不拦（人批准的网页操作如申诉走它）。
 *     总开关 PI_BROWSER_GUARD_X=0。
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { base, topLevelCommands } from "../shell-lex/lex.ts";

/** 仓库里带了 bin/pw-attach 才推荐它；没带时说清楚要登录态该怎么办。 */
const HAS_PW_ATTACH = existsSync(join(dirname(realpathSync(fileURLToPath(import.meta.url))), "../../bin/pw-attach"));
export const REASON_PW =
	"已拦截：不直接 attach 用户的 Chrome（会占用用户手工打开的窗口/标签页）。" +
	(HAS_PW_ATTACH
		? "用 `~/bin/pw-attach <会话>` 在用户 Chrome 里新开窗口并接入，之后照常 `playwright-cli -s=<会话> …`；用完必须 `~/bin/pw-attach --close <会话>`（解散标签组、关窗口）。"
		: "要用到登录后的页面时，请用户自己在浏览器里操作，或者把内容导出成文件给你；用户明确同意接管时，由他设 PI_BROWSER_GUARD=0 后重开会话。") +
	"不需要登录态的任务用 `playwright-cli -s=<会话> open --browser chrome <url>`（独立无头浏览器）。";
export const REASON_OC =
	"已拦截：`opencli browser bind` 会接管用户当前标签页。改用 `opencli browser --session <名> open <url>`（自有后台窗口），" +
	"用完 `opencli browser --session <名> close`。";

export const REASON_X =
	"已拦截：不用登录态自动访问 X/Twitter。X 的条款把它算作 inauthentic behaviors，借登录态批量读取几分钟就可能锁号。" +
	"读推文/回复/时间线/资料用无登录的 api.fxtwitter.com（`/2/status/<id>`、`/2/conversation/<id>`、`/2/profile/<用户>/statuses?count=20`）；" +
	"搜索用 web_search 或请用户本人在 Grok 里搜。确需在 X 网页上操作（如申诉）先问用户，由他本人做。";

const PW_REMOTE = /^--(extension|cdp|endpoint)(=|$)/;
const X_HOST = /(^|[^\w.-])((www|mobile)\.)?(x|twitter)\.com(\/|$|[^\w.-])/i;

// 惯用写法是 `PW=~/.bun/bin/playwright-cli; $PW …`，也见过 `PW="timeout 30 $HOME/.bun/bin/playwright-cli -s=fs"; $PW attach …`
// （2026-12-02 漏拦实例）：同一命令里的简单赋值（含引号多词值），把 `$VAR args` 文本替换后再判一次（只展开一层）
const ASSIGN_RE = /(?:^|[;&|\s])([A-Za-z_]\w*)=(?:"([^"]*)"|'([^']*)'|([^\s;&|"']+))/g;

function check(name: string, args: string[]): string | undefined {
	const pos = args.filter((a) => !a.startsWith("-"));
	if (name === "playwright-cli" && pos[0] === "attach" && args.some((a) => PW_REMOTE.test(a))) return REASON_PW;
	if (name === "opencli" && pos.includes("browser") && pos.includes("bind")) return REASON_OC;
	if (process.env.PI_BROWSER_GUARD_X !== "0") {
		if (name === "opencli" && pos[0] === "twitter") return REASON_X;
		if (name === "opencli" && pos.includes("browser") && args.some((a) => X_HOST.test(a))) return REASON_X;
	}
	return undefined;
}

export function browserBlockReason(cmd: string): string | undefined {
	if (!cmd) return undefined;
	const vars = new Map<string, string>();
	for (const m of cmd.matchAll(ASSIGN_RE)) vars.set(m[1], m[2] ?? m[3] ?? m[4]);
	for (const c of topLevelCommands(cmd)) {
		const v = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(c.name);
		const val = v ? vars.get(v[1]) : undefined;
		if (val !== undefined) {
			for (const e of topLevelCommands(`${val} ${c.args.join(" ")}`)) {
				const r = check(base(e.name), e.args);
				if (r) return r;
			}
			continue;
		}
		const r = check(base(c.name), c.args);
		if (r) return r;
	}
	return undefined;
}
