// bun test pi-extensions/cred-guard/core.test.ts
// 假密钥一律拼接构造：源码里出现完整 token 字面量的话，这个守卫启用后维护它的会话也会被拦。
import { expect, test } from "bun:test";
import { blockReason, findSecrets } from "./core.ts";

const body = "Zq9Wx8Vy7Ut6Sr5Qp4On3Ml2Kj1Ih0Gf";
const hit = (t: string) => findSecrets(t).map((f) => f.kind);

test("sk 三种前缀 kind 彼此不同", () => {
	const a = hit("sk-" + "proj-" + body)[0], b = hit("sk-" + "ant-api03-" + body)[0], c = hit("sk-" + body)[0];
	expect(new Set([a, b, c]).size).toBe(3);
});
test("单词中间的 sk- 不命中（risk-…）", () => expect(hit("ri" + "sk-" + body)).toEqual([]));
test("sk 正文不足 24 位不命中", () => expect(hit("sk-" + body.slice(0, 20))).toEqual([]));
test("纯字母或纯数字正文视为占位符", () => {
	expect(hit("sk-" + "abcdefghijklmnopqrstuvwxyzAB")).toEqual([]);
	expect(hit("sk-" + "1234567890123456789012345")).toEqual([]);
});
test("不同字符少于 8 个视为占位符", () => expect(hit("sk-" + "a1b2a1b2a1b2a1b2a1b2a1b2a1b2")).toEqual([]));
test("github_pat_ 与 ghp_ 不同 kind", () => {
	expect(hit("gh" + "p_" + body)[0]).not.toBe(hit("github" + "_pat_" + body)[0]);
});
test("AKIA 后面多一位不算（边界）", () => expect(hit("AK" + "IA" + "Q3EXAMPLE7KEY4Z9X")).toEqual([]));
test("Bearer 变量 / 占位 / 短值放行", () => {
	expect(hit("Bear" + "er $TOK")).toEqual([]);
	expect(hit("Bear" + "er " + "abc123")).toEqual([]);
	expect(hit("Bear" + "er <" + body + ">")).toEqual([]);
});
test("PEM 公钥头不命中，私钥头命中", () => {
	expect(hit("-----BEGIN " + "PUBLIC KEY-----")).toEqual([]);
	expect(hit("-----BEGIN " + "RSA PRIVATE KEY-----").length).toBe(1);
});
test("多处命中按位置排序，index 正确", () => {
	const g = "gh" + "p_" + body, s = "sk-" + body;
	const t = `a=${g} b=${s}`;
	const f = findSecrets(t);
	expect(f.map((x) => x.index)).toEqual([2, t.indexOf(s)]);
});
test("blockReason 列出类别、讲原因、不回显", () => {
	const v = "sk-" + body;
	const r = blockReason(findSecrets(v), "write");
	expect(r).toContain("sk-key");
	expect(r).toContain("session 日志");
	expect(r).toContain("pbpaste");
	expect(r).not.toContain(body.slice(0, 8));
});
test("空与大文本", () => {
	expect(findSecrets("")).toEqual([]);
	const t0 = performance.now();
	expect(findSecrets("x".repeat(200000))).toEqual([]);
	expect(performance.now() - t0).toBeLessThan(200);
});
