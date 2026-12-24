// 读侧协议（proto/）：改了 bgjob / pi-worker 的输出而没改 proto/，这里红。
//   V、VR  词表与 Rust 源码双向一致：源码能输出的词都在词表里，词表里的词源码都能输出
//   C      expected.jsonl 的覆盖要求（spec「共享约定 B」）
//   B、E   proto/build.sh 现造金样（私有任务根与 tmux socket、假 worker，不调模型），再用 bgjob 自己的读法逐行核对 expected.jsonl：
//          status = bgjob status，verdict_word / gate = <任务目录>/verdict，verdict_mark = bgjob ls 的 VERDICT 列，events / open_holes / tampered = links.jsonl 里带验收的 pi-worker run_dir
// 拿改过的副本验证“改了就红”：PROTO_DIR（缺省仓库的 proto/）、PROTO_BIN（缺省仓库的 bin/，源码取它旁边的 rust/）、BGJOB_TEST_BIN（被测的 bgjob，缺省 $PROTO_BIN/bgjob）。
// PROTO_EMIT=<文件>：把现造金样的实际读数按 expected.jsonl 的格式写进去。改协议时拿它生成候选，逐行人工核对后再替换。
import { beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Jobs } from "./lib/jobs.ts";
import { BUILD_MS, REPO, sandbox } from "./lib/sandbox.ts";

setDefaultTimeout(300_000);
const box = sandbox("proto");
const PROTO = resolve(process.env.PROTO_DIR || join(REPO, "proto")), BIN = resolve(process.env.PROTO_BIN || join(REPO, "bin")), BG = process.env.BGJOB_TEST_BIN || join(BIN, "bgjob");
beforeAll(() => box.build(BG, join(BIN, "pi-worker")), BUILD_MS);

const linesOf = (file: string): string[] => readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
/** 一份词表，排好序；有重复的词就抛。 */
function vocab(name: string): string[] {
	const words = linesOf(join(PROTO, "vocab", `${name}.txt`)).map((l) => l.trim()).filter((l) => !l.startsWith("#"));
	if (new Set(words).size !== words.length) throw new Error(`词表 ${name} 有重复的词`);
	return words.sort();
}
/** rust/<crate>/src 下每个 .rs 的内容。 */
function sources(crate: string): Record<string, string> {
	const dir = join(BIN, "../rust", crate, "src");
	return Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".rs")).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]));
}
/** 取词靠源码的写法。形状变了就抛，不当成没有词。 */
function capture(text: string, pattern: RegExp, what: string): string {
	const found = pattern.exec(text)?.[1];
	if (found === undefined) throw new Error(`判不了：找不到 ${what}（源码形状变了，更新 tests/proto.test.ts 的取词）`);
	return found;
}
const sorted = (words: Iterable<string>): string[] => [...new Set(words)].sort();

/**
 * pi-worker 能往 chain.tsv 第三列写的词。事件是 enum Ev，词只在 as_str() 的 match 臂里；写入点只有 append_chain()，
 * 每处调用的第三列要么是 <Ev>.as_str()，要么是直接拼出的字面量（--live-check 旁路的 live 就是），字面量也算。
 */
function chainEvents(src: Record<string, string>): string[] {
	const chain = src["chain.rs"] ?? "", die = (why: string): never => { throw new Error(`判不了：${why}（源码形状变了，更新 tests/proto.test.ts 的取词）`); };
	const members = [...capture(chain, /pub enum Ev \{([^]*?)\n\}/, "chain.rs 的 enum Ev").matchAll(/^\s*([A-Z]\w*),/gm)].map((m) => m[1] ?? "");
	const arms = new Map([...capture(chain, /impl Ev \{[^]*?fn as_str\(self\)[^{]*\{([^]*?)\n {4}\}/, "chain.rs 的 Ev::as_str()").matchAll(/Ev::(\w+) => "([a-z-]+)"/g)].map((m) => [m[1] ?? "", m[2] ?? ""]));
	if (members.length === 0 || sorted(members).join() !== sorted(arms.keys()).join()) die(`enum Ev 的成员 ${members} 与 as_str() 的 match 臂 ${[...arms.keys()]} 对不上`);
	const words = [...arms.values()];
	let writers = 0;
	for (const [file, text] of Object.entries(src)) {
		const code = text.split("\n").filter((l) => !l.trimStart().startsWith("//")).join("\n");
		writers += [...code.matchAll(/append_file\(\s*&format!\(\s*"\{\}\/chain\.tsv"/g)].length;
		for (const [, format = "", args = ""] of code.matchAll(/\.append_chain\(\s*&format!\(\s*"((?:[^"\\]|\\.)*)"([^]*?)\)\)/g)) {
			const event = format.split("\\t")[2];
			if (event === undefined || format.split("\\t").length < 4) die(`${file} 里 append_chain 的格式串不是 4 列：${format}`);
			else if (!/^\{\w*\}$/.test(event)) words.push(event);
			else if (!args.includes(".as_str(")) die(`${file} 里 append_chain 第三列是变量、但参数里没有 .as_str()：${format}`);
		}
	}
	if (writers !== 1) die(`写 chain.tsv 的 append_file 应恰好一处（append_chain 里），现在 ${writers} 处`);
	return sorted(words);
}

test("V 词表与源码双向一致（chain-events ⟺ 默认实现 rust/piworker 的 Ev 与 append_chain）", () => {
	const src = sources("piworker");
	expect(chainEvents(src)).toEqual(vocab("chain-events"));
	// 自检：绕过枚举、直接拼出来的新事件也取得到
	const added = { ...src, "new.rs": 'fn f(c: &Chain) { c.append_chain(&format!("{}\\tk\\tbrand-new\\t{}", now(), 1)); }\n' };
	expect(chainEvents(added).filter((w) => !vocab("chain-events").includes(w))).toEqual(["brand-new"]);
});

test("VR 词表与 Rust 版源码双向一致（job-status / verdict-words / verdict-marks ⟺ rust/bgjob/src）", () => {
	const src = sources("bgjob");
	/** 状态、结论都是 enum，词只在各自的 word() 里出现。 */
	const words = (file: string, type: string): string[] => {
		const body = capture(src[file] ?? "", new RegExp(`impl ${type} \\{[^]*?fn word\\(self\\)[^{]*\\{([^]*?)\\n {4}\\}`), `${file} 的 ${type}::word()`);
		return [...body.matchAll(/=> "([a-z?-]+)"/g)].map((m) => m[1] ?? "");
	};
	const rechecks = words("recheck.rs", "W").filter((w) => w !== "ok" && w !== "gone"); // 这两个不写进 recheck 文件，不算标记
	expect({ "job-status": sorted(words("status.rs", "Status")), "verdict-words": sorted(words("runner.rs", "Word")), "verdict-marks": sorted([...words("status.rs", "Mark"), ...rechecks.map((w) => `recheck-${w}`)]) })
		.toEqual({ "job-status": vocab("job-status"), "verdict-words": vocab("verdict-words"), "verdict-marks": vocab("verdict-marks") });
});

/** expected.jsonl 的一行。verdict_mark 是 bgjob ls 里 pass· 后面的部分；gate 是等人放行的段。 */
interface Row { name: string; status: string; verdict_word: string; verdict_mark: string | null; events: string[]; open_holes: number; tampered: boolean; gate: string | null }
const expectedLines = linesOf(join(PROTO, "expected.jsonl")), expected = expectedLines.map((l) => JSON.parse(l) as Row);
/** expected.jsonl 里一行的写法：逗号、冒号后有空格。 */
const format = (row: Row): string => `{${Object.entries(row).map(([k, v]) => `"${k}": ${Array.isArray(v) ? `[${v.map((x) => JSON.stringify(x)).join(", ")}]` : JSON.stringify(v)}`).join(", ")}}`;

test("C expected.jsonl 满足覆盖要求", () => {
	const fields = ["name", "status", "verdict_word", "verdict_mark", "events", "open_holes", "tampered", "gate"], marks = expected.flatMap((r) => r.verdict_mark?.split("·") ?? []);
	for (const row of expected) expect(Object.keys(row), `${row.name} 的字段`).toEqual(fields);
	expect(sorted(expected.map((r) => r.name)), "任务名不重复").toHaveLength(expected.length);
	expect(expected.map(format), "PROTO_EMIT 写出来的就是这个写法").toEqual(expectedLines);
	expect(sorted(expected.map((r) => r.status)), "每个状态词都有金样，也只有词表里的").toEqual(vocab("job-status"));
	const words = sorted(expected.map((r) => r.verdict_word)), events = sorted(expected.flatMap((r) => r.events));
	expect(["-", "fail", "pass", "skipped", "unknown", "waiting"].filter((w) => !words.includes(w)), "没有金样的 verdict_word").toEqual([]);
	expect(words.filter((w) => ![...vocab("verdict-words"), "-"].includes(w)), "不在词表里的 verdict_word").toEqual([]);
	expect(["recheck-busy", "recheck-fail", "recheck-unknown", "stale", "superseded"].filter((w) => !marks.includes(w)), "没有金样的 verdict_mark").toEqual([]);
	expect(marks.filter((w) => !vocab("verdict-marks").includes(w)), "不在词表里的 verdict_mark").toEqual([]);
	const must = "skip start resume retry pass fail unknown gate gate-forged oob tamper tamper-cleared ctl-write final-pass final-fail recheck-pass live".split(" ");
	expect(must.filter((e) => !events.includes(e)), "没有金样的事件").toEqual([]);
	expect(events.filter((e) => !vocab("chain-events").includes(e)), "不在词表里的事件").toEqual([]);
	expect([expected.some((r) => r.open_holes >= 1), expected.some((r) => r.tampered), expected.some((r) => r.gate)], "open_holes ≥ 1、tampered、gate 非空各有金样").toEqual([true, true, true]);
});

test("B 现造金样；E expected.jsonl 每一行与现造的金样一致", async () => {
	const out = box.path("fx"), build = (...args: string[]) => box.run(["bash", join(PROTO, "build.sh"), ...args], { env: { PROTO_BIN: BIN, BGJOB_TEST_BIN: BG } }, 250_000);
	try {
		const made = await build(out);
		expect(made.rc, `B 现造金样：${made.out}`).toBe(0);
		const jobs = new Jobs(box, { root: join(out, "jobs"), bin: BG, env: { BGJOB_TMUX_L: readFileSync(join(out, ".tmux-socket"), "utf8").trim() } });
		const names = readdirSync(jobs.root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
		const starting = await jobs.status("bg-starting"); // 只有 60 秒寿命，先读它
		const [listed, ...statuses] = await Promise.all([jobs.ls(), ...names.map((n) => (n === "bg-starting" ? starting : jobs.status(n)))]);
		/** 关联里带验收的 pi-worker run_dir。 */
		const runs = (job: string): string[] => sorted((jobs.read(job, "links.jsonl") ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { kind?: string; mode?: string; run_dir?: string })
			.filter((l) => l.kind === "pi-worker" && (l.mode === "check" || l.mode === "segs")).map((l) => l.run_dir ?? ""));
		const read = (file: string): string[] => (existsSync(file) ? linesOf(file) : []);
		const actual = names.map((name, i): Row => {
			const verdict = jobs.read(name, "verdict")?.split("\n")[0], column = listed[name]?.verdict ?? "", dirs = runs(name);
			return {
				name, status: statuses[i] ?? "", verdict_word: verdict?.split(" ")[0] ?? "-", verdict_mark: column.startsWith("pass·") ? column.slice("pass·".length) : null,
				events: sorted(dirs.flatMap((d) => read(join(d, "chain.tsv")).map((l) => l.split("\t")[2] ?? ""))), open_holes: dirs.flatMap((d) => read(join(d, "open-holes"))).length,
				tampered: dirs.some((d) => existsSync(join(d, "tampered"))), gate: /^waiting (.*?)(：|$)/.exec(verdict ?? "")?.[1] ?? null,
			};
		});
		if (process.env.PROTO_EMIT) writeFileSync(process.env.PROTO_EMIT, actual.map((r) => `${format(r)}\n`).join(""));
		const byName = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.name, r]));
		expect(byName(actual), "E expected.jsonl 每一行与现造的金样一致").toEqual(byName(expected));
		expect(names.filter((n) => jobs.has(n, "selfverdict") && !jobs.has(n, "verify-env") && runs(n).length > 0), "金样里有升级前格式的 pi-worker 任务目录（有 selfverdict 与带验收的关联、没有 verify-env）").toEqual(["pw-legacy"]);
	} finally {
		const socket = existsSync(join(out, ".tmux-socket")) ? readFileSync(join(out, ".tmux-socket"), "utf8").trim() : "";
		await build("--cleanup", out);
		if (socket) rmSync(`/tmp/tmux-${process.getuid?.()}/${socket}`, { force: true }); // tmux 退了，套接字文件还在
	}
	expect(existsSync(out), "--cleanup 删掉了金样").toBe(false);
});
