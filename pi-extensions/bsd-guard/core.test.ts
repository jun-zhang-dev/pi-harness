// bun test pi-extensions/bsd-guard/core.test.ts
import { expect, test } from "bun:test";
import { rewriteCatA } from "./core.ts";

const same = (s: string) => expect(rewriteCatA(s)).toEqual({ text: s, count: 0 });

test("基本：cat -A → cat -vet", () => expect(rewriteCatA("cat -A f")).toEqual({ text: "cat -vet f", count: 1 }));
test("管道中段、/bin/cat、分组、&& 之后", () => {
	expect(rewriteCatA("sed -n 1,5p f | cat -A | head").text).toBe("sed -n 1,5p f | cat -vet | head");
	expect(rewriteCatA("/bin/cat -A f").text).toBe("/bin/cat -vet f");
	expect(rewriteCatA("(cat -A f)").text).toBe("(cat -vet f)");
	expect(rewriteCatA("x && cat -A f").text).toBe("x && cat -vet f");
});
test("组合选项：-An → -vetn；含 BSD 不支持字母的不动", () => {
	expect(rewriteCatA("cat -An f")).toEqual({ text: "cat -vetn f", count: 1 });
	same("cat -AT f");
	same("cat -Ax f");
});
test("多处都改，count 计数", () => expect(rewriteCatA("cat -A a; cat -A b")).toEqual({ text: "cat -vet a; cat -vet b", count: 2 }));
test("同一行里引号内的 cat -A 字样逐字保留", () => {
	expect(rewriteCatA("cat -A a; echo 'cat -A'")).toEqual({ text: "cat -vet a; echo 'cat -A'", count: 1 });
	expect(rewriteCatA('echo "cat -A" && cat -A a')).toEqual({ text: 'echo "cat -A" && cat -vet a', count: 1 });
});
test("非顶层不改：引号、heredoc、$(…)、反引号、注释、ssh/bash -c", () => {
	same("echo 'cat -A f'");
	same("cat <<'E'\ncat -A x\nE\n");
	same('git commit -m "cat -A"');
	same("x=$(cat -A f)");
	same("echo `cat -A f`");
	same("# cat -A f\necho hi");
	same("ssh h 'cat -A f'");
	same("ssh h cat -A f");
	same("bash -c 'cat -A f'");
});
test("文件名位置不改：-- 之后、第一个操作数之后", () => {
	same("cat -- -A");
	same("cat f -A");
	same("cat - -A");
});
test("命令名不是 cat 不改", () => {
	same("bcat -A f");
	same("cat -n f");
	same("ls -A");
});
test("bsd-ok 时整体不改", () => same("cat -A f # bsd-ok"));
test("坏输入不抛异常", () => {
	same("");
	same("echo 'unterminated cat -A");
	expect(() => rewriteCatA("$(".repeat(100000) + "cat -A")).not.toThrow();
	expect(rewriteCatA(undefined as unknown as string).count).toBe(0);
});

// ---- 来自 replay.jsonl 的真实命令（kind=real）----
test("真实：rg | cat -A | head", () => {
	const c = 'cd ~/tmp/task-1 && rg -o "进行中的工单.{0,30}" all.ndjson | head -2 | cat -A | head -2';
	expect(rewriteCatA(c)).toEqual({ text: c.replace("cat -A", "cat -vet"), count: 1 });
});
test("真实：同一行两处 cat -A", () => {
	const c = "cd ~/src/app && grep -n 'line1' src/data.rs | cat -A | head; sed -n 1090,1094p src/data.rs | cat -A | cut -c1-200";
	expect(rewriteCatA(c)).toEqual({ text: c.replaceAll("cat -A", "cat -vet"), count: 2 });
});
test("真实：bash -c 引号内有 printf，外层 cat -A 照改", () => {
	const c = `cd "$(cat /tmp/task_dir)" && head -3 sweep_in.tsv | xargs -I{} bash -c 'printf "%s\\n" "$1" | ./sweep.sh' _ {} 2>&1 | cat -A | head -5`;
	expect(rewriteCatA(c)).toEqual({ text: c.replace("cat -A", "cat -vet"), count: 1 });
});
test("真实：cat -A 接 sed，sed 引号里的 $ 不动", () => {
	const c = `cd "$(cat /tmp/TASKDIR)" && sed -n '348,380p' index.html | cat -A | sed 's/\\$$//' | head -35`;
	expect(rewriteCatA(c).text).toBe(c.replace("cat -A", "cat -vet"));
});
