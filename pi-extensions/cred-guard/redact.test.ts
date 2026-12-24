// bun test pi-extensions/cred-guard/redact.test.ts
// 假密钥一律运行时拼接（原因见 core.test.ts）。
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import compact from "../compact-tool-output/index.ts";
import { redactText } from "./core.ts";
import cred from "./index.ts";
import { FAILED_NOTE, redactNote } from "./redact.ts";

const body = "Zq9Wx8Vy7Ut6Sr5Qp4On3Ml2Kj1Ih0Gf";
const D = "-".repeat(5);
const pemBegin = `${D}BEGIN ${"RSA PRIVATE"} KEY${D}`, pemEnd = `${D}END ${"RSA PRIVATE"} KEY${D}`;
const SK = "sk-" + body, GH = "gh" + "p_" + body;
// 类别 → 完整密钥；换掉后不该留下的是 secret 里前缀之后的正文
const SECRETS: Record<string, string> = {
	"openai-project-key(sk-proj-)": "sk-" + "proj-" + body,
	"anthropic-key(sk-ant-)": "sk-" + "ant-api03-" + body,
	"sk-key(sk-)": SK,
	"github-token(ghp_)": GH,
	"github-fine-grained-pat(github_pat_)": "github" + "_pat_" + body,
	"slack-token(xox?-)": "xo" + "xb-" + body,
	"aws-access-key(AKIA)": "AK" + "IA" + "Q3ZT7WM5KEY4Z9XB",
	"google-api-key(AIza)": "AI" + "za" + body,
	"private-key(PEM)": `${pemBegin}\nMII${body}\n${pemEnd}`,
};

type Block = { type: string; text?: string; data?: string; mimeType?: string };
type Event = {
	toolName: string; toolCallId: string; parentToolCallId?: string; input: Record<string, unknown>;
	content: Block[]; details?: unknown; structuredContent?: unknown; isError: boolean;
};
type Handler = (event: Event, ctx: unknown) => Promise<Partial<Event> | undefined>;
type Ext = typeof cred;

const ctx = { sessionManager: { getSessionId: () => "s" }, cwd: "/proj", model: { provider: "p", id: "m" } };
const ENV = ["PI_GUARD_LOG_DIR", "PI_CRED_GUARD", "PI_CRED_GUARD_SOURCES", "PI_COMPACT_TOOL_OUTPUT"];
let saved: Record<string, string | undefined>, dir: string, spills: string[];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "cred-redact-"));
	spills = [];
	saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
	for (const k of ENV) delete process.env[k];
	process.env.PI_GUARD_LOG_DIR = dir;
	process.env.PI_CRED_GUARD_SOURCES = ""; // 不读本机真实密钥文件；按值匹配在 known.test.ts
});
afterEach(() => {
	for (const k of ENV) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
	for (const p of spills) rmSync(p, { force: true });
	rmSync(dir, { recursive: true, force: true });
});

function load(...exts: Ext[]): Handler[] {
	const hs: Handler[] = [];
	const on = (name: string, h: Handler) => { if (name === "tool_result") hs.push(h); };
	for (const ext of exts) ext({ on } as unknown as Parameters<Ext>[0]);
	return hs;
}

function event(text: string, more: Partial<Event> = {}): Event {
	const toolCallId = crypto.randomUUID();
	spills.push(join(tmpdir(), "pi-compact", `${toolCallId}.txt`));
	return { toolName: "bash", toolCallId, input: { command: "run" }, content: [{ type: "text", text }], details: undefined, isError: false, ...more };
}

/** 照 pi 的 ExtensionRunner.emitToolResult 合并补丁：只换 content 会丢 structuredContent；处理器抛错则跳过它。 */
async function run(hs: Handler[], e: Event): Promise<Event> {
	const cur = { ...e };
	for (const h of hs) {
		const r = await h(cur, ctx).catch(() => undefined);
		if (!r) continue;
		if (r.content !== undefined) {
			cur.content = r.content;
			if (r.structuredContent === undefined) delete cur.structuredContent;
		}
		if (r.details !== undefined) cur.details = r.details;
		if (r.structuredContent !== undefined) cur.structuredContent = r.structuredContent;
	}
	return cur;
}

const logs = (name = "cred-guard") => {
	const p = join(dir, `${name}.jsonl`);
	return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};
const spillOf = (e: Event) => join(tmpdir(), "pi-compact", `${e.toolCallId}.txt`);
/** 前缀 + 8 个真实字符以上就算泄露。 */
const leaked = (v: unknown, secrets = [SK, GH]) => {
	const s = typeof v === "string" ? v : JSON.stringify(v);
	return secrets.some((k) => s.includes(k.slice(0, k.indexOf(body) + 8)));
};
const ORDERS: [string, Ext[]][] = [["cred→compact", [cred, compact]], ["compact→cred", [compact, cred]]];

// ---------- redactText ----------

for (const [kind, secret] of Object.entries(SECRETS)) {
	test(`${kind}：换成占位符，前后文字不动，再跑一遍不变`, () => {
		const r = redactText(`前 "${secret}" 后\n下一行`);
		expect(r).toEqual({ text: `前 "[REDACTED-${kind}]" 后\n下一行`, kinds: [kind] });
		expect(redactText(r.text)).toEqual({ text: r.text, kinds: [] });
	});
}
test("Bearer 只换后面的值；值本身是 sk- key 时算一处、报具体类别", () => {
	expect(redactText(`Authorization: Bearer ${body}\nX`).text).toBe("Authorization: Bearer [REDACTED-bearer-literal(Bearer …)]\nX");
	expect(redactText(`Bearer ${SK}`)).toEqual({ text: "Bearer [REDACTED-sk-key(sk-)]", kinds: ["sk-key(sk-)"] });
});
test("PEM：没有 END 换到文本末尾；两把各换各的，中间文字保留", () => {
	expect(redactText(`a\n${pemBegin}\nMII\nabc`).text).toBe("a\n[REDACTED-private-key(PEM)]");
	const one = `${pemBegin}\nMII\n${pemEnd}`;
	expect(redactText(`${one}\n中间\n${one}\n尾`).text).toBe("[REDACTED-private-key(PEM)]\n中间\n[REDACTED-private-key(PEM)]\n尾");
});
test("上游已截成半截的：紧跟截断标记时打码，没有标记的短串不动", () => {
	for (const mark of ["... [truncated]", "…[+30 chars]", "…120 tokens truncated…", "\n\n[... 99 bytes omitted ...]\n\n"]) {
		expect(redactText(`k=${SK.slice(0, 12)}${mark}`).text).toBe(`k=[REDACTED-sk-key(sk-)]${mark}`);
	}
	expect(redactText(`Bearer ${body.slice(0, 10)}... [truncated]`).text).toBe("Bearer [REDACTED-bearer-literal(Bearer …)]... [truncated]");
	for (const t of [SK.slice(0, 12), "sk-xxxxxxxxxxxx…", "sk-learn-tutorial…", "Bearer authentication... [truncated]"]) {
		expect(redactText(`${t} 别处有 … 标记`).text).toBe(`${t} 别处有 … 标记`);
	}
});
test("正常输出一字不改", () => {
	const t = [
		"aa7e610b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f", "01234567-89ab-7cde-8f01-23456789abcd", "sk-" + "x".repeat(32), "sk-${KEY} Bearer $TOKEN Bearer <token>",
		"ri" + "sk-" + body, `data:image/png;base64,${Buffer.from(Array.from({ length: 6000 }, (_, i) => (i * 73 + (i >> 3)) & 255)).toString("base64")}`,
		`${D}BEGIN PUBLIC KEY${D}\nMIIB\n${D}END PUBLIC KEY${D}`,
	].join("\n");
	expect(redactText(t)).toEqual({ text: t, kinds: [] });
});

// ---------- tool_result ----------

test("说明是最后一行：处数、类别、出路；日志只有类别与数量", async () => {
	const out = await run(load(cred), event(`a ${SK}\nb ${SK}\nc ${GH}`, { toolName: "mcp__x__y" }));
	const lines = out.content[0].text!.split("\n");
	expect(lines.slice(0, 3)).toEqual(["a [REDACTED-sk-key(sk-)]", "b [REDACTED-sk-key(sk-)]", "c [REDACTED-github-token(ghp_)]"]);
	expect(lines.at(-1)).toContain("3 处");
	expect(lines.at(-1)).toContain("sk-key(sk-)、github-token(ghp_)");
	expect(lines.at(-1)).toContain("从文件或环境变量取");
	const all = logs();
	expect(all).toHaveLength(1);
	expect(all[0]).toMatchObject({ session: "s", tool: "mcp__x__y", action: "redact", kinds: ["sk-key(sk-)", "github-token(ghp_)"], count: 3 });
	expect(Object.keys(all[0]).filter((k) => !["ts", "session", "cwd", "model", "worker", "run_dir"].includes(k)).sort()).toEqual(["action", "count", "kinds", "tool"]);
});
test("类别全中时说明仍不超过 400 字符（否则会被 compact 截断）", () => {
	expect(redactNote([...Object.keys(SECRETS), "bearer-literal(Bearer …)"]).length).toBeLessThan(400);
});
test("多个文本块都打码，说明加在最后一个文本块；图片块是同一引用；不改传入的对象", async () => {
	const img = { type: "image", data: `AAAA ${SK}`, mimeType: "image/png" };
	const e = event("", { content: [{ type: "text", text: SK }, img, { type: "text", text: `t ${GH}` }], details: { image: img, n: 1, rows: [{ out: `x ${SK}` }] } });
	const before = structuredClone(e);
	const out = await run(load(cred), e);
	expect(out.content[0].text).toBe("[REDACTED-sk-key(sk-)]");
	expect(out.content[1]).toBe(img);
	expect(out.content[2].text).toStartWith("t [REDACTED-github-token(ghp_)]\n\n[cred-guard]");
	expect(out.details).toEqual({ image: img, n: 1, rows: [{ out: "x [REDACTED-sk-key(sk-)]" }] });
	expect(e).toEqual(before);
});
test("structuredContent 打码后保留（只换 content 会让宿主丢掉它）；嵌套调用也打码", async () => {
	const out = await run(load(compact, cred), event(`k ${SK}`, { parentToolCallId: "p", structuredContent: { output: `k ${SK}`, exit_code: 0 } }));
	expect(out.structuredContent).toEqual({ output: "k [REDACTED-sk-key(sk-)]", exit_code: 0 });
	const same = await run(load(cred), event(`k ${SK}`, { structuredContent: { exit_code: 3 } }));
	expect(same.structuredContent).toEqual({ exit_code: 3 });
});
test("只有 details 命中：正文一字不改、不加说明，日志照记", async () => {
	const out = await run(load(cred), event("ok", { details: { diff: GH } }));
	expect(out.content).toEqual([{ type: "text", text: "ok" }]);
	expect(out.details).toEqual({ diff: "[REDACTED-github-token(ghp_)]" });
	expect(logs()).toMatchObject([{ action: "redact", count: 1 }]);
});
test("没有命中：返回 undefined，不记日志", async () => {
	expect(await load(cred)[0](event("plain", { details: { a: 1 } }), ctx)).toBeUndefined();
	expect(logs()).toEqual([]);
});

for (const [name, exts] of ORDERS) {
	test(`${name}：处理器出错时不放原文，details 清空，图片保留，记日志但不带原文`, async () => {
		const img = { type: "image", data: "AAAA", mimeType: "image/png" };
		const text = `${SK}\n${"y\n".repeat(9000)}`;
		const details = { output: SK, get boom(): string { throw new Error(`bad ${SK}`); } };
		const e = event("", { content: [img, { type: "text", text }, { type: "text", text: GH }], details });
		const out = await run(load(...exts), e);
		expect(out.content).toEqual([img, { type: "text", text: FAILED_NOTE }]);
		expect(out.details).toEqual({});
		expect(existsSync(spillOf(e))).toBe(false);
		expect(logs()).toMatchObject([{ action: "redact-error", tool: "bash", error: "Error" }]);
		expect(leaked(logs())).toBe(false);
	});
	test(`${name}：长输出里密钥落在任何截断点，正文、落盘、日志都没有明文或半截`, async () => {
		const hs = load(...exts);
		// 行截在 400；总量截的头部约 9000、尾部约 3000：逐个偏移扫过密钥全长
		const shapes: ((n: number) => string)[] = [
			(n) => `${"a".repeat(400 - n)} ${SK} ${"t".repeat(400)}`,
			(n) => `${"abcdefg\n".repeat(1125).slice(0, 9000 - n)} ${SK} ${"b\n".repeat(9000)}`,
			(n) => `${"b\n".repeat(9000)}${GH} ${"c".repeat(300)}\n${"d\n".repeat(1500).slice(0, 2650 + n)}`,
		];
		for (const shape of shapes) for (let n = 0; n <= SK.length + 4; n += 3) {
			const e = event(shape(n), { input: { command: `echo ${n}` } });
			const out = await run(hs, e);
			expect(leaked(out)).toBe(false);
			const disk = readFileSync(spillOf(e), "utf8");
			expect(leaked(disk)).toBe(false);
			expect(disk).toContain("[REDACTED-");
			expect(out.content[0].text).toContain("[cred-guard] 已打码 1 处");
		}
		expect(leaked(logs())).toBe(false);
		expect(leaked(logs("compact-tool-output"))).toBe(false);
	});
	test(`${name}：长输出只说明一次、只记一条；宿主已落盘的文件不改写`, async () => {
		const host = join(dir, "host.txt");
		const text = `${SK}\n${"y\n".repeat(9000)}Command exited with code 7`;
		writeFileSync(host, text);
		const out = await run(load(...exts), event(text, { details: { fullOutputPath: host, output: text } }));
		expect(out.content[0].text!.split("[cred-guard]")).toHaveLength(2);
		expect(out.content[0].text).toContain(host);
		expect(out.content[0].text).toContain("Command exited with code 7");
		expect((out.details as { fullOutputPath: string }).fullOutputPath).toBe(host);
		expect(leaked(out.details)).toBe(false);
		expect(readFileSync(host, "utf8")).toBe(text);
		expect(logs()).toHaveLength(1);
	});
}
test("两种顺序的结果逐字相同", async () => {
	const text = `${SK}\n${"y\n".repeat(9000)}${GH}`;
	const [a, b] = await Promise.all(ORDERS.map(([, exts]) => run(load(...exts), event(text, { details: { fullOutputPath: "/x" } }))));
	expect(a.content).toEqual(b.content);
});
test("打码后不再超限：不落盘，仍有说明", async () => {
	const e = event(`${"a".repeat(370)} ${SK}`); // 406 → 393 字符
	const out = await run(load(compact, cred), e);
	expect(out.content[0].text).toStartWith(`${"a".repeat(370)} [REDACTED-sk-key(sk-)]\n\n[cred-guard]`);
	expect(existsSync(spillOf(e))).toBe(false);
});
test("compact 日志里的 grep 参数先打码再截到 120 字符", async () => {
	await run(load(compact, cred), event("y\n".repeat(9000), { toolName: "grep", input: { pattern: `${"p".repeat(100)} ${SK}` } }));
	expect(leaked(logs("compact-tool-output"))).toBe(false);
	expect(logs("compact-tool-output")[0].cmd).toStartWith("p".repeat(100));
});
test("PI_CRED_GUARD=0：两个扩展都不打码", async () => {
	process.env.PI_CRED_GUARD = "0";
	expect(load(cred)).toHaveLength(0);
	const text = `${SK}\n${"y\n".repeat(9000)}`;
	const e = event(text);
	const out = await run(load(compact, cred), e);
	expect(out.content[0].text).toContain(SK);
	expect(readFileSync(spillOf(e), "utf8")).toBe(text);
	expect(logs()).toEqual([]);
});
test("1 MB：普通日志、含截断标记、满是密钥前缀、单个超长正文，都小于 50ms", async () => {
	const fill = (s: string) => s.repeat(Math.ceil(1e6 / s.length));
	const [h] = load(cred);
	for (const text of [fill("2026-12-22 INFO src/a.ts:12 ok sk- ghp_ Bearer \n"), `…${fill("-sk-a1")}`, fill(`${D}BEGIN AAAA `), "sk-" + fill(body)]) {
		const e = event(text, { details: { output: text } });
		await h(e, ctx);
		const t0 = performance.now();
		await h(e, ctx);
		expect(performance.now() - t0).toBeLessThan(50);
	}
});
