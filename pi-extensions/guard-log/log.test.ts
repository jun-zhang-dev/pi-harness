import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardLog } from "./log.ts";

const KEYS = ["PI_GUARD_LOG_DIR", "PI_WORKER", "PI_WORKER_RUN_DIR"] as const;
let saved: Record<string, string | undefined>;
let dir: string;

beforeEach(() => {
	saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
	dir = mkdtempSync(join(tmpdir(), "guard-log-"));
	process.env.PI_GUARD_LOG_DIR = join(dir, "nested", "logs"); // 不存在，验证自动建目录
	delete process.env.PI_WORKER;
	delete process.env.PI_WORKER_RUN_DIR;
});
afterEach(() => {
	for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
	rmSync(dir, { recursive: true, force: true });
});

const ctx = { sessionManager: { getSessionId: () => "S1" }, cwd: "/c", model: { provider: "p", id: "m" } };
const lines = (name: string) =>
	readFileSync(join(process.env.PI_GUARD_LOG_DIR!, `${name}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("写归属字段 + entry 字段，ts 为 ISO，目录自动创建", () => {
	guardLog("a-guard", ctx, { action: "x", n: 1 });
	const [o] = lines("a-guard");
	expect(o.ts).toMatch(/^\d{4}-\d\d-\d\dT/);
	expect(o).toMatchObject({ session: "S1", cwd: "/c", model: "p/m", worker: false, action: "x", n: 1 });
	expect("run_dir" in o).toBe(false);
	expect(Object.keys(o).slice(0, 5)).toEqual(["ts", "session", "cwd", "model", "worker"]);
});

test("每次调用一行，追加", () => {
	guardLog("b", ctx, { i: 1 });
	guardLog("b", ctx, { i: 2 });
	expect(lines("b").map((o) => o.i)).toEqual([1, 2]);
});

test("entry 的 ts 原样保留（数字也行）", () => {
	guardLog("c", ctx, { ts: 123 });
	expect(lines("c")[0].ts).toBe(123);
});

test("worker / run_dir 来自环境变量", () => {
	process.env.PI_WORKER = "1";
	process.env.PI_WORKER_RUN_DIR = "/r";
	guardLog("d", undefined, {});
	expect(lines("d")[0]).toMatchObject({ worker: true, run_dir: "/r" });
});

test("ctx 缺失 / 无 model：字段为 null", () => {
	guardLog("e", undefined, { a: 1 });
	guardLog("e", null, { a: 2 });
	guardLog("e", { cwd: "/x" }, { a: 3 });
	const [a, b, c] = lines("e");
	for (const o of [a, b]) expect(o).toMatchObject({ session: null, cwd: null, model: null });
	expect(c).toMatchObject({ session: null, cwd: "/x", model: null, a: 3 });
});

test("取值抛错：对应字段 null，照常写", () => {
	const bad = {
		sessionManager: { getSessionId: () => { throw new Error("x"); } },
		get cwd(): string { throw new Error("y"); },
		get model(): unknown { throw new Error("z"); },
	};
	expect(() => guardLog("f", bad, { action: "d" })).not.toThrow();
	expect(lines("f")[0]).toMatchObject({ session: null, cwd: null, model: null, action: "d" });
});

test("键冲突：entry 优先；entry 值为 undefined 时不覆盖归属字段", () => {
	guardLog("h", ctx, { model: "classifier-x", cwd: undefined, worker: true });
	expect(lines("h")[0]).toMatchObject({ model: "classifier-x", cwd: "/c", worker: true });
});

test("写失败静默不抛", () => {
	const f = join(dir, "file");
	writeFileSync(f, "");
	process.env.PI_GUARD_LOG_DIR = join(f, "sub"); // 父路径是文件，mkdir 必失败
	expect(() => guardLog("g", ctx, {})).not.toThrow();
	expect(existsSync(join(f, "sub"))).toBe(false);
	// entry 不可序列化也不抛
	process.env.PI_GUARD_LOG_DIR = join(dir, "ok");
	const cyc: Record<string, unknown> = {};
	cyc.self = cyc;
	expect(() => guardLog("g", ctx, cyc)).not.toThrow();
});
