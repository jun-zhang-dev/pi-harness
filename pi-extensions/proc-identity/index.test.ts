import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { clearProcessIdentityCache, leaseState, sessionState } from "./index.ts";
import { canTakeover, currentProcessStartTime, getProcessStartTime, parseLinuxStartTime, parseMacStartTime, processState, START_TOLERANCE_MS } from "./index.ts";

test("Linux /proc 启动时间解析 field 22 + btime", () => {
	const stat = "123 (pi worker) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 1234 22 23";
	expect(parseLinuxStartTime(stat, "btime 1000\n", 100)).toBe(1000190);
});

test("macOS ps lstart 启动时间解析", () => {
	expect(parseMacStartTime("Mon Dec 21 12:34:56 2026")).toBe(new Date("Mon Dec 21 12:34:56 2026").getTime());
	expect(parseMacStartTime("")).toBeUndefined();
});

test("pid + 启动时间三值：活、确认死、旧记录 fallback", () => {
	const start = currentProcessStartTime();
	expect(processState({ pid: process.pid, startTime: start }, { fresh: true })).toBe("alive");
	expect(processState({ pid: process.pid, startTime: start - 60_000 }, { fresh: true })).toBe("dead");
	expect(processState({ pid: process.pid })).toBe("alive");
	expect(processState({ pid: 0 })).toBe("dead");
	expect(canTakeover("unknown")).toBe(false);
	expect(canTakeover("dead")).toBe(true);
});

test("启动时间判断不了时退回 kill(pid,0)，EPERM 由 processState 保持 unknown", async () => {
	const p = spawn("sleep", ["3"], { stdio: "ignore" });
	try {
		expect(processState({ pid: p.pid!, startTime: 1 }, { fresh: true })).toBe("dead");
	} finally {
		p.kill();
	}
});

test("系统语言不是英文时照样读得到启动时间（zh_CN 下 ps 输出“二 12月/22 …”，曾解析失败而退回只看 pid）", async () => {
	const old = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG, TZ: process.env.TZ };
	delete process.env.LC_ALL;
	process.env.LANG = "zh_CN.UTF-8";
	process.env.TZ = "UTC"; // bun test 自己按 UTC 解析，ps 也要同一时区
	const p = spawn("sleep", ["3"], { stdio: "ignore" });
	try {
		const start = getProcessStartTime(p.pid!, true);
		expect(start).toBeDefined();
		expect(Math.abs(start! - Date.now())).toBeLessThan(START_TOLERANCE_MS);
		expect(processState({ pid: p.pid!, startTime: 1 }, { fresh: true })).toBe("dead");
	} finally {
		p.kill();
		for (const [k, v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
	}
});

test("ps 与本进程时区不同也对得上（bun test 按 UTC 解析，ps 原来按系统时区输出，差出整点就把活进程判死）", () => {
	const old = process.env.TZ;
	const p = spawn("sleep", ["3"], { stdio: "ignore" });
	try {
		for (const tz of ["Asia/Shanghai", "America/New_York"]) {
			process.env.TZ = tz;
			expect(Math.abs(getProcessStartTime(p.pid!, true)! - Date.now())).toBeLessThan(START_TOLERANCE_MS);
		}
	} finally {
		p.kill();
		if (old === undefined) delete process.env.TZ; else process.env.TZ = old;
	}
});

test("pid 是负数或小数：不去问进程组，判死", () => {
	for (const pid of [-1, -process.pid, 1.5]) {
		expect(processState({ pid })).toBe("dead");
		expect(leaseState({ pid })).toBe("dead");
	}
});

test("会话记录：有启动时间只看进程身份、不看心跳；没有的要心跳新鲜；租约没有心跳", () => {
	const now = Date.now();
	const p = spawn("sleep", ["5"], { stdio: "ignore" });
	const gone = spawnSync("true").pid;
	const oldPath = process.env.PATH;
	try {
		const live = { pid: p.pid!, startTime: getProcessStartTime(p.pid!, true)! };
		const reused = { ...live, startTime: live.startTime - 60_000 };
		const at = { now, fresh: true };
		// 心跳停了一天仍在线；心跳新鲜但 pid 换了主人，不在
		expect(sessionState({ ...live, heartbeat: now - 86_400_000 }, at)).toBe("alive");
		expect(sessionState(live, at)).toBe("alive");
		expect(sessionState({ ...reused, heartbeat: now }, at)).toBe("dead");
		expect(sessionState({ pid: 0, startTime: live.startTime, heartbeat: now }, at)).toBe("dead");
		expect([leaseState(live, at), leaseState(reused, at)]).toEqual(["alive", "dead"]);
		// 旧记录（null 与字符串也算没有启动时间）
		for (const startTime of [undefined, null, "x"]) {
			expect(sessionState({ pid: p.pid, startTime, heartbeat: now - 120_000 }, at)).toBe("alive");
			expect(sessionState({ pid: p.pid, startTime, heartbeat: now - 120_001 }, at)).toBe("dead");
			expect(leaseState({ pid: p.pid, startTime }, at)).toBe("alive");
		}
		expect(sessionState({ pid: p.pid }, at)).toBe("dead");
		expect(sessionState({ pid: gone, heartbeat: now }, at)).toBe("dead");
		expect([leaseState({ pid: gone }), leaseState({}), sessionState({})]).toEqual(["dead", "dead", "dead"]);
		// 判断不了：没权限问 1 号进程；进程在、启动时间读不到
		expect([sessionState({ pid: 1, heartbeat: now }, at), leaseState({ pid: 1 })]).toEqual(["unknown", "unknown"]);
		expect(sessionState({ pid: 1, heartbeat: now - 120_001 }, at)).toBe("dead");
		if (process.platform === "darwin") {
			process.env.PATH = "/nonexistent";
			expect([sessionState({ ...live, heartbeat: now }, at), leaseState(live, at)]).toEqual(["unknown", "unknown"]);
			expect(sessionState({ pid: gone, startTime: now, heartbeat: now }, at)).toBe("dead");
		}
	} finally {
		process.env.PATH = oldPath;
		clearProcessIdentityCache();
		p.kill();
	}
});

test("启动时间只到秒：差 5s 仍算同一进程，差 10s 才算 pid 复用", async () => {
	const m = await import("./index.ts");
	m.clearProcessIdentityCache();
	const real = m.getProcessStartTime(process.pid, true) ?? m.currentProcessStartTime();
	m.clearProcessIdentityCache();
	expect(m.START_TOLERANCE_MS).toBeGreaterThanOrEqual(5000);
	expect(Math.abs((real + 5000) - real) < m.START_TOLERANCE_MS).toBe(true);
	expect(Math.abs((real + 10_000) - real) < m.START_TOLERANCE_MS).toBe(false);
});

