// bin/scan-private：认得哪些不该公开的形状、自己的词表、文件名也查、跳过哪些
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseWords, scanText } from "../bin/scan-private.ts";

let T = "";
beforeAll(() => { T = mkdtempSync(join(tmpdir(), "scan-private-")); });
afterAll(() => rmSync(T, { recursive: true, force: true }));
const put = (path: string, text: string | Uint8Array) => { mkdirSync(dirname(join(T, path)), { recursive: true }); writeFileSync(join(T, path), text); };
const run = (...args: string[]) => {
	const p = Bun.spawnSync([resolve(import.meta.dir, "../bin/scan-private"), ...args]);
	return { rc: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
};
// 样本在运行时拼，免得这份测试自己被查出来
const ip = (a: string) => `${a}.${1}.${2}`, home = (who: string) => ["", "Users", who, "x"].join("/"), hex = "0123456789abcdef";

test.each([
	["内网 10 段", ip("10.8")], ["内网 172 段", ip("172.20")], ["内网 192 段", ip("192.168")], ["内网 100 段", ip("100.100")],
	["家目录", home("zhang.wei")], ["飞书用户", `ou_${hex}${hex}`], ["飞书应用", `cli_${hex}`],
	["密钥", `ghp_${"Ab3Cd4Ef5Gh6".repeat(3)}`],
])("认得：%s", (_name, text) => expect(scanText("f", `前文 ${text} 后文`, [])).toHaveLength(1));

test.each([
	["公网与本机地址", "127.0.0.1 8.8.8.8"], ["版本号", "libc 1.10.8.1.2"], ["示例家目录", home("me")], ["占位符", "ou_xxx cli_xxx sk-xxxx"],
])("放过：%s", (_name, text) => expect(scanText("f", text, [])).toEqual([]));

test("自己的词不分大小写，报出行号；空行和注释不算词", () => {
	const words = parseWords("# 注释\n\nAcme\n");
	expect(words).toEqual(["acme"]);
	expect(scanText("f", "一\n二 ACME 三", words)).toEqual([{ path: "f", line: 2, what: "词表里的词「acme」" }]);
});

test("命令行：干净 exit 0；词在内容和文件名里都报、exit 1；.git、node_modules、词表自己、二进制内容不查", () => {
	put("a.md", "干净\n"); put(".git/x", "acme"); put("node_modules/y", "acme"); put("bin.dat", new Uint8Array([0, 97, 99, 109, 101]));
	put(".private-words", "acme\n");
	expect(run(T)).toMatchObject({ rc: 0, out: expect.stringContaining("自己的词 1 个") });
	put("docs/acme.md", "x"); put("b.md", "找 Acme\n");
	const r = run(T);
	expect(r.rc).toBe(1);
	expect(r.out).toContain("b.md:1  词表里的词「acme」");
	expect(r.out).toContain("docs/acme.md  文件名：词表里的词「acme」");
	expect(r.out).toContain("2 处不该公开");
});

test("用法错、目录或词表不存在：exit 2", () => {
	for (const args of [["--bad"], [join(T, "没有")], ["--words", join(T, "没有"), T]]) expect(run(...args).rc, args.join(" ")).toBe(2);
});
