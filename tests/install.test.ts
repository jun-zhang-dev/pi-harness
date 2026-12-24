// ./install、./uninstall：都在临时 HOME 里跑，不碰真实的 ~/.pi。PATH 只放得到的几样命令，假 pi 只会报版本号。
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

setDefaultTimeout(600_000);
const REPO = realpathSync(resolve(import.meta.dir, ".."));
let T = "", H = "", n = 0;
const path = (p: string) => join(H, p), read = (p: string) => readFileSync(path(p), "utf8");
const put = (p: string, text: string) => { mkdirSync(dirname(path(p)), { recursive: true }); writeFileSync(path(p), text); };

/** 一个只有这些命令的 PATH 目录。 */
function tools(name: string, extra: string[], pi = "1.11.0"): string {
	const dir = join(T, name);
	mkdirSync(dir);
	for (const c of ["sh", "bash", "env", "uname", "sed", "awk", "head", "cat", "dirname", "basename", "readlink", "ls", "git", ...extra]) {
		const real = Bun.which(c);
		if (real) symlinkSync(real, join(dir, c));
	}
	symlinkSync(process.execPath, join(dir, "bun"));
	if (pi) stub(dir, "pi", `echo ${pi}`);
	return dir;
}
/** 假命令。flag wx：位置上已有东西（比如指向真命令的链接）就报错，绝不顺着链接写到真命令里。 */
const stub = (dir: string, name: string, body: string) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755, flag: "wx" });
beforeAll(() => { T = realpathSync(mkdtempSync(join(tmpdir(), "install test-"))); });
afterAll(() => rmSync(T, { recursive: true, force: true }));
beforeEach(() => { H = join(T, `家 ${n++}`); mkdirSync(H); });

function run(PATH: string, script: "install" | "uninstall", ...args: string[]) {
	const p = Bun.spawnSync([join(REPO, script), ...args], { env: { HOME: H, PATH, SHELL: "/bin/zsh", TMPDIR: tmpdir(), LANG: "en_US.UTF-8" }, stdin: "ignore" });
	return { rc: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}
/** HOME 下的全部东西，包括空目录；链接记指向，文件记内容。 */
function snapshot(dir = H): string[] {
	return readdirSync(dir).sort().flatMap((name) => {
		const p = join(dir, name), s = lstatSync(p);
		if (s.isSymbolicLink()) return [`${p} -> ${readlinkSync(p)}`];
		return s.isDirectory() ? [`${p}/`, ...snapshot(p)] : [`${p} ${readFileSync(p, "utf8")}`];
	});
}
let plain = "";
beforeAll(() => { plain = tools("plain", []); }); // 没有 Rust、没有 tmux

test("没有 Rust：装得上能用的部分，写明缺什么、影响什么、怎么补；再装不变；检查通过；卸完和装前一样", () => {
	put(".pi/agent/settings.json", '{"theme":"mine"}');
	const before = snapshot();
	const r = run(plain, "install", "--yes", "--with", "feishu,skills");
	expect(r.rc, r.out).toBe(0);
	for (const w of ["缺 tmux、Rust", "不能把跑很久的活放到后台", "再跑一次 ./install", "~/.zshrc"]) expect(r.out).toContain(w);
	expect(readlinkSync(path(".pi/agent/extensions/cred-guard"))).toBe(join(REPO, "pi-extensions/cred-guard"));
	for (const p of [".pi/agent/extensions/feishu-link", ".pi/agent/skills/coding-discipline", ".local/bin/pmap", ".pi/agent/AGENTS.md"]) expect(existsSync(path(p)), p).toBe(true);
	for (const p of [".pi/agent/extensions/job-notify", ".local/bin/bgjob", ".local/bin/pi-worker"]) expect(existsSync(path(p)), p).toBe(false);
	const once = snapshot();
	expect(run(plain, "install", "--yes").rc).toBe(0); // 不再写 --with：以前选过的留着
	expect(snapshot()).toEqual(once);
	expect(run(plain, "install", "--check")).toMatchObject({ rc: 0, out: expect.stringContaining("检查通过") });
	expect(run(plain, "uninstall", "--yes")).toMatchObject({ rc: 0, out: expect.stringContaining("卸好了") });
	expect(snapshot()).toEqual(before);
	expect(run(plain, "uninstall", "--yes")).toMatchObject({ rc: 0, out: expect.stringContaining("没有安装记录") });
});

test("缺必需的软件：一次列全、给出能复制的命令、什么都不写", () => {
	const r = run(tools("no-pi", [], ""), "install", "--yes");
	expect(r.rc).toBe(1);
	expect(r.out).toContain("缺少必须有的：pi");
	expect(r.out).toContain("curl -fsSL https://pi.dev/install.sh | sh");
	expect(snapshot()).toEqual([]);
});

test("--dry-run 和没人能确认时都不动手", () => {
	expect(run(plain, "install", "--dry-run")).toMatchObject({ rc: 0, out: expect.stringContaining("什么都没改") });
	expect(run(plain, "install")).toMatchObject({ rc: 2, out: expect.stringContaining("--yes") });
	expect(snapshot()).toEqual([]);
});

test("用户自己的同名文件和规则不动，模板放旁边；卸载也不碰它们", () => {
	put(".pi/agent/AGENTS.md", "我的规则\n"); put(".pi/agent/extensions/cred-guard/index.ts", "// 我的\n"); put(".local/bin/pmap", "我的 pmap\n");
	const before = snapshot();
	const r = run(plain, "install", "--yes");
	expect(r.rc).toBe(0);
	expect(r.out).toContain("跳过 ~/.pi/agent/extensions/cred-guard");
	expect(r.out).toContain("跳过 ~/.local/bin/pmap");
	expect(r.out).toContain("你已经有 ~/.pi/agent/AGENTS.md");
	expect(read(".pi/agent/AGENTS.md")).toBe("我的规则\n");
	expect(readlinkSync(path(".pi/agent/AGENTS.pi-harness.md"))).toBe(join(REPO, "AGENTS.md"));
	expect(run(plain, "uninstall", "--yes").rc).toBe(0);
	expect(snapshot()).toEqual(before);
});

test("有 CLAUDE.md 也算有自己的规则：不放 AGENTS.md 去盖住它", () => {
	put(".pi/agent/CLAUDE.md", "我的\n");
	expect(run(plain, "install", "--yes").rc).toBe(0);
	expect(existsSync(path(".pi/agent/AGENTS.md"))).toBe(false);
});

test("装上的规则模板改过：再装不覆盖，卸载留着并说明", () => {
	expect(run(plain, "install", "--yes").rc).toBe(0);
	put(".pi/agent/AGENTS.md", "改过\n");
	expect(run(plain, "install", "--yes")).toMatchObject({ rc: 0, out: expect.stringContaining("你改过，不动") });
	expect(run(plain, "uninstall", "--yes")).toMatchObject({ rc: 0, out: expect.stringContaining("你改过，留着") });
	expect(snapshot()).toEqual([`${path(".pi")}/`, `${path(".pi/agent")}/`, `${path(".pi/agent/AGENTS.md")} 改过\n`]);
});

test("链接断了：--check 点名并 exit 1，再装修好；卸载不删已经换成别的东西的位置", () => {
	expect(run(plain, "install", "--yes").rc).toBe(0);
	unlinkSync(path(".pi/agent/extensions/handoff"));
	expect(run(plain, "install", "--check")).toMatchObject({ rc: 1, out: expect.stringContaining("~/.pi/agent/extensions/handoff 不见了") });
	expect(run(plain, "install", "--yes").rc).toBe(0);
	expect(run(plain, "install", "--check").rc).toBe(0);
	unlinkSync(path(".local/bin/hist")); put(".local/bin/hist", "别的\n");
	expect(run(plain, "uninstall", "--yes")).toMatchObject({ rc: 0, out: expect.stringContaining("~/.local/bin/hist：不是当初放的那个了") });
	expect(read(".local/bin/hist")).toBe("别的\n");
});

test("仓库挪了地方：再装一次就指到新位置", () => {
	expect(run(plain, "install", "--yes").rc).toBe(0);
	const ledger = ".pi/agent/pi-harness.json", link = path(".pi/agent/extensions/handoff");
	writeFileSync(path(ledger), read(ledger).replaceAll(REPO, "/old place"));
	unlinkSync(link); symlinkSync("/old place/pi-extensions/handoff", link);
	expect(run(plain, "install", "--check").rc).toBe(1);
	expect(run(plain, "install", "--yes").rc).toBe(0);
	expect(readlinkSync(link)).toBe(join(REPO, "pi-extensions/handoff"));
	expect(run(plain, "install", "--check").rc).toBe(0);
});

test("用法错：说清楚哪里不对，exit 2", () => {
	for (const args of [["--with", "nope"], ["--with"], ["--force"]]) expect(run(plain, "install", ...args), args.join(" ")).toMatchObject({ rc: 2, out: expect.stringContaining("用法：") });
	expect(run(plain, "uninstall", "--check").rc).toBe(2);
});

test("编译不成：不留用不了的命令，其余照装，说明原因", () => {
	const dir = tools("bad-rust", ["perl", "mkdir", "cut", "date", "cp", "mv", "rm", "shasum", "sha256sum"]);
	for (const c of ["cargo", "rustc"]) stub(dir, c, `[ "$1" = --version ] && { echo "${c} 1.99.0"; exit 0; }\necho 编译器坏了 >&2; exit 1`);
	stub(dir, "tmux", "echo tmux 3.5");
	const r = run(dir, "install", "--yes");
	expect(r.rc, r.out).toBe(0);
	expect(r.out).toContain("后台任务和派活没装上");
	expect(existsSync(path(".local/bin/bgjob"))).toBe(false);
	expect(existsSync(path(".pi/agent/extensions/handoff"))).toBe(true);
	expect(run(dir, "uninstall", "--yes").rc).toBe(0);
	expect(snapshot()).toEqual([]);
});
