// bgjob --attach（同名任务接着用，不重跑）与 --until（等一个条件）：条件怎么判、超时、接管、名字被别的命令占用、检查与动作之间任务恰好结束。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Jobs, tree } from "./lib/jobs.ts";
import { BGJOB, BUILD_MS, sandbox, until } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("bgjob-core-attach");
Object.assign(box.env, { PI_SESSION_ID: "owner-A" });
const jobs = new Jobs(box);
const realTmux = Bun.which("tmux") ?? "tmux";
beforeAll(() => box.build(BGJOB), BUILD_MS);

test("T5 --until：条件满足即结束；条件前段失败不算满足（pipefail）", async () => {
	const flag = box.path("t5.flag"), tried = box.path("t5.tried");
	// 文件出现前 cat 失败、tr 成功：没有 pipefail 的话第一次就会当成满足
	await jobs.dispatch("--every", "1", "--until", `echo x >>${tried}; cat ${flag} | tr -d '"'`, "t5");
	expect(jobs.read("t5", "stall_sec"), "T5 自动 stall_sec=0").toBe("0");
	await until("条件试到第二次", () => box.exists(tried) && box.read(tried).length >= 4);
	expect({ rc: jobs.has("t5", "rc"), status: await jobs.status("t5") }, "T5 pipefail：条件前段失败时不误判（文件出现前未结束）").toEqual({ rc: false, status: "running" });
	box.write(flag, 'it is "ready"\n');
	await jobs.done("t5");
	expect(jobs.read("t5", "rc"), "T5 条件满足 rc=0").toBe("0");
	expect(jobs.read("t5", "log"), "T5 log 含条件输出（只有满足的那一次）").toMatch(/^条件满足（等了 \d+s）：\nit is ready$/);
});

test("T5 --until：到时限还不满足是 rc=124；用法不对的不派", async () => {
	await Promise.all([
		jobs.dispatch("--every", "1", "--max", "1", "--until", "echo 还没好; false", "t5b").then(() => jobs.done("t5b")),
		jobs.run("--until", "true", "t5c", "echo x").then((r) => expect(r, "T5 --until 后再给 cmd 被拒").toMatchObject({ rc: 2, out: expect.stringContaining("--until 只接一个任务名") })),
		jobs.run("--every", "0", "--until", "true", "t5d").then((r) => expect(r, "T5 --every 非法被拒").toMatchObject({ rc: 2, out: "bgjob: --every 要正整数秒\n" })),
	]);
	expect([jobs.read("t5b", "rc"), jobs.read("t5b", "log")], "T5 超时 rc=124").toEqual(["124", "超时：1s 内条件未满足；最后一次输出：\n还没好"]);
	expect([jobs.has("t5c", ""), jobs.has("t5d", "")], "被拒的没留下任务目录").toEqual([false, false]);
});

test("T6 --attach 对同一个 --until 是接管，不重跑；条件不同则拒绝", async () => {
	await jobs.dispatch("--every", "1", "--until", "false", "t6");
	await jobs.running("t6");
	const pid = jobs.read("t6", "pid"), label = "T6 --attach 同 --until 接管不重跑";
	expect(await jobs.with({ env: { PI_SESSION_ID: "owner-B" } }).run("--attach", "--every", "1", "--until", "false", "t6"), label).toMatchObject({ rc: 0, out: expect.stringContaining("仍在运行，已接管未重跑") });
	expect({ pid: jobs.read("t6", "pid"), owner: jobs.read("t6", "owner"), prev: jobs.has("t6", "log.prev") }, label).toEqual({ pid, owner: "owner-B", prev: false });
	expect(await jobs.run("--attach", "--every", "1", "--until", "exit 1", "t6")).toMatchObject({ rc: 3 });
	await jobs.run("stop", "t6");
});

/**
 * 换掉 bgjob 用的 tmux：被问会话在不在时，先或后放行任务、等它退净，再给出答案。答案记在 <名>.answers。
 * 两次发现的竞态都在“问完 → 动手”之间（2026-11-05 模型检查 + 重放）。
 */
async function raced(name: string, order: "先结束再问" | "先问再结束"): Promise<{ out: string; rc: number | string; answers: string[] }> {
	const go = box.path(`${name}.go`), cmd = `until [ -e ${go} ]; do sleep 0.05; done; echo first-run-done`;
	const letGo = `touch ${go}; until [ -e ${jobs.path(name, "rc")} ] && ! ${realTmux} -L ${box.env.BGJOB_TMUX_L} has-session -t =job-${name} 2>/dev/null; do sleep 0.05; done`;
	const shim = box.write(`${name}.tmux`, `#!/usr/bin/env bash
case "$*" in *has-session*)
  [ -e ${go} ] || early=1
  ${order === "先结束再问" ? letGo : ":"}
  ${realTmux} "$@"; r=$?
  ${order === "先问再结束" ? letGo : ":"}
  echo "\${early:+头一次问时任务还在跑，}答 $r" >>${box.path(`${name}.answers`)}; exit $r;;
esac
exec ${realTmux} "$@"
`, 0o755);
	await jobs.dispatch(name, cmd);
	await jobs.running(name);
	const { out, rc } = await jobs.with({ env: { BGJOB_TEST_TMUX: shim, PI_SESSION_ID: "owner-B" } }).run("--attach", name, cmd);
	return { out, rc, answers: box.read(`${name}.answers`).trim().split("\n") };
}
const reported = (name: string) => `bgjob ${name} 已完成，未重跑：rc=0（log=${jobs.path(name)}/log）\n--- log 尾部 ---\nfirst-run-done\n`;

test("T9 --attach 查完 rc、问会话之前任务刚跑完：交出结果，不重跑", async () => {
	const { answers, ...r } = await raced("t9", "先结束再问"), label = "T9 attach 时任务刚跑完：报已完成、不重跑、无 log.prev";
	expect(answers[0], "竞态确实造出来了").toBe("头一次问时任务还在跑，答 1");
	expect(r, label).toEqual({ rc: 0, out: reported("t9") });
	expect([jobs.has("t9", "log.prev"), jobs.rows("t9").length], label).toEqual([false, 1]);
});

test("T10 --attach 问到会话还在、改 owner 之前任务结束：直接交结果并写 notified", async () => {
	const { answers, ...r } = await raced("t10", "先问再结束"), label = "T10 改 owner 前任务已结束：直接交结果并写 notified";
	expect(answers[0], "竞态确实造出来了").toBe("头一次问时任务还在跑，答 0");
	expect(r, label).toEqual({ rc: 0, out: reported("t10") });
	expect([jobs.read("t10", "notified"), jobs.has("t10", "log.prev"), jobs.rows("t10").length], label).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\dT/), false, 1]);
});

test("T14 --attach 的命令或验收与原来不同：exit 3，现场不动", async () => {
	await jobs.dispatch("t14", "sleep 600");
	await jobs.running("t14");
	const pid = jobs.read("t14", "pid");
	const refused = { rc: 3, stdout: "", out: expect.stringContaining("--attach 名字 t14 已被不同的 cmd/check") };
	const alive = () => ({ cmd: jobs.read("t14", "cmd.sh"), pid: jobs.read("t14", "pid"), session: jobs.session("t14") });
	const other = jobs.with({ env: { PI_SESSION_ID: "owner-B" } });
	expect(await other.run("--attach", "t14", "sleep 601"), "T14 在跑、cmd 不同：exit 3、不接管、任务照跑").toMatchObject(refused);
	expect([alive(), jobs.read("t14", "owner")], "T14 在跑、cmd 不同：exit 3、不接管、任务照跑").toEqual([{ cmd: "sleep 600", pid, session: true }, "owner-A"]);
	expect(await other.run("--attach", "--check", "true", "t14", "sleep 600"), "T14 在跑、check 不同：exit 3").toMatchObject(refused);
	expect(await jobs.run("--attach", "t14", "sleep 600"), "两样都相同就接管").toMatchObject({ rc: 0, out: expect.stringContaining("已接管未重跑") });

	await jobs.run("stop", "t14");
	const before = tree(jobs.path("t14")), label = "T14 已结束、cmd 不同：exit 3、不交旧结果、不重跑";
	expect(await jobs.run("--attach", "t14", "echo other"), label).toMatchObject(refused);
	expect(tree(jobs.path("t14")), label).toEqual(before);
	expect(await jobs.run("--attach", "t14", "sleep 600"), "命令相同就交出旧结果").toMatchObject({ rc: 0, out: expect.stringContaining("已完成，未重跑：rc=129") });
});
