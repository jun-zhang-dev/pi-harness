// redact-file：规则用 cred-guard 的，这里只验读写——JSON 不坏、行数不变、没命中不写、原子替换。跑法：bun test ./tests/redact-file.test.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const bin = resolve(import.meta.dir, "../bin/redact-file");
const K = ["gwtok", "a8Kd93mQz", "71LpWx02RtYv"].join("Z"); // 假密钥：没有特征前缀，只能按值认
const Q = ["we", 'ird"pa\\ss', "9fK2mQ7xL4"].join("Z"); // 含引号与反斜杠：在 JSON 里是转义过的写法
const D = "-".repeat(5), PEM = [`${D}BEGIN ${"RSA PRIVATE"} KEY${D}`, "MIIabc", "def", `${D}END ${"RSA PRIVATE"} KEY${D}`];
let T = "";
beforeEach(() => { T = mkdtempSync(join(tmpdir(), "redact-")); writeFileSync(join(T, "keys"), `GW_TOKEN=${K}\nODD_SECRET='${Q}'\n`); });
afterEach(() => rmSync(T, { recursive: true, force: true }));
const run = (files: string[], env: Record<string, string> = {}) => {
	const r = Bun.spawnSync([bin, ...files], { cwd: T, env: { ...process.env, PI_CRED_GUARD: "", PI_CRED_GUARD_SOURCES: join(T, "keys"), ...env } });
	return { rc: r.exitCode, err: r.stderr.toString() };
};
const put = (name: string, body: string | Uint8Array) => { const p = join(T, name); writeFileSync(p, body); return p; };
const text = (p: string) => readFileSync(p, "utf8");
const old = new Date(1.7e12);

test("JSON 行：只动命中的字符串，数字写法、空白、重复键原样", () => {
	const p = put("a.jsonl", `{"n":1.0,"big":12345678901234567890, "a":"x ${K} y","a":"\\u4e2d\\/"}\n{"k":"没有"}\n`);
	expect(run([p])).toEqual({ rc: 0, err: "" });
	expect(text(p)).toBe(`{"n":1.0,"big":12345678901234567890, "a":"x [REDACTED-known:GW_TOKEN] y","a":"\\u4e2d\\/"}\n{"k":"没有"}\n`);
	expect(readdirSync(T).sort()).toEqual(["a.jsonl", "keys"]);
});

test("转义过的值、键名、没有 END 的 PEM：都打码且仍是合法 JSON", () => {
	const v = { [K]: 1, odd: `v=${Q}`, pem: `头 ${PEM[0]}\nMIIabc`, tail: "留着" };
	const p = put("b.jsonl", `${JSON.stringify(v)}\n`);
	expect(run([p]).rc).toBe(0);
	expect(JSON.parse(text(p))).toEqual({ "[REDACTED-known:GW_TOKEN]": 1, odd: "v=[REDACTED-known:ODD_SECRET]", pem: "头 [REDACTED-private-key(PEM)]", tail: "留着" });
});

test("非 JSON 行：跨行私钥整段换掉、行数不变；没有末尾换行照旧", () => {
	const p = put("err.log", `开头\n${PEM.join("\n")}\n{坏的 ${K}\n{"ok":"${K}"}\n末尾 ${K}`);
	expect(run([p]).rc).toBe(0);
	const M = "[REDACTED-known:GW_TOKEN]";
	expect(text(p).split("\n")).toEqual(["开头", "[REDACTED-private-key(PEM)]", "", "", "", `{坏的 ${M}`, `{"ok":"${M}"}`, `末尾 ${M}`]);
});

test("没有命中：内容（含非 UTF-8 字节）与修改时间都不变；再跑一次也不变", () => {
	const p = put("c.log", new Uint8Array([0x61, 0xff, 0x0a, 0x7b, 0x7d]));
	utimesSync(p, old, old);
	expect(run([p]).rc).toBe(0);
	expect([...readFileSync(p)]).toEqual([0x61, 0xff, 0x0a, 0x7b, 0x7d]);
	expect(statSync(p).mtimeMs).toBe(+old);
	const q = put("d.log", `${K}\n`);
	run([q]);
	utimesSync(q, old, old);
	run([q]);
	expect(statSync(q).mtimeMs).toBe(+old);
});

test("命中在第一个读块之后、单行超过读块、30 MB 的单个字符串", () => {
	const head = `{"a":"${"x".repeat(1000)}"}\n`.repeat(6000), long = JSON.stringify({ a: `${"行\\n\n".repeat(3_000_000)}${K}` });
	const p = put("big.jsonl", `${head}{"a":"${K}"}\n${head}${long}\n`);
	expect(run([p]).rc).toBe(0);
	const after = text(p);
	expect(after.startsWith(`${head}{"a":"[REDACTED-known:GW_TOKEN]"}\n${head}`)).toBe(true);
	expect(after.includes(K)).toBe(false);
	expect(after).toBe(`${head}{"a":"${K}"}\n${head}${long}\n`.replaceAll(K, "[REDACTED-known:GW_TOKEN]"));
}, 30000);

test("软链：换掉它指向的文件，软链还是软链；权限不变", () => {
	const p = put("resume-1.jsonl", `{"a":"${K}"}\n`), l = join(T, "resume-last.jsonl");
	chmodSync(p, 0o640);
	symlinkSync("resume-1.jsonl", l);
	expect(run([l]).rc).toBe(0);
	expect(lstatSync(l).isSymbolicLink()).toBe(true);
	expect(text(p)).not.toContain(K);
	expect(statSync(p).mode & 0o777).toBe(0o640);
});

test("一个文件不行不影响其余，exit 1 且点名；用法错 2；PI_CRED_GUARD=0 不动", () => {
	const p = put("e.log", `${K}\n`);
	expect(run([p], { PI_CRED_GUARD: "0" })).toMatchObject({ rc: 0, err: expect.stringContaining("PI_CRED_GUARD=0") });
	expect(text(p)).toContain(K);
	const r = run([join(T, "没有"), p]);
	expect(r.rc).toBe(1);
	expect(r.err).toContain("没有");
	expect(text(p)).not.toContain(K);
	expect(run([]).rc).toBe(2);
});
