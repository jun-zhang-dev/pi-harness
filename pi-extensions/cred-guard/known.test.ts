// bun test pi-extensions/cred-guard/known.test.ts
// 假密钥一律运行时拼接。来源全部指到临时目录，不读本机真实密钥文件。
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import compact from "../compact-tool-output/index.ts";
import { SEND_TOOLS, compileKnown, findSecrets, isKnownSecret, redactText } from "./core.ts";
import cred from "./index.ts";
import { knownSecrets } from "./known.ts";
import { redactNote } from "./redact.ts";

const j = (...p: string[]) => p.join("");
const V1 = j("cfgw", "a8Kd93mQz", "71LpWx02RtYv"), V2 = j("Qw8n3Kz1", "Lm5Vb7Xc9TtR"), HEX = j("0f9e8d7c6b5a4938", "2716f5e4d3c2b1a0");
const LETTERS = j("hf_", "QwErTyUiOpAsDf", "GhJkLzXcVbNmQa");

let dir: string, file: string, clock = 0;
let saved: NodeJS.ProcessEnv;
beforeEach(() => {
	saved = { ...process.env };
	for (const k of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD/.test(k)) delete process.env[k];
	dir = mkdtempSync(join(tmpdir(), "cred-known-"));
	file = join(dir, "keys");
	delete process.env.PI_CRED_GUARD;
	delete process.env.PI_COMPACT_TOOL_OUTPUT;
	process.env.PI_GUARD_LOG_DIR = join(dir, "log");
	process.env.PI_CRED_GUARD_SOURCES = file;
});
afterEach(() => {
	for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
	Object.assign(process.env, saved);
	rmSync(dir, { recursive: true, force: true });
});

function put(path: string, text: string) {
	writeFileSync(path, text);
	const t = new Date(Date.now() + ++clock * 1000); // 同一毫秒内改两次也要看得出变化
	utimesSync(path, t, t);
}
const names = (text: string) => findSecrets(text, knownSecrets()).map((f) => f.kind);
const red = (text: string) => redactText(text, knownSecrets()).text;

type Handler = (event: Record<string, unknown>, ctx: unknown) => Promise<any>;
function load(...exts: (typeof cred)[]) {
	const hs: Record<string, Handler[]> = { tool_call: [], tool_result: [] };
	const on = (name: string, h: Handler) => { hs[name].push(h); };
	for (const ext of exts) ext({ on } as unknown as Parameters<typeof cred>[0]);
	return hs;
}
async function result(hs: Handler[], text: string, toolCallId: string = crypto.randomUUID()) {
	const e = { toolName: "bash", toolCallId, input: { command: "x" }, content: [{ type: "text", text }] };
	for (const h of hs) Object.assign(e, (await h(e, {})) ?? {});
	return e.content[0].text;
}

// ---------- 来源 ----------

test("赋值行：export、引号、行尾注释、CRLF、分号；注释行和裸行不取", () => {
	const v = (i: number) => j("val", String(i), V1);
	put(file, [`A=${v(1)}`, `export B="${v(2)}"`, `  export C='${v(3)}' # 注释`, `D=${v(4)} # 注释`, `E=${v(5)}\r`, `F=${v(6)}; true`, `# G=${v(7)}`, v(8)].join("\n"));
	for (const [i, n] of ["A", "B", "C", "D", "E", "F"].entries()) expect(names(`x ${v(i + 1)}`)).toEqual([`known:${n}`]);
	expect(names(`${v(7)} ${v(8)}`)).toEqual([]);
});
test("JSON：任意层级的 key / access / refresh，类别带来源路径；其他字段不取", () => {
	put(file, JSON.stringify({ a: { refresh: V1, id: HEX, deep: [{ key: V2 }] } }));
	expect(names(`${V1} ${V2} ${HEX}`)).toEqual(["known:a.refresh", "known:a.deep.0.key"]);
});
test("环境变量：只取名字像密钥的；来源文件被替换时仍然生效", () => {
	process.env.MY_API_KEY = V1;
	process.env.MY_OTHER = V2;
	expect(names(`${V1} ${V2}`)).toEqual(["known:MY_API_KEY"]);
});
test("默认来源：~/.config/secrets 下的普通文件与 ~/.pi/agent/auth.json，目录跳过", () => {
	delete process.env.PI_CRED_GUARD_SOURCES;
	const home = join(dir, "home");
	mkdirSync(join(home, ".config/secrets/sub"), { recursive: true });
	mkdirSync(join(home, ".pi/agent"), { recursive: true });
	put(join(home, ".config/secrets/one.env"), `ONE_TOKEN=${V1}`);
	put(join(home, ".pi/agent/auth.json"), JSON.stringify({ p: { access: V2 } }));
	// os.homedir() 是否跟随运行中改的 HOME 因运行时而异，放子进程里跑
	const code = `import { knownSecrets } from ${JSON.stringify(join(import.meta.dir, "known.ts"))}; console.log(knownSecrets()(await Bun.stdin.text(), false).map((f) => f.kind).join())`;
	const r = Bun.spawnSync([process.execPath, "-e", code], { env: { ...process.env, HOME: home }, stdin: Buffer.from(`${V1} ${V2}`) });
	expect(r.stdout.toString().trim()).toBe("known:ONE_TOKEN,known:p.access");
});

// ---------- 取舍 ----------

test("哪些值算密钥", () => {
	const ok = (name: string, value: string) => isKnownSecret({ name, value });
	for (const v of [V1, HEX, j("1234567890", "12345678901234"), j("aa11bb22aa11", "bb22aa11cc33"), LETTERS]) expect(ok("X_KEY", v)).toBe(true);
	for (const v of ["short1234567890", "https://example.com/aaaaaaaaaaaaa1", "/Users/me/keys/id_ed25519_1", "~/keys/id_ed25519_123", "./keys/id_ed25519_123", "$OTHER_TOKEN_NAME_12345", "pre-${OTHER_TOKEN_1}", "0".repeat(32), "x".repeat(32), "your-api-key-goes-here"]) {
		expect(ok("X_KEY", v)).toBe(false);
	}
	for (const n of ["A_ID", "A_URL", "A_HOST", "A_REGION"]) expect(ok(n, V1)).toBe(false);
	expect(ok("APP_NAME", LETTERS)).toBe(false); // 没有数字的长单词，名字不像密钥就不收
});

// ---------- 匹配 ----------

test("精确子串匹配；长值优先；同值多名取先读到的；正则特殊字符按字面", () => {
	const special = j("a+b(c.d", "*e)1[f]2^g|h\\i");
	const m = compileKnown([{ name: "SHORT", value: V1 }, { name: "LONG", value: `${V1}xyz9` }, { name: "DUP", value: V1 }, { name: "SPECIAL", value: special }]);
	expect(redactText(`[${V1}xyz9][${V1}][q${V1}q][${special}]`, m)).toEqual({
		text: "[[REDACTED-known:LONG]][[REDACTED-known:SHORT]][q[REDACTED-known:SHORT]q][[REDACTED-known:SPECIAL]]",
		kinds: ["known:LONG", "known:SHORT", "known:SHORT", "known:SPECIAL"],
	});
	expect(redactText(V1.slice(0, -1), m).kinds).toEqual([]);
});
test("同一处按格式也认得：写变量名，只算一处；Bearer 前缀保留", () => {
	const sk = j("sk-", V1, V2);
	put(file, `REAL_KEY=${sk}\nGW_TOKEN=${j(V1, HEX)}`);
	expect(red(`k=${sk};`)).toBe("k=[REDACTED-known:REAL_KEY];");
	expect(red(`Authorization: Bearer ${j(V1, HEX)}`)).toBe("Authorization: Bearer [REDACTED-known:GW_TOKEN]");
	expect(names(`k=${sk}`)).toEqual(["known:REAL_KEY"]);
});
test("上游截成半截的已知值：紧跟截断标记才打码", () => {
	put(file, `CF_GW_TOKEN=${V1}`);
	expect(red(`x ${V1.slice(0, 12)}... [truncated]`)).toBe("x [REDACTED-known:CF_GW_TOKEN]... [truncated]");
	for (const t of [`${V1.slice(0, 12)} 然后 …`, `${V1.slice(0, 7)}…`]) expect(red(t)).toBe(t);
});

// ---------- 跟随变化与容错 ----------

test("文件变了跟上，删了就不再匹配；没变时复用同一个匹配器", () => {
	put(file, `A_KEY=${V1}`);
	expect(names(V1)).toEqual(["known:A_KEY"]);
	expect(knownSecrets()).toBe(knownSecrets());
	put(file, `B_KEY=${V2}`);
	expect(names(`${V1} ${V2}`)).toEqual(["known:B_KEY"]);
	rmSync(file);
	expect(names(V2)).toEqual([]);
});
test("JSON 写到一半：先用上一次的值，写完后跟上", () => {
	put(file, JSON.stringify({ p: { key: V1 } }));
	expect(names(V1)).toEqual(["known:p.key"]);
	put(file, `{"p":{"key":"${V2}`);
	expect(names(V1)).toEqual(["known:p.key"]);
	put(file, JSON.stringify({ p: { key: V2 } }));
	expect(names(`${V1} ${V2}`)).toEqual(["known:p.key"]);
});
test("不存在、目录、无权限、坏 JSON 都跳过：其他来源和按格式打码照常", async () => {
	const bad = join(dir, "bad.json"), locked = join(dir, "locked"), good = join(dir, "good");
	put(bad, `{"key":"${V2}`);
	put(locked, `L_KEY=${V2}`);
	chmodSync(locked, 0);
	put(good, `G_KEY=${V1}`);
	process.env.PI_CRED_GUARD_SOURCES = [join(dir, "none"), dir, bad, locked, good].join(":");
	const text = await result(load(cred).tool_result, `${V1} ${j("gh", "p_", HEX)}`);
	expect(text).toStartWith("[REDACTED-known:G_KEY] [REDACTED-github-token(ghp_)]\n\n[cred-guard]");
	expect(readFileSync(join(dir, "log/cred-guard.jsonl"), "utf8")).not.toContain("redact-error");
});

// ---------- 接进两个扩展 ----------

for (const [name, exts] of [["cred→compact", [cred, compact]], ["compact→cred", [compact, cred]]] as const) {
	test(`${name}：长输出的正文、落盘、日志都没有已知值或半截`, async () => {
		put(file, `CF_GW_TOKEN=${V1}\nAZ_KEY=${HEX}`);
		const hs = load(...exts).tool_result;
		for (let n = 0; n <= V1.length + 2; n += 3) {
			const id = crypto.randomUUID(), spill = join(tmpdir(), "pi-compact", `${id}.txt`);
			try {
				const text = await result(hs, `${"a".repeat(400 - n)}${V1} ${"t".repeat(400)}\n${"b\n".repeat(9000)}${HEX}`, id);
				const disk = readFileSync(spill, "utf8");
				for (const s of [text, disk]) for (const v of [V1, HEX]) expect(s).not.toContain(v.slice(0, 8));
				expect(disk).toContain("[REDACTED-known:CF_GW_TOKEN]");
			} finally {
				rmSync(spill, { force: true });
			}
		}
		for (const f of ["cred-guard.jsonl", "compact-tool-output.jsonl"]) {
			const log = readFileSync(join(dir, "log", f), "utf8");
			for (const v of [V1, HEX]) expect(log).not.toContain(v.slice(0, 8));
		}
	});
}
test("参数里有已知值就拦：理由和日志只写变量名；引用变量放行", async () => {
	put(file, `CF_GW_TOKEN=${V1}`);
	const [call] = load(cred).tool_call;
	for (const [toolName, input] of [["bash", { command: `curl -H "X: ${V1}"` }], ["write", { content: V1 }], ["edit", { edits: [{ newText: V1 }] }], ["edit", { edits: [{ newText: "第一处没有" }, { newText: V1 }] }]] as const) {
		const r = await call({ toolName, input }, {});
		expect(r.block).toBe(true);
		expect(r.reason).toContain("known:CF_GW_TOKEN，共 1 处");
		expect(r.reason).not.toContain(V1.slice(0, 8));
	}
	expect(await call({ toolName: "bash", input: { command: "echo $CF_GW_TOKEN" } }, {})).toBeUndefined();
	expect(readFileSync(join(dir, "log/cred-guard.jsonl"), "utf8")).not.toContain(V1.slice(0, 8));
});
test("往外发的文字里有密钥就不发：飞书、别的会话；理由不提密钥本身；占位符和普通文字照发", async () => {
	put(file, `CF_GW_TOKEN=${V1}`);
	const [call] = load(cred).tool_call;
	for (const [toolName, keys] of Object.entries(SEND_TOOLS)) {
		for (const key of keys) {
			const r = await call({ toolName, input: { [key]: `网关的 key 是 ${V1}，你先用` } }, {});
			expect([toolName, key, r?.block]).toEqual([toolName, key, true]);
			expect(r.reason).toContain(`没有发出：${toolName}`);
			expect(r.reason).toContain("known:CF_GW_TOKEN，共 1 处");
			expect(r.reason).not.toContain(V1.slice(0, 8));
			expect(await call({ toolName, input: { [key]: "key 放在 ~/.config/secrets 里，变量名 CF_GW_TOKEN；示例 sk-xxxxxxxxxxxxxxxxxxxxxxxx" } }, {})).toBeUndefined();
		}
	}
});
test("扩展里名字以 _send 结尾的工具都登记在 SEND_TOOLS：新加一个往外发的工具不会漏查", () => {
	const root = join(import.meta.dir, "..");
	const found = new Set<string>();
	for (const d of readdirSync(root, { withFileTypes: true })) {
		if (!d.isDirectory()) continue;
		// 整个目录一起看：工具名和 registerTool 可以在不同文件里（feishu-link 拆开后就是）
		const src = readdirSync(join(root, d.name)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => readFileSync(join(root, d.name, f), "utf8")).join("\n");
		if (src.includes("registerTool")) for (const m of src.matchAll(/["'`](\w+_send)["'`]/g)) found.add(m[1]!);
	}
	expect([...found].sort()).toEqual(Object.keys(SEND_TOOLS).sort());
});
test("PI_CRED_GUARD=0：compact 也不按值打码", async () => {
	put(file, `CF_GW_TOKEN=${V1}`);
	process.env.PI_CRED_GUARD = "0";
	expect(await result(load(compact, cred).tool_result, `${V1}\n${"b\n".repeat(9000)}`)).toContain(V1);
	expect(existsSync(join(dir, "log/cred-guard.jsonl"))).toBe(false);
});
test("类别很多时说明仍在 400 字符内，写明总类数", () => {
	const note = redactNote(Array.from({ length: 40 }, (_, i) => `known:SOME_LONG_VARIABLE_NAME_${i}_API_KEY`));
	expect(note.length).toBeLessThan(400);
	expect(note).toContain("已打码 40 处");
	expect(note).toContain("等 40 类");
	expect(note).toContain("从文件或环境变量取");
});
test("1 MB、60 个已知值：没命中、随机字符、满是值的开头，都小于 50ms", async () => {
	const vals = Array.from({ length: 60 }, (_, i) => j("v", String(i), V1, String(i)));
	put(file, vals.map((v, i) => `K${i}_KEY=${v}`).join("\n"));
	const [h] = load(cred).tool_result;
	const fill = (s: string) => s.repeat(Math.ceil(1e6 / s.length));
	const random = Buffer.from(Array.from({ length: 750_000 }, () => Math.floor(Math.random() * 256))).toString("base64");
	for (const text of [fill("abc v1 def 8Kd 123 line\n"), random, fill(`${vals[7].slice(0, 12)} `)]) {
		await result([h], text);
		// 取 3 次最快的：全量测试并行时单次会被挤到 50ms 以上（12-22 实测 59ms），算法退化时 3 次都会远超
		let best = Infinity;
		for (let k = 0; k < 3; k++) {
			const t0 = performance.now();
			await result([h], text);
			best = Math.min(best, performance.now() - t0);
		}
		expect(best).toBeLessThan(50);
	}
});
