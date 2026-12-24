import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProcessStartTime, writeForwardRecord } from "../proc-identity/index.ts";

const jobs = mkdtempSync(join(tmpdir(), "jn-forward-jobs-"));
const mail = mkdtempSync(join(tmpdir(), "jn-forward-mail-"));
const fwd = mkdtempSync(join(tmpdir(), "jn-forward-record-"));
// bun test 把同一次运行的所有测试文件放在一个进程里：这里改的环境变量和导入的模块实例会漏给 job-notify 自己的测试
// （它在导入时读 AGENT_JOBS_DIR、送达超时）。所以：导入用独立实例（?job-forward），环境变量在 afterAll 还原。
const ENV_KEYS = ["AGENT_JOBS_DIR", "PI_SESSION_MAIL_DIR", "PI_SESSION_FORWARD_DIR", "PI_JOB_NOTIFY_DELIVERY_TIMEOUT_MS"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.AGENT_JOBS_DIR = jobs;
process.env.PI_SESSION_MAIL_DIR = mail;
process.env.PI_SESSION_FORWARD_DIR = fwd;
process.env.PI_JOB_NOTIFY_DELIVERY_TIMEOUT_MS = "50";
const mod = await import("../job-notify/index.ts?job-forward");
const handlers: Record<string, any> = {};
const sent: any[] = [];
mod.default({
	on: (ev: string, h: any) => (handlers[ev] = h),
	sendMessage: (m: any) => { sent.push(m); handlers.message_end?.({ message: { role: "custom", ...m } }); },
	events: { emit: () => {} },
} as any);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
function job(name: string, owner: string, cwd: string) {
	const d = join(jobs, name); mkdirSync(d, { recursive: true });
	for (const [f, v] of [["owner", owner], ["meta.json", JSON.stringify({ owner, cwd })], ["state", "x done rc=0"], ["rc", "0"], ["log", "ok"]]) writeFileSync(join(d, f), v);
	return d;
}

afterAll(() => { for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } rmSync(jobs, { recursive: true, force: true }); rmSync(mail, { recursive: true, force: true }); rmSync(fwd, { recursive: true, force: true }); });

test("handoff owner 沿转寄链自动认领并按送达确认只通知一次", async () => {
	mkdirSync(join(mail, "roster"), { recursive: true });
	writeFileSync(join(mail, "roster", "job-old.json"), JSON.stringify({ sessionId: "job-old", pid: 0, cwd: "/w/job", name: "old", heartbeat: 1 }));
	writeForwardRecord({ fromSessionId: "job-old", toSessionId: "job-new", createdAt: new Date().toISOString(), reason: "handoff" });
	const d = job("handoff-job", "job-old", "/w/job");
	handlers.session_start({}, { mode: "tui", cwd: "/w/job", sessionManager: { getSessionId: () => "job-new" } });
	await wait(2200);
	expect(readFileSync(join(d, "owner"), "utf8").trim()).toBe("job-new");
	expect(sent.filter((m) => String(m.content).includes("[bgjob handoff-job]")).length).toBe(1);
	handlers.session_shutdown?.({});
});

test("没有转寄记录的同目录遗留结果不自动认领", async () => {
	const d = job("no-forward-job", "job-older", "/w/no-forward");
	handlers.session_start({}, { mode: "tui", cwd: "/w/no-forward", sessionManager: { getSessionId: () => "job-current" } });
	await wait(2200);
	expect(readFileSync(join(d, "owner"), "utf8").trim()).toBe("job-older");
	expect(sent.some((m) => String(m.content).includes("[bgjob no-forward-job]") && String(m.content).includes("同一目录"))).toBe(false);
	handlers.session_shutdown?.({});
});

test("旧会话 pid 仍活着时不认领转寄任务", async () => {
	const p = spawn("sleep", ["3"], { stdio: "ignore" });
	try {
		mkdirSync(join(mail, "roster"), { recursive: true });
		writeFileSync(join(mail, "roster", "job-live-old.json"), JSON.stringify({ sessionId: "job-live-old", pid: p.pid, startTime: getProcessStartTime(p.pid!, true), cwd: "/w/live", name: "old", heartbeat: 1 }));
		writeForwardRecord({ fromSessionId: "job-live-old", toSessionId: "job-live-new", createdAt: new Date().toISOString(), reason: "handoff" });
		const d = job("live-forward-job", "job-live-old", "/w/live");
		handlers.session_start({}, { mode: "tui", cwd: "/w/live", sessionManager: { getSessionId: () => "job-live-new" } });
		await wait(2200);
		expect(readFileSync(join(d, "owner"), "utf8").trim()).toBe("job-live-old");
		handlers.session_shutdown?.({});
	} finally { p.kill(); }
});
