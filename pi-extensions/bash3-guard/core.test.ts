// bun test pi-extensions/bash3-guard/core.test.ts
import { expect, test } from "bun:test";
import { detectBash3, rewriteShebangs } from "./core.ts";

test("真实事故：heredoc 里的 #!/bin/bash 被改写", () => {
	const cmd = "cat > conc.sh <<'EOF'\n#!/bin/bash\nmapfile -t P < pool.txt\nEOF\nchmod +x conc.sh";
	const r = rewriteShebangs(cmd);
	expect(r.count).toBe(1);
	expect(r.text).toContain("#!/usr/bin/env bash\nmapfile");
});
test("带参数的 #!/bin/bash -e 不改", () => expect(rewriteShebangs("#!/bin/bash -e\necho").count).toBe(0));
test("行中间出现不改（如文档里提到）", () => expect(rewriteShebangs("echo '用 #!/bin/bash 不好'").count).toBe(0));
test("#!/bin/sh、#!/usr/bin/env bash 不动", () => {
	expect(rewriteShebangs("#!/bin/sh\n").count).toBe(0);
	expect(rewriteShebangs("#!/usr/bin/env bash\n").count).toBe(0);
});
test("#!/bin/bashfoo 不误伤", () => expect(rewriteShebangs("#!/bin/bashfoo\n").count).toBe(0));
test("bash3-ok 标记时不改", () => expect(rewriteShebangs("#!/bin/bash\n# bash3-ok\n").count).toBe(0));
test("多个 heredoc 都改", () => expect(rewriteShebangs("a<<E\n#!/bin/bash\nE\nb<<F\n#!/bin/bash\nF").count).toBe(2));
test("识别 3.2 报错", () => {
	expect(detectBash3("./conc.sh: line 4: mapfile: command not found")).toBe("mapfile/readarray");
	expect(detectBash3("x.sh: line 2: declare: -A: invalid option")).toBe("declare -A/-n/-l");
	expect(detectBash3("x.sh: line 3: ${v,,}: bad substitution")).toBe("${x,,}/${x^^}");
	expect(detectBash3("ok")).toBeUndefined();
});
test("真实报错仍识别（2026-11-16/17 会话原文）", () => {
	expect(detectBash3("./tests/run.sh: line 5: declare: -A: invalid option")).toBe("declare -A/-n/-l");
	expect(detectBash3("/bin/bash: mapfile: command not found")).toBe("mapfile/readarray");
	expect(detectBash3("out\nbash: line 1: readarray: command not found\nmore")).toBe("mapfile/readarray");
	expect(detectBash3("x.sh: line 9: wait: -n: invalid option")).toBe("wait -n");
	expect(detectBash3("x.sh: line 9: local: -n: invalid option")).toBe("nameref");
});
test("读源码/测试/计数输出不误报（2026-11-19 回放的 8 次误报形态）", () => {
	expect(detectBash3('\t[/declare: -[AnlL]: invalid option/, "declare -A/-n/-l"],')).toBeUndefined();
	expect(detectBash3('\t[/wait: -n: invalid option/, "wait -n"],')).toBeUndefined();
	expect(detectBash3('\texpect(detectBash3("./conc.sh: line 4: mapfile: command not found")).toBe("mapfile/readarray");')).toBeUndefined();
	expect(detectBash3('expect(detectBash3("x.sh: line 2: declare: -A: invalid option"))')).toBeUndefined();
	expect(detectBash3(" *   tool_result：bash 输出里出现 3.2 特有的报错（mapfile 不存在、declare -A 无效、${x,,} bad substitution、wait -n）")).toBeUndefined();
	expect(detectBash3("   5 mapfile: command not found")).toBeUndefined();
	expect(detectBash3("  SIG \t[/wait: -n: invalid option/, \"wait -n\"],")).toBeUndefined();
});
