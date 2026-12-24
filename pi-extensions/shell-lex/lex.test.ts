// bun test pi-extensions/shell-lex
import { describe, expect, test } from "bun:test";
import { topLevelCommands, tokenize, unquote } from "./lex.ts";

const names = (c: string) => topLevelCommands(c).map((x) => x.name);
const seps = (c: string) => topLevelCommands(c).map((x) => x.sep);

describe("名字与前缀", () => {
	test("路径保留在 name 里（调用方自行取文件名）", () => expect(names("/usr/bin/ssh h")).toEqual(["/usr/bin/ssh"]));
	test("timeout 长选项", () => {
		const c = topLevelCommands("timeout --foreground 5 curl x")[0];
		expect([c.name, c.timeoutPrefix, c.args]).toEqual(["curl", true, ["x"]]);
	});
	test("timeout 在 env 之后", () => expect(topLevelCommands("env A=1 timeout 9 ssh h")[0].timeoutPrefix).toBe(true));
	test("! 与 { 保留字", () => expect(names("! grep -q x f && { ls; pwd; }")).toEqual(["grep", "ls", "pwd"]));
	test("while / until / elif / else", () =>
		expect(names("while sleep 1; do x; done; until a; do b; done; if a; then b; elif c; then d; else e; fi")).toEqual(["sleep", "x", "a", "b", "a", "b", "c", "d", "e"]));
	test("单独的 done/fi/esac/} 省略", () => expect(names("if a; then b; fi")).toEqual(["a", "b"]));
	test("for / case 整体当命令", () => {
		expect(names("for x in a b; do echo $x; done")).toEqual(["for", "echo"]);
		expect(names("case $x in\na) ls;;\nesac")[0]).toBe("case");
	});
	test("引号里的命令名去引号", () => expect(names(`"ssh" h; 'curl' x`)).toEqual(["ssh", "curl"]));
	test("变量名作命令保持字面", () => expect(names("$PW open x")).toEqual(["$PW"]));
	test("数组赋值也算赋值前缀", () => expect(names("a=(1 2) b[0]=x ls")).toEqual(["ls"]));
});

describe("参数值", () => {
	test("$VAR / $(…) 保持字面", () => expect(topLevelCommands('echo $HOME "$(date +%s)" ${X:-y}')[0].args).toEqual(["$HOME", "$(date +%s)", "${X:-y}"]));
	test("双引号里的转义", () => expect(topLevelCommands('echo "a\\"b\\$c\\n"')[0].args).toEqual(['a"b$c\\n']));
	test("$'…'", () => expect(topLevelCommands("printf $'a\\tb'")[0].args).toEqual(["a\tb"]));
	test("反斜杠转义空格", () => expect(topLevelCommands("ls a\\ b")[0].args).toEqual(["a b"]));
	test("拼接", () => expect(unquote(`a'b c'"d"e`)).toBe("ab cde"));
	test("<<< 目标不算参数", () => expect(topLevelCommands("rg x <<< 'y' z")[0].args).toEqual(["x", "z"]));
	test("&> 与 {fd}> 重定向", () => expect(topLevelCommands("cmd a &> log {fd}>f b")[0].args).toEqual(["a", "b"]));
	test("heredoc 定界符不算参数", () => expect(topLevelCommands("cat <<EOF x\nbody\nEOF")[0].args).toEqual(["x"]));
});

describe("分隔符", () => {
	test("|& 与 ||", () => expect(seps("a |& b || c")).toEqual(["^", "|&", "||"]));
	test("换行与 &", () => expect(seps("a &\nb & c")).toEqual(["^", "\n", "&"]));
	test("( 分组", () => expect(seps("a; (b; c) && d")).toEqual(["^", "(", ";", "&&"]));
	test("空行不吞 sep 外的命令", () => expect(names("\n\nls\n\n")).toEqual(["ls"]));
	test("token 层保留 |&", () => expect(tokenize("a |& b").map((t) => (t.t === "op" ? t.s : t.t))).toEqual(["w", "|&", "w"]));
});

describe("后台", () => {
	test("& 之后的命令不是后台", () => expect(topLevelCommands("a & b").map((x) => x.bg)).toEqual([true, false]));
	test("&& 前的命令不受后面 & 影响", () => expect(topLevelCommands("a && b &").map((x) => x.bg)).toEqual([false, true]));
	test("2>&1 不是后台", () => expect(topLevelCommands("a 2>&1; b")[0].bg).toBe(false));
	test("&> 不是后台", () => expect(topLevelCommands("a &> f")[0].bg).toBe(false));
	test("分组整体后台", () => expect(topLevelCommands("(a; b) &\nc").map((x) => x.bg)).toEqual([true, true, false]));
	test("管道里的分组整体后台", () => expect(topLevelCommands("x | (a && b) &").map((x) => x.bg)).toEqual([true, true, true]));
	test("分组后接 ; 不是后台", () => expect(topLevelCommands("(a); b &").map((x) => x.bg)).toEqual([false, true]));
	test("多余的 ) 不抛异常", () => expect(topLevelCommands("a) & b").map((x) => x.bg)).toEqual([false, false]));
	test("分组内的 &", () => expect(topLevelCommands("(a & b)").map((x) => x.bg)).toEqual([true, false]));
});

test("深嵌套 $( 不抛异常", () => expect(() => topLevelCommands("$(".repeat(100000) + "ls")).not.toThrow());
test("大量 heredoc 仍线性", () => {
	const c = ("cat <<E\n" + "y".repeat(40) + "\nE\necho \"a|b\" 'c|d'\n").repeat(4000) + "ssh h";
	const t0 = performance.now();
	expect(names(c).at(-1)).toBe("ssh");
	expect(performance.now() - t0).toBeLessThan(200);
});
