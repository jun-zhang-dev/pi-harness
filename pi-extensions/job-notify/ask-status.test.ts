// job-notify 问不到 bgjob status 时的做法：不下结论、下轮再问、连续问不到提示一次；有 rc 照常结束。跑法：bun test ./pi-extensions/job-notify/ask-status.test.ts
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T = mkdtempSync(join(tmpdir(), "jn-ask-")), jobs = join(T, "jobs"), stub = join(T, "bgjob"), calls = join(T, "calls"), reply = join(T, "reply");
mkdirSync(jobs);
writeFileSync(calls, "");
// 假 bgjob：记下参数；reply 不在就失败，在就对问到的每个名字答它的内容
writeFileSync(stub, `#!/bin/sh\necho "$*" >>"${calls}"\n[ -f "${reply}" ] || exit 2\nshift 2\nfor n in "$@"; do printf '{"name":"%s","status":"%s"}\\n' "$n" "$(cat "${reply}")"; done\n`);
chmodSync(stub, 0o755);
const ENV = { AGENT_JOBS_DIR: jobs, BGJOB_BIN: stub, PI_JOB_ASK_FAIL_SEC: "3", PI_GUARD_LOG_DIR: T };
const saved = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
Object.assign(process.env, ENV);
const mod = await import(`${import.meta.dir}/index.ts?ask`);

const handlers: Record<string, (ev: any, ctx?: any) => any> = {};
const sent: string[] = [], notes: string[] = [], running: string[][] = [];
mod.default({
	on: (ev: string, h: any) => (handlers[ev] = h),
	sendMessage: (m: any) => {
		sent.push(String(m.content).split("\n")[0]!);
		handlers.message_end?.({ message: { role: "custom", customType: m.customType, details: m.details } });
	},
	events: { emit: (_: string, v: any) => running.push(v.names) },
} as any);
afterAll(() => {
	handlers.session_shutdown?.({});
	for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
	rmSync(T, { recursive: true, force: true });
});
const job = (n: string, files: Record<string, string>) => {
	mkdirSync(join(jobs, n));
	for (const [f, v] of Object.entries({ owner: "s", state: "x running", log: "", "run.sh": "", ...files })) writeFileSync(join(jobs, n, f), v);
};
const hb = (age: number) => `${Math.floor(Date.now() / 1000) - age} 0 0 0\t\n`;

test("问不到不下结论、提示一次、rc 照常；答得出后按答案办", async () => {
	job("a", { heartbeat: hb(600), pid: "999999" });
	job("b", { heartbeat: hb(600) });
	job("fresh", { heartbeat: hb(0) });
	job("ended", { state: "x done rc=0", rc: "0" });
	writeFileSync(reply, "running");
	handlers.session_start!({}, { mode: "rpc", ui: { notify: (m: string) => notes.push(m) }, sessionManager: { getSessionId: () => "s" } });
	await Bun.sleep(2600);
	expect(readFileSync(calls, "utf8").trim()).toBe("status --json a b"); // 一轮只问一次；心跳新鲜的先不问
	expect(sent).toEqual([expect.stringContaining("[bgjob ended] 已结束 exit=0")]);
	expect(running.at(-1)).toEqual(["a", "b", "fresh"]);

	rmSync(reply);
	await Bun.sleep(8200);
	expect(sent).toHaveLength(1);
	expect(existsSync(join(jobs, "a/notified"))).toBe(false);
	expect(running.at(-1)).toEqual(["a", "b", "fresh"]); // 维持上一轮的说法
	expect(notes.filter((n) => n.includes("问不到任务状态"))).toHaveLength(1);
	expect(readFileSync(calls, "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(4); // 每轮都再问

	writeFileSync(join(jobs, "b/state"), "x done rc=3");
	writeFileSync(join(jobs, "b/rc"), "3");
	await Bun.sleep(2200);
	expect(sent.at(-1)).toContain("[bgjob b] 已结束 exit=3");

	writeFileSync(reply, "lost?");
	await Bun.sleep(2200);
	expect(sent.at(-1)).toContain("[bgjob a] 进程已消失");
	expect(sent).toHaveLength(3);
	expect(existsSync(join(jobs, "a/notified"))).toBe(true);
}, 30_000);
