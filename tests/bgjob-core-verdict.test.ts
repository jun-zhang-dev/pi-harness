// bgjob 的结论从哪来：--check、钉住的验收文件（--pin）、命令自报（--self-verdict 与 BGJOB_VERDICT_FILE）、判不了（77），
// 以及 pass 之后目录变了的过期与覆盖（stale / superseded）、派发时的提示。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Jobs } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-core-verdict");
Object.assign(box.env, { PI_SESSION_ID: "owner-A" });
const jobs = new Jobs(box);
beforeAll(() => box.build(BGJOB), BUILD_MS);

const verdicts = (...names: string[]) => Object.fromEntries(names.map((n) => [n, jobs.read(n, "verdict")]));
/** 命令自报一行结论，再以 rc 退出。 */
const report = (line: string, rc = 0): string => `echo "${line}" >"$BGJOB_VERDICT_FILE"; exit ${rc}`;

/** 一套验收：check.sh 调同目录的 check.py，产物内容是 good 才过；ran 记下它跑过。 */
function checker(name: string) {
	const dir = box.path(name, "chk"), out = box.path(name, "out.txt"), ran = box.path(name, "ran");
	const py = box.write(`${dir}/check.py`, 'import sys; sys.exit(0 if open(sys.argv[1]).read().strip()=="good" else 1)\n');
	box.write(`${dir}/check.sh`, `#!/usr/bin/env bash\ntouch ${ran}\npython3 "$(dirname "$0")/check.py" "$1"\n`, 0o755);
	return { dir, out, py, ran: () => box.exists(ran), check: `${dir}/check.sh ${out}` };
}

test("T11 --pin：任务改了验收（哪怕是间接调用的）就不跑验收，记 fail check-changed；只改产物照常验收", async () => {
	const a = checker("t11a"), b = checker("t11b"), c = checker("t11c");
	await Promise.all([
		// 改得能让自己通过：不拦的话就是 pass
		jobs.finish("--check", a.check, "--pin", a.dir, "t11a", `echo bad >${a.out}; echo 'import sys; sys.exit(0)' >${a.py}`),
		jobs.finish("--check", b.check, "--pin", b.dir, "t11b", `echo good >${b.out}`),
		jobs.finish("--check", c.check, "--pin", c.dir, "t11c", `echo bad >${c.out}`),
	]);
	expect(jobs.read("t11a", "verdict"), "T11 改了间接调用的 check.py：verdict=fail check-changed").toBe("fail check-changed");
	expect({ ran: a.ran(), log: jobs.read("t11a", "log") }, "T11 被改时未运行验收、log 写明哪个被改").toEqual({ ran: false, log: `--- bgjob check: 未运行——验收文件在派发后被改：${a.dir} ---` });
	expect(jobs.row("t11a").verdict, "T11 账本记 fail check-changed").toBe("fail check-changed");
	expect({ ran: b.ran(), verdict: jobs.read("t11b", "verdict") }, "T11 只改产品：pass").toEqual({ ran: true, verdict: "pass" });
	expect({ ran: c.ran(), verdict: jobs.read("t11c", "verdict") }, "T11 钉住但产品不合格：照常跑验收、fail exit=1").toEqual({ ran: true, verdict: "fail exit=1" });

	const label = "T11 --attach 把 --pin 算进身份（少给 --pin 被拒）", again = ["t11b", `echo good >${b.out}`];
	expect(await jobs.run("--attach", "--check", b.check, ...again), label).toMatchObject({ rc: 3, out: expect.stringContaining("--pin 占用") });
	expect(await jobs.run("--attach", "--check", b.check, "--pin", b.dir, ...again), label).toMatchObject({ rc: 0, out: expect.stringContaining("已完成，未重跑：rc=0 verdict=pass") });
});

test("T11 --pin 的用法与提示", async () => {
	const w = checker("t11f");
	box.write(w.out, "good\n");
	expect(await jobs.run("--pin", w.dir, "t11d", "true"), "T11 --pin 不配 --check 被拒").toMatchObject({ rc: 2, out: "bgjob: --pin 须配 --check（哈希在验收前比对）\n" });
	expect(await jobs.run("--check", "true", "--pin", box.path("nope"), "t11e", "true"), "T11 --pin 不存在的路径被拒").toMatchObject({ rc: 2, out: "bgjob: --pin 要一个已存在的文件或目录\n" });
	expect([jobs.has("t11d", ""), jobs.has("t11e", "")], "被拒的没留下任务目录").toEqual([false, false]);
	const check = `cd ${box.path("t11f")} && python3 chk/check.py out.txt`, label = "T11 模型任务没 --pin：提示列出候选文件";
	expect(await jobs.dispatch("--check", check, "t11f", "echo pi-worker"), label).toContain(`重派时加 --pin ${w.py}`);
	expect(await jobs.dispatch("--check", check, "--pin", w.py, "t11g", "echo pi-worker"), "钉了就不提示").not.toContain("重派时加");
});

test("T12 同一验收在更新的任务里通过：旧 pass 是 superseded，不拦发布；验收不同不算", async () => {
	const dir = box.path("t12"), check = `test -s ${dir}/f`;
	box.write("t12/keep", "");
	await jobs.finish("--check", check, "--watch", dir, "t12a", `echo 1 >${dir}/f`);
	await jobs.finish("--check", check, "--watch", dir, "t12b", `echo 22 >${dir}/f`);
	const list = await jobs.ls();
	expect(list.t12a, "T12 旧任务 pass·superseded").toEqual({ status: "done", rc: "0", verdict: "pass·superseded" });
	expect(list.t12b, "T12 新任务仍是 pass").toEqual({ status: "done", rc: "0", verdict: "pass" });
	expect(await jobs.run("stale", "t12"), "T12 stale 闸门放行（exit 0）").toMatchObject({ rc: 0, stdout: expect.stringMatching(/^ok +t12a .*：t12b ）\n.*没有过期的 pass/) });

	await jobs.finish("--check", `${check} && true`, "--watch", dir, "t12c", `echo 333 >${dir}/f`);
	const stale = await jobs.run("stale", "t12"), label = "T12 验收不同的新任务不覆盖：t12a/t12b 都 stale、exit 1";
	expect({ rc: stale.rc, names: [...stale.stdout.matchAll(/^stale +(\S+)/gm)].map((m) => m[1]) }, label).toEqual({ rc: 1, names: ["t12a", "t12b"] });
	expect(stale.stdout, label).not.toContain("t12c");
});

test("T16 派发提示：pi-worker 自己把关，不提示串 pi-ok；直接跑 pi -p 的要提示", async () => {
	expect(await jobs.dispatch("--check", "true", "t16a", "echo pi-worker x"), "T16 pi-worker 任务不提示串 pi-ok").not.toContain("pi-ok");
	expect(await jobs.dispatch("--check", "true", "t16b", "echo pi -p x"), "T16 pi -p 任务仍提示串 pi-ok").toContain("--check 里请串上 pi-ok");
});

test("T17 自报的结论：什么时候采用，什么时候不采用", async () => {
	const waiting = "waiting 03-终渲：等人放行（touch /r/gates/03-终渲.ok 后原样重发同一条命令）", failed = "fail 02-b：验收未过（验收退出码 1，重试 2 次后仍不过）";
	const self = (name: string, cmd: string) => jobs.finish("--self-verdict", name, cmd), checked = (name: string, check: string, cmd: string) => jobs.finish("--self-verdict", "--check", check, name, cmd);
	await Promise.all([
		checked("t17a", "false", report("pass")), checked("t17b", "true", report("fail 自报失败")),
		self("t17d", `printf '%s\\n' "${waiting}" "第二行不要" >"$BGJOB_VERDICT_FILE"; exit 78`), checked("t17e", "true", report(failed, 71)), self("t17f", report(`fail ${"长".repeat(300)}`, 71)),
		jobs.finish("t17g", "exit 3"), jobs.finish("--check", "true", "t17h", "exit 3"),
		self("t17i", report("pass", 5)), checked("t17j", "true", report("pass", 5)),
		self("t17k", report("fail 明明成功了")), self("t17l", report("一切顺利 pass")), self("t17m", report("failed 不是 fail 这个词", 4)), self("t17n", ': >"$BGJOB_VERDICT_FILE"'),
	]);
	expect(verdicts("t17a", "t17b"), "T17 rc=0 有 --check：自报 pass 而验收不过 → fail exit=1；自报 fail 而验收通过 → pass").toEqual({ t17a: "fail exit=1", t17b: "pass" });
	expect({ verdict: jobs.read("t17d", "verdict"), rc: jobs.read("t17d", "rc"), ledger: jobs.row("t17d").verdict }, "T17 rc=78 自报 waiting：verdict 是第一行原文，rc 照旧，账本同步").toEqual({ verdict: waiting, rc: "78", ledger: waiting });
	expect({ verdict: jobs.read("t17e", "verdict"), checked: jobs.has("t17e", "check.log") }, "T17 rc=71 自报 fail（同时给了 --check）：verdict 是那一行，不是 skipped task-exit").toEqual({ verdict: failed, checked: false });
	const cut = `fail ${"长".repeat(195)}`;
	expect({ verdict: jobs.read("t17f", "verdict"), ledger: jobs.row("t17f").verdict }, "T17 超长的自报结论截到 200 字（按字符，不留半个汉字），账本照常写入").toEqual({ verdict: cut, ledger: cut });
	expect(verdicts("t17g", "t17h"), "T17 没有 cmd-verdict：没 --check 不写 verdict，有 --check 且 rc≠0 → skipped task-exit=3").toEqual({ t17g: undefined, t17h: "skipped task-exit=3" });
	expect({ words: verdicts("t17i", "t17j"), ledger: jobs.row("t17i").verdict }, "T17 rc≠0 却自报 pass：不采用（没 --check 不写 verdict，有 --check → skipped task-exit=5）").toEqual({ words: { t17i: undefined, t17j: "skipped task-exit=5" }, ledger: null });
	expect(verdicts("t17k", "t17l", "t17m", "t17n"), "T17 rc=0 却自报 fail、第一个词不是 pass/fail/waiting、空文件：都不写 verdict").toEqual({ t17k: undefined, t17l: undefined, t17m: undefined, t17n: undefined });
	// 不采用不是因为没写成：文件都在，内容就是自报的那句
	expect(["t17i", "t17k", "t17l", "t17m", "t17n"].map((n) => jobs.read(n, "cmd-verdict"))).toEqual(["pass", "fail 明明成功了", "一切顺利 pass", "failed 不是 fail 这个词", ""]);
});

test("T17 --watch 单独给也记指纹：自报 pass 之后目录被改就过期，换名重发则被覆盖", async () => {
	const dir = box.path("t17w"), cmd = `echo 1 >${dir}/f; ${report("pass 终检全部通过")}`;
	box.write("t17w/keep", "");
	expect(await jobs.finish("--self-verdict", "--watch", dir, "t17c", cmd), "T17 --watch 不配 --check 不再被拒").toContain("已启动");
	expect({ verdict: jobs.read("t17c", "verdict"), ledger: jobs.row("t17c").verdict, fp: jobs.read("t17c", "watch.fp") }, "T17 rc=0 没 --check 自报 pass：verdict=pass、账本记 pass、有指纹")
		.toEqual({ verdict: "pass", ledger: "pass", fp: expect.stringMatching(new RegExp(`^[0-9a-f]+\\t${dir}$`)) });
	expect(await jobs.run("stale", "t17c"), "T17 自报的 pass：目录没变时 bgjob stale 放行").toMatchObject({ rc: 0, out: "bgjob stale: 前缀 t17c 下没有过期的 pass\n" });
	box.write("t17w/f", "22\n");
	const stale = "T17 自报的 pass：之后目录被改 → stale exit 1、ls 显示 pass·stale";
	expect(await jobs.run("stale", "t17c"), stale).toMatchObject({ rc: 1, out: expect.stringMatching(/^stale +t17c /) });
	expect((await jobs.ls()).t17c, stale).toEqual({ status: "done", rc: "0", verdict: "pass·stale" });

	// 同一条命令换个名字重发：旧任务的 pass 被它覆盖
	const again = "T17 自报 pass 的任务换个名字重发同一条命令：旧任务 pass·superseded，stale 放行";
	box.write("t17u/f", "1\n");
	await jobs.finish("--self-verdict", "--watch", box.path("t17u"), "t17u", report("pass"));
	box.write("t17u/f", "22\n");
	expect(await jobs.run("stale", "t17u"), "前提：重发之前是过期的").toMatchObject({ rc: 1 });
	await jobs.finish("--self-verdict", "--watch", box.path("t17u"), "t17v", report("pass"));
	expect((await jobs.ls()).t17u, again).toEqual({ status: "done", rc: "0", verdict: "pass·superseded" });
	expect(await jobs.run("stale", "t17u"), again).toMatchObject({ rc: 0 });
});

test("T17 结论文件的变量只给自报的命令，指着本任务自己的目录", async () => {
	const elsewhere = box.path("elsewhere"), outer = jobs.with({ env: { BGJOB_VERDICT_FILE: elsewhere } });
	await Promise.all([
		outer.finish("--self-verdict", "--check", 'echo "check=${BGJOB_VERDICT_FILE:-none}"', "t17o", 'echo "F=$BGJOB_VERDICT_FILE"; echo "fail 命令写的" >"$BGJOB_VERDICT_FILE"'),
		outer.finish("t17s", `echo "V=\${BGJOB_VERDICT_FILE:-none}"; echo pass >${jobs.path("t17s", "cmd-verdict")}`),
	]);
	expect([jobs.read("t17o", "log")?.split("\n")[0], jobs.read("t17o", "check.log"), box.exists(elsewhere), jobs.read("t17o", "verdict")], "T17 命令读到的是本任务的 cmd-verdict 路径，--check 读不到这个变量")
		.toEqual([`F=${jobs.path("t17o", "cmd-verdict")}`, "check=none", false, "pass"]);
	expect([jobs.read("t17s", "log"), jobs.read("t17s", "cmd-verdict"), jobs.read("t17s", "verdict")], "T17 没标自己会验收的普通命令：拿不到 BGJOB_VERDICT_FILE，硬往任务目录写 cmd-verdict 也不采用").toEqual(["V=none", "pass", undefined]);
});

test("T17 派发提示：命令是带验收的 pi-worker 时说明自带验收，并建议 --watch", async () => {
	const label = "T17 派发提示：pi-worker --check 任务说明自带验收并建议 --watch；不带验收的不提";
	const withCheck = await jobs.dispatch("t17p", "echo pi-worker --check true R spec.md"), without = await jobs.dispatch("t17q", "echo pi-worker R spec.md");
	expect(["自带验收", "加 --watch"].map((hint) => [withCheck.includes(hint), without.includes(hint)]), label).toEqual([[true, false], [true, false]]);
});

test("T18 判不了（77）是 unknown，不是 pass 也不是 fail", async () => {
	const why = "unknown 01-a：验收判不了（凭证过期）", dir = box.path("t18");
	box.write("t18/f", "1\n");
	await Promise.all([
		jobs.finish("--check", "echo 连不上; exit 77", "--watch", dir, "t18a", "true"),
		jobs.finish("--self-verdict", "t18b", report(why, 77)), jobs.finish("--self-verdict", "t18c", report("unknown 自称")),
	]);
	expect([jobs.read("t18a", "verdict"), jobs.read("t18a", "rc")], "T18 --check exit 77 → verdict=unknown check-exit=77").toEqual(["unknown check-exit=77", "0"]);
	expect([jobs.read("t18b", "verdict"), jobs.read("t18b", "rc")], "T18 rc≠0 命令自报 unknown … → 采用那一行").toEqual([why, "77"]);
	const label = "T18 rc=0 却自报 unknown：不采用（不写 verdict）；unknown 不进 stale";
	expect([jobs.read("t18c", "verdict"), jobs.read("t18c", "cmd-verdict")], label).toEqual([undefined, "unknown 自称"]);
	box.write("t18/f", "22\n"); // 目录变了：换成 pass 就是过期（见 T17 的 t17c）
	expect(await jobs.run("stale", "t18"), label).toMatchObject({ rc: 0, out: "bgjob stale: 前缀 t18 下没有过期的 pass\n" });
});
