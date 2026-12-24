// pi-worker dispatch 的 pwd_lint：验收脚本里同一子 shell 先 cd 再用 $PWD 时警告，不拦。不起 bgjob（BGJOB_BIN 指向假脚本，记下收到的参数）。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { BUILD_MS, PI_WORKER, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(120_000);
const box = sandbox("pi-worker-pwdlint");
delete box.env.PI_WORKER_IMPL; // 显式选实现时入口会多打一行“dispatch 走 … 版”；这里查的正是多没多打
box.env.BGJOB_BIN = box.fake("fake-bgjob", `#!/usr/bin/env bash\nprintf '%s\\n' "$@" >${box.path("sent")}\n`);
box.write("w/.keep", "");
beforeAll(() => box.build(PI_WORKER), BUILD_MS);

/** 派一次，返回打印出来的警告（每行一条）。先确认没拦：exit 0 且真的交给了 bgjob。 */
async function warnings(...args: string[]): Promise<string[]> {
	rmSync(box.path("sent"), { force: true });
	const r = await box.run([PI_WORKER, "dispatch", "t1", "--dir", box.path("w"), ...args, box.path("run"), "spec.md"]);
	expect(r).toMatchObject({ rc: 0, stdout: "" });
	expect(box.read("sent").split("\n")).toContain("t1");
	return r.out.split("\n").filter(Boolean);
}
const warning = (where: string, line: string) => `pi-worker dispatch: 警告：${where} 同一子 shell 里先 cd 再用 $PWD，展开的是 cd 之后的目录（常让验收恒失败）；cd 前先存绝对路径：${line.slice(0, 160)}`;

// 两次真实事故的原句（guardlog check.sh、ruleaudit 03-ext.check）
test("事故 1 原句警告，不拦（rc=0）", async () => {
	const line = `( cd "$tmp" && env -u PI_WORKER_RUN_DIR PI_GUARD_LOG_DIR="$tmp/logs2" PI_WORKER=0 timeout 60 bun -e "import { guardLog } from '$PWD/$LIB'; guardLog('y', undefined, {})" ) || fail "bun -e 失败"`;
	const script = box.write("bad1.sh", `${line}\n`);
	expect(await warnings("--check", `bash ${script}`), "事故 1 原句警告，不拦（rc=0）").toEqual([warning(`${script}:1`, line)]);
});

test("事故 2 原句（--segs 下 .check）警告", async () => {
	const line = `( cd $tmp && PI_RULE_AUDIT=0 timeout 60 bun -e "const m=await import('$PWD/$E/index.ts');" ) || fail x`;
	const script = box.write("segs/03-ext.check", `${line}\n`);
	expect(await warnings("--segs", box.path("segs")), "事故 2 原句（--segs 下 .check）警告").toEqual([warning(`${script}:1`, line)]);
});

test("修好的写法不报", async () => {
	const script = box.write("good.sh", `W=$PWD
ABS="$PWD/$LIB"
( cd "$tmp" && bun -e "import x from '$ABS'" ) || fail y
( cd "$W" && bash tests/a.sh ) || fail z
cd "$tmp" && echo "$PWD"
`);
	expect(await warnings("--check", `bash ${script}`), "修好的写法不报").toEqual([]);
});

test("内联 --check 串警告", async () => {
	const line = '( cd /x && test -f "$PWD/y" )';
	expect(await warnings("--check", line), "内联 --check 串警告").toEqual([warning("--check 命令:1", line)]);
});
