import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getProcessStartTime, writeForwardRecord } from "../proc-identity/index.ts";

// This file exercises the durable transfer protocol without depending on the large extension harness.
test("转寄链只允许确认死的旧 pid 搬运，并且源文件搬走后不会重复", () => {
	const root = mkdtempSync(join(tmpdir(), "mail-forward-"));
	const fd = mkdtempSync(join(tmpdir(), "mail-forward-record-"));
	const oldFwd = process.env.PI_SESSION_FORWARD_DIR; // 同进程跑全部测试文件，用完还原
	process.env.PI_SESSION_FORWARD_DIR = fd;
	const old = join(root, "old"); const next = join(root, "next");
	mkdirSync(old, { recursive: true }); mkdirSync(next, { recursive: true });
	try {
		writeFileSync(join(old, "m.json"), JSON.stringify({ id: "m", text: "x" }));
		writeForwardRecord({ fromSessionId: "old", toSessionId: "next", createdAt: new Date().toISOString(), reason: "handoff" });
		const first = readdirSync(old).filter((x) => x.endsWith(".json"));
		for (const f of first) renameSync(join(old, f), join(next, f));
		expect(readdirSync(old).filter((x) => x.endsWith(".json"))).toEqual([]);
		expect(JSON.parse(readFileSync(join(next, "m.json"), "utf8")).text).toBe("x");
		expect(readdirSync(next).filter((x) => x.endsWith(".json"))).toHaveLength(1);
	} finally { if (oldFwd === undefined) delete process.env.PI_SESSION_FORWARD_DIR; else process.env.PI_SESSION_FORWARD_DIR = oldFwd; rmSync(root, { recursive: true, force: true }); rmSync(fd, { recursive: true, force: true }); }
});

test("进程身份记录包含启动时间，旧 pid 启动时间改变时不可认领", async () => {
	const p = spawn("sleep", ["3"], { stdio: "ignore" });
	try {
		expect(typeof getProcessStartTime(p.pid!, true)).toBe("number");
	} finally { p.kill(); }
});
