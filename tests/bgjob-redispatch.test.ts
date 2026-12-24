// bgjob 普通重派（不加 --attach）的闸门：旧执行体还在收尾、或另一路派发正在启动，一律拒绝；真结束了的照常重派。
// 起因是两处真错：收尾中重派，旧 rc 写进新目录；启动窗口里的目录被另一路删掉。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { utimesSync } from "node:fs";
import { Jobs, tree } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-redispatch");
const jobs = new Jobs(box);
beforeAll(() => box.build(BGJOB), BUILD_MS);

test("R1 收尾中同名重派被拒，旧结果留在旧任务；收尾结束后可以重派", async () => {
	const hold = jobs.hold("r1", "finish");
	await jobs.with({ env: hold.env }).dispatch("r1", "echo first; sleep 600");
	await jobs.running("r1");
	const stop = jobs.with({ env: { PI_SESSION_ID: "other" } }).start("stop", "r1");
	await hold.reached();
	await jobs.becomes("r1", "finishing");
	const pid = jobs.read("r1", "pid");
	expect(await jobs.run("r1", "echo second"), "R1 收尾中同名重派被拒，提示含「收尾」").toMatchObject({ rc: 1, stdout: "", out: expect.stringContaining(`job-r1 的旧执行体（pid ${pid}）仍在收尾、还没写 rc，未重派`) });
	hold.release();
	await stop.done;
	expect({ rc: jobs.read("r1", "rc"), log: jobs.read("r1", "log"), cmd: jobs.read("r1", "cmd.sh") }, "R1 旧任务自己写完 rc（不是新命令的）").toEqual({ rc: "129", log: "first", cmd: "echo first; sleep 600" });

	await jobs.finish("r1", "echo second");
	expect({ rc: jobs.read("r1", "rc"), log: jobs.read("r1", "log") }, "R1 收尾结束后再重派：新任务 rc=0、log 是新命令的").toEqual({ rc: "0", log: "second" });
	expect(jobs.rows("r1").map((row) => row.rc), "账本两次各一行，没有张冠李戴").toEqual([129, 0]);
});

test("R2 另一路正在启动时同名重派被拒，不动它的目录", async () => {
	for (const file of ["starting", "cmd.sh"]) box.write(`jobs/r2/${file}`, file === "cmd.sh" ? "keep\n" : "");
	const before = tree(jobs.path("r2")), label = "R2 启动中同名重派被拒，提示含「启动中」，对方目录没被删";
	expect(await jobs.run("r2", "echo mine"), label).toMatchObject({ rc: 1, stdout: "", out: expect.stringContaining("job-r2 正在启动中（另一路派发刚建好目录），未重派") });
	expect(tree(jobs.path("r2")), label).toEqual(before);
	// 对照：标记放了很久，说明那一路早死了，可以重派
	const longAgo = new Date(Date.now() - 120_000);
	utimesSync(jobs.path("r2", "starting"), longAgo, longAgo);
	await jobs.finish("r2", "echo mine");
	expect(jobs.read("r2", "log")).toBe("mine");
});

test("R3 已结束的同名任务照常重派", async () => {
	for (const word of ["a", "b"]) {
		await jobs.finish("r3", `echo ${word}`);
		expect({ log: jobs.read("r3", "log"), prev: jobs.has("r3", "log.prev") }, "R3 已结束的同名任务照常重派").toEqual({ log: word, prev: false });
	}
});
