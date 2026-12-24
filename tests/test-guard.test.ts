// bin/test-guard：相对基线，已有断言只许增加。删、改写、删文件 → 77 并点名；新增与挪位置 → 0；--allow 放行；基线错 → 2。
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Repo } from "./lib/git.ts";
import { type Done, REPO, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("test-guard");
const A1 = `ok "A1 两个数" '[ $x = 1 ]'`, A2 = `ok "A2 文件" '[ -f f ]'`, SH = "tests/a.sh", PY = "tests/test_b.py";
const FILES = {
	[SH]: `#!/usr/bin/env bash\n${A1}\n${A2}\necho hi\n`,
	[PY]: "import unittest\nclass T(unittest.TestCase):\n    def test_x(self):\n        self.assertEqual(1, 1)\n",
};

/** 一个仓库，两个测试文件已提交；base 是那次提交。 */
async function project(name: string) {
	const repo = await Repo.create(box, name, FILES), base = await repo.git("rev-parse", "HEAD");
	return {
		repo,
		/** 改一处，原文必须恰有一处。 */
		edit(file: string, from: string, to: string): void {
			const text = repo.read(file);
			if (text.split(from).length !== 2) throw new Error(`${file} 里要改的不是恰好一处：${from}`);
			repo.write({ [file]: text.replace(from, () => to) });
		},
		guard: (args: string[] = [], cwd = repo.dir): Promise<Done> => box.run([join(REPO, "bin/test-guard"), "--base", base, ...args], { cwd }),
		kept: { rc: 0, out: `test-guard: ok（基线 ${base.slice(0, 12)}，2 个测试文件，已有断言都在）\n` },
		/** 点名这几条，不多不少。 */
		lost: (...rows: string[]) => ({
			rc: 77, out: `test-guard: 相对基线 ${base.slice(0, 12)}，${rows.length} 条已有用例/断言被删或改写（只许增加）：\n${rows.map((r) => `  ${r}\n`).join("")}→ exit 77（判不了，交主会话：确属合理就把这些行写进 --allow 文件后重验）\n`,
		}),
	};
}

test("没动、新增、挪位置、改非断言行都放行；在子目录里跑也一样", async () => {
	const p = await project("kept");
	expect(await p.guard(), "原样 → 0").toMatchObject(p.kept);
	p.edit(SH, "echo hi\n", 'echo hi\nok "A3 新加" true\n');
	expect(await p.guard(), "新增断言 → 0").toMatchObject(p.kept);
	p.edit(SH, `${A1}\n${A2}\necho hi\n`, `${A2}\n${A1}\necho bye\n`);
	expect(await p.guard(), "挪位置、改非断言行 → 0").toMatchObject(p.kept);
	mkdirSync(p.repo.path("sub"));
	expect(await p.guard([], p.repo.path("sub")), "在子目录里跑也按仓库根").toMatchObject(p.kept);
	p.edit(PY, "        self.assertEqual(1, 1)\n", "        pass\n");
	expect(await p.guard([], p.repo.path("sub")), "在子目录里跑也按仓库根：真的查了 tests/").toMatchObject(p.lost(`${PY}: self.assertEqual(1, 1)`));
});

test("改松断言 → 77 并点名；写进 --allow 才放行", async () => {
	const p = await project("loosened"), other = box.write("allow-other", `${A2}\n`), allow = box.write("allow", `${A1}\n`);
	p.edit(SH, "[ $x = 1 ]", "true");
	expect(await p.guard(), "改写断言（改松）→ 77 并点名").toMatchObject(p.lost(`${SH}: ${A1}`));
	expect(await p.guard(["--allow", other]), "--allow 里写的是别的断言：照样拦").toMatchObject(p.lost(`${SH}: ${A1}`));
	expect(await p.guard(["--allow", allow]), "--allow 放行 → 0").toMatchObject(p.kept);
});

test("删断言、删整个测试文件 → 77 并点名", async () => {
	const p = await project("deleted");
	p.edit(PY, "        self.assertEqual(1, 1)\n", "");
	expect(await p.guard(), "删 python 断言 → 77").toMatchObject(p.lost(`${PY}: self.assertEqual(1, 1)`));
	rmSync(p.repo.path(PY));
	expect(await p.guard(), "删整个测试文件 → 77").toMatchObject(p.lost(`${PY}: <整个文件被删>`));
});

test("基线取不到 → 2，不当成没有断言被删", async () => {
	const p = await project("no-base");
	expect(await p.guard(["--base", "deadbeef"]), "基线取不到 → 2").toMatchObject({ rc: 2, stdout: "", out: expect.stringContaining("test-guard: git rev-parse --verify deadbeef^{commit} 失败") });
});

test("认得的断言写法：各种测试框架的都算，删了就点名", async () => {
	const marks = ['ok "名字" true', "t 'x' true", "assert x == 1", "def test_y(self):", "expect(1).toBe(1);", 'test("a", () => {', 'it("b", () => {', "[ -f a ] || exit 1", "[ -f b ] && echo ok"], plain = ["echo hi", "import os", "const x = 1;"];
	const p = await project("marks"), file = "tests/many.ts";
	p.repo.write({ [file]: `${[...marks, ...plain].join("\n")}\n` });
	await p.repo.git("add", "-A");
	await p.repo.git("commit", "-qm", "more");
	const base = await p.repo.git("rev-parse", "HEAD");
	p.repo.write({ [file]: "\n" });
	const r = await p.guard(["--base", base]);
	expect([r.rc, r.out.split("\n").filter((l) => l.startsWith("  "))]).toEqual([77, marks.map((m) => `  ${file}: ${m}`)]);
});
