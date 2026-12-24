// 各守卫扩展 index.ts 接线：触发一次日志后，日志行带 session/cwd/model 归属字段，文件名与原字段不变。
// 用 PI_GUARD_LOG_DIR 指到临时目录、假 pi / 假 ctx；只检查日志，不重复各 core.test.ts 的判定用例。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEYS = ["PI_GUARD_LOG_DIR", "PI_WORKER", "PI_WORKER_RUN_DIR"] as const;
let saved: Record<string, string | undefined>;
let dir: string;
beforeAll(() => {
	saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
	dir = mkdtempSync(join(tmpdir(), "guard-wiring-"));
	process.env.PI_GUARD_LOG_DIR = dir;
	delete process.env.PI_WORKER_RUN_DIR;
});
afterAll(() => {
	for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
	rmSync(dir, { recursive: true, force: true });
});

const ctx = { sessionManager: { getSessionId: () => "sess-w" }, cwd: "/proj", model: { provider: "prov", id: "mod" } };
type H = (ev: any, ctx?: any) => any;
async function load(ext: string) {
	const handlers: Record<string, H> = {};
	(await import(`../${ext}/index.ts`)).default({ on: (n: string, h: H) => (handlers[n] = h) } as any);
	return handlers;
}
const last = (name: string) => {
	const ls = readFileSync(join(dir, `${name}.jsonl`), "utf8").trim().split("\n");
	return JSON.parse(ls[ls.length - 1]);
};
const attributed = (o: Record<string, unknown>) => expect(o).toMatchObject({ session: "sess-w", cwd: "/proj", model: "prov/mod" });
const bash = (command: string, id = "t1") => ({ toolName: "bash", toolCallId: id, input: { command } });

test("bash3-guard：rewrite / hint 两处都带归属", async () => {
	const h = await load("bash3-guard");
	await h.tool_call({ toolName: "write", toolCallId: "b1", input: { path: "x.sh", content: "#!/bin/bash\necho hi\n" } }, ctx);
	const o = last("bash3-guard");
	attributed(o);
	expect(o).toMatchObject({ tool: "write", action: "rewrite", count: 1 });
	expect(typeof o.ts).toBe("string");
	await h.tool_result({ toolName: "bash", toolCallId: "b2", content: [{ type: "text", text: "./conc.sh: line 4: mapfile: command not found" }] }, ctx);
	const o2 = last("bash3-guard");
	attributed(o2);
	expect(o2).toMatchObject({ tool: "bash", action: "hint", what: "mapfile/readarray" });
});

test("bsd-guard", async () => {
	const h = await load("bsd-guard");
	await h.tool_call(bash("cat -A f"), ctx);
	const o = last("bsd-guard");
	attributed(o);
	expect(o).toMatchObject({ action: "rewrite", count: 1 });
});

test("cred-guard", async () => {
	const h = await load("cred-guard");
	const r = await h.tool_call(bash("echo " + "sk-" + "Zq9Wx8Vy7Ut6Sr5Qp4On3Ml2Kj1Ih0Gf"), ctx);
	expect(r?.block).toBe(true);
	const o = last("cred-guard");
	attributed(o);
	expect(o.tool).toBe("bash");
	expect(Array.isArray(o.kinds)).toBe(true);
});

test("timeout-guard", async () => {
	const h = await load("timeout-guard");
	await h.tool_call(bash("telnet h 25"), ctx);
	const o = last("timeout-guard");
	attributed(o);
	expect(o).toMatchObject({ action: "inject", seconds: 600, head: "telnet h 25" });
});

test("pipefail-guard", async () => {
	const h = await load("pipefail-guard");
	await h.tool_call(bash("npm test | tail -1"), ctx);
	const o = last("pipefail-guard");
	attributed(o);
	expect(o).toMatchObject({ action: "rewrite", head: "npm test | tail -1" });
});

test("browser-guard", async () => {
	const h = await load("browser-guard");
	const r = await h.tool_call(bash("opencli browser --session r bind"), ctx);
	expect(r?.block).toBe(true);
	const o = last("browser-guard");
	attributed(o);
	expect(o.head).toBe("opencli browser --session r bind");
});

test("worker-guard（worker 会话）", async () => {
	process.env.PI_WORKER = "1";
	process.env.PI_WORKER_RUN_DIR = "/run/x";
	try {
		const h = await load("worker-guard");
		const r = await h.tool_call(bash("pi-worker"), ctx);
		expect(r?.block).toBe(true);
		const o = last("worker-guard");
		attributed(o);
		expect(o).toMatchObject({ worker: true, run_dir: "/run/x", head: "pi-worker" });
	} finally {
		saved.PI_WORKER === undefined ? delete process.env.PI_WORKER : (process.env.PI_WORKER = saved.PI_WORKER);
		delete process.env.PI_WORKER_RUN_DIR;
	}
});

test("compact-tool-output：ts 仍为数字毫秒", async () => {
	const h = await load("compact-tool-output");
	const text = "x".repeat(20_000);
	const r = await h.tool_result({ toolName: "bash", toolCallId: "cto-wiring", input: { command: "cat big" }, content: [{ type: "text", text }], details: { fullOutputPath: "/tmp/full.txt" } }, ctx);
	expect(r?.content).toBeDefined();
	const o = last("compact-tool-output");
	attributed(o);
	expect(typeof o.ts).toBe("number");
	expect(o).toMatchObject({ tool: "bash", toolCallId: "cto-wiring", cmd: "cat big", before: 20_000, spilled: true });
});
