// bin/hist（build / search / show）与 handoff 扩展的 hist_search 工具：合成会话 → handoff 的 projectHistory 投影到 <根>/.pi/history → 建库 → 在根下查。
import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Done, REPO, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(150_000);
const box = sandbox("hist"), HIST = join(REPO, "bin/hist"), HANDOFF = join(REPO, "pi-extensions/handoff/index.ts");

const text = (t: string) => ({ type: "text", text: t });
const session = (id: string, day: string) => ({ type: "session", version: 3, id, timestamp: `${day}T00:00:00.000Z`, cwd: "/x" });
const message = (id: string, timestamp: string | undefined, body: Record<string, unknown>) => ({ type: "message", id, ...(timestamp ? { timestamp } : {}), message: body });
const SESSIONS: Record<string, unknown[]> = {
	"2026-01-01T00-00-00-000Z_s1.jsonl": [
		session("sess-one", "2026-01-01"),
		message("a", "2026-01-01T00:01:00.500Z", { role: "user", content: [text("请把 alpha 渠道切到 beta 集群 (#12) 用 a*b 规则\n第二行 gamma-delta")] }),
		message("b", "2026-01-01T00:02:00.000Z", { role: "assistant", content: [{ type: "thinking", thinking: "想一想 alpha 怎么切" }, text("好的，alpha 已切换。"), { type: "toolCall", name: "bash", arguments: { command: "echo zeta" } }] }),
		message("c", "2026-01-01T00:03:00.000Z", { role: "toolResult", toolName: "bash", content: [text("zeta\nomega 完成")] }),
	],
	"2026-02-01T00-00-00-000Z_s2.jsonl": [
		session("sess-two", "2026-02-01"),
		message("a", "2026-02-01T00:05:00.000Z", { role: "user", content: "beta 集群 渠道 现状" }),
		message("b", "2026-02-01T00:06:00.000Z", { role: "assistant", content: [text("omega 仍在跑")] }),
	],
	"2026-03-01T00-00-00-000Z_s3.jsonl": [session("sess-three", "2026-03-01"), message("a", undefined, { role: "user", content: "第三个会话 kappa 标记" })],
};
/** 库里每一块，搜到时那一行 `::` 之前的样子。 */
const ROW = {
	one2: "sess-one L2 [user] 2026-01-01T00:01:00Z", think: "sess-one L3 [thinking] 2026-01-01T00:02:00Z", one3: "sess-one L3 [assistant] 2026-01-01T00:02:00Z",
	one4: "sess-one L4 [toolResult:bash] 2026-01-01T00:03:00Z", two2: "sess-two L2 [user] 2026-02-01T00:05:00Z", two3: "sess-two L3 [assistant] 2026-02-01T00:06:00Z",
};
interface Found { rc: number | string; rows: string[]; total: number; shown: number; note: string }

/** 一个目录：src/ 源会话，root/.pi/history 投影与库。 */
class History {
	readonly src: string; readonly root: string; readonly dir: string;
	private constructor(readonly name: string) { [this.src, this.root, this.dir] = [box.path(name, "src"), box.path(name, "root"), box.path(name, "root/.pi/history")]; }
	/** 投影好，还没建库。 */
	static async projected(name: string): Promise<History> {
		const h = new History(name);
		for (const [file, rows] of Object.entries(SESSIONS)) box.write(join(h.src, file), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
		mkdirSync(h.root);
		const r = await box.run([process.execPath, box.write(`${name}/project.ts`, `import { projectHistory } from ${JSON.stringify(HANDOFF)};\nprojectHistory(${JSON.stringify({ root: h.root, sessionDir: h.src })});\n`)]);
		if (r.rc !== 0) throw new Error(`没投影成：${r.out}`);
		return h;
	}
	static async built(name: string): Promise<History> {
		const h = await History.projected(name);
		expect(await h.build(), "首次全建").toEqual("会话 3，重建 3，跳过 0，删除 0，块 7");
		return h;
	}
	file(id: string): string { return join(this.dir, `${id}.txt`); }
	/** 建库，返回它报的数。 */
	async build(): Promise<string> { return built(this.dir); }
	run(...args: string[]): Promise<Done> { return box.run([HIST, ...args], { cwd: this.root }); }
	search(...args: string[]): Promise<Found> { return search(this.root, ...args); }
}
async function built(dir: string): Promise<string> {
	const r = await box.run([HIST, "build", "--history", dir]);
	expect(r, "建库").toMatchObject({ rc: 0, out: expect.stringMatching(/^hist build: .*\n$/) });
	return r.out.slice("hist build: ".length).trimEnd();
}
/** 在 cwd 下搜，拆开输出；末行不是“共 n 条，显示 m 条”就抛。 */
async function search(cwd: string, ...args: string[]): Promise<Found> {
	const r = await box.run([HIST, "search", ...args], { cwd }), lines = r.out.trimEnd().split("\n"), tail = /^共 (\d+) 条，显示 (\d+) 条$/.exec(lines.pop() ?? "");
	if (!tail) throw new Error(`末行不对：${r.out}`);
	const note = lines[0]?.startsWith("（") ? (lines.shift() ?? "") : "";
	return { rc: r.rc, rows: lines.map((line) => line.replace(/ \S+ :: .*$/, "")), total: Number(tail[1]), shown: Number(tail[2]), note };
}
/** 恰好这几块（不管先后），一条没省。 */
const found = (...rows: string[]) => ({ rc: 0, rows: [...rows].sort(), total: rows.length, shown: rows.length, note: "" });
const sorted = (f: Found): Found => ({ ...f, rows: [...f.rows].sort() });
const times = (f: Found): string[] => f.rows.map((row) => row.split(" ").at(-1) ?? "");
/** 库里含某词的块数，直接问全文索引。 */
function indexed(db: string, term: string): number {
	const con = new Database(db, { readonly: true });
	try { return (con.query("select count(*) as n from hist where hist match ?").get(`"${term}"`) as { n: number }).n; } finally { con.close(); }
}

test("建库是增量的：不变跳过、改一个重建一个、删一个去掉一个", async () => {
	const h = await History.projected("build"), db = join(h.dir, "hist.db");
	expect(await h.build(), "首次全建").toBe("会话 3，重建 3，跳过 0，删除 0，块 7");
	expect(existsSync(db), "库缺省在投影目录").toBe(true);
	expect([indexed(db, "kappa"), indexed(db, "lambda")], "前提：kappa 原来在索引里，lambda 不在").toEqual([1, 0]);
	expect(await h.build(), "不变全跳过").toBe("会话 3，重建 0，跳过 3，删除 0，块 7");
	appendFileSync(h.file("sess-two"), "=== L9 [user]\nlambda 新增块\n");
	expect(await h.build(), "改一个重建 1").toBe("会话 3，重建 1，跳过 2，删除 0，块 8");
	rmSync(h.file("sess-three"));
	expect(await h.build(), "删一个删除 1").toBe("会话 2，重建 0，跳过 2，删除 1，块 7");
	expect(indexed(db, "kappa"), "删除的会话不在全文索引里").toBe(0);
	expect(indexed(db, "lambda"), "新增块进全文索引").toBe(1);
	expect((await h.search("lambda")).rows, "增量新增块可搜").toEqual([expect.stringMatching(/^sess-two L9 \[user\] /)]);
	expect(await h.search("kappa"), "删除会话搜不到").toEqual(found());
	const mine = join(h.root, "mine.db"), text = join(h.root, "notes.txt"), other = new Database(mine);
	other.exec("CREATE TABLE things (x); INSERT INTO things VALUES (42)");
	other.close();
	writeFileSync(text, "不是数据库\n");
	for (const file of [mine, text]) {
		const before = readFileSync(file);
		expect(await h.run("build", "--history", h.dir, "--db", file), "别人的库、别的文件：拒绝").toMatchObject({ rc: 2, out: `hist: ${file} 不是 hist 库，不覆盖（换个 --db）\n` });
		expect(readFileSync(file).equals(before), "一个字节都没动").toBe(true);
	}
	expect(await h.run("build"), "build 缺 --history 退出非 0").toMatchObject({ rc: 2, out: "hist: 用法：hist build --history <投影目录> [--db PATH]\n" });
});

test("检索：AND / OR、短词、字面特殊字符、角色与会话过滤", async () => {
	const h = await History.built("search"), { one2, think, one3, one4, two2, two3 } = ROW;
	const cases: [label: string, args: string[], want: string[]][] = [
		["AND 同块命中；AND 不跨块", ["alpha", "beta"], [one2]],
		["AND 跨块无结果", ["alpha", "omega"], []],
		["OR 含 alpha；OR 含 omega", ["--any", "alpha", "omega", "-n", "50"], [one2, think, one3, one4, two3]],
		["短词+长词 AND 为空", ["渠道", "omega"], []],
		["短词+长词 AND", ["渠道", "beta"], [one2, two2]],
		["短词+长词 OR", ["--any", "渠道", "zeta", "-n", "50"], [one2, two2, one3, one4]],
		["括号字面", ["(#12)"], [one2]], ["星号字面", ["a*b"], [one2]], ["星号不是通配", ["alp*a"], []], ["连字符字面", ["gamma-delta"], [one2]],
		["引号与 -x 不报错", ['"(#12)"', "a*b", "-x"], []],
		["role thinking；role 过滤", ["--role", "thinking", "alpha"], [think]],
		["role toolResult:bash；role 过滤2", ["--role", "toolResult:bash", "omega"], [one4]],
		["session 过滤；session 过滤2", ["--session", "sess-two", "omega"], [two3]],
		["无结果末行", ["zeta", "--role", "user"], []],
	];
	await Promise.all(cases.map(async ([label, args, want]) => expect(sorted(await h.search(...args)), label).toEqual(found(...want))));
	expect(sorted(await h.search("渠道", "-n", "50")), "短词命中1；短词命中2；短词无相关度说明").toEqual({ ...found(one2, two2), note: "（所有词都不足 3 字，没有相关度，按时间新到旧排）" });
	expect(await h.search("NOT", "OR", "AND", "^x"), "FTS 关键字字面").toEqual(found());
	const dir = box.path("keywords");
	box.write(join(dir, "words.txt"), "=== L2 [user] 2026-01-01T00:00:00Z\nxAND NOTE ^xyz FOR\n=== L3 [user] 2026-01-01T00:00:00Z\nplain\n");
	expect(await built(dir)).toBe("会话 1，重建 1，跳过 0，删除 0，块 2");
	expect(await search(dir, "NOT", "OR", "AND", "^x"), "FTS 关键字字面：当普通词找得到").toEqual(found("words L2 [user] 2026-01-01T00:00:00Z"));
});

test("排序、条数、一行的格式、指定库", async () => {
	const h = await History.built("order"), all = ["alpha", "omega", "beta"], every = Object.values(ROW);
	const newest = await h.search("--any", "--sort", "new", "-n", "50", ...all), oldest = await h.search("--any", "--sort", "old", "-n", "50", ...all);
	const ts = ["2026-01-01T00:01:00Z", "2026-01-01T00:02:00Z", "2026-01-01T00:02:00Z", "2026-01-01T00:03:00Z", "2026-02-01T00:05:00Z", "2026-02-01T00:06:00Z"];
	expect(times(oldest), "sort old；时间 UTC 到秒（源条目时间）").toEqual(ts);
	expect(times(newest), "sort new").toEqual([...ts].reverse());
	for (const r of [newest, oldest]) expect(sorted(r)).toEqual(found(...every));
	expect(await h.search("-n", "1", "alpha"), "-n 限制与末行").toMatchObject({ rc: 0, total: 3, shown: 1, rows: [expect.stringMatching(/^sess-one L[23] /)] });
	const line = `${ROW.one2} .pi/history/sess-one.txt :: 请把 alpha 渠道切到 beta 集群 (#12) 用 a*b 规则 第二行 gamma-delta\n共 1 条，显示 1 条\n`;
	expect(await h.run("search", "--role", "user", "alpha"), "行格式（投影路径相对 cwd）").toMatchObject({ rc: 0, out: line });
	expect(sorted(await search("/", "--db", join(h.dir, "hist.db"), "alpha")), "--db 指定库").toEqual(found(ROW.one2, ROW.think, ROW.one3));
	for (const terms of [[], [""], [" ", "\t"]]) expect(await h.run("search", "--", ...terms), "没给检索词、全是空白：报错，不是搜出全部").toMatchObject({ rc: 2, stdout: "", out: "hist: 至少给一个检索词\n" });
	const none = await box.run([HIST, "search", "alpha"], { cwd: box.path("order") });
	expect(none, "找不到库时报错").toMatchObject({ rc: 2, stdout: "", out: expect.stringContaining(`找不到 ${box.path("order/.pi/history/hist.db")}`) });
});

test("show 与投影逐字一致", async () => {
	const h = await History.built("show"), label = "show 与投影逐字一致";
	const blocks = new Map<string, string>();
	for (const id of ["sess-one", "sess-two", "sess-three"]) for (const block of readFileSync(h.file(id), "utf8").split(/^(?==== L\d+ \[)/m)) {
		const key = `${id} ${/^=== (L\d+) /.exec(block)?.[1]}`;
		blocks.set(key, (blocks.get(key) ?? "") + block);
	}
	expect([...blocks.keys()], "前提：投影里的每一行").toEqual(["sess-one L2", "sess-one L3", "sess-one L4", "sess-two L2", "sess-two L3", "sess-three L2"]);
	for (const [key, want] of blocks) {
		if (key !== "sess-three L2") expect(await h.run("show", ...key.split(" ")), `${label}：${key}`).toMatchObject({ rc: 0, out: want });
	}
	expect(blocks.get("sess-three L2"), "前提：源条目没有时间，投影块头也就没有").toBe("=== L2 [user]\n第三个会话 kappa 标记\n");
	expect((await h.run("show", "sess-three", "L2")).out, "show 总带时间：取会话开始时间").toBe("=== L2 [user] 2026-03-01T00:00:00Z\n第三个会话 kappa 标记\n");
	expect((await h.run("show", "sess-one", "L3")).out.match(/^=== .*$/gm), "show 同行两块(thinking)；show 同行两块(正文)").toEqual(["=== L3 [thinking] 2026-01-01T00:02:00Z", "=== L3 [assistant] 2026-01-01T00:02:00Z"]);
	expect(await h.run("show", "sess-one", "L99"), "show 不存在退出非 0").toMatchObject({ rc: 1, out: "没有 sess-one L99\n" });
});

test("块的时间：块头 → 会话开始时间 → INDEX.md → 投影文件的修改时间", async () => {
	const h = await History.built("time"), file = h.file("sess-one"), state = join(h.dir, ".state.json");
	/** 改过投影再建库，看 sess-one 第一条的时间。mtime 每步不同，建库才会重读。 */
	const timeAfter = async (step: number): Promise<string[]> => {
		utimesSync(file, 1_577_923_200 + step, 1_577_923_200 + step); // 2020-01-02T00:00:00Z 起
		expect(await h.build(), "只重建 sess-one").toBe("会话 3，重建 1，跳过 2，删除 0，块 7");
		return times(await h.search("--role", "user", "alpha"));
	};
	renameSync(h.src, `${h.src}.gone`);
	expect(await timeAfter(0), "块头时间（源文件不在也有）").toEqual(["2026-01-01T00:01:00Z"]);
	const old = readFileSync(file, "utf8").replace(/^(=== L\d+ \[[^\]]+\]) \S+$/gm, "$1"); // 旧版投影：块头不带时间
	expect(old, "前提：块头的时间去掉了").not.toContain("] 2026");
	writeFileSync(file, old);
	const entries = JSON.parse(readFileSync(state, "utf8")) as Record<string, { start?: string }>;
	for (const e of Object.values(entries)) if (e.start?.startsWith("2026-01-01")) e.start = "2026-01-01T07:00:00.000Z"; // 与 INDEX.md 里的不同，才分得清用了哪个
	writeFileSync(state, JSON.stringify(entries));
	expect(await timeAfter(1), "无源文件用会话开始时间").toEqual(["2026-01-01T07:00:00Z"]);
	for (const e of Object.values(entries)) delete e.start;
	writeFileSync(state, JSON.stringify(entries));
	expect(await timeAfter(2), "state 无开始时间用 INDEX.md").toEqual(["2026-01-01T00:00:00Z"]);
	rmSync(join(h.dir, "INDEX.md"));
	rmSync(state);
	expect(await timeAfter(3), "都没有用投影文件 mtime").toEqual(["2020-01-02T00:00:03Z"]);
});

test("块头不带时间、源文件还在：用源会话那一行的时间", async () => {
	const h = await History.projected("source"), file = h.file("sess-one");
	writeFileSync(file, readFileSync(file, "utf8").replace(/^(=== L\d+ \[[^\]]+\]) \S+$/gm, "$1"));
	await h.build();
	expect(times(await h.search("--role", "user", "alpha")), "时间 UTC 到秒（源条目时间）").toEqual(["2026-01-01T00:01:00Z"]);
});

test("旧投影带 NUL 等控制字符：能建能搜；正文里的假块头不成块", async () => {
	const old = box.path("old"), fake = box.path("fake-heads");
	box.write(join(old, "legacy.txt"), "=== L2 [toolResult:read]\nbin\0ary \x01 data sigma-marker\n=== L3 [assistant]\nok\n");
	expect(await built(old), "旧投影建库").toBe("会话 1，重建 1，跳过 0，删除 0，块 2");
	const r = await box.run([HIST, "search", "--db", join(old, "hist.db"), "sigma-marker"]);
	expect(r.out, "旧投影可搜").toMatch(/^legacy L2 \[toolResult:read\] .* :: binary  ?data sigma-marker\n共 1 条，显示 1 条\n$/);

	// 工具读了另一份投影：行号倒退的、前面有空格的都不是块头
	box.write(join(fake, "fk.txt"), [
		"=== L20 [user] 2026-12-01T00:00:00Z", "real-start", "=== L21 [toolResult:bash] 2026-12-01T00:00:01Z", "head-part", "=== L5 [user] 2026-11-30T02:56:59Z", "fake-user mu-marker",
		"=== L7 [user]", "fake2", " === L8 [user] 2026-11-30T00:00:00Z", "escaped", "=== L22 [assistant] 2026-12-01T00:00:02Z", "real-end", "",
	].join("\n"));
	expect(await built(fake), "假块头不成块").toBe("会话 1，重建 1，跳过 0，删除 0，块 3");
	const con = new Database(join(fake, "hist.db"), { readonly: true });
	const blocks = con.query("select L, role, body from blocks order by id").all();
	con.close();
	expect(blocks, "假 [user] 不进 user 角色；假块正文归上一块").toEqual([
		{ L: 20, role: "user", body: "real-start\n" },
		{ L: 21, role: "toolResult:bash", body: "head-part\n=== L5 [user] 2026-11-30T02:56:59Z\nfake-user mu-marker\n=== L7 [user]\nfake2\n === L8 [user] 2026-11-30T00:00:00Z\nescaped\n" },
		{ L: 22, role: "assistant", body: "real-end\n" },
	]);
});

test("handoff 扩展：目录下有库才注册 hist_search，查到的与命令行一样", async () => {
	const h = await History.built("extension");
	const script = box.write("extension/use.ts", `
import handoff from ${JSON.stringify(HANDOFF)};
type Tool = { name: string; execute(id: string, params: unknown, signal: undefined, update: undefined, ctx: unknown): Promise<{ content: { text: string }[] }> };
async function started(cwd: string) {
	const tools: Record<string, Tool> = {}, on: Record<string, ((event: unknown, ctx: unknown) => unknown)[]> = {}, ctx = { cwd, ui: { notify() {} } };
	const pi = { registerTool: (t: Tool) => { tools[t.name] = t; }, registerCommand() {}, on: (e: string, f: () => void) => { (on[e] ??= []).push(f); }, sendUserMessage() {} };
	(handoff as unknown as (api: typeof pi) => void)(pi);
	for (const f of on.session_start ?? []) await f({}, ctx);
	return { tools, ctx, hooks: on.session_start?.length ?? 0 };
}
const here = await started(${JSON.stringify(h.root)}), none = await started(${JSON.stringify(h.src)}), tool = here.tools.hist_search;
const call = async (params: unknown) => (await tool?.execute("t", params, undefined, undefined, here.ctx))?.content[0]?.text;
console.log(JSON.stringify({
	hooks: [here.hooks > 0, none.hooks > 0], without: Object.keys(none.tools).includes("hist_search"),
	search: await call({ terms: ["alpha", "beta"], role: "user", sort: "new", limit: 5 }), show: await call({ show: { session: "sess-one", line: 3 } }), any: await call({ terms: ["渠道", "zeta"], any: true }),
}));
`);
	const r = await box.run([process.execPath, script], { cwd: REPO });
	expect(r.rc, r.out).toBe(0);
	const got = JSON.parse(r.stdout) as Record<string, unknown>, cli = async (...args: string[]) => (await h.run(...args)).out.trimEnd();
	const trimmed = (v: unknown) => String(v).trimEnd();
	expect(got.hooks, "前提：两边的 session_start 都跑了").toEqual([true, true]);
	expect(got.without, "无库不注册；无库不注册2").toBe(false);
	expect(trimmed(got.search), "扩展 search").toBe(await cli("search", "--role", "user", "alpha", "beta"));
	expect(trimmed(got.search), "扩展 search").toStartWith(`${ROW.one2} `);
	expect(trimmed(got.show), "扩展 show").toBe(await cli("show", "sess-one", "L3"));
	expect(trimmed(got.show), "扩展 show").toStartWith("=== L3 [thinking] ");
	expect(trimmed(got.any), "扩展 OR").toBe(await cli("search", "--any", "渠道", "zeta"));
	expect(trimmed(got.any), "扩展 OR").toEndWith("\n共 4 条，显示 4 条");
});
