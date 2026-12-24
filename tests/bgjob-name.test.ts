// 任务名 "." 与 ".." 必须被拒，且不动任务根与它的父目录：Rust 版曾放行，派发时把任务根 / 父目录清空（2026-12-20）。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { Jobs, tree } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-name");
beforeAll(() => box.build(BGJOB), BUILD_MS);

for (const [name, scene] of [[".", "dot"], ["..", "dotdot"]] as const) {
	test(`[rs] 名字 '${name}' 派发、status、stop 都被拒，任务根与父目录原样`, async () => {
		const jobs = new Jobs(box, { root: box.path(scene, "jobs") });
		// 任务根里有别的任务，父目录里也有东西；任务根本身就像一个在跑的任务，放行的话 status / stop 会当真
		for (const file of ["sentinel", "jobs/ledger.jsonl", "jobs/old/rc", "jobs/cmd.sh", "cmd.sh"]) box.write(`${scene}/${file}`, "keep\n");
		const before = tree(box.path(scene));
		expect(await jobs.run(name, "echo hi"), `N1 [rs] 名字 '${name}' → exit 2`).toMatchObject({ rc: 2, out: "bgjob: 名字只能含 [A-Za-z0-9._-]\n" });
		expect(await box.run(["tmux", "-L", box.env.BGJOB_TMUX_L ?? "", "list-sessions"]), "也没有派到后台：私有 server 根本没起").toMatchObject({ rc: 1 });
		expect(tree(box.path(scene)), `N2 [rs] 名字 '${name}' 被拒后任务根与父目录原样`).toEqual(before);
		expect(await jobs.run("status", name), `N3 [rs] status '${name}' 不动目录`).toMatchObject({ rc: 1, out: "none\n" });
		expect(tree(box.path(scene)), `N3 [rs] status '${name}' 不动目录`).toEqual(before);
		expect(await jobs.run("stop", name), `N3 [rs] stop '${name}' 不动目录`).toMatchObject({ rc: 1, out: `bgjob stop: 没有任务 ${name}（${jobs.root}）\n` });
		expect(tree(box.path(scene)), `N3 [rs] stop '${name}' 不动目录`).toEqual(before);
	});
}

test("N4 [rs] 含点的普通名字照常派发并跑完", async () => {
	const jobs = new Jobs(box, { root: box.path("ok") });
	await jobs.finish("a.b_c-1", "echo hi");
	expect({ rc: jobs.read("a.b_c-1", "rc"), log: jobs.read("a.b_c-1", "log") }).toEqual({ rc: "0", log: "hi" });
	expect(readdirSync(jobs.root).sort()).toEqual(["a.b_c-1", "ledger.jsonl"]);
	expect(existsSync(box.path("jobs", "a.b_c-1"))).toBe(false);
});
