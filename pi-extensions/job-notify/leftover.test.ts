import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 同进程跑全部测试文件：独立模块实例（?leftover），环境变量在 afterAll 还原
const ENV_KEYS = ["AGENT_JOBS_DIR", "PI_SESSION_MAIL_DIR", "PI_SESSION_FORWARD_DIR"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const jobs = mkdtempSync(join(tmpdir(), "jn-leftover-jobs-"));
const mail = mkdtempSync(join(tmpdir(), "jn-leftover-mail-"));
const fwd = mkdtempSync(join(tmpdir(), "jn-leftover-fwd-"));
process.env.AGENT_JOBS_DIR = jobs;
process.env.PI_SESSION_MAIL_DIR = mail;
process.env.PI_SESSION_FORWARD_DIR = fwd;
const mod = await import("./index.ts?leftover");
afterAll(() => {
	for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
	for (const d of [jobs, mail, fwd]) rmSync(d, { recursive: true, force: true });
});

function job(name: string, owner: string, cwd: string, ageDays = 0) {
	const d = join(jobs, name);
	mkdirSync(d, { recursive: true });
	writeFileSync(join(d, "owner"), owner);
	writeFileSync(join(d, "meta.json"), JSON.stringify({ owner, cwd }));
	writeFileSync(join(d, "state"), "x done rc=0");
	writeFileSync(join(d, "rc"), "0");
	if (ageDays) { const t = (Date.now() - ageDays * 86_400_000) / 1000; utimesSync(join(d, "rc"), t, t); }
}

test("遗留提示只列近期且有归属会话的任务：无 owner 与超过 7 天的不提示", () => {
	job("recent-other", "sess-old", "/w/left");
	job("no-owner", "", "/w/left");
	job("too-old", "sess-old", "/w/left", 15);
	job("other-dir", "sess-old", "/w/elsewhere");
	const handlers: Record<string, any> = {};
	const notes: string[] = [];
	mod.default({ on: (ev: string, h: any) => (handlers[ev] = h), sendMessage: () => {}, events: { emit: () => {} } } as any);
	handlers.session_start({}, { mode: "tui", hasUI: true, cwd: "/w/left", ui: { notify: (m: string) => notes.push(m), setStatus: () => {}, setWidget: () => {} }, sessionManager: { getSessionId: () => "sess-new" } });
	handlers.session_shutdown?.({});
	const note = notes.find((m) => m.includes("上一会话留下")) ?? "";
	expect(note).toContain("1 个");
	expect(note).toContain("recent-other");
	expect(note).not.toContain("no-owner");
	expect(note).not.toContain("too-old");
	expect(note).not.toContain("other-dir");
});
