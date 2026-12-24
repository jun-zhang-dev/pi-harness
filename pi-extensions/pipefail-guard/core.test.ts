// bun test pi-extensions/pipefail-guard/core.test.ts
import { describe, expect, test } from "bun:test";
import { needsPipefail, rewrite } from "./core.ts";

describe("改写", () => {
	for (const c of [
		"npm run build | tail",
		"env FOO=1 npm test 2>&1 | tail -3",
		"time make 2>&1 | tail",
		"nice -n 10 cargo build | tail -1 && echo ok",
		"timeout -s KILL 60 go vet ./... | tail -2",
		"python3 -m pytest -q | tail -3",
		"./gradlew build 2>&1 | tail -10 || exit 1",
		"npm test | grep -v warn | tail -3",
		"npm test 2>&1 >/dev/null | tail -1",
		"npm test | tail -1 # 注释",
		"npm test | tail -1\n\n",
		"npm test | tail -1\n# 末尾注释\n",
		"bun test | tail -3\n\necho $?",
		"echo start; dotnet test | tail -3",
		"x=$(date); cargo test | tail -1",
		"npm test | tail -1 \\\n  && echo ok",
		"cat <<'EOF' >x\nhi\nEOF\nnpm test | tail -1",
		"cat <<-EOF >x\n\thi\n\tEOF\nnpm test | tail -1",
		"(npm test | tail -1)",
	]) test(JSON.stringify(c), () => {
		expect(needsPipefail(c)).toBe(true);
		expect(rewrite(c).text).toBe("set -o pipefail; " + c);
	});
});

describe("不改写", () => {
	for (const c of [
		"npm view x | tail -1",
		"npm test | tail -1 &",
		"npm test | tail -1; echo done",
		"echo $(npm test | tail -1)",
		"x=`npm test | tail -1` && echo",
		"diff <(npm test | tail) a",
		"python3 script.py | tail",
		"git log | tail && npm test",
		"ssh h 'npm test | tail -1'",
		"tail -5 log | npm test",
		"cat <<EOF\nnpm test | tail -1\n",
		"echo 'unterminated npm test | tail",
		"npm test | tail -1 # set +o pipefail",
	]) test(JSON.stringify(c), () => {
		expect(needsPipefail(c)).toBe(false);
		expect(rewrite(c)).toEqual({ text: c, changed: false });
	});
});

test("深嵌套 $( 不抛异常", () => {
	const c = "$(".repeat(100000) + "npm test | tail";
	expect(() => rewrite(c)).not.toThrow();
});

test("大量 heredoc / 引号仍线性", () => {
	const c = ("cat <<E\n" + "y".repeat(40) + "\nE\necho \"a|b\" 'c|d'\n").repeat(4000) + "npm test | tail";
	const t0 = performance.now();
	expect(needsPipefail(c)).toBe(true);
	expect(performance.now() - t0).toBeLessThan(200);
});
